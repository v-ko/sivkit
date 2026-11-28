import { getLogger } from "../../logging";
import { Change } from "../../model/Change";
import { Delta } from "../../model/Delta";
import { Entity, EntityData } from "../../model/Entity";
import { action } from "../../registries/Action";
import { AsyncStore } from "../domain-store/AsyncStore";
import { SearchFilter, SerializedStoreData } from "../domain-store/BaseStore";
import { InMemoryStore } from "../domain-store/InMemoryStore";
import { Origin } from "../domain-store/Origin";

const log = getLogger('SyncedStore');

export type SyncErrorCode = 'rejected' | 'file_save_error';

/**
 * The remote explicitly rejected the delta or rolled back after a persistence
 * failure. The remote ground-truth store is guaranteed unchanged.
 */
export class SyncRejectedError extends Error {
    constructor(
        message: string,
        public readonly code: SyncErrorCode = 'rejected',
    ) {
        super(message);
        this.name = 'SyncRejectedError';
    }
}

/**
 * The push outcome is unknown (503, timeout, network drop, or malformed
 * response). The remote may or may not have applied the delta; callers should
 * reconcile from the remote snapshot.
 */
export class SyncUnknownError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'SyncUnknownError';
    }
}

export type RemoteDeltaHandler = (delta: Delta) => Promise<void> | void;

/**
 * Base class for an AsyncStore that wraps a local InMemoryStore and keeps it
 * synchronized with a single remote.
 *
 * Supports two usage modes:
 * - Optimistic (e.g. config store): callers mutate `store` synchronously and
 *   forward local deltas to `pushDelta` via `store.addOnChangesCallback`.
 * - Write-through / optimistic `applyDelta` (e.g. Repository head store):
 *   callers invoke async `applyDelta(delta, origin, skipIrrational)`, which
 *   applies locally first, pushes to the remote (unless `origin === this.origin`),
 *   and rolls back on failure.
 */
export abstract class SyncedStore implements AsyncStore {
    readonly origin: Origin;
    readonly rollbackOrigin: Origin = new Origin('rollback');
    protected _store: InMemoryStore | null = null;
    private _onRemoteDelta: RemoteDeltaHandler | null = null;

    constructor(originName?: string) {
        this.origin = new Origin(originName ?? new.target.name);
    }

    setStore(store: InMemoryStore): void {
        this._store = store;
    }

    /**
     * Optional hook for incoming remote deltas. When set (e.g. by StorageService
     * for a Repository), incoming deltas are routed through the handler instead
     * of mutating `this.store` directly.
     */
    setOnRemoteDelta(handler: RemoteDeltaHandler | null): void {
        this._onRemoteDelta = handler;
    }

    get store(): InMemoryStore {
        if (!this._store) {
            throw new Error('Store not set. Call setStore() before using the synced store.');
        }
        return this._store;
    }

    // -- AsyncStore --------------------------------------------------------

    async find(filter?: SearchFilter): Promise<Entity<EntityData>[]> {
        return Array.from(this.store.find(filter));
    }

    async findOne(filter: SearchFilter): Promise<Entity<EntityData> | undefined> {
        return this.store.findOne(filter);
    }

    async data(): Promise<SerializedStoreData> {
        return this.store.data();
    }

    async applyDelta(
        delta: Delta,
        origin?: Origin,
        skipIrrationalOperations: boolean = false,
    ): Promise<Delta> {
        const applied = this._applyLocalDelta(delta, origin, skipIrrationalOperations);
        if (applied.isEmpty() || origin === this.origin) {
            return applied;
        }
        try {
            await this.pushDelta(applied);
            return applied;
        } catch (err) {
            this._applyLocalDelta(applied.reversed(), this.rollbackOrigin, true);
            throw err;
        }
    }

    protected _applyLocalDelta(
        delta: Delta,
        origin: Origin | undefined,
        skipIrrationalOperations: boolean,
    ): Delta {
        if (this.store.requireAction) {
            return this._applyLocalDeltaInAction(delta, origin, skipIrrationalOperations);
        }
        return this.store.applyDelta(delta, origin, skipIrrationalOperations);
    }

    @action({ name: 'applySyncedDelta', issuer: 'service' })
    private _applyLocalDeltaInAction(
        delta: Delta,
        origin: Origin | undefined,
        skipIrrationalOperations: boolean,
    ): Delta {
        return this.store.applyDelta(delta, origin, skipIrrationalOperations);
    }

    // -- Receive-side apply seam -------------------------------------------

    protected applyRemoteDelta(
        delta: Delta,
        skipIrrationalOperations: boolean = false,
    ): Promise<void> | void {
        if (this._onRemoteDelta) {
            const result = this._onRemoteDelta(delta);
            if (result && typeof (result as Promise<void>).then === 'function') {
                return (result as Promise<void>).catch(err => {
                    log.error('onRemoteDelta handler failed', err);
                    throw err;
                });
            }
            return;
        }
        if (this.store.requireAction) {
            this._applyRemoteDeltaInAction(delta, skipIrrationalOperations);
        } else {
            this.store.applyDelta(delta, this.origin, skipIrrationalOperations);
        }
    }

    /**
     * Apply a full snapshot from the remote (e.g. `stale` or reconnect `full_state`).
     * When `_onRemoteDelta` is set or `emitChanges` is true, diffs against
     * `this.store` and routes the diff through `applyRemoteDelta` so listeners
     * and projections observe the update. Otherwise performs a silent `loadData`.
     */
    protected applyRemoteSnapshot(
        entities: Entity<EntityData>[],
        emitChanges: boolean = false,
    ): Promise<void> | void {
        if (this._onRemoteDelta || emitChanges) {
            const remoteById = new Map(entities.map(e => [e.id, e]));
            const changes: Change[] = [];
            for (const remote of entities) {
                const local = this.store.findOne({ id: remote.id });
                if (!local) {
                    changes.push(Change.create(remote));
                } else {
                    const update = Change.update(local, remote);
                    if (!update.isEmpty()) changes.push(update);
                }
            }
            for (const local of this.store.find({})) {
                if (!remoteById.has(local.id)) {
                    changes.push(Change.delete(local));
                }
            }
            const diff = Delta.fromChanges(changes);
            if (!diff.isEmpty()) {
                return this.applyRemoteDelta(diff, true);
            }
            return;
        }
        this.store.clear();
        this.store.loadData(entities, this.origin);
    }

    @action({ name: 'applyRemoteDelta', issuer: 'service' })
    private _applyRemoteDeltaInAction(delta: Delta, skipIrrationalOperations: boolean): void {
        this.store.applyDelta(delta, this.origin, skipIrrationalOperations);
    }

    // -- Sync lifecycle (subclasses) ---------------------------------------

    abstract initialize(): Promise<void>;
    abstract pushDelta(delta: Delta): Promise<void>;
    abstract dispose(): void;
}
