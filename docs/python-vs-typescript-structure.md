# SivKit: Python vs TypeScript — structure and interface

Compares `python/sivkit/` with `typescript/src/` at v0.11.0. Consumers checked:
the pamet web-app (TS, about 200 deep imports) and vii-assistant (Python, about 55).

## Summary

- The core APIs mostly match 1:1 once casing is converted: `Store`, `Change`,
  `Delta`, `@action` with root-action hooks, projections, `Repository`, and
  `VcsAdapter` use the same names and behave the same way.
- The real differences are in **four areas**: the directory taxonomy, the public
  entry points, how optional dependencies are packaged and coupled, and a few
  API mismatches (§2b).
- Some differences come from the runtime and should stay: async vs sync
  repositories, how entities are defined, and decorator placement (§2a).

## 1. Source tree

| Concern | TypeScript (`typescript/src/`) | Python (`python/sivkit/`) |
|---|---|---|
| Entity, Change, Delta | `model/{Entity,Change,Delta}.ts` | `libs/model.py`, but `storage/change.py` and `storage/delta.py` |
| Action, Channel, Command, Projection | `registries/*.ts` | `libs/*.py` (`libs/` also holds model, procedure, canonical_json) |
| Geometry / color | `primitives/{Point2D,Rectangle,Size,Color}.ts` | `util/{point2d,rectangle,color}.py` (no `Size`) |
| Canonical JSON | `util/canonicalJson.ts` | `libs/canonical_json.py` |
| Storage | Sub-folders: `domain-store`, `domain-store-adapter`, `file-store`, `repository`, `sync`, `version-control`, `management`, `rest-api` | One flat `storage/` folder with 17 modules |
| File / blob storage | `FileStoreAdapter` interface with InMemory, Cache, and RestApi backends | `BlobStore`: a concrete, content-addressed store backed by a local directory. **Not the same concept.** |
| Async orchestration | — | `libs/procedure.py` |
| Runtime-bound code | `storage/management/` (SharedWorker, Comlink) | `platform/qt_widgets/`, `loop.py`, `extensions_loader.py`, `visual_inspection/` |
| Tests | Co-located `*.test.ts` | `python/tests/` |
| Cross-language tests | `tests/hash-parity/` (at the repo root) | same |

## 2. Interface

### 2a. Differences that come from the language or runtime (keep them)

| Area | TypeScript | Python | Why it differs |
|---|---|---|---|
| Defining an entity | `class X extends Entity<XData>`, with getters over `_data`; `@entityType('X')` | attrs fields; `@entity_type` registers by class name | TS has no dataclass equivalent. An explicit name also survives minification. |
| Decorating an action | `@action` on **methods** only | `@action(...)` on **free functions** | `experimentalDecorators` can't decorate standalone functions. |
| Store queries | `find({ id })` | `find(id=...)` | Object literal vs kwargs. |
| Repository / VCS I/O | `async` (IndexedDB, REST) | sync (SQLite via SQLAlchemy) | Browser storage APIs are async-only. |
| Serializing to plain data | `entity.data()`, `delta.data` | `entity.asdict()`, `delta.asdict()` | Each follows its language's convention. The **wire format** is what has to match (see §3.5). |
| Casing | camelCase / PascalCase | snake_case / PascalCase | — |

### 2b. Mismatches (fix these)

| Item | TypeScript | Python | Suggestion |
|---|---|---|---|
| `command()`'s 2nd parameter | `command(title, enablement)` | `command(title, name)` | Make the parameter mean the same thing in both. |
| Action name | Optional (defaults to the method name); `@action({ name, issuer })` | Required positional; `@action(name, issuer=)` | Pick one policy. Explicit names are safer for recording and replay. |
| Action exception hook | `setActionExceptionHandler()` | missing | Add it to Python. |
| Guards | `assertInAction`, `assertInProjection` | `check_in_action`, `assert_is_in_projection` | `assert_in_action`, `assert_in_projection` |
| Change-type enum | `ChangeType`; `type()` | `ChangeTypes`; `type` plus a duplicate `change_type` | Rename to `ChangeType` and drop the duplicate. |
| Channel registry | `addChannel`, `getChannel`, `removeChannel`, `clearChannels`; `removeSubscription` | registers itself in `Channel.__init__`; misspelled `add_subscribtion`, `remove_subscribtion`, `unsibscribe_all` | Add the module-level functions to Python and fix the typos (keep aliases for now). |
| Repository features | `createBranch`, `pull`, `applyRepoUpdate`, `verifyRepositoryIntegrity`; `reset(filter)` | none of these; `reset(relative_to_head: int)` | This is a feature gap, not a naming issue. Track it explicitly. |
| File / blob storage | `FileStoreAdapter` interface | `BlobStore` concrete class | Either define one shared interface, or keep them clearly separate concepts. |
| Reproducible IDs | `setReproducibleIds` in `model/Entity` | `sivkit.set_reproducible_ids` at the package root | Put it in the same module in both. |

### 2c. Entry points

- **TypeScript:** there is no `index.ts`, so `"main": "dist/index.js"` and
  `"types": "dist/index.d.ts"` point to files that don't exist. The only entry
  that works is the wildcard `"exports": { "./*" }`, so every consumer imports
  deep paths like `sivkit/model/Entity`.
