"""Tests for WebSocket store synchronization, OT convergence, and disconnect resilience."""

import asyncio
from contextlib import asynccontextmanager
from copy import deepcopy
from typing import Any

import pytest

from sivkit import Entity, entity_type
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta
from sivkit.storage.in_memory_store import InMemoryStore
from sivkit.storage.origin import Origin
from sivkit.storage.vcs_adapter import SchemaVersionMismatchError
from sivkit.storage.websocket_sync_service import (
    ProtocolError,
    SyncMode,
    WebSocketSyncService,
    transform_client_delta,
)


@entity_type
class SyncTestEntity(Entity):
    name: str = ""
    value: int = 0


def _store_snapshot(store: InMemoryStore) -> dict[str, dict[str, Any]]:
    return {e.id: e.asdict() for e in store.find()}


class _ControllablePipe:
    """Deterministic FIFO message queue where tests explicitly step delivery."""

    def __init__(self) -> None:
        self.pending: list[dict[str, Any]] = []
        self._delivered: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

    async def send(self, msg: dict[str, Any]) -> None:
        self.pending.append(deepcopy(msg))

    async def receive(self) -> dict[str, Any]:
        return await self._delivered.get()

    def deliver_one(self) -> dict[str, Any]:
        assert self.pending, "No pending message to deliver"
        msg = self.pending.pop(0)
        self._delivered.put_nowait(msg)
        return msg

    def deliver_all(self) -> list[dict[str, Any]]:
        msgs = list(self.pending)
        self.pending.clear()
        for msg in msgs:
            self._delivered.put_nowait(msg)
        return msgs


async def _settle(ticks: int = 10) -> None:
    for _ in range(ticks):
        await asyncio.sleep(0)


class _ControllableLink:
    """Pairs an authority WebSocketSyncService and a receiver over controllable pipes."""

    def __init__(
        self,
        authority_store: InMemoryStore,
        receiver_store: InMemoryStore,
        mode: SyncMode = SyncMode.OT,
    ) -> None:
        self.a_to_r = _ControllablePipe()
        self.r_to_a = _ControllablePipe()
        self.authority_ready = asyncio.Event()
        self.receiver_ready = asyncio.Event()
        self.authority = WebSocketSyncService(
            authority_store,
            role="authority",
            mode=mode,
            on_ready=self.authority_ready.set,
        )
        self.receiver = WebSocketSyncService(
            receiver_store, role="receiver", mode=mode, on_ready=self.receiver_ready.set
        )
        self._tasks: list[asyncio.Task] = []

    async def start(self) -> None:
        self._tasks = [
            asyncio.create_task(
                self.authority.run(self.a_to_r.send, self.r_to_a.receive)
            ),
            asyncio.create_task(
                self.receiver.run(self.r_to_a.send, self.a_to_r.receive)
            ),
        ]
        await _settle()
        # Deliver initial full_state handshake.
        assert self.a_to_r.pending and self.a_to_r.pending[0]["type"] == "full_state"
        self.a_to_r.deliver_one()
        await asyncio.wait_for(
            asyncio.gather(self.authority_ready.wait(), self.receiver_ready.wait()),
            timeout=1,
        )

    async def flush_all(self, max_rounds: int = 20) -> None:
        for _ in range(max_rounds):
            await _settle()
            if not self.a_to_r.pending and not self.r_to_a.pending:
                return
            self.a_to_r.deliver_all()
            self.r_to_a.deliver_all()
        raise AssertionError("Link did not reach quiescence")

    async def stop(self) -> None:
        for task in self._tasks:
            task.cancel()
        results = await asyncio.gather(*self._tasks, return_exceptions=True)
        for result in results:
            if isinstance(result, BaseException) and not isinstance(
                result, asyncio.CancelledError
            ):
                raise result


