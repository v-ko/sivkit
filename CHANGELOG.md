# Changelog

## 0.16.0 - 2026-11-28

- Breaking (py/ts): Replaced string store origins with identity-compared runtime `Origin` tokens across stores, actions, and sync services (kept in-process across the Comlink worker boundary).
- (py/ts) Implemented Jupiter-style centralized WebSocket OT with independent sequence spaces, receiver peel-and-replay rebase, Python single FIFO outbound framing/backpressure, and TS exponential-backoff auto-reconnect with wait-on-reconnect queueing; `StarletteSyncEndpoint` now supports multi-client authority sessions (`owns_origin`).
- (py) Added `UnknownFieldBuffer` in `sivkit.libs.model`; (py/ts) skipped empty changes in `Delta`/`BaseStore`/`HashTree` and echoed `requestId` on `repoUpdate`.

## 0.15.0 - 2026-11-25

- Breaking (ts): Added `AsyncStore` / `InMemoryAsyncStore` and replaced `StoreSyncServiceBase`, `RestSyncService`, and `WebSocketSyncService` with `SyncedStore`, `RestSyncedStore`, and `WebSocketSyncedStore` (`SyncRejectedError`, `SyncUnknownError`, `registerStorageComlinkErrorHandler`).
- Breaking (ts): Wired `HashTree`, `Repository`, `ProjectStorageManager`, and `StorageService` to `AsyncStore` / `RestSyncedStore`, retiring `DomainStoreAdapter` and `RestApiDomainStoreAdapter`. Added `StorageAddon.onRemoteDelta` and `{ origin }` on `StorageService.commit`.
- (ts) Added `SyncTransport` (`webSocketTransport`, `dataChannelTransport`) for running sync over WebRTC data channels, plus XEP-0215 ICE discovery in `XmppSignaling`.

## 0.14.0 - 2026-11-24

- Breaking: Strict entity data model and schema versioning (`docs/adr/103`). (py) `load_from_dict` validates exact top-level keys without mutating input or filling defaults; (ts) `@entityType` rejects optional/`undefined` top-level `EntityData` fields at compile time.
- Added `get_schema_version`/`set_schema_version` (`getSchemaVersion`/`setSchemaVersion`), persisted `schema_version` in SQLite/IndexedDB `VcsAdapter`s, and mandatory sync handshakes (`SchemaVersionMismatchError`, WS close `4426`, HTTP `426`).
- (ts) Added `HistoryIntegrity` (`replayHistory`, `healHistory`, `buildFixUpdate`, `historyChain`, `stateDelta`).
- (ts) `StorageService`: added `publishAddonState` / `getAddonStates` (`AddonStateMessage`).

## 0.13.0 - 2026-11-21

- (py) Added `sivkit.storage.fs`: name checks (`names`), file operations (`ops`) and async `apply` (`changes`); see `docs/adr/102`. (ts) Added `checkPortableName`, `checkPortablePath`, `canonicalKey`.
- (py) `BlobStore` refuses empty paths and symlinks below its root. (ts) `toUriFriendlyFileName` appends `_` to Windows reserved names.
- (ts) Added `sivkit/peers`: `DeviceIdentity` (`seal`/`unseal`), `PairingCode` / pairing handshake, `TrustStore`, `XmppSignaling`, and WebRTC `PeerLink`.
- (py/ts) `Store.apply_delta` / `applyDelta` is now atomic: rolls back applied changes if a change or callback throws.

## 0.12.1 - 2026-10-09

- (py/ts) UPDATE deltas remove fields present only in the reverse component; `null` remains an explicit value. Composition preserves this distinction.

## 0.12.0 - 2026-10-04

- Guideline: SQLAlchemy instead of peewee (`docs/adr/101`).
- (py) `SqliteVcsAdapter` uses SQLAlchemy, one engine per adapter; existing databases open unchanged. Added `delete_snapshot` and `create_sqlite_engine`.
- (py) The Qt asyncio loop is now qasync, via the same `install()` / `QtMainLoop`. `QtAsyncEventLoop` removed; `uninstall()` added for tests.
- `registerProjection` accepts `Store` subclasses.
- WebSocket sync: a second client is closed with 4409 (`SESSION_ACTIVE_CLOSE_CODE`); (ts) `WebSocketClosedError` before the handshake; (py) outbound queue per session.
- (ts) Storage addons: `onCommitted(commit)` runs in the commit lock after each local commit, before the squash; `StorageService.sendToAddon(projectId, addonName, message)` reaches `onMessage`. `ProjectStorageManager.addAddon` now takes the addon's name.

## 0.11.0 - 2026-09-25

- Added `registerRootActionChangesHandler` and `registerProjection` (one per store; the projector gets the delta and the store).
- Added `store.requireAction`: mutations outside an action throw.
- Added `ProjectedViewState`; only creatable/writable in a projection.
- Breaking: `onChanges` / `on_changes` → `addOnChangesCallback`.
- Breaking (py): `InMemoryStore` is bound to one thread.
- A throwing store callback rolls back the change.
