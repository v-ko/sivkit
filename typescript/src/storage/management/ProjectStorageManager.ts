import { getVcsAdapter, Repository, RepositoryIntegrityError, MissingBranchError, CorruptVcsStoreError, VcsAdapterConfig, verifyRepositoryIntegrity } from "../repository/Repository";
import { FileStoreAdapter } from "../file-store/FileStoreAdapter";
import { InMemoryFileStoreAdapter } from "../file-store/InMemoryFileStoreAdapter";
import { CacheFileStoreAdapter } from "../file-store/CacheFileStoreAdapter";
import { RestApiFileStoreAdapter } from "../file-store/RestApiFileStoreAdapter";
import { getLogger } from "../../logging";
import { buildRestApiAuthHeaders, RestApiAuthConfig } from "../rest-api/Auth";
import type { StorageService } from "./StorageService";
import { AsyncStore } from "../domain-store/AsyncStore";
import { DEFAULT_INDEX_CONFIGS_LIST, InMemoryStore } from "../domain-store/InMemoryStore";
import { RestSyncedStore } from "../sync/RestSyncedStore";
import { loadFromDict } from "../../model/Entity";
import { Delta } from "../../model/Delta";
import { Change } from "../../model/Change";
import type { CommitData } from "../version-control/Commit";
import { IndexedDBVcsAdapter } from "../repository/IndexedDBVcsAdapter";

let log = getLogger('ProjectStorageManager');

export type RemoteStoreNames = "RestApi";

export interface RemoteStoreArgs {
    projectId: string;
    baseUrl: string;
    auth: RestApiAuthConfig;
}

export interface RemoteStoreConfig {
    name: RemoteStoreNames;
    args: RemoteStoreArgs;
}

/**
 * Extension point for app-specific storage concerns (e.g. desktop bridge
 * lifecycle, reference enrichment, full change history).
 *
 * Addons are created by factories registered on StorageService and
 * attached to the PSM before loadProject runs.
 */
export interface StorageAddon {
    /** Called early, before adapter queries / VCS hydration. Use for bridge setup. */
    onProjectLoading?(): Promise<void>;
    /** Called after VCS is open and headStore is populated. */
    onProjectLoaded(): Promise<void>;
    /** Called in reverse registration order. Dependencies must be registered first. */
    onProjectUnloading(): Promise<void>;
    /** Called in the commit lock after each local commit, before the squash. Errors are logged. */
    onCommitted?(commit: CommitData): void;
    /**
     * Called when an external remote delta arrives via `remoteStore`, before it
     * is committed to `onDeviceRepo`. Returns any derived delta to push back to
     * the remote (e.g. reference link updates), or null.
     */
    onRemoteDelta?(delta: Delta, headStore: AsyncStore): Promise<Delta | null> | Delta | null;
    /** Handles `StorageService.sendToAddon` messages. */
    onMessage?(message: unknown): unknown;
}

export interface ProjectStorageConfig {
    projectId: string;
    deviceBranchName: string;
    onDeviceVcsAdapter: VcsAdapterConfig;  // IndexedDB, RestApi, Cloud (for thin clients), InMemory for testing
    onDeviceFileStore: FileStoreConfig;  // CacheAPI, RestApi, Cloud (for thin clients), InMemory for testing
    remoteStore?: RemoteStoreConfig;  // Authoritative external remote store (e.g. desktop backend filesystem bridge)
}

export interface FileStoreConfig {
    name: FileStoreAdapterNames;
    args: FileStoreAdapterArgs;
}

export interface FileStoreAdapterArgs {
    userId?: string;
    projectId: string;
    baseUrl?: string;
    auth?: RestApiAuthConfig;
}

export type FileStoreAdapterNames = "InMemory" | "CacheAPI" | "RestApi";

function createFileStore(config: FileStoreConfig): FileStoreAdapter {
    switch (config.name) {
        case "InMemory": {
            return new InMemoryFileStoreAdapter();
        }
        case "CacheAPI": {
            return new CacheFileStoreAdapter(config.args.projectId);
        }
        case "RestApi": {
            const { userId, projectId, baseUrl, auth } = config.args;
            if (!userId) {
                throw new Error("RestApi file store requires args.userId in config");
            }
            if (!baseUrl) {
                throw new Error("RestApi file store requires args.baseUrl in config");
            }
            if (!auth) {
                throw new Error("RestApi file store requires args.auth in config");
            }
            return new RestApiFileStoreAdapter(userId, projectId, baseUrl, auth);
        }
        default: {
            throw new Error(`Unknown file store name: ${config.name}`)
        }
    }
}

