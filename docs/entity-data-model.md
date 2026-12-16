# Entity Data Model

The entity data model defines the shape of stored entities: their top-level fields, allowed types, validation rules, and schema migrations. Sivkit uses a **schema-on-write** policy: stored entity data is always complete, loaders validate without silent repair, and schema changes migrate stored data and history deterministically so peers compute identical RFC 8785 (JCS) hashes across Python and TypeScript. Changes to a store are sent as deltas, see the [delta protocol](delta-protocol.md).

## Core Rules

- **Top-level fields.** Relational style, identical in Python and TypeScript. Every top-level field is always present. A field without a value is `null`. A key can be absent only inside a nested object (up to 3 levels deep).
- **Model type grammar.** Entity data fields use only JSON-compatible types: primitives (`string`, `number`, `boolean`, `null`), lists, string-keyed maps, fixed-key nested objects (`TypedDict` / TS `interface`), and string literals.
- **Canonical serialization.** Both languages serialize entity dicts with RFC 8785 (JCS) before hashing.

### Missing top-level keys

**Problem:** Python fills a missing top-level key with its default on load. TypeScript keeps the key missing. The two languages then store different data for the same entity, and compute different hashes.

**Example:** Pamet `ProjectProperties` has `home_page_id: str | None = None` in Python and `home_page_id?: string` in TypeScript. A TypeScript client removes the home page and stores `{"id": "p1", "parent_id": ""}`. Python loads this and stores `{"id": "p1", "parent_id": "", "home_page_id": null}`. The hashes differ.

**Decision:** schema-on-write. Stored entity data is always complete. Defaults apply only when an entity is created. Load validates the data and never fills it.

**Reason:** the stored data is the hash input, and peers compare hashes. A loader that fills defaults (schema-on-read) makes the loaded entity differ from the stored data. The hash then depends on the model version and language of the reader, and not only on the data. Schema-on-read fits systems that keep old data and read it with newer readers, such as Avro and protobuf. Sivkit migrates the stored data and the history instead.

**Consequences:**

- A field change needs a migration of the stored data and the history.
- Creation defaults are language specific and not part of the sync contract. Python keeps them as attrs field defaults. In TypeScript the developer gives every field on creation, for example in create factories such as `CardNote.createNew`.
- In TypeScript, a top-level field of a data interface is never optional. A field without a value has the type `T | null`, for example `home_page_id: string | null`.

**Enforcement, proposal:** sivkit checks the TypeScript rule at compile time. The signature of `@entityType` rejects a class whose data type has a top-level field that allows `undefined`, either `x?: T` or `x: T | undefined`.

```ts
interface ProjectPropertiesData extends EntityData {
    home_page_id?: string;  // compile error at @entityType('ProjectProperties')
}
```

### Data that does not match the model

**Problem:** Python `load_from_dict` silently repairs data that does not match the model: it fills a missing top-level field with its attrs default, drops unknown fields, and mutates the caller's dict (`pop("type_name")`). TypeScript `loadFromDict` performs no runtime validation because TypeScript interfaces are erased at runtime.

**Decision:** a missing or unknown top-level field is a load error, never repaired silently.

- **Python:** `load_from_dict` validates that the dict keys match the registered `attrs` fields (plus `type_name`), does not mutate the caller's dict, and raises on missing or unknown top-level fields.
- **TypeScript:** `@entityType` enforces the no-optional-fields rule at compile time. Runtime key validation in `loadFromDict` uses the checked-in schema JSON loaded into the entity registry (implemented in Phase 4).
- **Importers and external readers:** any converter that builds entity dicts from an external or legacy format must set every top-level field explicitly, using deterministic values (for example, an archived timestamp rather than the current time).

## Migrations and Sync Versioning

**Problem:** schema-on-write needs a migration for each model change. Sivkit has no schema version, no migration runner, and no version check in its sync protocols.

**Field practice:**

- SQL migration tools and mobile databases (Flyway, Alembic, Rails, Room, Realm) keep one version number per database and run ordered steps on open. A step does not use current model classes.
- Event sourcing, Avro, and protobuf convert old data on read (upcasting). This is schema-on-read, which we rejected. Event sourcing also uses copy-and-transform to rewrite history, which fits the hash contract.
- Local-first sync (Replicache) sends the schema version in the handshake and refuses a peer with a different version.

**Design:**