@pytest.mark.parametrize(
    "client_reverse,client_forward,server_reverse,server_forward,expected",
    [
        ({"name": "old"}, {"name": "client"}, {"name": "old"}, {}, {"value": 1}),
        ({"name": "old"}, {}, {"name": "old"}, {"name": "server"}, {"value": 1}),
        ({"name": None}, {}, {"name": None}, {"name": "server"}, {"value": 1}),
        ({}, {"name": None}, {"name": "old"}, {}, {"value": 1}),
        ({"name": "old"}, {}, {}, {"name": None}, {"value": 1}),
        ({"name": "old"}, {}, {"name": "old"}, {}, {"value": 1}),
    ],
    ids=[
        "server removes",
        "client removes",
        "client removes null",
        "server removes client null",
        "server adds null",
        "both remove",
    ],
)
def test_ot_transform_preserves_field_presence_and_custom_ops(
    client_reverse, client_forward, server_reverse, server_forward, expected
):
    client = Delta.from_data(
        {
            "e": ["e", {**client_reverse, "value": 0}, {**client_forward, "value": 1}],
            "other@text_append": ["other", {}, {"chunk": "hi"}],
            "user@example.com": ["user@example.com", {"name": "a"}, {"name": "b"}],
        }
    )
    original = deepcopy(client.asdict())
    server = Delta.from_data(
        {
            "e": ["e", server_reverse, server_forward],
            "user@example.com": ["user@example.com", {"name": "a"}, {"name": "srv"}],
        }
    )
    transformed = transform_client_delta(client, server)
    # Regular entity dropped conflicting `name`, kept `value`; ordinary `@` entity ID
    # resolved as server-wins; custom op passed through without being misclassified.
    assert transformed.asdict() == {
        "e": ["e", {"value": 0}, expected],
        "other@text_append": ["other", {}, {"chunk": "hi"}],
    }
    assert client.asdict() == original


def _channel_pair():
    """Create a bidirectional in-memory transport using two queues."""
    a_to_b: asyncio.Queue[dict] = asyncio.Queue()
    b_to_a: asyncio.Queue[dict] = asyncio.Queue()

    async def a_send(message):
        a_to_b.put_nowait(message)

    async def b_send(message):
        b_to_a.put_nowait(message)

    return (a_send, b_to_a.get), (b_send, a_to_b.get)


@pytest.fixture
def connected_pair():
    @asynccontextmanager
    async def connect(authority_store, receiver_store, mode=SyncMode.OT):
        authority_ready = asyncio.Event()
        receiver_ready = asyncio.Event()
        authority = WebSocketSyncService(
            authority_store,
            role="authority",
            mode=mode,
            on_ready=authority_ready.set,
        )
        receiver = WebSocketSyncService(
            receiver_store,
            role="receiver",
            mode=mode,
            on_ready=receiver_ready.set,
        )
        (a_send, a_receive), (r_send, r_receive) = _channel_pair()
        tasks = [
            asyncio.create_task(authority.run(a_send, a_receive)),
            asyncio.create_task(receiver.run(r_send, r_receive)),
        ]
        try:
            await asyncio.wait_for(
                asyncio.gather(authority_ready.wait(), receiver_ready.wait()),
                timeout=1,
            )
            yield authority, receiver
        finally:
            for task in tasks:
                task.cancel()
            results = await asyncio.gather(*tasks, return_exceptions=True)
            for result in results:
                if isinstance(result, BaseException) and not isinstance(
                    result, asyncio.CancelledError
                ):
                    raise result

    return connect


@pytest.mark.asyncio
async def test_bidirectional_delta_sync_and_origin_isolation(connected_pair):
    """Handshake hydrates; both directions sync; foreign same-name Origin fans out."""
    authority_store = InMemoryStore()
    authority_store.insert_one(SyncTestEntity(id="e1", name="hello", value=42))
    receiver_store = InMemoryStore()

    async with connected_pair(authority_store, receiver_store) as (authority, receiver):
        found = receiver_store.find_one(id="e1")
        assert found is not None and found.name == "hello" and found.value == 42

        authority_store.insert_one(
            SyncTestEntity(id="e2", name="from-authority", value=10)
        )
        await asyncio.wait_for(asyncio.shield(authority.last_push_future), timeout=1)
        assert receiver_store.find_one(id="e2").name == "from-authority"

        receiver_store.insert_one(
            SyncTestEntity(id="e3", name="from-receiver", value=20)
        )
        await asyncio.wait_for(asyncio.shield(receiver.last_push_future), timeout=1)
        assert authority_store.find_one(id="e3").name == "from-receiver"

        # Distinct same-name Origin tokens are not suppressed by this link's outbound filter.
        assert authority.origin is not receiver.origin
        assert authority.origin != receiver.origin
        other_peer = Origin("websocket")
        authority_store.apply_delta(
            Delta.from_changes(
                [
                    Change.create(
                        SyncTestEntity(id="e4", name="from-other-peer", value=30)
                    )
                ]
            ),
            origin=other_peer,
        )
        await asyncio.wait_for(asyncio.shield(authority.last_push_future), timeout=1)
        assert receiver_store.find_one(id="e4") is not None


