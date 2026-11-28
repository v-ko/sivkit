"""Bidirectional WebSocket store synchronization.

Roles
-----
- **authority**: owns the canonical state; sends ``full_state`` on connect.
- **receiver**: expects ``full_state`` on connect; applies it to its store.

Sync modes
----------
- **OT** (default): Jupiter-style centralized OT (Nichols et al., UIST 1995)
  adapted to entity/field deltas. Both sides may write; authority is the sequencer.
  Each link tracks two independent sequence spaces:

  * ``_tx_seq``: monotonic outgoing sequence for deltas sent by this side.
  * ``_authority_seq`` (receiver): last authority ``seq`` incorporated locally,
    sent as ``base_seq`` on every client push (never incremented by local pushes).
  * ``_receiver_acked_seq`` (authority): highest authority ``seq`` confirmed by
    the receiver, used to prune ``_delta_history``.

  All post-handshake frames (deltas, ACKs, mid-session ``full_state``)
  flow through one FIFO outbound queue so ACKs never overtake queued deltas.

  On conflict (``base_seq < authority._tx_seq``), the authority folds
  ``transform_client_delta`` sequentially across each authority delta in
  ``(base_seq, _tx_seq]`` (server-wins on conflicting fields and entity
  existence) and applies the transformed delta. On the receiver, any incoming
  authority delta arriving while local optimistic deltas are in flight is
  applied via peel-apply-transform-rebase using the exact same transform
  function. Custom-operation entries (``key != entity_id``, e.g.
  ``text_append``) pass through untouched and bypass the scratch-store rebase.

- **REJECT**: Reserved (not implemented). Authority accepts only when
  ``base_seq == authority._tx_seq``, otherwise replies with ``reject`` so the
  receiver raises and re-reads state to retry.

- **LOCKING**: Reserved (not implemented).

Wire protocol (JSON)::

    {"type": "full_state", "seq": <int>, "schema_version": <int>, "entities": [...]}
    {"type": "delta",      "seq": <int>, "base_seq": <int>, "delta": {DeltaData}}
    {"type": "ack",        "seq": <int>, "server_seq"?: <int>}

Store interaction
-----------------
- Authority builds ``full_state`` via ``store.find()``.
- Receiver hydrates initial ``full_state`` via ``store.clear()`` +
  ``store.load_data(..., origin=self.origin)`` (silent). Mid-session
  ``full_state`` diffs against the current store and applies with
  ``origin=self.origin`` so listeners stay updated.
- Both sides apply remote deltas with ``store.apply_delta(delta,
  origin=self.origin)``, inside a service action if the store requires one.

Transport-agnostic: the caller supplies async ``send``/``receive``
callables, so it works with any WebSocket library.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from enum import Enum
from typing import Any

from sivkit.libs.action import action
from sivkit.libs.model import dump_to_dict, get_schema_version, load_from_dict
from sivkit.storage.base_store import Store
from sivkit.storage.change import Change, ChangeData
from sivkit.storage.delta import Delta, DeltaData
from sivkit.storage.in_memory_store import InMemoryStore
from sivkit.storage.origin import Origin
from sivkit.storage.vcs_adapter import (
    SchemaMismatchPolicy,
    SchemaVersionMismatchError,
)

log = logging.getLogger(__name__)


@action("sync.apply_remote_delta", issuer="service")
def _apply_remote_delta_in_action(store: Store, delta: Delta, origin: Origin) -> None:
    store.apply_delta(delta, origin=origin)


# Type aliases for the transport callables.
SendFn = Callable[[dict[str, Any]], Awaitable[None]]
ReceiveFn = Callable[[], Awaitable[dict[str, Any]]]

ACK_TIMEOUT = 5.0  # seconds (receiver -> authority push timeout)
MAX_UNACKED_AUTHORITY_DELTAS = 1000


class SyncMode(Enum):
    """Conflict-resolution strategy for bidirectional sync.

    OT:      Jupiter-style centralized OT (server-wins on conflicting fields
             and entity existence; receivers rebase in-flight edits).
    REJECT:  Authority rejects receiver deltas with stale base_seq so the
             receiver raises and re-reads state to retry (not implemented yet).
    LOCKING: Only the lock-holder may push deltas (not implemented yet).
    """

    OT = "ot"
    REJECT = "reject"
    LOCKING = "locking"


class ProtocolError(Exception):
    """Raised on protocol-level errors during the WebSocket sync."""


def _is_custom_op_entry(key: str, change_data: ChangeData) -> bool:
    """Custom ops encode ``<entity_id>@<op>`` as key while ``change_data[0]`` is ``entity_id``."""
    return key != change_data[0]


def _split_delta(delta: Delta) -> tuple[Delta, Delta]:
    """Split *delta* into ``(regular_delta, custom_ops_delta)``."""
    regular: DeltaData = {}
    custom: DeltaData = {}
    for key, cdata in delta.asdict().items():
        if _is_custom_op_entry(key, cdata):
            custom[key] = cdata
        else:
            regular[key] = cdata
    return Delta.from_data(regular), Delta.from_data(custom)


def transform_client_delta(client_delta: Delta, server_delta: Delta) -> Delta:
    """Transform *client_delta* against one *server_delta* (server-wins).

    Rules:
    - Custom-op entries (``key != entity_id``) pass through untouched (custom-op
      conflict semantics are still a protocol proposal; ordinary entity IDs that
      happen to contain ``@`` have ``key == entity_id`` and are transformed normally).
    - For regular entity changes matching a regular entry in *server_delta*:
      * Any entity-existence conflict (create or delete on either side) drops
        the client change (server wins).
      * Concurrent updates drop any field touched by the server (in either
        ``reverse_component`` or ``forward_component``, preserving field
        addition/removal semantics).
    """
    if client_delta.is_empty() or server_delta.is_empty():
        return client_delta.copy()

    server_regular: dict[str, Change] = {
        key: Change(*cdata)
        for key, cdata in server_delta.asdict().items()
        if not _is_custom_op_entry(key, cdata)
    }

    result_data: DeltaData = {}
    for key, cdata in client_delta.asdict().items():
        if _is_custom_op_entry(key, cdata):
            result_data[key] = cdata
            continue

        client_change = Change(*cdata)
        server_change = server_regular.get(key)
        if server_change is None:
            result_data[key] = client_change.asdict()
            continue

        # Any create/delete collision on either side -> server wins.
        if (
            server_change.is_create()
            or server_change.is_delete()
            or client_change.is_create()
            or client_change.is_delete()
        ):
            continue

        # Both are updates: drop every field the server modified/added/removed.
        server_keys = (
            server_change.reverse_component.keys()
            | server_change.forward_component.keys()
        )
        new_forward = {
            k: v
            for k, v in client_change.forward_component.items()
            if k not in server_keys
        }
        new_reverse = {
            k: v
            for k, v in client_change.reverse_component.items()
            if k not in server_keys
        }
        transformed = Change(client_change.entity_id, new_reverse, new_forward)
        if not transformed.is_empty():
            result_data[key] = transformed.asdict()

    return Delta.from_data(result_data)


class WebSocketSyncService:
    """Bidirectional store sync over a WebSocket connection.

    Usage (authority, OT mode — default)::

        sync = WebSocketSyncService(store, role='authority', mode=SyncMode.OT)
        await sync.run(ws_send, ws_receive)

    Usage (receiver)::

        sync = WebSocketSyncService(store, role='receiver', mode=SyncMode.OT)
        await sync.run(ws_send, ws_receive)
    """

    def __init__(
        self,
        store: Store,
        role: str,  # 'authority' | 'receiver'
        mode: SyncMode = SyncMode.OT,
        on_ready: Callable[[], None] | None = None,
        on_schema_mismatch: SchemaMismatchPolicy = "reject",
    ) -> None:
        if role not in ("authority", "receiver"):
            raise ValueError(f"role must be 'authority' or 'receiver', got {role!r}")

        self._store = store
        self.role = role
        self.mode = mode
        self._on_ready = on_ready
        self.on_schema_mismatch: SchemaMismatchPolicy = on_schema_mismatch
        self._origin = Origin("websocket")

        # Monotonic outgoing sequence for this side's deltas (reset per session).
        self._tx_seq: int = 0
        # Receiver's last incorporated authority sequence (sent as base_seq).
        self._authority_seq: int = 0
        # Single FIFO outbound queue for ALL post-handshake frames (deltas + ACKs).
        # Recreated per session: a queue is bound to the loop that first awaits it.
        self._outbound: asyncio.Queue[tuple[Any, ...]] = asyncio.Queue()
        self._pending_acks: dict[int, asyncio.Future[None]] = {}
        self._ack_timers: dict[int, asyncio.TimerHandle] = {}
        self._last_push_future: asyncio.Future[None] | None = None
        self.running = False
        self._ready = False
        self._stopping = False
        self._loop: asyncio.AbstractEventLoop | None = None
        self._send_task: asyncio.Task[None] | None = None
        self._recv_task: asyncio.Task[None] | None = None
        self._fatal_error: BaseException | None = None

        # Authority-side OT history: authority_seq -> DeltaData (pruned on ACK).
        self._delta_history: dict[int, DeltaData] = {}
        self._receiver_acked_seq: int = 0

        # Receiver-side unacknowledged optimistic deltas: [(client_seq, rebased_delta)].
        self._in_flight: list[tuple[int, Delta]] = []

    # ------------------------------------------------------------------
    # Properties & Outbound
    # ------------------------------------------------------------------

    @property
    def origin(self) -> Origin:
        """Identity token passed to the store for deltas received on this service."""
        return self._origin

    @property
    def last_push_future(self) -> asyncio.Future[None] | None:
        """The Future from the most recent push_delta call. Await to confirm ACK."""
        return self._last_push_future

    def _abort_session(self, exc: BaseException) -> None:
        """Trigger immediate session teardown with *exc* (e.g. backpressure limit).

        Keeps ``self.running`` True until ``run()`` finishes its ``finally``
        cleanup so single-service endpoints cannot admit a new session mid-teardown.
        """
        if self._fatal_error is None:
            self._fatal_error = exc
        self._stopping = True
        for task in (self._send_task, self._recv_task):
            if task is not None and not task.done():
                task.cancel()

    def _enqueue_frame(self, msg: dict[str, Any]) -> None:
        """Enqueue a control/snapshot frame into the FIFO outbound queue."""
        if self.running and not self._stopping:
            self._outbound.put_nowait(("frame", msg))

    def push_delta(self, delta: Delta) -> asyncio.Future[None]:
        """Enqueue a delta for sending. Returns a Future that resolves on ACK.

        Fire-and-forget is fine — ignore the returned future if you don't
        need ACK confirmation. Must be called from the event loop thread.
        """
        future: asyncio.Future[None]
        if self._loop is not None:
            future = self._loop.create_future()
        else:
            future = asyncio.get_event_loop().create_future()

        if not self.running or self._stopping or not self._ready:
            future.cancel()
            return future

        if (
            self.role == "authority"
            and (self._tx_seq - self._receiver_acked_seq)
            >= MAX_UNACKED_AUTHORITY_DELTAS
        ):
            log.warning(
                "Closing slow receiver connection (%d unacked authority deltas)",
                self._tx_seq - self._receiver_acked_seq,
            )
            future.cancel()
            self._abort_session(
                ProtocolError("Receiver exceeded maximum unacked delta buffer")
            )
            return future

        self._tx_seq += 1
        seq = self._tx_seq
        base_seq = self._authority_seq if self.role == "receiver" else seq - 1

        delta_data = delta.asdict()
        self._pending_acks[seq] = future
        self._outbound.put_nowait(("delta", seq, base_seq, delta_data, future))

        if self.role == "authority" and self.mode == SyncMode.OT:
            self._delta_history[seq] = delta_data
        elif self.role == "receiver" and self.mode == SyncMode.OT:
            self._in_flight.append((seq, delta.copy()))

        self._last_push_future = future
        return future

    # ------------------------------------------------------------------
    # Main loop
    # ------------------------------------------------------------------

    async def run(self, send: SendFn, receive: ReceiveFn) -> None:
        """Run the sync protocol on an established connection.

        Automatically wires the store's on_changes callback to push deltas
        outbound (skipping only this service's own origin). The callback is
        removed on exit.
        """
        if self.running:
            raise RuntimeError(
                "run() called on an already-running WebSocketSyncService. "
                "Each instance supports only one concurrent connection."
            )

        self._loop = asyncio.get_running_loop()
        self._tx_seq = 0
        self._authority_seq = 0
        self._receiver_acked_seq = 0
        self._delta_history.clear()
        self._in_flight.clear()
        self._pending_acks.clear()
        self._ack_timers.clear()
        self._outbound = asyncio.Queue()
        self._fatal_error = None
        self._send_task = None
        self._recv_task = None
        self._stopping = False
        self._ready = False
        self.running = True
        callback_registered = False

        def _outbound(delta: Delta, origin: Origin | None = None) -> None:
            if (
                origin is self._origin
                or not self.running
                or self._stopping
                or not self._ready
            ):
                return
            self.push_delta(delta)

        try:
            # --- Handshake ---
            if self.role == "authority":
                # Register _outbound *before* snapshotting so mutations while
                # awaiting send(full_state) queue sequentially as seq >= 1.
                self._ready = True
                self._store.add_on_changes_callback(_outbound)
                callback_registered = True
                initial_msg = self._full_state_message()
                handshake_task = asyncio.create_task(send(initial_msg))
                self._send_task = handshake_task
                try:
                    await handshake_task
                except asyncio.CancelledError:
                    if self._fatal_error is not None:
                        raise self._fatal_error from None
                    raise
                finally:
                    self._send_task = None
            else:
                msg = await receive()
                if msg.get("type") != "full_state":
                    raise ProtocolError(f"Expected full_state, got {msg.get('type')!r}")
                self._handle_full_state(msg, initial=True)
                # Register receiver _outbound only *after* hydration so local
                # pre-hydration edits cannot be queued, erased, and then pushed.
                self._ready = True
                self._store.add_on_changes_callback(_outbound)
                callback_registered = True

            if self._fatal_error is not None:
                raise self._fatal_error

            # Signal that handshake is complete and store is hydrated
            if self._on_ready is not None:
                self._on_ready()

            # --- Concurrent send + receive (either finishing tears down the other) ---
            send_task = asyncio.create_task(self._send_loop(send))
            recv_task = asyncio.create_task(self._receive_loop(receive))
            self._send_task = send_task
            self._recv_task = recv_task
            try:
                done, pending = await asyncio.wait(
                    {send_task, recv_task},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for task in pending:
                    task.cancel()
                if pending:
                    await asyncio.wait(pending)
                    for task in pending:
                        if not task.cancelled():
                            task.exception()
                if self._fatal_error is not None:
                    raise self._fatal_error
                for task in done:
                    if not task.cancelled():
                        exc = task.exception()
                        if exc is not None:
                            raise exc
            except BaseException:
                for task in (send_task, recv_task):
                    if not task.done():
                        task.cancel()
                try:
                    await asyncio.wait((send_task, recv_task))
                finally:
                    for task in (send_task, recv_task):
                        if task.done():
                            if not task.cancelled():
                                task.exception()
                        else:
                            task.add_done_callback(
                                lambda t: None if t.cancelled() else t.exception()
                            )
                if self._fatal_error is not None:
                    raise self._fatal_error
                raise
        finally:
            if callback_registered:
                self._store.remove_on_changes_callback(_outbound)
            self._ready = False
            self._stopping = False
            self.running = False
            self._loop = None
            self._send_task = None
            self._recv_task = None
            for timer in self._ack_timers.values():
                timer.cancel()
            self._ack_timers.clear()
            for future in self._pending_acks.values():
                if not future.done():
                    future.cancel()
            self._pending_acks.clear()
            self._in_flight.clear()
            self._delta_history.clear()
            # Unsent deltas are already in the next client's full_state.
            while not self._outbound.empty():
                item = self._outbound.get_nowait()
                if item[0] == "delta":
                    future = item[4]
                    if not future.done():
                        future.cancel()

    # ------------------------------------------------------------------
    # Internal loops
    # ------------------------------------------------------------------

    def _schedule_receiver_ack_timeout(self, seq: int) -> None:
        if self._loop is None:
            return

        def _on_timeout() -> None:
            self._ack_timers.pop(seq, None)
            self._pop_in_flight(seq)
            future = self._pending_acks.pop(seq, None)
            if future is not None:
                log.error("ACK timeout for client seq %d", seq)
                err = asyncio.TimeoutError(f"ACK timeout for seq {seq}")
                if not future.done():
                    future.set_exception(err)
                self._abort_session(err)

        self._ack_timers[seq] = self._loop.call_later(ACK_TIMEOUT, _on_timeout)

    async def _send_loop(self, send: SendFn) -> None:
        while self.running and not self._stopping:
            item = await self._outbound.get()
            kind = item[0]

            if kind == "frame":
                msg = item[1]
                try:
                    await send(msg)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    log.debug("Send failed for frame %s: %s", msg.get("type"), exc)
                    break
                continue

            _, seq, base_seq, delta_data, future = item
            if self.role == "receiver":
                self._schedule_receiver_ack_timeout(seq)

            try:
                await send(
                    {
                        "type": "delta",
                        "seq": seq,
                        "base_seq": base_seq,
                        "delta": delta_data,
                    }
                )
            except asyncio.CancelledError:
                timer = self._ack_timers.pop(seq, None)
                if timer is not None:
                    timer.cancel()
                if not future.done():
                    future.cancel()
                self._pending_acks.pop(seq, None)
                raise
            except Exception as exc:
                log.debug("Send failed for delta seq %d: %s", seq, exc)
                timer = self._ack_timers.pop(seq, None)
                if timer is not None:
                    timer.cancel()
                if not future.done():
                    future.cancel()
                self._pending_acks.pop(seq, None)
                break

    async def _receive_loop(self, receive: ReceiveFn) -> None:
        while self.running and not self._stopping:
            msg = await receive()
            msg_type = msg.get("type")

            if msg_type == "delta":
                self._handle_remote_delta(msg)

            elif msg_type == "ack":
                self._handle_ack(msg)

            elif msg_type == "full_state":
                if self.role == "authority":
                    raise ProtocolError("Authority does not accept full_state")
                self._handle_full_state(msg, initial=False)

            else:
                log.warning("Unknown WS message type: %s", msg_type)

    def _handle_ack(self, msg: dict[str, Any]) -> None:
        ack_seq = msg["seq"]
        timer = self._ack_timers.pop(ack_seq, None)
        if timer is not None:
            timer.cancel()
        future = self._pending_acks.pop(ack_seq, None)
        if future is not None and not future.done():
            future.set_result(None)

        if self.role == "authority":
            if self._receiver_acked_seq < ack_seq <= self._tx_seq:
                self._receiver_acked_seq = ack_seq
                for old_seq in [
                    s for s in self._delta_history if s <= self._receiver_acked_seq
                ]:
                    del self._delta_history[old_seq]
        else:
            self._pop_in_flight(ack_seq)

    def _pop_in_flight(self, client_seq: int) -> None:
        for idx, (seq, _delta) in enumerate(self._in_flight):
            if seq == client_seq:
                self._in_flight.pop(idx)
                return

    def _handle_remote_delta(self, msg: dict[str, Any]) -> None:
        """Process an incoming delta message based on role and sync mode."""
        remote_seq = msg["seq"]
        base_seq = msg.get("base_seq", 0)
        delta = Delta.from_data(msg["delta"])

        if self.role == "authority":
            if self.mode == SyncMode.OT:
                self._handle_delta_ot(remote_seq, base_seq, delta)
            elif self.mode == SyncMode.REJECT:
                raise NotImplementedError("REJECT mode is not implemented.")
            elif self.mode == SyncMode.LOCKING:
                raise NotImplementedError("LOCKING mode is not implemented.")
        else:
            # Advance _authority_seq *before* notifying store listeners so any
            # synchronous derived edit carries the new base_seq.
            prev_authority_seq = self._authority_seq
            self._authority_seq = max(self._authority_seq, remote_seq)
            try:
                if self.mode == SyncMode.OT and self._in_flight:
                    self._apply_authority_delta_with_rebase(delta)
                else:
                    self._apply_remote(delta)
            except BaseException:
                self._authority_seq = prev_authority_seq
                raise
            self._enqueue_frame({"type": "ack", "seq": remote_seq})

    def _handle_delta_ot(
        self,
        remote_seq: int,
        base_seq: int,
        client_delta: Delta,
    ) -> None:
        """OT mode: fold client delta through concurrent authority deltas and apply."""
        if base_seq < self._receiver_acked_seq:
            raise ProtocolError(
                f"Client base_seq {base_seq} predates pruned authority history "
                f"({self._receiver_acked_seq})"
            )
        transformed = client_delta
        if base_seq < self._tx_seq:
            for seq_i in range(base_seq + 1, self._tx_seq + 1):
                hist = self._delta_history.get(seq_i)
                if hist is not None:
                    transformed = transform_client_delta(
                        transformed, Delta.from_data(hist)
                    )
                    if transformed.is_empty():
                        break

        if not transformed.is_empty():
            self._apply_remote(transformed)

        self._enqueue_frame(
            {"type": "ack", "seq": remote_seq, "server_seq": self._tx_seq}
        )

    def _apply_authority_delta_with_rebase(self, server_delta: Delta) -> None:
        """Apply an authority delta while optimistic local deltas are in flight.

        Peels unacked local deltas off affected entities into a scratch store,
        applies regular changes from *server_delta*, transforms and re-applies
        each remaining in-flight delta (rebasing reverse components), commits
        the net diff, and applies any server custom ops directly to the store.
        """
        server_regular, server_custom = _split_delta(server_delta)
        if not server_regular.is_empty():
            affected_ids: set[str] = set(server_regular.entity_ids())
            for _, pending in self._in_flight:
                affected_ids.update(pending.entity_ids())

            scratch = InMemoryStore()
            for eid in affected_ids:
                existing = self._store.find_one(id=eid)
                if existing is not None:
                    scratch.insert_one(existing)

            try:
                # 1. Peel optimistic local overlay to recover canonical base.
                for _, pending in reversed(self._in_flight):
                    if not pending.is_empty():
                        scratch.apply_delta(pending.reversed())

                # 2. Apply authority regular delta to canonical base.
                scratch.apply_delta(server_regular)

                # 3. Transform and re-apply each in-flight delta on top.
                rebased: list[tuple[int, Delta]] = []
                for seq, pending in self._in_flight:
                    transformed = transform_client_delta(pending, server_regular)
                    if transformed.is_empty():
                        rebased.append((seq, transformed))
                    else:
                        applied = scratch.apply_delta(transformed)
                        rebased.append((seq, applied))
                self._in_flight = rebased
            except Exception as exc:  # noqa: BLE001
                log.warning(
                    "Receiver rebase fell back to direct apply (%s); clearing in-flight",
                    exc,
                )
                self._in_flight.clear()
                self._apply_remote(server_delta)
                return

            self._apply_scratch_diff(affected_ids, scratch)

        if not server_custom.is_empty():
            self._apply_remote(server_custom)

    def _apply_scratch_diff(
        self, affected_ids: set[str], scratch: InMemoryStore
    ) -> None:
        net_changes: list[Change] = []
        for eid in affected_ids:
            before = self._store.find_one(id=eid)
            after = scratch.find_one(id=eid)
            if before is None and after is not None:
                net_changes.append(Change.create(after))
            elif before is not None and after is None:
                net_changes.append(Change.delete(before))
            elif before is not None and after is not None:
                update = Change.update(before, after)
                if not update.is_empty():
                    net_changes.append(update)

        net_delta = Delta.from_changes(net_changes)
        if not net_delta.is_empty():
            self._apply_remote(net_delta)

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def _apply_remote(self, delta: Delta) -> None:
        if self._store.require_action:
            _apply_remote_delta_in_action(self._store, delta, self._origin)
        else:
            self._store.apply_delta(delta, origin=self._origin)

    def _full_state_message(self) -> dict[str, Any]:
        entities = [dump_to_dict(e) for e in self._store.find()]
        return {
            "type": "full_state",
            "seq": self._tx_seq,
            "schema_version": get_schema_version(),
            "entities": entities,
        }

    def _handle_full_state(self, msg: dict[str, Any], *, initial: bool = True) -> None:
        local_version = get_schema_version()
        if "schema_version" not in msg or msg["schema_version"] is None:
            raise SchemaVersionMismatchError(
                local_version, -1, "Missing schema_version in full_state"
            )
        remote_version = int(msg["schema_version"])
        if remote_version != local_version:
            if self.on_schema_mismatch == "buffer":
                raise NotImplementedError(
                    "Communication-boundary unknown-field buffering is not implemented yet"
                )
            raise SchemaVersionMismatchError(local_version, remote_version)
        self._authority_seq = msg.get("seq", 0)
        entities = [load_from_dict(d) for d in msg.get("entities", [])]
        if initial:
            self._in_flight.clear()
            self._store.clear()
            self._store.load_data(entities, origin=self._origin)
            return

        # Mid-session full_state: supersede pending unacked pushes, clear
        # in-flight overlay, and diff against the current store.
        for timer in self._ack_timers.values():
            timer.cancel()
        self._ack_timers.clear()
        for future in self._pending_acks.values():
            if not future.done():
                future.cancel()
        self._pending_acks.clear()
        self._in_flight.clear()
        target = InMemoryStore()
        target.load_data(entities)
        all_ids = {e.id for e in self._store.find()} | {e.id for e in target.find()}
        self._apply_scratch_diff(all_ids, target)