- **Ownership and versioning.** The app owns its entity models and `schema_version` (integer, starting at `1` for new stores). Sivkit provides the version storage, the migration runner, and the sync version checks. `schema_version` increments by hand on each stored shape change (even without a data step, such as adding a new entity type) and is not coupled to the app version. Any file-wrapper version (such as an app's document container format) belongs to the app, not Sivkit.
- **Sync handshake.** Peers with different `schema_version` values do not sync and raise `SchemaVersionMismatchError(local, remote)`. An older peer keeps working offline; after it updates and migrates its unsynced commits with the same deterministic steps, sync resumes. A cache-only client drops its local state and reloads.
  - **WebSocket (`WebSocketSyncService`):** include `schema_version` in `full_state`. On mismatch, close with custom code `4426` (mirroring HTTP 426 and existing `4409`).
  - **REST / SSE (`StoreSyncService`, `RestSyncService`):** include `schema_version` in `full_state()`. Clients send `X-Sivkit-Schema-Version`; the server rejects mismatches with HTTP `426 Upgrade Required` and `{local_version, remote_version}`.
  - **VCS / Repository sync:** exchange `meta.schema_version` before exchanging commit graphs or deltas.
- **Migration step format (declarative JSON ops + `custom` escape hatch).** Each step from version `N` to `N + 1` is a hand-written JSON file listing ordered operations, executed identically by a small interpreter in both Python and TypeScript:
  - `{"op": "add_field", "entity": "...", "field": "...", "default": ...}` — adds the field on full dicts (snapshots, `CREATE`, `DELETE`) and skips partial `UPDATE` dicts.
  - `{"op": "remove_field", "entity": "...", "field": "..."}` — removes the field from both full and partial dicts.
  - `{"op": "rename_field", "entity": "...", "from": "...", "to": "..."}` — renames the key in both full and partial dicts.
  - `{"op": "rename_entity", "from": "...", "to": "..."}` — updates `type_name` on full dicts.
  - `{"op": "custom", "name": "..."}` — escape hatch for rare value or nested-object transforms, invoking a pure, deterministic function `(type_name, data, is_partial) -> dict` (no model classes, current time, or random IDs). Only `custom` ops ever need twin implementations in standalone TypeScript apps.
- **History migration runner (single-pass transform and replay).** The runner backs up storage, refuses data with a newer version, and runs commit by commit from root to head in one transaction:
  1. Reads each commit's delta and transforms its entries through all steps from stored version to target version (`is_partial=False` for `CREATE`/`DELETE`, `is_partial=True` for `UPDATE`, using the replayed store to know each live entity's `type_name`).
  2. Drops any `UPDATE` change whose `reverse` and `forward` both become empty after `remove_field`. Empty commits stay in place so commit IDs and parent links do not change.
  3. Applies the transformed delta to a current-model `InMemoryStore` and `HashTree` at each commit, catching validation or replay faults at the exact commit where they occur, and recomputing `snapshot_hash` (and stored snapshots, if present) incrementally.
  4. Writes the migrated commits, updated hashes, and new `meta.schema_version`.
- **Tests.** Each step has a functional test: old data in, migrated output loads cleanly with the current model. The declarative op interpreter is tested for Python/TypeScript parity once in Sivkit; any app-defined `custom` op with a TypeScript twin is tested on matching inputs.

### Version Storage and Parity Tooling

- **Version storage.** SQLite (`SqliteVcsAdapter`) adds a `meta(key TEXT PRIMARY KEY, value TEXT)` table; IndexedDB (`IndexedDBVcsAdapter`) adds a `meta` object store. Both store `schema_version`, written automatically on database creation. An existing unversioned database without the key defaults to version `1` (or is normalized once by an app-side bootstrap script before enabling strict load).
- **Static-analysis `spec-gen` and canonical schema snapshots.** Models stay hand-written in Python and TypeScript within the restricted model type grammar. A Sivkit `spec-gen` tool inspects `@entity_type` classes in Python (`attrs.fields` + `typing.get_type_hints`) and `@entityType` data interfaces in TypeScript (`ts-json-schema-generator` or the TypeScript Compiler API), verifies full Py↔TS parity (including nested objects), and writes a checked-in `schemas/v<N>.json` snapshot containing `schema_version` and a **canonical schema hash** (computed from the normalized extracted schema rather than raw source text, so formatting/comments/helper methods never trigger false positives). Following the Android Room / Buf pattern, released `schemas/v<N>.json` files are immutable; `spec-gen --check` runs as a regular test / CI check (with an optional pre-commit hook for faster local feedback, requiring no special setup for new contributors) and fails if Py↔TS drift, if the extracted shape changes without incrementing `schema_version`, or if migrating `v(N-1)` does not match `vN`. Runtime TS validation is opt-in: apps that want it load the generated spec via `registerSchemaSpec(spec)` (asserting `spec.schema_version === getSchemaVersion()`), enabling cheap top-level key + nullability checks in `loadFromDict` and `conform` healing in `HistoryIntegrity`; enabling strict runtime validation without a loaded spec fails loudly at startup.

### Scope and Constraints

- **Derived fields.** An `UPDATE` delta holds only changed fields, so a declarative op cannot compute a new field from other fields of the entity. Sivkit does not support derived fields in migrations; add the field as `null` in the migration and fill it later in a normal commit.
- **Standalone TypeScript apps (browser-only history).** Apps that keep authoritative history only in IndexedDB (with no server copy) run the same declarative JSON ops in TypeScript with no twin migration code; only `custom` ops require a TypeScript twin.

## Implementation Phases

Each phase is scoped to a moderate, reviewable diff. Phases 1–2 unblock strict history replay now; Phases 3–4 are deferred until the next actual schema change.

### Build Now