@pytest.mark.asyncio
async def test_two_receiver_ot_convergence_workflow():
    """Deterministic multi-client OT convergence across pipelined edits, arrival orders, and lifecycle races."""
    auth_store = InMemoryStore()
    auth_store.insert_one(SyncTestEntity(id="e1", name="v0", value=0))
    store_a = InMemoryStore()
    store_b = InMemoryStore()

    link_a = _ControllableLink(auth_store, store_a)
    link_b = _ControllableLink(auth_store, store_b)
    await link_a.start()
    await link_b.start()

    async def flush_both():
        for _ in range(25):
            await _settle()
            if not (
                link_a.a_to_r.pending
                or link_a.r_to_a.pending
                or link_b.a_to_r.pending
                or link_b.r_to_a.pending
            ):
                return
            link_a.a_to_r.deliver_all()
            link_a.r_to_a.deliver_all()
            link_b.a_to_r.deliver_all()
            link_b.r_to_a.deliver_all()
        raise AssertionError("Two-receiver links did not converge")

    try:
        # 1. Pipelined edits vs unseen authority edit (old mixed-_seq bug):
        #    Authority changes name="srv"; before seeing it, A pushes TWO edits (base_seq must stay 0).
        auth_store.update_one(SyncTestEntity(id="e1", name="srv", value=0))
        store_a.update_one(SyncTestEntity(id="e1", name="a1", value=0))
        store_a.update_one(SyncTestEntity(id="e1", name="a2", value=7))
        await _settle()
        assert [m["base_seq"] for m in link_a.r_to_a.pending] == [0, 0]
        await flush_both()
        assert _store_snapshot(store_a) == _store_snapshot(auth_store)
        assert _store_snapshot(store_b) == _store_snapshot(auth_store)
        assert auth_store.find_one(id="e1").name == "srv"
        assert auth_store.find_one(id="e1").value == 7
        # History is pruned once receiver ACKs arrive.
        assert link_a.authority._delta_history == {}
        assert link_b.authority._delta_history == {}

        # 2. Scenario Y: A edits C1(base=N), receives S1(seq=N+1), then edits C2(base=N+1)
        #    before ACK(C1) arrives. C2 must win everywhere (no stale rollback).
        cur = auth_store.find_one(id="e1")
        auth_store.update_one(SyncTestEntity(id="e1", name="srv2", value=cur.value))
        store_a.update_one(SyncTestEntity(id="e1", name="stale-a", value=cur.value))
        await _settle()
        # Deliver ONLY S1 to A (hold C1 in r_to_a).
        link_a.a_to_r.deliver_all()
        await _settle()
        assert store_a.find_one(id="e1").name == "srv2"
        # Now A makes a newer edit C2 on top of S1 while C1 is still in flight.
        store_a.update_one(SyncTestEntity(id="e1", name="fresh-a", value=cur.value))
        await flush_both()
        assert _store_snapshot(store_a) == _store_snapshot(auth_store)
        assert _store_snapshot(store_b) == _store_snapshot(auth_store)
        assert auth_store.find_one(id="e1").name == "fresh-a"

        # 3. Concurrent A vs B edits (test A-first then B-first arrival orders).
        cur = auth_store.find_one(id="e1")
        store_a.update_one(SyncTestEntity(id="e1", name="from-A", value=cur.value))
        store_b.update_one(SyncTestEntity(id="e1", name="from-B", value=99))
        await _settle()
        # Deliver A to authority first, then B (before B sees A's forwarded delta).
        link_a.r_to_a.deliver_all()
        await _settle()
        link_b.r_to_a.deliver_all()
        await flush_both()
        assert _store_snapshot(store_a) == _store_snapshot(auth_store)
        assert _store_snapshot(store_b) == _store_snapshot(auth_store)
        assert auth_store.find_one(id="e1").name == "from-A"
        assert auth_store.find_one(id="e1").value == 99

        # Reverse order: B reaches authority first, then A.
        store_a.update_one(SyncTestEntity(id="e1", name="A-loses", value=100))
        store_b.update_one(SyncTestEntity(id="e1", name="B-wins", value=99))
        await _settle()
        link_b.r_to_a.deliver_all()
        await _settle()
        link_a.r_to_a.deliver_all()
        await flush_both()
        assert _store_snapshot(store_a) == _store_snapshot(auth_store)
        assert _store_snapshot(store_b) == _store_snapshot(auth_store)
        assert auth_store.find_one(id="e1").name == "B-wins"
        assert auth_store.find_one(id="e1").value == 100

        # 4. Entity lifecycle races:
        #    (a) A deletes e1 while authority updates e1 -> server wins, A restores e1.
        cur = auth_store.find_one(id="e1")
        auth_store.update_one(
            SyncTestEntity(id="e1", name="kept-alive", value=cur.value)
        )
        store_a.remove_one(store_a.find_one(id="e1"))
        await flush_both()
        assert _store_snapshot(store_a) == _store_snapshot(auth_store)
        assert _store_snapshot(store_b) == _store_snapshot(auth_store)
        assert store_a.find_one(id="e1").name == "kept-alive"

        #    (b) Authority deletes e1 while A updates e1 -> both delete e1.
        auth_store.remove_one(auth_store.find_one(id="e1"))
        store_a.update_one(SyncTestEntity(id="e1", name="ghost", value=1))
        await flush_both()
        assert auth_store.find_one(id="e1") is None
        assert store_a.find_one(id="e1") is None
        assert store_b.find_one(id="e1") is None

        #    (c) Both create same entity ID -> server wins, all three converge.
        auth_store.insert_one(SyncTestEntity(id="dup", name="server-dup", value=1))
        store_a.insert_one(SyncTestEntity(id="dup", name="client-dup", value=2))
        await flush_both()
        assert _store_snapshot(store_a) == _store_snapshot(auth_store)
        assert _store_snapshot(store_b) == _store_snapshot(auth_store)
        assert store_a.find_one(id="dup").name == "server-dup"

        # 5. Cancelling sequential server ops (tmp -> original) vs concurrent client edit.
        auth_store.update_one(SyncTestEntity(id="dup", name="tmp", value=1))
        auth_store.update_one(SyncTestEntity(id="dup", name="server-dup", value=1))
        store_a.update_one(SyncTestEntity(id="dup", name="client-override", value=1))
        await flush_both()
        assert _store_snapshot(store_a) == _store_snapshot(auth_store)
        assert _store_snapshot(store_b) == _store_snapshot(auth_store)
        assert auth_store.find_one(id="dup").name == "server-dup"
    finally:
        await link_a.stop()
        await link_b.stop()


