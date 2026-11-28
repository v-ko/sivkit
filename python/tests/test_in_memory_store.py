"""Tests for InMemoryStore copy-on-insert/update semantics."""

import pytest

from sivkit import Entity, entity_type
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta
from sivkit.storage.in_memory_store import InMemoryStore
from sivkit.storage.origin import Origin


@entity_type
class _StoreTestEntity(Entity):
    name: str = ""


class _Boom(Exception):
    pass


def _boom(delta, origin) -> None:
    raise _Boom()


def test_store_copies_on_insert_and_update():
    store = InMemoryStore()
    entity = _StoreTestEntity(id="e1", name="original")
    store.insert_one(entity)

    # Insert made a copy — mutating original doesn't affect store
    entity.name = "mutated"
    stored = store.find_one(id="e1")
    assert stored is not None
    assert stored.name == "original"
    assert stored is not entity

    # update_one detects the diff and fires on_changes
    received = []
    store.add_on_changes_callback(lambda d, o: received.append(d))
    change = store.update_one(entity)
    assert not change.is_empty()
    stored = store.find_one(id="e1")
    assert stored is not None
    assert stored.name == "mutated"
    assert len(received) == 1

    entity.name = "changed after update"
    stored = store.find_one(id="e1")
    assert stored is not None
    assert stored.name == "mutated"

    # find returns a copy — mutating it doesn't affect store
    found = store.find_one(id="e1")
    assert found is not None
    found.name = "sneaky"
    stored = store.find_one(id="e1")
    assert stored is not None
    assert stored.name == "mutated"
    assert len(received) == 1


def test_mutations_roll_back_when_listener_raises():
    """A raising listener undoes that call's change — for all three ops."""
    store = InMemoryStore()
    store.insert_one(_StoreTestEntity(id="keep", name="original"))
    store.add_on_changes_callback(_boom)

    # insert: reverse is a delete
    with pytest.raises(_Boom):
        store.insert_one(_StoreTestEntity(id="new", name="x"))
    assert store.find_one(id="new") is None

    # update: reverse restores the prior value
    with pytest.raises(_Boom):
        store.update_one(_StoreTestEntity(id="keep", name="changed"))
    kept = store.find_one(id="keep")
    assert kept is not None
    assert kept.name == "original"

    # remove: reverse recreates the entity
    with pytest.raises(_Boom):
        store.remove_one(kept)
    kept = store.find_one(id="keep")
    assert kept is not None
    assert kept.name == "original"


def test_apply_delta_is_atomic_when_a_change_fails():
    store = InMemoryStore()
    kept = _StoreTestEntity(id="keep", name="original")
    store.insert_one(kept)
    received = []
    store.add_on_changes_callback(lambda d, o: received.append(d))

    # The last change deletes a missing entity, after a create and an update
    renamed = _StoreTestEntity(id="keep", name="changed")
    delta = Delta.from_changes(
        [
            Change.create(_StoreTestEntity(id="new")),
            Change.update(kept, renamed),
            Change.delete(_StoreTestEntity(id="missing")),
        ]
    )
    with pytest.raises(ValueError):
        store.apply_delta(delta)

    # The earlier changes are undone and no listener saw them
    assert store.find_one(id="new") is None
    kept = store.find_one(id="keep")
    assert kept is not None
    assert kept.name == "original"
    assert received == []

    # Rollback preserves the exact Origin token identity for previously notified listeners
    peer_origin = Origin("peer")
    same_name_other = Origin("peer")
    assert peer_origin is not same_name_other
    assert peer_origin != same_name_other
    seen_origins: list[Origin | None] = []
    observer = lambda _d, o: seen_origins.append(o)
    store.add_on_changes_callback(observer)
    store.add_on_changes_callback(_boom)
    try:
        with pytest.raises(_Boom):
            store.apply_delta(
                Delta.from_changes([Change.create(_StoreTestEntity(id="rb"))]),
                origin=peer_origin,
            )
    finally:
        store.remove_on_changes_callback(_boom)
        store.remove_on_changes_callback(observer)
    assert len(seen_origins) == 2
    assert seen_origins[0] is peer_origin
    assert seen_origins[1] is peer_origin
    assert store.find_one(id="rb") is None