#### Phase 1 — Strict Top-Level Contract (Python + TS Compile-Time)
- Python `load_from_dict`: validate that input keys match registered `attrs` fields (plus `type_name`), raise on missing or unknown top-level keys, and stop mutating the caller's dict (`pop("type_name")`).
- TypeScript `@entityType`: prototype and add the compile-time check rejecting optional (`?:`) or `undefined`-allowing top-level fields on `EntityData` subtypes, with a readable compiler error.
- Update the stale Python-era comment in `HistoryIntegrity.ts` (`verifyReverseMatchesState`) and clean up redundant `copy()` before `replace` in the Sivkit README example.

#### Phase 2 — Version Storage and Sync Handshake
- Add the `meta` table in `SqliteVcsAdapter` and `meta` object store in `IndexedDBVcsAdapter`, stamping `schema_version` automatically on creation (defaulting to `1` when absent).
- Add `schema_version` checks and `SchemaVersionMismatchError(local, remote)` across `WebSocketSyncService` (`full_state`, close code `4426`), `StoreSyncService` / `RestSyncService` (`full_state()`, `X-Sivkit-Schema-Version`, HTTP `426`), and VCS/Repository sync.

#### Phase 2b — Pamet Adoption and `m3.5c.1` Fixes
- Replace optional top-level fields in Pamet TS entity data interfaces with `T | null`, and clean up `??` getter fallbacks and `as any` casts (including `correctness.ts`).
- Switch `DesktopHistoryRepo.getCommits` (and its desktop route) from `GET` query params to `POST` with a JSON `{branch, ids}` body to avoid `414 URI Too Long` at batch size 200.
- Wire `X-Sivkit-Schema-Version` / HTTP `426` (`SchemaVersionMismatchError`) into `DesktopHistoryRepo` and `FullChangeHistoryService`.
- *(Existing unversioned Pamet DBs: normalize once via a bootstrap/repair pass to fix missing/extra fields, re-hash, and stamp `meta.schema_version = 1`.)*

### Defer Until Next Schema Change

#### Phase 3 — Declarative Migration Runner (Python, then TypeScript)
- Implement the declarative JSON op interpreter (`add_field`, `remove_field`, `rename_field`, `rename_entity`, plus `custom` escape hatch) in Python and TypeScript, with cross-language parity tests.
- Implement the transactional single-pass transform-and-replay history migration runner in Python, followed by TypeScript for standalone IndexedDB apps.

#### Phase 4 — Static-Analysis `spec-gen`, Canonical Schema Snapshots, and Opt-In TS Runtime Validation
- Implement `spec-gen` over the restricted model type grammar (Python `attrs` + `get_type_hints`, TS Compiler API / `ts-json-schema-generator`), checking full Py↔TS parity and emitting checked-in `schemas/v<N>.json` snapshots with `schema_version` and a canonical schema hash (extracted shape, not raw file bytes).
- Add `spec-gen --check` as a regular test/CI check (plus optional pre-commit hook) enforcing Py↔TS parity, immutability of released `schemas/v<N>.json` (catching forgotten `schema_version` bumps), and consistency with `v(N-1) → vN` migrations.
- Add opt-in `registerSchemaSpec(spec)` in the TypeScript entity registry (asserting `spec.schema_version === getSchemaVersion()`) so `loadFromDict` enforces cheap top-level key + nullability checks at runtime when enabled, and explicitly throws at startup if strict runtime validation is requested without a loaded spec.
- **Model-conformance healing in `HistoryIntegrity.ts`:** when a schema spec is loaded (and only then), add a user-approved `conform` healing action (reusing `updatedCommits` + `rehash` in `buildFixUpdate`, shown in the Diagnostics modal) so legacy/corrupted history dicts do not leave the user stuck:
  - Unknown top-level keys → strip them and show the removed keys in the proposal.
  - Missing nullable (`T | null`) top-level keys → fill with `null` and show the added keys.
  - Missing non-nullable required top-level keys → never guess a default; propose removing the broken entity instead, highlighted prominently in red as a destructive change so the user decides how to proceed.

### Discussion Points for Phases 3–4 (and Future ADR)

- **Communication-boundary unknown-field buffer (for extensions and mixed-version peers).** Keep the local entity model and serialization strict (no `_extra` bags inside `Entity`). Instead, place unknown-field preservation at the **communication boundary** as a separate buffering layer: when receiving data outside the local schema, buffer unrecognized fields per entity and restore them on outbound communication for entities that are still alive (dropping buffered entries when an entity is deleted). Sync services support a `SchemaMismatchPolicy` (`"reject"` | `"buffer"`, defaulting to `"reject"`, with `"buffer"` currently raising a not-implemented error) so apps can choose either strict rejection or communication-level buffering once implemented.
- **Meta-model for migrations stored as a Sivkit store.** Revisit representing schemas and declarative migration definitions directly in a Sivkit store (leveraging its declarative object model and deltas), rather than separate ad-hoc JSON files. *Tradeoff to evaluate in Phases 3–4:* keeping the meta-model schema fixed/tiny vs. reusing Sivkit's store, delta, and sync primitives uniformly.
