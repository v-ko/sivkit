# Entity data model, schema versioning, and unknown-field buffering

**Status:** accepted (2026-11-24), sivkit 0.14.

SivKit replicates entities between Python and TypeScript and compares RFC 8785 (JCS) content hashes across peers. Previously, Python `load_from_dict` silently filled missing top-level keys with `attrs` defaults, dropped unknown keys, and mutated the caller's dict, while TypeScript allowed optional (`?:`) top-level fields and preserved key absence. The two languages could load the same entity, store different dicts, and compute different hashes. Storage adapters and sync protocols also carried no `schema_version`.

## Reasoning and trade-offs

- **Schema-on-write over schema-on-read (Avro/Protobuf upcasting):** Stored data is the hash input. Filling defaults on read makes hashes depend on the reader's language and model version rather than the data. Stored data and history must instead match the schema directly and migrate deterministically.
- **Hand-written models + static-analysis parity over codegen:** Codegen from a single IDL adds build friction to every model edit. Keeping hand-written models in both languages under a restricted JSON-compatible type grammar, verified by a static-analysis parity tool, preserves ergonomics while catching drift.
- **Registry-owned version over per-instance constructor args:** Schema version is coupled to the running codebase's registered models, not to individual stores or connections. Passing it into every adapter/sync constructor invites drift within the same process.
- **Boundary unknown-field buffer over unknown fields inside `Entity`:** Apps still need to tolerate external schema misalignment — preserving old settings on disk, and letting peers with different app versions or optional extensions share a space. Storing unknown keys inside `Entity` would weaken the strict domain model; instead, unknown fields are preserved in a planned buffer owned by the storage/communication adapter right at the I/O boundary.

## Decisions

### 1. Strict top-level fields (implemented)

- Every top-level entity field is always present in stored JSON (`null` when empty, never omitted). Key absence is allowed only inside nested objects (up to 3 levels). Creation defaults apply only on construction, never on load.
- **Python (`load_from_dict`):** validates exact top-level `attrs` keys (`a.repr`) plus `type_name`, raises `ValueError` on missing or unknown keys, and does not mutate the input dict.
- **TypeScript (`@entityType`):** rejects optional (`?:`) or `undefined`-allowing top-level `EntityData` fields at compile time (`UndefinedTopLevelKeys<T>`). Runtime key validation in `loadFromDict` (loading checked-in schema JSON into the registry) is not yet implemented.

### 2. Two schema versions (implemented)

- **Running codebase version:** `DEFAULT_SCHEMA_VERSION = 1`, `get_schema_version()` / `set_schema_version(v)` in `sivkit/libs/model.py` and `getSchemaVersion()` / `setSchemaVersion(v)` in `sivkit/model/Entity.ts`, next to the entity registry. Adapters and sync services read it directly with no per-instance override.
- **Persisted DB version:** `SqliteVcsAdapter` adds a `meta` table and `IndexedDBVcsAdapter` upgrades to v2 with a `meta` object store (`get_stored_schema_version` / `set_stored_schema_version`). New DBs stamp the active version automatically; existing unversioned DBs default to `1`.

### 3. Mandatory sync handshake and `SchemaMismatchPolicy` (implemented; buffer planned)

- `full_state` messages (`WebSocketSyncService`, `StoreSyncService`) always include `schema_version`, and HTTP sync clients (`RestSyncService`, `RestApiVcsAdapter`) always send `X-Sivkit-Schema-Version`. Missing or mismatched versions are never silently ignored.
- Sync services accept `on_schema_mismatch: SchemaMismatchPolicy = "reject"` (`"reject" | "buffer"`):
  - **`"reject"` (implemented):** raises `SchemaVersionMismatchError(local, remote)`, closes WebSockets with `4426`, and returns HTTP `426 Upgrade Required`.
  - **`"buffer"` (planned; currently raises not-implemented):** an adapter-owned unknown-field buffer at the I/O boundary. Inbound payloads stash unrecognized keys by `entity_id` before passing clean dicts to strict `load_from_dict`; outbound saves/sends re-attach buffered keys for live entities; `store.add_on_changes_callback` drops buffered entries on entity `DELETE`. File-backed configs and live sync need only an in-memory buffer; offline-first VCS peers that restart before syncing back will persist buffered entries alongside `meta` and feed them into `HashTree` serialization so hashes stay aligned.

### 4. Unimplemented follow-ups

- **Declarative migrations and runner (unimplemented):** declarative ops (`add_field`, `remove_field`, `rename_field`, `rename_entity`, plus a pure `custom` escape hatch) run identically in Python and TypeScript via single-pass commit-by-commit transform and replay, alongside evaluating a SivKit-store-backed migration meta-model.
- **Static-analysis parity tool and TS runtime validation (unimplemented):** static analyzer comparing Python `@entity_type` and TS `@entityType` shapes (including nested fields) against checked-in schema JSON, plus loading that JSON for TS runtime `loadFromDict` validation.

## References

- [Entity Data Model spec](../entity-data-model.md)
- [Delta Protocol](../delta-protocol.md)
