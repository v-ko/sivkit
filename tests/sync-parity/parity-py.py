"""Sync & OT parity runner — Python side.

Verifies `transform_client_delta` and end-to-end `WebSocketSyncService` Jupiter OT
convergence + root hashes against `fixtures/sync-cases.json`.
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any

from sivkit.libs.canonical_json import canonical_json
from sivkit.libs.model import Entity, dump_to_dict, entity_type, load_from_dict
from sivkit.storage import websocket_sync_service as ws_sync
from sivkit.storage.delta import Delta
from sivkit.storage.hash_tree import build_hash_tree
from sivkit.storage.in_memory_store import InMemoryStore


@entity_type
class TestPage(Entity):
    name: str = ""
    extra: str = ""
    note: str | None = None


def sorted_entities(store: InMemoryStore) -> list[dict[str, Any]]:
    return sorted([dump_to_dict(e) for e in store.find()], key=lambda d: d["id"])


async def run_session_case(case: dict[str, Any]) -> str:
    auth_store = InMemoryStore()
    for ent in case["initial_entities"]:
        auth_store.insert_one(load_from_dict(dict(ent)))
    rx_store = InMemoryStore()

    auth = ws_sync.WebSocketSyncService(
        auth_store, role="authority", mode=ws_sync.SyncMode.OT
    )
    rx = ws_sync.WebSocketSyncService(
        rx_store, role="receiver", mode=ws_sync.SyncMode.OT
    )

    # Controlled wire pipes between authority and receiver.
    to_rx_wire: list[dict[str, Any]] = []
    to_auth_wire: list[dict[str, Any]] = []
    rx_inbox: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
    auth_inbox: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

    handshake_done = asyncio.Event()

    async def auth_send(msg: dict[str, Any]) -> None:
        if msg.get("type") == "full_state":
            await rx_inbox.put(msg)
        else:
            to_rx_wire.append(msg)

    async def rx_send(msg: dict[str, Any]) -> None:
        to_auth_wire.append(msg)

    rx._on_ready = handshake_done.set

    auth_task = asyncio.create_task(auth.run(auth_send, auth_inbox.get))
    rx_task = asyncio.create_task(rx.run(rx_send, rx_inbox.get))

    try:
        await asyncio.wait_for(handshake_done.wait(), timeout=5.0)
        # Let authority finish initial send setup.
        await asyncio.sleep(0)

        for step in case["steps"]:
            op = step["op"]
            if op == "authority_edit":
                auth_store.apply_delta(Delta.from_data(step["delta"]))
                await asyncio.sleep(0)
            elif op == "receiver_edit":
                rx_store.apply_delta(Delta.from_data(step["delta"]))
                await asyncio.sleep(0)
            elif op == "deliver_to_receiver":
                for _ in range(step["count"]):
                    if not to_rx_wire:
                        break
                    await rx_inbox.put(to_rx_wire.pop(0))
                    await asyncio.sleep(0)
            elif op == "deliver_to_authority":
                for _ in range(step["count"]):
                    if not to_auth_wire:
                        break
                    await auth_inbox.put(to_auth_wire.pop(0))
                    await asyncio.sleep(0)
            else:
                raise ValueError(f"Unknown step op: {op}")

        # Drain any remaining ACKs.
        for _ in range(10):
            progressed = False
            while to_rx_wire:
                await rx_inbox.put(to_rx_wire.pop(0))
                progressed = True
            while to_auth_wire:
                await auth_inbox.put(to_auth_wire.pop(0))
                progressed = True
            await asyncio.sleep(0)
            if not progressed:
                break

        expected = sorted(case["expected_entities"], key=lambda d: d["id"])
        auth_actual = sorted_entities(auth_store)
        rx_actual = sorted_entities(rx_store)
        assert (
            auth_actual == expected
        ), f"authority mismatch: {auth_actual} != {expected}"
        assert rx_actual == expected, f"receiver mismatch: {rx_actual} != {expected}"

        auth_hash = build_hash_tree(auth_store).root_hash()
        rx_hash = build_hash_tree(rx_store).root_hash()
        assert auth_hash == rx_hash, f"hash divergence: auth={auth_hash} rx={rx_hash}"
        assert not to_rx_wire and not to_auth_wire, "undelivered frames remain"
        assert not rx._in_flight, f"unacked receiver in-flight deltas: {rx._in_flight}"
        assert (
            auth._receiver_acked_seq == auth._tx_seq
        ), f"authority ack mismatch: {auth._receiver_acked_seq} != {auth._tx_seq}"
        assert (
            rx._authority_seq == auth._tx_seq
        ), f"receiver authority_seq mismatch: {rx._authority_seq} != {auth._tx_seq}"
        return (
            f"{auth_hash}:authTx={auth._tx_seq}"
            f":acked={auth._receiver_acked_seq}:rxAuthSeq={rx._authority_seq}"
        )
    finally:
        auth_task.cancel()
        rx_task.cancel()
        for t in (auth_task, rx_task):
            try:
                await t
            except asyncio.CancelledError:
                pass


async def main_async(fixture_path: Path) -> None:
    data = json.loads(fixture_path.read_text(encoding="utf-8"))

    for case in data["transform_cases"]:
        name = case["name"]
        transformed = Delta.from_data(case["client_delta"])
        for srv in case["server_deltas"]:
            transformed = ws_sync.transform_client_delta(
                transformed, Delta.from_data(srv)
            )
        actual = canonical_json(transformed.asdict())
        expected = canonical_json(case["expected"])
        assert (
            actual == expected
        ), f"transform {name}: expected {expected}, got {actual}"
        print(f"Transform: {name}:{actual}")

    for case in data["session_cases"]:
        name = case["name"]
        root_hash = await run_session_case(case)
        print(f"Session: {name}:{root_hash}")

    print("PASS: sync-parity-py")


def main() -> None:
    here = Path(__file__).parent
    fixture = (
        Path(sys.argv[1])
        if len(sys.argv) > 1
        else here / "fixtures" / "sync-cases.json"
    )
    asyncio.run(main_async(fixture))


if __name__ == "__main__":
    main()