@pytest.mark.asyncio
async def test_fifo_outbound_prevents_ack_overtaking_deltas_and_streams_custom_ops():
    """ACKs never overtake queued deltas in either direction, and server custom ops
    (e.g. vii text_append) pass through while client regular edits are in flight."""

    class AppendableStore(InMemoryStore):
        def text_append(self, entity_id: str, chunk: str) -> Delta:
            entity = self._entity_cache[entity_id]
            entity.name += chunk
            delta = Delta.from_data(
                {f"{entity_id}@text_append": [entity_id, {}, {"chunk": chunk}]}
            )
            if self._on_changes_callbacks and not self._applying_internally:
                self._fire_on_changes(delta, None)
            return delta

        def apply_delta(self, delta: Delta, origin=None) -> Delta:
            regular = {}
            custom = {}
            for key, cdata in delta.asdict().items():
                if key != cdata[0]:
                    entity = self._entity_cache[cdata[0]]
                    entity.name += cdata[2]["chunk"]
                    custom[key] = cdata
                else:
                    regular[key] = cdata
            if custom and self._on_changes_callbacks:
                self._fire_on_changes(Delta.from_data(custom), origin)
            if regular:
                return super().apply_delta(Delta.from_data(regular), origin)
            return delta

    # 1. Both ACK-overtaking directions with gated send() on the real loops.
    auth_store = AppendableStore()
    auth_store.insert_one(SyncTestEntity(id="e1", name="", value=0))
    auth_store.insert_one(SyncTestEntity(id="e2", name="keep", value=0))
    recv_store = AppendableStore()

    a_to_r_q: asyncio.Queue[dict] = asyncio.Queue()
    r_to_a_q: asyncio.Queue[dict] = asyncio.Queue()
    auth_send_gate = asyncio.Event()
    recv_send_gate = asyncio.Event()
    auth_send_gate.set()
    recv_send_gate.set()

    async def auth_send(msg):
        if msg["type"] != "full_state":
            await auth_send_gate.wait()
        a_to_r_q.put_nowait(msg)

    async def recv_send(msg):
        await recv_send_gate.wait()
        r_to_a_q.put_nowait(msg)

    ready = asyncio.Event()
    authority = WebSocketSyncService(auth_store, role="authority")
    receiver = WebSocketSyncService(recv_store, role="receiver", on_ready=ready.set)
    t_auth = asyncio.create_task(authority.run(auth_send, r_to_a_q.get))
    t_recv = asyncio.create_task(receiver.run(recv_send, a_to_r_q.get))
    await asyncio.wait_for(ready.wait(), timeout=2)

    try:
        # (a) Receiver queues stale edit while its send() is paused; authority update arrives
        #     first so receiver also queues an ACK. Receiver's delta MUST still precede its ACK.
        recv_send_gate.clear()
        recv_store.update_one(SyncTestEntity(id="e1", name="client", value=0))
        auth_store.update_one(SyncTestEntity(id="e1", name="server", value=0))
        await _settle(15)
        recv_send_gate.set()
        await _settle(25)
        assert auth_store.find_one(id="e1").name == "server"
        assert recv_store.find_one(id="e1").name == "server"

        # (b) Authority queues update while its send() is paused; receiver optimistic delete
        #     reaches authority first. Authority's update MUST precede its ACK for the delete.
        auth_send_gate.clear()
        auth_store.update_one(SyncTestEntity(id="e1", name="alive", value=1))
        recv_store.remove_one(recv_store.find_one(id="e1"))
        await _settle(15)
        auth_send_gate.set()
        await _settle(25)
        assert receiver.running is True
        assert auth_store.find_one(id="e1").name == "alive"
        assert recv_store.find_one(id="e1").name == "alive"

        # (c) Authority streams text_append on e1 while receiver has an in-flight
        #     regular edit on e2 -> server custom op bypasses scratch store and both converge.
        auth_store.update_one(SyncTestEntity(id="e1", name="", value=1))
        await _settle(15)
        auth_send_gate.clear()
        recv_send_gate.clear()
        auth_store.text_append("e1", "A")
        auth_store.text_append("e1", "B")
        recv_store.update_one(SyncTestEntity(id="e2", name="disjoint-ok", value=7))
        await _settle(15)
        auth_send_gate.set()
        recv_send_gate.set()
        await _settle(30)
        assert auth_store.find_one(id="e1").name == "AB"
        assert recv_store.find_one(id="e1").name == "AB"
        assert auth_store.find_one(id="e2").name == "disjoint-ok"
        assert recv_store.find_one(id="e2").name == "disjoint-ok"
    finally:
        for t in (t_auth, t_recv):
            t.cancel()
        await asyncio.gather(t_auth, t_recv, return_exceptions=True)


