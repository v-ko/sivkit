from __future__ import annotations

import json
import logging
from typing import Type, TypeVar, dataclass_transform

import attrs

import sivkit
from sivkit.util import get_new_id

log = logging.getLogger(__name__)

_EntityT = TypeVar("_EntityT", bound="Entity")
entity_library = {}

DEFAULT_SCHEMA_VERSION = 1
_schema_version: int = DEFAULT_SCHEMA_VERSION


def get_schema_version() -> int:
    return _schema_version


def set_schema_version(version: int) -> None:
    global _schema_version
    if version < 1:
        raise ValueError(f"schema_version must be >= 1, got {version}")
    _schema_version = version


_last_entity_id = 0


def get_entity_id():
    global _last_entity_id
    if sivkit.reproducible_ids():
        _last_entity_id += 1
        return str(_last_entity_id).zfill(8)
    else:
        return get_new_id()


def reset_entity_id_counter():
    global _last_entity_id
    _last_entity_id = 0
    # For debugging purposes


T = TypeVar("T")


@dataclass_transform()
def entity_type(entity_class: Type[T], repr: bool = False) -> Type[T]:
    """A class decorator to register entities in the entity library for the
    purposes of serialization and deserialization. It applies attrs.define.
    """
    if hasattr(entity_class, "type_name"):
        raise Exception(
            "The type_name identifier is used in the serialization and is prohibited."
        )

    entity_class = attrs.define(
        entity_class,
        slots=True,
        repr=repr,
        hash=False,
        eq=False,
    )

    # Register the entity class
    entity_class_name = entity_class.__name__
    if entity_class_name in entity_library:
        raise Exception(
            "This entity class name is already registered: %s" % entity_class_name
        )

    entity_library[entity_class_name] = entity_class
    return entity_class


def get_entity_class_by_name(entity_class_name: str):
    if entity_class_name not in entity_library:
        raise Exception(
            f"Entity class {entity_class_name} not found in "
            "entity library. Have you added the @entity_type "
            "decorator?"
        )
    return entity_library[entity_class_name]


def dump_to_dict(entity: Entity) -> dict:
    # Get entity class to ensure it's registered
    type_name = type(entity).__name__
    entity_class = get_entity_class_by_name(type_name)

    if not entity_class:
        raise Exception(
            f"Entity class {type_name} not found in entity "
            "library. Have you added the @entity_type decorator?"
        )

    entity_dict = entity.asdict()

    if "type_name" in entity_dict:
        raise Exception(
            "The type_name identifier is used in the serialization and is prohibited."
        )

    entity_dict["type_name"] = type_name
    return entity_dict


def dump_as_json(entity: Entity, ensure_ascii=False, **dump_kwargs):
    entity_dict = dump_to_dict(entity)
    json_str = json.dumps(entity_dict, ensure_ascii=False, **dump_kwargs)
    return json_str


def load_from_dict(entity_dict: dict):
    if "type_name" not in entity_dict:
        raise ValueError("Entity dict is missing required field 'type_name'")
    type_name = entity_dict["type_name"]
    cls = get_entity_class_by_name(type_name)

    expected_fields = {a.name for a in attrs.fields(cls) if a.repr}
    provided_fields = set(entity_dict.keys()) - {"type_name"}
    missing = sorted(expected_fields - provided_fields)
    unknown = sorted(provided_fields - expected_fields)
    if missing or unknown:
        parts = []
        if missing:
            parts.append(f"missing={missing}")
        if unknown:
            parts.append(f"unknown={unknown}")
        raise ValueError(
            f"Entity dict for {type_name!r} does not match model fields "
            f"({', '.join(parts)})"
        )

    init_kwargs = {k: entity_dict[k] for k in expected_fields}
    return cls(**init_kwargs)


@entity_type
class Entity:
    """The base class for entities. Provides several convenience methods for
    conversions to and from dict, copying and attribute updates (via replace()).

    All entity subclasses should be decorated with @entity_type:

        @entity_type
        class EntitySubclass(Entity):
            ...

    Ids are used for hashing and equality checks, so they are frozen after
    creation. To change an id, produce a new entity via with_id().
    """

    id: str = attrs.field(factory=get_entity_id, on_setattr=attrs.setters.frozen)
    parent_id: str = ""

    def __hash__(self):
        return hash(self.id)

    def __eq__(self, other) -> bool:
        if not other:
            return False
        return self.id == other.id

    def __repr__(self) -> str:
        return f"<{type(self).__name__} id={self.id}>"

    def __copy__(self):
        return self.copy()

    def copy(self: _EntityT) -> _EntityT:
        self_copy = type(self)(**self.asdict())
        return self_copy  # type: ignore[return-value]

    def asdict(self) -> dict:
        """Return the entity fields as a dict (non-recursive, shallow copy
        of mutable values)."""
        self_dict = {
            a.name: getattr(self, a.name) for a in attrs.fields(type(self)) if a.repr
        }

        for key, val in self_dict.items():
            if isinstance(val, (list, dict, set)):
                val = val.copy()
                self_dict[key] = val

        return self_dict

    def replace(self, **changes):
        """Update entity fields using keyword arguments."""
        for key, val in changes.items():
            setattr(self, key, val)

    def change_from(self, other: "Entity"):
        """Compute a Change between self (old) and other (new).

        Granularity: level-1 entity properties. If a level-1 key's value
        has changed, the whole value is included in the delta. Added fields
        appear only in forward; removed fields appear only in reverse.
        """
        from sivkit.storage.change import Change

        if self.id != other.id:
            raise ValueError("Cannot create change from entities with different IDs")

        old_state = dump_to_dict(self)
        new_state = dump_to_dict(other)

        reverse_delta = {}
        forward_delta = {}

        all_keys = set(old_state.keys()) | set(new_state.keys())
        for key in all_keys:
            if (
                key in old_state
                and key in new_state
                and old_state[key] == new_state[key]
            ):
                continue
            if key in old_state:
                reverse_delta[key] = old_state[key]
            if key in new_state:
                forward_delta[key] = new_state[key]

        return Change(self.id, reverse_delta, forward_delta)


def transformed_entity(entity: Entity, change) -> Entity:
    """Return a new entity with an UPDATE applied, leaving the source unchanged.

    Reverse-only fields are removed and forward fields assigned. The resulting
    entity is validated strictly through ``load_from_dict``.
    """
    from sivkit.storage.change import ChangeTypes

    if entity.id != change.entity_id:
        raise ValueError("Cannot apply change from a different entity")
    if change.type() != ChangeTypes.UPDATE:
        raise ValueError("Can only apply UPDATE changes via transformed_entity")

    new_dict = dump_to_dict(entity)
    for key in change.reverse_component.keys() - change.forward_component.keys():
        new_dict.pop(key, None)
    new_dict.update(change.forward_component)
    return load_from_dict(new_dict)
