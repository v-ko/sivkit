import { Commit, CommitMetadataData } from "../version-control/Commit";
import { openDB, DBSchema, IDBPDatabase, deleteDB } from 'idb';
import {
    VcsAdapter,
    BranchMetadata,
    InternalRepoUpdate,
    CorruptVcsStoreError,
    DEFAULT_SCHEMA_VERSION,
    SCHEMA_VERSION_META_KEY,
} from "./VcsAdapter";
import { getSchemaVersion } from "../../model/Entity";
import { DeltaData } from "../../model/Delta";
import { CommitGraph } from "../version-control/CommitGraph";
import { DebugConnectionTracker, wrapDbWithTransactionDebug } from "../management/DebugUtils";
import { getLogger } from "../../logging";


let log = getLogger('IndexedDBVcsAdapter');

const DEBUG_DB = false;

// IndexedDB 3.0 DOMException names that indicate the stored value could not be
// read from the underlying storage (physical corruption / IO fault), as opposed
// to logic or usage errors.
const CORRUPTION_ERROR_NAMES = new Set(['NotReadableError', 'UnknownError']);

function isCorruptionError(error: unknown): boolean {
    return (
        typeof error === 'object' &&
        error !== null &&
        typeof (error as { name?: unknown }).name === 'string' &&
        CORRUPTION_ERROR_NAMES.has((error as { name: string }).name)
    );
}

function repoStoreName(projectId: string) {
    return 'repoStore-' + projectId;
}

interface RepoDB extends DBSchema {
    branches: {
        key: string;
        value: BranchMetadata;
        indexes: { 'by-name': string };
    };
    commits: {
        key: string;
        value: CommitMetadataData;
        indexes: { 'by-id': string };
    };
    deltas: {
        key: string;
        value: { commitId: string, delta: DeltaData };
        indexes: { 'by-commitId': string };
    };
    meta: {
        key: string;
        value: { key: string; value: string };
    };
}

export class IndexedDBVcsAdapter implements VcsAdapter {
    private _db: IDBPDatabase<RepoDB> | null = null;
    private _projectId: string;

    constructor(projectId: string) {
        this._projectId = projectId;
        log.info('Instantiated IndexedDBVcsAdapter for project:', projectId)
    }

    async initialize(): Promise<void> {
        if (this._db) {
            throw new Error('IndexedDB already initialized');
        }
        let dbName = repoStoreName(this._projectId);
        log.info(`[initialize] Opening IndexedDB "${dbName}" for project "${this._projectId}"`);

        let DBConstructor = openDB;
        if (DEBUG_DB) {
            DBConstructor = DebugConnectionTracker.openDBWithTracking;
        }

        const initialSchemaVersion = getSchemaVersion();
        this._db = await DBConstructor<RepoDB>(dbName, 2, {
            upgrade(db, oldVersion) {
                if (oldVersion < 1) {
                    let branchesStore = db.createObjectStore('branches', { keyPath: 'name' });
                    let commitsStore = db.createObjectStore('commits', { keyPath: 'id' });
                    let deltasStore = db.createObjectStore('deltas', { keyPath: 'commitId' });

                    branchesStore.createIndex('by-name', 'name');
                    commitsStore.createIndex('by-id', 'id');
                    deltasStore.createIndex('by-commitId', 'commitId');
                }
                if (oldVersion < 2) {
                    const metaStore = db.createObjectStore('meta', { keyPath: 'key' });
                    if (oldVersion === 0) {
                        metaStore.put({
                            key: SCHEMA_VERSION_META_KEY,
                            value: String(initialSchemaVersion),
                        });
                    }
                }
            },
            blocked() {
                log.error(`IndexedDB blocked - another connection is still open`);
            },
            blocking() {
                log.error(`IndexedDB blocking another connection`);
            }
        });
        log.info(`Opened IndexedDB for project ${this._projectId}`);

        if (DEBUG_DB) {
            this._db = wrapDbWithTransactionDebug(this._db);
        }

        if (!this._db) {
            throw new Error('Failed to open IndexedDB');
        }

        this._db.addEventListener('versionchange', () => {
            log.warning(`IndexedDB version change detected`);
        });
    }

    get db(): IDBPDatabase<RepoDB> {
        if (!this._db) {
            throw new Error('IndexedDB not open');
        }
        return this._db;
    }

    close() {
        if (this._db) {
            log.info('Closing IndexedDB connection');
            this._db.close();
            this._db = null;
        } else {
            log.warning('[close] IndexedDB already closed');
        }
    }

    async getCommitGraph(): Promise<CommitGraph> {
        try {
            const tx = this.db.transaction(['branches', 'commits'], 'readonly');
            const branchesStore = tx.objectStore('branches');
            const commitsStore = tx.objectStore('commits');

            // Retrieve all branches and commits, handle each request potentially failing
            const branchesPromise = branchesStore.getAll();
            const commitsPromise = commitsStore.getAll();

            const [branches, commits] = await Promise.all([branchesPromise, commitsPromise]);

            // Await transaction completion to catch any errors post data fetching
            await tx.done;

            log.info(`[getCommitGraph] DB "${this._projectId}": ` +
                `branches=${branches.length} [${branches.map(b => b.name).join(', ')}], ` +
                `commits=${commits.length}`);

            return CommitGraph.fromData({
                branches: branches,
                commits: commits
            });
        } catch (error: any) { // Typing as DOMException if you're specifically handling those types of errors
            log.error('Failed to retrieve commit graph: ' + error.message);
            throw new Error('Failed to retrieve commit graph due to database error');
        }
    }