async function initFileStore(config: FileStoreConfig): Promise<FileStoreAdapter> {
    const fileStore = createFileStore(config);
    if (fileStore instanceof CacheFileStoreAdapter) await fileStore.init();
    return fileStore;
}

/** Delete by configuration after session teardown, without opening local stores. */
export async function eraseProjectLocalStorage(config: ProjectStorageConfig): Promise<void> {
    const vcsConfig = config.onDeviceVcsAdapter;
    const adapter = vcsConfig.name === 'IndexedDB'
        ? new IndexedDBVcsAdapter(vcsConfig.args.projectId)
        : await getVcsAdapter(vcsConfig);
    try {
        await adapter.eraseStorage();
    } finally {
        adapter.close();
    }
    await createFileStore(config.onDeviceFileStore).eraseStorage();
}


function initRemoteStore(
    config: RemoteStoreConfig,
    onStreamError?: (message: string) => void,
): RestSyncedStore {
    switch (config.name) {
        case "RestApi": {
            const { projectId, baseUrl, auth } = config.args;
            const endpoint = `${baseUrl.replace(/\/+$/, '')}/desktop/projects/${encodeURIComponent(projectId)}`;
            const remote = new RestSyncedStore({
                endpoint,
                headers: () => buildRestApiAuthHeaders(auth),
                onStreamError,
            });
            remote.setStore(new InMemoryStore(DEFAULT_INDEX_CONFIGS_LIST));
            return remote;
        }
        default:
            throw new Error(`Unknown remote store type: ${config.name}`);
    }
}


export class ProjectStorageManager {
    /**
     * A class to manage the storage adapters and sync graph operations for a
     * repository (of a project).
     *
     * Each project needs storage. A client will always have a local storage
     * adapter to keep offline state (indexdb or device (desktop/mobile)).
     *
     * To allow for inter-device-sync or collab/sharing we apply new commits from
     * each device to their own branch (like in git). The resulting graph is the
     * "sync graph" (since it's used for state synchronization).
     * The synchronization process consists of communicating sync graph changes -
     * e.g. through yjs/webrtc or other means we convey changes in a CRDT-like
     * manner, where the order of update arrival does not matter.
     * The other operations on the graph (squashing, merging) are applied by
     * each client to their own branch, which allows for the above properties of
     * sync graph updates (arrival order irrelevance, ..?). Merge-conflicts
     * (where two clients commit at the same time on the same data) are resolved
     * deterministically by seniority. I.e. the junior node always adapts first,
     * and the senior node adopts only commits made on top of its own branch head.
     */
    private _config: ProjectStorageConfig;
    _onDeviceRepo: Repository | null = null;
    private _localFileStore: FileStoreAdapter | null = null;
    private _parentStorageService: StorageService | null = null;
    private _remoteStore: RestSyncedStore | null = null;
    private _addons: Map<string, StorageAddon> = new Map();
    private _projectUri: string | undefined = undefined;
    /** Set under the service's commit lock before addon teardown begins. */
    closing = false;

    constructor(config: ProjectStorageConfig, parentStorageService: StorageService | null = null) {
        this._config = config
        this._parentStorageService = parentStorageService;

        // Assert that the adapter local branches and the device branch are the same
        if (this._config.deviceBranchName !== this._config.onDeviceVcsAdapter.args.localBranchName) {
            throw new Error("Device branch name and on-device repo local branch name must match")
        }

        if (this._config.remoteStore) {
            this._remoteStore = initRemoteStore(
                this._config.remoteStore,
                (msg) => this._parentStorageService?.reportError(msg),
            );
        }
    }
    get onDeviceRepo() {
        if (!this._onDeviceRepo) {
            throw new Error("Local storage repo not set. Have you called init?")
        }
        return this._onDeviceRepo
    }
    get fileStore() {
        if (!this._localFileStore) {
            throw new Error("File store not set. Have you called init?")
        }
        return this._localFileStore
    }
    get config(): ProjectStorageConfig {
        return this._config
    }
    get currentBranchName() {
        return this.config.deviceBranchName
    }
    get parentStorageService(): StorageService | null {
        return this._parentStorageService;
    }
    get projectUri(): string | undefined {
        return this._projectUri;
    }

