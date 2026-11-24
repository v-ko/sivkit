import { getLogger } from "../../logging";
import { Change } from "../../model/Change";
import { Delta } from "../../model/Delta";
import { Entity, EntityData } from "../../model/Entity";
import { action } from "../../registries/Action";
import { AsyncStore } from "../domain-store/AsyncStore";
import { SearchFilter, SerializedStoreData } from "../domain-store/BaseStore";
import { InMemoryStore } from "../domain-store/InMemoryStore";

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
 * - Write-through (e.g. Repository head store): callers invoke async
 *   `applyDelta(delta, origin, skipIrrational)`, which filters conflicts on
 *   `store`, pushes to the remote first (unless `origin === 'remote'`), and
 *   only mutates `store` once accepted.
 */
export abstract class SyncedStore implements AsyncStore {
    protected _store: InMemoryStore | null = null;
    private _onRemoteDelta: RemoteDeltaHandler | null = null;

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
        origin?: string,
        skipIrrationalOperations: boolean = false,
    ): Promise<Delta> {
        const applied = this._applyLocalDelta(delta, origin, skipIrrationalOperations);
        if (applied.isEmpty() || origin === 'remote') {
            return applied;
        }
        try {
            await this.pushDelta(applied);
            return applied;
        } catch (err) {
            this._applyLocalDelta(applied.reversed(), 'rollback', true);
            throw err;
        }
    }

    private _applyLocalDelta(
        delta: Delta,
        origin: string | undefined,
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
        origin: string | undefined,
        skipIrrationalOperations: boolean,
    ): Delta {
        return this.store.applyDelta(delta, origin, skipIrrationalOperations);
    }

    // -- Receive-side apply seam -------------------------------------------

    protected applyRemoteDelta(delta: Delta, skipIrrationalOperations: boolean = false): void {
        if (this._onRemoteDelta) {
            void Promise.resolve(this._onRemoteDelta(delta)).catch(err => {
                log.error('onRemoteDelta handler failed', err);
            });
            return;
        }
        if (this.store.requireAction) {
            this._applyRemoteDeltaInAction(delta, skipIrrationalOperations);
        } else {
            this.store.applyDelta(delta, 'remote', skipIrrationalOperations);
        }
    }

    /**
     * Apply a full snapshot from the remote (e.g. `stale` or mid-session `full_state`).
     * In Repository mode (`_onRemoteDelta` set), diffs against `this.store` and routes
     * the diff through `applyRemoteDelta` so Repository stays in sync.
     */
    protected applyRemoteSnapshot(entities: Entity<EntityData>[]): void {
        if (this._onRemoteDelta) {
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
                this.applyRemoteDelta(diff, true);
            }
            return;
        }
        this.store.clear();
        this.store.loadData(entities, 'remote');
    }

    @action({ name: 'applyRemoteDelta', issuer: 'service' })
    private _applyRemoteDeltaInAction(delta: Delta, skipIrrationalOperations: boolean): void {
        this.store.applyDelta(delta, 'remote', skipIrrationalOperations);
    }

    // -- Sync lifecycle (subclasses) ---------------------------------------

    abstract initialize(): Promise<void>;
    abstract pushDelta(delta: Delta): Promise<void>;
    abstract dispose(): void;
}