@pytest.mark.asyncio
async def test_transport_failure_and_backpressure_teardown(monkeypatch):
    """Transport errors/cancellations end run() promptly, and backpressure caps queues/history."""
    import sivkit.storage.websocket_sync_service as ws_mod

    # 1. send() raising transport error terminates run() and clears running.
    store = InMemoryStore()
    service = WebSocketSyncService(store, role="authority")
    sent_initial = asyncio.Event()

    async def failing_send(msg):
        if msg["type"] == "full_state":
            sent_initial.set()
            return
        raise ConnectionResetError("broken pipe")

    async def idle_recv():
        await asyncio.Future()

    task = asyncio.create_task(service.run(failing_send, idle_recv))
    await asyncio.wait_for(sent_initial.wait(), timeout=2)
    store.insert_one(SyncTestEntity(id="x1", name="a", value=1))
    await asyncio.wait_for(task, timeout=2)
    assert service.running is False

    # 2. receive() raising CancelledError (WebSocketsClientSync close mapping) ends run().
    store2 = InMemoryStore()
    service2 = WebSocketSyncService(store2, role="receiver")
    msgs = [{"type": "full_state", "seq": 0, "schema_version": 1, "entities": []}]

    async def noop_send(_msg):
        pass

    async def closing_recv():
        if msgs:
            return msgs.pop(0)
        raise asyncio.CancelledError

    await asyncio.wait_for(service2.run(noop_send, closing_recv), timeout=2)
    assert service2.running is False

    # 3. Backpressure cap bounds both _outbound and _delta_history while send() is blocked.
    monkeypatch.setattr(ws_mod, "MAX_UNACKED_AUTHORITY_DELTAS", 2)
    store3 = InMemoryStore()
    service3 = WebSocketSyncService(store3, role="authority")
    initial3 = asyncio.Event()

    async def blocked_send(msg):
        if msg["type"] == "full_state":
            initial3.set()
            return
        await asyncio.Future()

    task3 = asyncio.create_task(service3.run(blocked_send, idle_recv))
    await asyncio.wait_for(initial3.wait(), timeout=2)
    store3.insert_one(SyncTestEntity(id="b1", name="1", value=1))
    store3.insert_one(SyncTestEntity(id="b2", name="2", value=2))
    assert len(service3._delta_history) == 2
    # Third unacked delta breaches the cap immediately and tears down the session.
    store3.insert_one(SyncTestEntity(id="b3", name="3", value=3))
    assert len(service3._delta_history) <= 2
    with pytest.raises(ProtocolError, match="unacked"):
        await asyncio.wait_for(task3, timeout=2)
    assert service3.running is False