    addAddon(name: string, addon: StorageAddon) {
        if (this._addons.has(name)) throw new Error(`Addon ${name} already added`);
        this._addons.set(name, addon);
    }

    notifyCommitted(commit: CommitData) {
        for (const [name, addon] of this._addons) {
            try {
                addon.onCommitted?.(commit);
            } catch (e) {
                log.error(`Addon ${name} failed in onCommitted`, e);
            }
        }
    }

    async sendToAddon(name: string, message: unknown): Promise<unknown> {
        const addon = this._addons.get(name);
        if (!addon?.onMessage) throw new Error(`No addon ${name} handling messages`);
        return addon.onMessage(message);
    }

    get remoteStore(): RestSyncedStore | null {
        return this._remoteStore;
    }

    // ---- Project lifecycle ----

    async loadProject(projectUri?: string) {
        this._projectUri = projectUri;
        const rs = this._remoteStore;

        // 1. Early addon hook (e.g. bridge setup)
        for (const addon of this._addons.values()) {
            if (addon.onProjectLoading) {
                await addon.onProjectLoading();
            }
        }

        // 2. Open VCS (with remote store entities if available)
        let headStoreData;
        if (rs) {
            const entityDicts = await rs.fetchEntities();
            headStoreData = entityDicts.map(d => loadFromDict(d));
            log.info(`Fetched ${headStoreData.length} entities from remote store`);
        }

        try {
            if (rs) rs.store.clear();
            this._onDeviceRepo = await Repository.open(
                this.config.onDeviceVcsAdapter,
                true,
                headStoreData,
                rs ?? undefined,
            );
        } catch (e) {
            if (e instanceof MissingBranchError && headStoreData) {
                log.info(`VCS store empty, creating repository from ${headStoreData.length} remote store entities`);
                if (rs) rs.store.clear();
                this._onDeviceRepo = await Repository.create(
                    this.config.onDeviceVcsAdapter,
                    true,
                    rs ?? undefined,
                );
                if (headStoreData.length > 0) {
                    const initialDelta = Delta.fromChanges(headStoreData.map(e => Change.create(e)));
                    await this._onDeviceRepo.commit(initialDelta, 'Initial commit from remote store', { origin: rs?.origin });
                }
            } else if (e instanceof CorruptVcsStoreError) {
                // Version history is physically damaged and cannot be recovered in
                // place (e.g. after an unclean shutdown). Discard it and rebuild.
                log.error('VCS store corrupt; discarding and rebuilding local version history', e);
                const adapter = await getVcsAdapter(this.config.onDeviceVcsAdapter);
                await adapter.eraseStorage();
                if (rs) rs.store.clear();
                this._onDeviceRepo = await Repository.create(
                    this.config.onDeviceVcsAdapter,
                    true,
                    rs ?? undefined,
                );
                if (headStoreData && headStoreData.length > 0) {
                    // HEAD survives outside the VCS (remote store): rebuild is lossless.
                    const initialDelta = Delta.fromChanges(headStoreData.map(e => Change.create(e)));
                    await this._onDeviceRepo.commit(initialDelta, 'Rebuild after VCS corruption', { origin: rs?.origin });
                    this._parentStorageService?.reportError(
                        'The local version history was damaged (likely due to an unclean shutdown) and has been rebuilt from the current project data. No data was lost, but commit history is gone.'
                    );
                } else {
                    // No HEAD source available (e.g. local-only web): the store had to
                    // be reset. Unsynced changes may be lost.
                    this._parentStorageService?.reportError(
                        'The local version history was damaged (likely due to an unclean shutdown) and could not be recovered. The project has been reset. Unsynced changes may have been lost.'
                    );
                }
            } else {
                if (e instanceof RepositoryIntegrityError) {
                    const storageAdapter = await getVcsAdapter(this.config.onDeviceVcsAdapter);
                    log.error('Attempting repository integrity verification after load failure', e);
                    try {
                        await verifyRepositoryIntegrity(storageAdapter, this.config.deviceBranchName);
                    } finally {
                        storageAdapter.close();
                    }
                }
                throw e;
            }
        }

        // 3. If remote store exists: verify hash integrity
        if (rs) {
            const commitGraph = await this._onDeviceRepo.getCommitGraph();
            const headCommit = commitGraph.headCommit(this.config.deviceBranchName);
            if (headCommit) {
                const diskHash = this._onDeviceRepo.hashTree.rootHash();
                const vcsHash = headCommit.snapshotHash;
                if (diskHash !== vcsHash) {
                    log.error(`Integrity check failed: filesystem hash (${diskHash}) does not match VCS head hash (${vcsHash}). Discarding VCS and recreating.`);
                    this._onDeviceRepo.close();
                    const adapter = await getVcsAdapter(this.config.onDeviceVcsAdapter);
                    await adapter.eraseStorage();

                    rs.store.clear();
                    this._onDeviceRepo = await Repository.create(
                        this.config.onDeviceVcsAdapter,
                        true,
                        rs,
                    );
                    if (headStoreData!.length > 0) {
                        const initialDelta = Delta.fromChanges(headStoreData!.map(e => Change.create(e)));
                        await this._onDeviceRepo.commit(initialDelta, 'Re-seed after integrity failure', { origin: rs.origin });
                    }
                    this._parentStorageService?.reportError(
                        'VCS integrity check failed. The version history was discarded and recreated from the current data. No data was lost, but commit history is gone.'
                    );
                }
            }
        }

        this._localFileStore = await initFileStore(this.config.onDeviceFileStore)

        // Notify addons after project is fully loaded
        for (const addon of this._addons.values()) {
            await addon.onProjectLoaded();
        }

        // Start remote change stream after addons are loaded
        if (rs) {
            rs.setOnRemoteDelta(async (delta) => {
                await this._parentStorageService?.handleRemoteDelta(this.config.projectId, delta);
            });
            rs.startStream();
        }
    }

