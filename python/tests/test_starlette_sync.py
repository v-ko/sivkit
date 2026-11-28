import time
from contextlib import asynccontextmanager

import pytest
from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Route, WebSocketRoute
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from sivkit import Entity, entity_type
from sivkit.storage.in_memory_store import InMemoryStore
from sivkit.storage.origin import Origin
from sivkit.storage.starlette_sync import (
    SESSION_ACTIVE_CLOSE_CODE,
    StarletteSyncEndpoint,
)
from sivkit.storage.websocket_sync_service import WebSocketSyncService


@entity_type
class StarletteSyncEntity(Entity):
    name: str = ""


def _single_client(sync: WebSocketSyncService) -> TestClient:
    async def ws(websocket):
        await StarletteSyncEndpoint(sync_service=sync).serve(websocket)

    return TestClient(Starlette(routes=[WebSocketRoute("/ws", ws)]))


def _close(session, sync: WebSocketSyncService) -> None:
    # TestClient cancels the handler on exit, racing the disconnect; let the session end first.
    session.close()
    deadline = time.monotonic() + 2
    while sync.running:
        if time.monotonic() >= deadline:
            pytest.fail("WebSocket sync session did not stop after disconnect")
        time.sleep(0.001)


def _wait_until(predicate, timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() >= deadline:
            pytest.fail("Condition not met within timeout")
        time.sleep(0.005)


def test_second_session_is_refused_while_first_is_active():
    sync = WebSocketSyncService(InMemoryStore(), role="authority")
    client = _single_client(sync)
    with client.websocket_connect("/ws") as first:
        assert first.receive_json()["type"] == "full_state"
        with client.websocket_connect("/ws") as second:
            with pytest.raises(WebSocketDisconnect) as exc:
                second.receive_json()
            assert exc.value.code == SESSION_ACTIVE_CLOSE_CODE
        _close(first, sync)


def test_new_session_is_accepted_after_the_previous_one_closes():
    sync = WebSocketSyncService(InMemoryStore(), role="authority")
    client = _single_client(sync)
    with client.websocket_connect("/ws") as first:
        assert first.receive_json()["type"] == "full_state"
        _close(first, sync)
    with client.websocket_connect("/ws") as second:
        assert second.receive_json()["type"] == "full_state"
        _close(second, sync)


def test_store_based_endpoint_serves_multiple_clients_with_fanout_and_origin_tracking():
    state: dict = {}
    seen_origins: list[Origin | None] = []

    @asynccontextmanager
    async def lifespan(_app: Starlette):
        store = InMemoryStore()
        store.insert_one(StarletteSyncEntity(id="e1", name="initial"))
        store.add_on_changes_callback(
            lambda _delta, origin=None: seen_origins.append(origin)
        )
        state["store"] = store
        state["endpoint"] = StarletteSyncEndpoint(store, role="authority")
        yield

    async def ws_route(websocket):
        await state["endpoint"].serve(websocket)

    async def mutate_route(request):
        body = await request.json()
        state["store"].update_one(StarletteSyncEntity(id="e1", name=body["name"]))
        return JSONResponse({"ok": True})

    async def read_route(_request):
        entity = state["store"].find_one(id="e1")
        return JSONResponse({"name": entity.name if entity else None})

    app = Starlette(
        routes=[
            WebSocketRoute("/ws", ws_route),
            Route("/mutate", mutate_route, methods=["POST"]),
            Route("/read", read_route, methods=["GET"]),
        ],
        lifespan=lifespan,
    )

    with TestClient(app) as client:
        endpoint: StarletteSyncEndpoint = state["endpoint"]
        with client.websocket_connect("/ws") as ws_a:
            init_a = ws_a.receive_json()
            assert init_a["type"] == "full_state"
            assert [e["id"] for e in init_a["entities"]] == ["e1"]

            with client.websocket_connect("/ws") as ws_b:
                init_b = ws_b.receive_json()
                assert init_b["type"] == "full_state"
                assert endpoint.active_session_count == 2

                # Client A updates e1 -> authority updates, fans out to B, and owns_origin matches.
                ws_a.send_json(
                    {
                        "type": "delta",
                        "seq": 1,
                        "base_seq": init_a["seq"],
                        "delta": {
                            "e1": ["e1", {"name": "initial"}, {"name": "from-a"}]
                        },
                    }
                )
                ack_a = ws_a.receive_json()
                assert ack_a["type"] == "ack" and ack_a["seq"] == 1
                fanout_b = ws_b.receive_json()
                assert fanout_b["type"] == "delta"
                assert fanout_b["delta"]["e1"][2]["name"] == "from-a"
                ws_b.send_json({"type": "ack", "seq": fanout_b["seq"]})
                assert client.get("/read").json()["name"] == "from-a"

                origin_a = seen_origins[-1]
                assert endpoint.owns_origin(origin_a) is True
                assert endpoint.owns_origin(Origin("websocket")) is False
                assert endpoint.owns_origin(None) is False

                # Client B updates e1 -> fans out to A with a distinct session origin.
                ws_b.send_json(
                    {
                        "type": "delta",
                        "seq": 1,
                        "base_seq": fanout_b["seq"],
                        "delta": {"e1": ["e1", {"name": "from-a"}, {"name": "from-b"}]},
                    }
                )
                ack_b = ws_b.receive_json()
                assert ack_b["type"] == "ack" and ack_b["seq"] == 1
                fanout_a = ws_a.receive_json()
                assert fanout_a["type"] == "delta"
                assert fanout_a["delta"]["e1"][2]["name"] == "from-b"
                ws_a.send_json({"type": "ack", "seq": fanout_a["seq"]})

                origin_b = seen_origins[-1]
                assert origin_b is not origin_a
                assert endpoint.owns_origin(origin_b) is True

                # Authority-local mutation fans out to both clients.
                assert (
                    client.post("/mutate", json={"name": "from-server"}).status_code
                    == 200
                )
                srv_a = ws_a.receive_json()
                srv_b = ws_b.receive_json()
                assert srv_a["delta"]["e1"][2]["name"] == "from-server"
                assert srv_b["delta"]["e1"][2]["name"] == "from-server"
                ws_a.send_json({"type": "ack", "seq": srv_a["seq"]})
                ws_b.send_json({"type": "ack", "seq": srv_b["seq"]})

                # Disconnecting B leaves A healthy and cleans up B's origin.
                ws_b.close()
                _wait_until(lambda: endpoint.active_session_count == 1)
                assert endpoint.owns_origin(origin_b) is False
                assert endpoint.owns_origin(origin_a) is True

            # A still receives updates while B is disconnected.
            assert (
                client.post("/mutate", json={"name": "after-b-left"}).status_code == 200
            )
            after_a = ws_a.receive_json()
            assert after_a["delta"]["e1"][2]["name"] == "after-b-left"

            # A reconnecting client gets fresh full_state with the latest store contents.
            with client.websocket_connect("/ws") as ws_c:
                init_c = ws_c.receive_json()
                assert init_c["type"] == "full_state"
                assert init_c["entities"][0]["name"] == "after-b-left"
                ws_c.close()
                _wait_until(lambda: endpoint.active_session_count == 1)

            ws_a.close()
            _wait_until(lambda: endpoint.active_session_count == 0)
            assert endpoint.owns_origin(origin_a) is False


def test_store_based_receiver_endpoint_rejects_second_authority():
    """Store-based receiver endpoint admits only one authority connection at a time (4409)."""
    app_state: dict = {}

    @asynccontextmanager
    async def lifespan(_app):
        store = InMemoryStore()
        app_state["endpoint"] = StarletteSyncEndpoint(store, role="receiver")
        yield

    async def ws_route(websocket: WebSocket):
        await app_state["endpoint"].serve(websocket)

    app = Starlette(routes=[WebSocketRoute("/ws", ws_route)], lifespan=lifespan)

    with TestClient(app) as client:
        with client.websocket_connect("/ws") as ws_a:
            ws_a.send_json(
                {"type": "full_state", "seq": 0, "schema_version": 1, "entities": []}
            )
            _wait_until(lambda: app_state["endpoint"].active_session_count == 1)
            with client.websocket_connect("/ws") as ws_b:
                with pytest.raises(WebSocketDisconnect) as exc_info:
                    ws_b.receive_json()
                assert exc_info.value.code == SESSION_ACTIVE_CLOSE_CODE
            ws_a.close()
            _wait_until(lambda: app_state["endpoint"].active_session_count == 0)
