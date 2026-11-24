"""Tests for entity change generation."""

import pytest

from sivkit import Entity, entity_type
from sivkit.libs.model import dump_to_dict, load_from_dict, transformed_entity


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