@pytest.mark.asyncio
async def test_authority_survives_slow_receiver_ack_and_prunes_after_resume(
    monkeypatch,
):
    """Authority must not drop a connection when a paused receiver withholds ACKs past ACK_TIMEOUT."""
    import sivkit.storage.websocket_sync_service as ws_mod

    monkeypatch.setattr(ws_mod, "ACK_TIMEOUT", 0.03)
    auth_store = InMemoryStore()
    recv_store = InMemoryStore()
    link = _ControllableLink(auth_store, recv_store)
    await link.start()
    try:
        auth_store.insert_one(SyncTestEntity(id="slow1", name="first", value=1))
        auth_store.insert_one(SyncTestEntity(id="slow2", name="second", value=2))
        await _settle()
        # Deliver deltas to receiver, but hold receiver's ACKs past ACK_TIMEOUT.
        link.a_to_r.deliver_all()
        await asyncio.sleep(0.08)
        assert link.authority.running is True
        assert recv_store.find_one(id="slow2") is not None
        assert len(link.authority._delta_history) == 2

        # Once receiver ACKs arrive, history prunes and connection stays healthy.
        await link.flush_all()
        assert link.authority.running is True
        assert link.authority._delta_history == {}
    finally:
        await link.stop()


@pytest.mark.asyncio
async def test_run_raises_if_already_running(connected_pair):
    """Each service supports only one concurrent connection."""
    async with connected_pair(InMemoryStore(), InMemoryStore()) as (authority, _):
        (send, receive), _ = _channel_pair()
        with pytest.raises(RuntimeError, match="already-running"):
            await authority.run(send, receive)