- **Python:** `sivkit/__init__.py` re-exports a few names (`Entity`,
  `entity_type`, `procedure`, `main_loop`, …) and has no `__all__`. Consumers
  still use deep imports (`sivkit.storage.delta`, `sivkit.libs.action`).
- Neither side has an explicit public/internal boundary.

### 2d. Coupling and packaging

- **The TS core depends on MobX.** `registries/Action.ts` and
  `registries/Projection.ts` import `mobx`, so the "core" can't be used without
  it. Python's registries are framework-free: Qt appears only under
  `platform/qt_widgets/`.
- **Python doesn't declare its optional dependencies.** `pyproject.toml`
  requires `attrs`, `sqlalchemy`, `websockets` and `qasync`, and doesn't
  declare the rest:

  | Package | Imported by |
  |---|---|
  | `PySide6`, `Pillow` | `platform/qt_widgets/*` (not declared) |
  | `qasync` | only `platform/qt_widgets/qt_event_loop.py`, yet it's required |
  | `websockets` | only `storage/websockets_client_sync.py`, yet it's required |
  | `starlette` | `storage/starlette_sync.py` (not declared) |
  | `sqlalchemy` | only `storage/sqlite_*.py`, yet it's required |

  As a result, `pip install sivkit` followed by importing any of those modules
  fails.

## 3. Proposal

The principle: **keep the concept tree and the public names the same in both
languages, and let file naming, grouping, and syntax follow each language's
conventions.**

### 3.1 One concept tree, mapped mechanically

Mapping rules:

- A kebab-case TS directory maps to a snake_case Python package. Python package
  names can't contain hyphens.
- A PascalCase TS file maps to a snake_case Python module. A Python module may
  group several small TS files.

```
model/            Entity, Change, Delta              py: move change/delta out of storage/
registries/       Action, Channel, Command, Projection   py: rename libs/ -> registries/
primitives/       Point2D, Rectangle, Size, Color    py: move from util/, add Size
util/             canonical JSON, ids, time
storage/
  domain-store/     Store, InMemoryStore             py: domain_store/
  version-control/  Commit, CommitGraph, HashTree    py: version_control/
  repository/       Repository, VcsAdapter + backends (IndexedDB | SQLite, InMemory, RestApi)
  sync/             StoreSyncService, WebSocket/Rest sync, py: starlette server side
  file-store/       TS FileStoreAdapter            py: blob_store/ (keep distinct until an interface is shared)
platform/         runtime-bound only              py: qt_widgets/, loop   ts: storage/management/ moves here
```

Storage backends (SQLite, IndexedDB, REST) stay **next to the interface they
implement** in both languages. Only code that needs the host runtime (the Qt
event loop, SharedWorker or Comlink proxies) goes under `platform/`.

### 3.2 Layering

```mermaid
flowchart TB
    platform["platform/<br/>py: qt_widgets, loop, procedure glue<br/>ts: SharedWorker / Comlink storage service"]
    storage["storage/<br/>domain-store · version-control · repository · sync · file-store<br/>(+ backend adapters, optional deps)"]
    core["core<br/>model · registries · primitives · util"]
    reactive["ts only: mobx (peer dependency)"]

    platform --> storage --> core
    platform --> core
    core -. "registries/Action, Projection" .-> reactive
```

The dependencies only point downward. The core must not import `storage/`. At
runtime it already doesn't: `Action.ts` imports `Store` and `Delta` only as
types, and Python does the same under `TYPE_CHECKING`.

### 3.3 Entry points

**TypeScript**

- Add `src/index.ts` for the core and `src/storage/index.ts`.
- Export `"."` and `"./storage"`, and fix `main`/`types`.
- Keep the `"./*"` wildcard during migration, then remove it.

**Python**

- Re-export only the **lightweight** core from `sivkit/__init__.py` (and
  `sivkit.model`, `sivkit.registries`), and define `__all__`.
- Don't eagerly re-export the heavy or optional modules (Qt, websockets,
  starlette, SQLite). Either leave them as deep imports or load them lazily with
  PEP 562 `__getattr__`. This follows the README's own advice to defer heavy
  imports.

### 3.4 Packaging

- **Python:** declare extras — `sivkit[qt]` (PySide6, Pillow),
  `sivkit[sqlite]` (SQLAlchemy), `sivkit[sync]` (websockets), and
  `sivkit[server]` (starlette). Keep only `attrs` required.
- **TypeScript:** make `mobx` a `peerDependency`. The app has to share sivkit's
  MobX instance: if two copies get installed, `runInAction` batching and
  observers stop working across them. `idb` and `comlink` are used only by the
  storage and platform layers.

### 3.5 Parity contract

The shared format that matters is serialized data: entity dicts, `ChangeData`,
`DeltaData`, commits, and hashes. `tests/hash-parity/` already checks this
across both languages. Extend it to cover every format that goes over the wire,
instead of trying to force the two APIs to look identical.

### 3.6 Order (non-breaking changes first)

1. Python extras, and demote `sqlalchemy` to an extra. No API change.
2. TS `index.ts` with the `"."` export and fixed `main`/`types`, keeping `"./*"`.
3. Fix the §2b mismatches, keeping aliases for the renamed names.
4. Move directories behind compatibility shims: old Python modules re-export the
   new ones and emit a `DeprecationWarning`, and TS keeps `"./*"` until pamet
   has migrated.
5. Remove the shims and the wildcard export.