    /** Collect derived changes from addons for an incoming remote delta (called under commit lock). */
    async collectDerivedRemoteDelta(delta: Delta): Promise<Delta> {
        const derivedChanges: Change[] = [];
        for (const [name, addon] of this._addons) {
            if (!addon.onRemoteDelta) continue;
            try {
                const derived = await addon.onRemoteDelta(delta, this.onDeviceRepo.headStore);
                if (derived && !derived.isEmpty()) {
                    for (const c of derived.changes()) {
                        derivedChanges.push(c);
                    }
                }
            } catch (e) {
                log.error(`Addon ${name} failed in onRemoteDelta`, e);
            }
        }
        return Delta.fromChanges(derivedChanges);
    }

    async createProject(): Promise<void> {
        if (this._remoteStore) {
            throw new Error("Desktop project creation is not implemented yet. Folder selection and project initialization still need to be added.");
        }
        this._onDeviceRepo = await Repository.create(this.config.onDeviceVcsAdapter, true);
        this._localFileStore = await initFileStore(this.config.onDeviceFileStore);
    }

    async unloadProject(): Promise<void> {
        log.info('Closing project storage manager')
        if (this._remoteStore) {
            this._remoteStore.dispose();
        }
        for (const [name, addon] of [...this._addons].reverse()) {
            try {
                await addon.onProjectUnloading();
            } catch (error) {
                log.error(`Addon ${name} failed in onProjectUnloading`, error);
                this._parentStorageService?.reportError(`Storage addon ${name} teardown failed: ${error}`);
            }
        }
        this._addons.clear();
        try {
            this._onDeviceRepo?.close();
        } catch (error) {
            log.error('Failed to close project repository', error);
            this._parentStorageService?.reportError(`Project repository close failed: ${error}`);
        } finally {
            this._onDeviceRepo = null;
            this._localFileStore = null;
        }
    }

    async shutdown() {
        await this.unloadProject();
    }

    async eraseLocalStorage() {
        if (this._onDeviceRepo) {
            await this._onDeviceRepo.eraseStorage();
        } else {
            log.warning('VCS storage not initialized. Nothing to erase.');
        }
        if (this._localFileStore) {
            await this._localFileStore.eraseStorage();
        } else {
            log.warning('File store not initialized. Nothing to erase.');
        }
    }
}
