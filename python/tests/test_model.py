"""Tests for entity change generation."""

import pytest

from sivkit import Entity, entity_type
from sivkit.libs.model import (
    UnknownFieldBuffer,
    dump_to_dict,
    load_from_dict,
    transformed_entity,
)


@entity_type
class _DiffTestEntity(Entity):
    name: str | None = ""


@pytest.mark.parametrize("value", ["value", None])
def test_entity_diff_and_application_preserve_values(value):
    before = _DiffTestEntity(id="e", name="before")
    after = _DiffTestEntity(id="e", name=value)
    change = before.change_from(after)
    assert change.reverse_component == {"name": "before"}
    assert change.forward_component == {"name": value}
    assert after.change_from(before).asdict() == change.reversed().asdict()
    assert transformed_entity(before, change).asdict() == after.asdict()
    assert transformed_entity(after, change.reversed()).asdict() == before.asdict()
    assert before.name == "before" and after.name == value


def test_load_from_dict_is_strict_and_non_mutating():
    raw = dump_to_dict(_DiffTestEntity(id="e1", name=None))
    snapshot = dict(raw)
    loaded = load_from_dict(raw)
    assert loaded.id == "e1" and loaded.name is None
    assert raw == snapshot  # Must not pop type_name

    # Missing top-level field
    missing_name = {k: v for k, v in raw.items() if k != "name"}
    with pytest.raises(ValueError, match="missing=\\['name'\\]"):
        load_from_dict(missing_name)

    # Unknown top-level field
    with pytest.raises(ValueError, match="unknown=\\['extra'\\]"):
        load_from_dict({**raw, "extra": 123})

    # Missing type_name
    without_type = {k: v for k, v in raw.items() if k != "type_name"}
    with pytest.raises(ValueError, match="type_name"):
        load_from_dict(without_type)


def test_unknown_field_buffer_round_trips_drops_and_stays_strict_on_missing():
    buf = UnknownFieldBuffer()
    raw = {
        **dump_to_dict(_DiffTestEntity(id="e1", name="orig")),
        "plugin_tag": "v2",
        "nested": {"k": 1},
    }

    entity = buf.load(raw)
    assert entity.id == "e1" and entity.name == "orig"
    assert dump_to_dict(entity) == {
        "id": "e1",
        "parent_id": "",
        "name": "orig",
        "type_name": "_DiffTestEntity",
    }

    # Edit known field and dump through buffer: unknown keys survive, known keys win.
    entity.name = "edited"
    dumped = buf.dump(entity)
    assert dumped["name"] == "edited"
    assert dumped["plugin_tag"] == "v2"
    assert dumped["nested"] == {"k": 1}

    # Missing required field still raises and does not pollute buffer.
    with pytest.raises(ValueError, match="missing=\\['name'\\]"):
        buf.load({"id": "bad", "parent_id": "", "type_name": "_DiffTestEntity", "x": 1})
    assert buf.get("bad") == {}

    # Reloading without unknown keys clears the stale buffer entry; drop removes it too.
    buf.load(dump_to_dict(entity))
    assert buf.get("e1") == {}
    buf.load(raw)
    buf.drop("e1")
    assert buf.get("e1") == {}
