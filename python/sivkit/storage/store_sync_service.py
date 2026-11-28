"""Server-side service for the store-sync protocol.

Listens to store changes (via an on-changes callback) and tracks them with a
monotonic seq counter and a delta ring buffer, broadcasting to SSE
subscribers.

The consumer wires this with
``store.add_on_changes_callback(service.on_store_changes)``.

This is the server-side counterpart to the TypeScript
``RestStoreSyncService`` in ``sivkit/typescript/src/storage/sync/``.
"""

from __future__ import annotations

import asyncio
import logging
from collections import deque
from collections.abc import AsyncGenerator

from sivkit.libs.model import dump_to_dict, get_schema_version
from sivkit.storage.delta import Delta, DeltaData
from sivkit.storage.in_memory_store import InMemoryStore
from sivkit.storage.origin import Origin
from sivkit.storage.vcs_adapter import (
    SchemaMismatchPolicy,
    SchemaVersionMismatchError,
)

SCHEMA_VERSION_HEADER = "X-Sivkit-Schema-Version"

log = logging.getLogger(__name__)


# Sentinel yielded when the client's ``after`` is too far behind the ring buffer.
STALE = object()


class StoreSyncService:
    """Generic server-side store-sync service.

    Public methods map to REST / SSE endpoints:

    * ``full_state()``       → ``GET  {endpoint}``
    * ``subscribe(after)``   → async generator of ``(seq, delta_data)`` tuples

    Register ``on_store_changes`` as a store on-changes callback so that
    every mutation is automatically broadcast.
    """

    def __init__(
        self,
        store: InMemoryStore,
        buffer_size: int = 200,
        on_schema_mismatch: SchemaMismatchPolicy = "reject",
    ) -> None:
        self.store = store
        self.on_schema_mismatch: SchemaMismatchPolicy = on_schema_mismatch
        self.delta_log: deque[tuple[int, DeltaData]] = deque(maxlen=buffer_size)
        self.seq: int = 0  # Sequential number of the last applied delta
        self._lock = asyncio.Lock()
        self._subscribers: set[asyncio.Queue] = set()

    def check_schema_version(self, header_value: str | None) -> None:
        """Apply on_schema_mismatch policy if a client's schema version is missing or differs."""
        local_version = get_schema_version()
        if header_value is None:
            raise SchemaVersionMismatchError(
                local_version, -1, f"Missing {SCHEMA_VERSION_HEADER} header"
            )
        try:
            remote_version = int(header_value)
        except ValueError as exc:
            raise SchemaVersionMismatchError(
                local_version,
                -1,
                f"Invalid {SCHEMA_VERSION_HEADER} header: {header_value!r}",
            ) from exc
        if remote_version != local_version:
            if self.on_schema_mismatch == "buffer":
                raise NotImplementedError(
                    "Communication-boundary unknown-field buffering is not implemented yet"
                )
            raise SchemaVersionMismatchError(local_version, remote_version)

    def full_state(self) -> dict:
        entities = [dump_to_dict(e) for e in self.store.find()]
        return {
            "seq": self.seq,
            "schema_version": get_schema_version(),
            "entities": entities,
        }

    def on_store_changes(self, delta: Delta, origin: Origin | None = None) -> None:
        """Record a delta and notify all SSE subscribers.

        Designed to be a store on-changes callback (synchronous).
        Subscriber queues are thread-safe for put_nowait from any thread.
        """
        delta_data = delta.asdict()
        self.seq += 1
        self.delta_log.append((self.seq, delta_data))

        for q in self._subscribers:
            q.put_nowait((self.seq, delta_data))

    # ------------------------------------------------------------------
    # subscribe — async generator of (seq, changes) | STALE
    # ------------------------------------------------------------------

    async def subscribe(
        self, after: int
    ) -> AsyncGenerator[tuple[int, DeltaData] | object]:
        """Async generator yielding ``(seq, delta_data)`` tuples.

        Replays missed deltas from the ring buffer, then streams new
        deltas as they arrive.  Yields the ``STALE`` sentinel (once) if
        the client's *after* is too far behind the ring buffer.
        """
        queue: asyncio.Queue = asyncio.Queue()
        self._subscribers.add(queue)
        try:
            # Check for stale
            if self.delta_log:
                oldest_seq = self.delta_log[0][0]
                if after < oldest_seq - 1:
                    yield STALE
                    return

            # Replay missed deltas from the ring buffer
            last_replayed = after
            for seq, delta_data in self.delta_log:
                if seq > after:
                    yield (seq, delta_data)
                    last_replayed = seq

            # Stream new deltas
            while True:
                seq, delta_data = await queue.get()
                if seq <= last_replayed:
                    continue
                yield (seq, delta_data)
                last_replayed = seq
        finally:
            self._subscribers.discard(queue)