    async getCommits(ids: string[]): Promise<Commit[]> {
        if (!ids || ids.length === 0) {
            return [];
        }

        try {
            // Fast path: read every commit + delta in one transaction.
            return await this._readCommitsBatch(ids);
        } catch (batchError: any) {
            // A read failed and aborted the batch transaction. At the transaction
            // level the error is often an ambiguous AbortError (IndexedDB 3.0
            // §5.5: sibling requests of an aborted tx are set to AbortError), so
            // re-read each commit in its own transaction to recover the real
            // request-level error and classify physical corruption.
            log.error('Batch commit read failed, diagnosing per-commit: ' + batchError?.message);
            return this._diagnoseReadFailure(ids, batchError);
        }
    }

    private async _readCommitsBatch(ids: string[]): Promise<Commit[]> {
        const tx = this.db.transaction(['commits', 'deltas'], 'readonly');
        const commitsStore = tx.objectStore('commits');
        const deltasStore = tx.objectStore('deltas');

        const commits: Commit[] = [];
        for (const id of ids) {
            const commitData = await commitsStore.get(id);
            if (!commitData) {
                log.error('Commit not found for ID ' + id);
                continue;
            }
            const delta = await deltasStore.get(commitData.id);
            if (!delta) {
                log.error('Delta not found for commit ' + commitData.id);
                continue;
            }
            commits.push(new Commit({ ...commitData, delta_data: delta.delta }));
        }

        await tx.done;
        if (commits.length === 0 && ids.length > 0) {
            log.warning('No commits found for the provided IDs', ids);
        }
        return commits;
    }

    // Re-read each commit in isolation to find the request-level cause of a batch
    // read failure. Always throws: CorruptVcsStoreError if a value is unreadable,
    // any other (logic/usage) DOMException as-is, or originalError if every
    // re-read unexpectedly succeeds (transient failure).
    private async _diagnoseReadFailure(ids: string[], originalError: unknown): Promise<never> {
        for (const id of ids) {
            try {
                const tx = this.db.transaction(['commits', 'deltas'], 'readonly');
                const commitData = await tx.objectStore('commits').get(id);
                if (commitData) {
                    await tx.objectStore('deltas').get(commitData.id);
                }
                await tx.done;
            } catch (requestError: unknown) {
                if (isCorruptionError(requestError)) {
                    const name = (requestError as { name: string }).name;
                    log.error(`Corrupt VCS store: reading commit "${id}" failed with ${name}`);
                    throw new CorruptVcsStoreError(
                        `IndexedDB storage unreadable while reading commit "${id}" (${name})`,
                        { commitId: id, cause: requestError }
                    );
                }
                throw requestError;
            }
        }
        throw originalError;
    }

    async applyUpdate(update: InternalRepoUpdate): Promise<void> {
        const {
            addedCommits,
            removedCommits,
            updatedCommits,
            addedBranches,
            updatedBranches,
            removedBranches
        } = update;

        // Start applying the changes
        const tx = this.db.transaction(['branches', 'commits', 'deltas'], 'readwrite');
        const branchesStore = tx.objectStore('branches');
        const commitsStore = tx.objectStore('commits');
        const deltasStore = tx.objectStore('deltas');

        // Remove redundant commits
        for (let commit of removedCommits) {
            await commitsStore.delete(commit.id);
            await deltasStore.delete(commit.id);
        }

        // Update existing commits (full replace to keep commits+deltas consistent)
        for (let commit of updatedCommits) {
            await commitsStore.delete(commit.id);
            await deltasStore.delete(commit.id);
            await commitsStore.add(commit.metadata().data());
            if (!commit.deltaData) {
                throw new Error('Delta data missing for updated commit ' + commit.id);
            }
            await deltasStore.add({ commitId: commit.id, delta: commit.deltaData });
        }

        // Add new commits
        for (let commit of addedCommits) {
            log.info('Adding commit', commit)
            await commitsStore.add(commit.metadata().data());
            if (!commit.deltaData) {
                throw new Error('Delta data missing for commit ' + commit.id);
            }
            await deltasStore.add({ commitId: commit.id, delta: commit.deltaData });
        }

        // Update branches
        for (let branch of updatedBranches) {
            await branchesStore.put(branch);
        }

        // Add new branches
        for (let branch of addedBranches) {
            await branchesStore.add(branch);
        }

        // Remove branches
        for (let branch of removedBranches) {
            await branchesStore.delete(branch.name);
        }

        await tx.done;
    }

    async getMeta(key: string): Promise<string | null> {
        const entry = await this.db.get('meta', key);
        return entry ? entry.value : null;
    }

    async setMeta(key: string, value: string): Promise<void> {
        await this.db.put('meta', { key, value });
    }

    async getStoredSchemaVersion(): Promise<number> {
        const raw = await this.getMeta(SCHEMA_VERSION_META_KEY);
        return raw !== null ? Number(raw) : DEFAULT_SCHEMA_VERSION;
    }

    async setStoredSchemaVersion(version: number): Promise<void> {
        await this.setMeta(SCHEMA_VERSION_META_KEY, String(version));
    }

    async eraseStorage(): Promise<void> {
        log.info('Erasing IndexedDB storage for project', this._projectId);
        this.close();
        try {
            await deleteDB(repoStoreName(this._projectId), {
                blocked() {
                    log.warning('deleteDB is blocked – another connection is still open.');
                }
            });
        } catch (e) {
            log.error('Error erasing IndexedDB storage for project', this._projectId, e);
            throw e;
        }
        log.info('Erased IndexedDB storage for project', this._projectId);
    }

}
