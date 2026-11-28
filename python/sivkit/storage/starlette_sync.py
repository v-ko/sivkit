"""Server-side WebSocket sync endpoint for Starlette/FastAPI."""

from __future__ import annotations

import logging
from typing import Any

from sivkit.storage.base_store import Store
from sivkit.storage.origin import Origin
from sivkit.storage.vcs_adapter import SchemaVersionMismatchError
from sivkit.storage.websocket_sync_service import WebSocketSyncService

log = logging.getLogger(__name__)

# WebSocket close code sent when a single-service endpoint already serves a client.
SESSION_ACTIVE_CLOSE_CODE = 4409
# WebSocket close code sent when peer schema versions do not match (mirrors HTTP 426).
SCHEMA_VERSION_MISMATCH_CLOSE_CODE = 4426

try:
    from starlette.websockets import WebSocket, WebSocketDisconnect
except ImportError as _exc:
    raise ImportError(
        "starlette_sync requires starlette. Install it with: pip install starlette"
    ) from _exc


class StarletteSyncEndpoint:
    """Server-side: wraps Starlette/FastAPI WebSockets for store sync.

    Two modes:
    - Multi-client (store-based): ``StarletteSyncEndpoint(store, role="authority")``
      Creates an independent ``WebSocketSyncService`` (with its own ``Origin``)
      for every connected client and fans out mutations across all sessions.
    - Single-client (explicit service): ``StarletteSyncEndpoint(sync_service=existing_wsss)``
      Serves one connection at a time on *existing_wsss*, closing concurrent
      connections with ``SESSION_ACTIVE_CLOSE_CODE`` (4409).
    """

    def __init__(
        self,
        store: Store | None = None,
        role: str = "authority",
        *,
        sync_service: WebSocketSyncService | None = None,
        **kwargs: Any,
    ) -> None:
        if sync_service is not None and store is not None:
            raise ValueError("Provide either store or sync_service, not both")
        if sync_service is not None:
            self._sync: WebSocketSyncService | None = sync_service
            self._store: Store | None = None
            self._role = sync_service.role
            self._kwargs: dict[str, Any] = {}
        elif store is not None:
            self._sync = None
            self._store = store
            self._role = role
            self._kwargs = kwargs
        else:
            raise ValueError("Provide either store or sync_service")

        self._active_origins: set[Origin] = set()

    @property
    def sync_service(self) -> WebSocketSyncService:
        """The single wrapped service (explicit ``sync_service=`` mode only)."""
        if self._sync is None:
            raise RuntimeError(
                "StarletteSyncEndpoint in multi-client store mode creates one "
                "WebSocketSyncService per connection; use owns_origin() instead."
            )
        return self._sync

    @property
    def active_session_count(self) -> int:
        """Number of currently active WebSocket sync sessions on this endpoint."""
        return len(self._active_origins)

    def owns_origin(self, origin: Origin | None) -> bool:
        """Return True if *origin* belongs to a sync session on this endpoint."""
        if origin is None:
            return False
        if origin in self._active_origins:
            return True
        return self._sync is not None and origin is self._sync.origin

    async def serve(
        self, websocket: WebSocket, *, subprotocol: str | None = None
    ) -> None:
        """Accept, adapt, run. Catches WebSocketDisconnect."""
        await websocket.accept(subprotocol=subprotocol)
        if self._sync is not None:
            # Accept before closing so the client receives the close code.
            if self._sync.running:
                await websocket.close(
                    code=SESSION_ACTIVE_CLOSE_CODE,
                    reason="Another session is active",
                )
                return
            sync = self._sync
        else:
            assert self._store is not None
            # Store-based receiver mode allows only one authority at a time so
            # a second authority's full_state cannot silently wipe the store.
            if self._role == "receiver" and self._active_origins:
                await websocket.close(
                    code=SESSION_ACTIVE_CLOSE_CODE,
                    reason="Another receiver session is active",
                )
                return
            sync = WebSocketSyncService(self._store, role=self._role, **self._kwargs)

        async def send(msg: dict) -> None:
            await websocket.send_json(msg)

        async def receive() -> dict:
            return await websocket.receive_json()

        self._active_origins.add(sync.origin)
        try:
            await sync.run(send, receive)
        except* SchemaVersionMismatchError as eg:
            await websocket.close(
                code=SCHEMA_VERSION_MISMATCH_CLOSE_CODE,
                reason=str(eg.exceptions[0]),
            )
        except* WebSocketDisconnect:
            pass
        finally:
            self._active_origins.discard(sync.origin)