@pytest.mark.asyncio
async def test_handshake_rejects_schema_version_mismatch():
    receiver = WebSocketSyncService(InMemoryStore(), role="receiver")
    messages = [{"type": "full_state", "seq": 0, "schema_version": 2, "entities": []}]

    async def send(_msg):
        pass

    async def receive():
        return messages.pop(0)

    with pytest.raises(SchemaVersionMismatchError) as exc_info:
        await asyncio.wait_for(receiver.run(send, receive), timeout=1)
    assert exc_info.value.local_version == 1
    assert exc_info.value.remote_version == 2

    # Missing schema_version is also rejected
    messages = [{"type": "full_state", "seq": 0, "entities": []}]
    with pytest.raises(SchemaVersionMismatchError) as exc_info:
        await asyncio.wait_for(receiver.run(send, receive), timeout=1)
    assert exc_info.value.local_version == 1
    assert exc_info.value.remote_version == -1


@pytest.mark.asyncio
async def test_receiver_listener_base_seq_and_pre_hydration_gate():
    """Synchronous listener writes see updated base_seq; pre-hydration receiver writes are not pushed."""
    # 1. Pre-hydration receiver write must NOT be pushed after full_state wipes it.
    recv_store = InMemoryStore()
    sent_by_recv: list[dict] = []
    deliver_full_state = asyncio.Event()
    ready = asyncio.Event()
    recv_q: asyncio.Queue[dict] = asyncio.Queue()

    async def recv_send(msg):
        sent_by_recv.append(msg)

    async def recv_receive():
        await deliver_full_state.wait()
        return await recv_q.get()

    receiver = WebSocketSyncService(recv_store, role="receiver", on_ready=ready.set)
    t_recv = asyncio.create_task(receiver.run(recv_send, recv_receive))
    await _settle(5)
    # Write before full_state arrives — must not enqueue onto outbound.
    recv_store.insert_one(SyncTestEntity(id="pre", name="wiped", value=0))
    from sivkit.libs.model import dump_to_dict

    recv_q.put_nowait(
        {
            "type": "full_state",
            "seq": 0,
            "schema_version": 1,
            "entities": [
                dump_to_dict(SyncTestEntity(id="e1", name="v0", value=0)),
            ],
        }
    )
    deliver_full_state.set()
    await asyncio.wait_for(ready.wait(), timeout=2)
    await _settle(5)
    assert recv_store.find_one(id="pre") is None
    assert sent_by_recv == []
    t_recv.cancel()
    await asyncio.gather(t_recv, return_exceptions=True)

    # 2. Listener reacting synchronously to a remote delta pushes with the NEW base_seq.
    auth_store = InMemoryStore()
    auth_store.insert_one(SyncTestEntity(id="e1", name="v0", value=0))
    recv_store2 = InMemoryStore()
    link = _ControllableLink(auth_store, recv_store2)
    await link.start()
    try:

        def on_remote(delta, origin):
            if origin is not link.receiver.origin:
                return
            ent = recv_store2.find_one(id="e1")
            if ent is not None and ent.name == "server-v1":
                recv_store2.update_one(SyncTestEntity(id="e1", name="derived", value=0))

        recv_store2.add_on_changes_callback(on_remote)
        auth_store.update_one(SyncTestEntity(id="e1", name="server-v1", value=0))
        await _settle()
        link.a_to_r.deliver_all()
        await _settle()
        # Listener's derived push must carry base_seq=1, so authority accepts it.
        delta_msgs = [m for m in link.r_to_a.pending if m["type"] == "delta"]
        assert len(delta_msgs) == 1
        assert delta_msgs[0]["base_seq"] == 1
        await link.flush_all()
        assert auth_store.find_one(id="e1").name == "derived"
        assert recv_store2.find_one(id="e1").name == "derived"
    finally:
        await link.stop()

    # 3. Authority rejects mid-session full_state with ProtocolError.
    auth_only = WebSocketSyncService(InMemoryStore(), role="authority")
    inbound = [{"type": "full_state", "seq": 1, "schema_version": 1, "entities": []}]

    async def noop_send(_msg):
        pass

    async def one_full_state():
        return inbound.pop(0)

    with pytest.raises(ProtocolError, match="Authority does not accept full_state"):
        await asyncio.wait_for(auth_only.run(noop_send, one_full_state), timeout=1)
