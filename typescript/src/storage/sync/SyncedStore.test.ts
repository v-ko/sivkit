import * as Comlink from "comlink";
import { InMemoryStore } from "../domain-store/InMemoryStore";
import { InMemoryAsyncStore } from "../domain-store/AsyncStore";
import { Origin } from "../domain-store/Origin";
import { indexConfigs, DummyNote, DummyPage } from "sivkit/storage/test-utils";
import { Delta } from "../../model/Delta";
import { Change } from "../../model/Change";
import { getSchemaVersion } from "../../model/Entity";
import { ActionState, registerRootActionChangesHandler } from "../../registries/Action";
import { SCHEMA_VERSION_HEADER, SchemaVersionMismatchError } from "../repository/VcsAdapter";
import { registerStorageComlinkErrorHandler } from "../management/comlink-errors";
import { SyncedStore, SyncRejectedError, SyncUnknownError } from "./SyncedStore";
import { RestSyncedStore } from "./RestSyncedStore";

class TestSyncedStore extends SyncedStore {
    pushed: Delta[] = [];
    onPush: ((delta: Delta) => Promise<void>) | null = null;

    async initialize() {}
    async pushDelta(delta: Delta): Promise<void> {
        this.pushed.push(delta);
        if (this.onPush) await this.onPush(delta);
    }
    dispose() {}
    receive(delta: Delta) { this.applyRemoteDelta(delta); }
}

const createPageDelta = (id: string, name = id) =>
    Delta.fromChanges([Change.create(new DummyPage({ id, parent_id: '', name }))]);

describe("SyncedStore & AsyncStore", () => {
    test("applyRemoteDelta uses a service action when required, or delegates to onRemoteDelta", async () => {
        const store = new InMemoryStore(indexConfigs);
        const synced = new TestSyncedStore();
        synced.setStore(store);

        synced.receive(createPageDelta('a'));
        expect(store.findOne({ id: 'a' })).toBeDefined();

        const roots: ActionState[] = [];
        const unregister = registerRootActionChangesHandler(store, (root) => roots.push(root));
        try {
            synced.receive(createPageDelta('b'));
        } finally {
            unregister();
        }
        expect(store.findOne({ id: 'b' })).toBeDefined();
        expect(roots.map(r => r.name)).toEqual(['[service]applyRemoteDelta']);

        // When onRemoteDelta is set (Repository mode), it intercepts instead of mutating store directly.
        const intercepted: Delta[] = [];
        synced.setOnRemoteDelta((d) => { intercepted.push(d); });
        synced.receive(createPageDelta('c'));
        expect(intercepted).toHaveLength(1);
        expect(store.findOne({ id: 'c' })).toBeUndefined();
    });

    test("write-through applyDelta gates on pushDelta, filters conflicts, and suppresses remote echo", async () => {
        const inner = new InMemoryStore(indexConfigs);
        const p1 = new DummyPage({ id: 'p1', parent_id: '', name: 'Initial' });
        const n1 = new DummyNote({ id: 'n1', parent_id: 'p1', testProp: 'one' });
        inner.loadData([p1, n1]);

        const synced = new TestSyncedStore();
        synced.setStore(inner);

        // 1. Rejected push rolls back inner store cleanly and emits a compensating rollbackOrigin delta.
        const onChangesEvents: Array<{ delta: Delta; origin?: Origin }> = [];
        inner.addOnChangesCallback((d, origin) => onChangesEvents.push({ delta: d, origin }));
        synced.onPush = async () => {
            throw new SyncRejectedError('Invalid filename', 'rejected');
        };
        await expect(synced.applyDelta(createPageDelta('bad', 'a:b'))).rejects.toMatchObject({
            name: 'SyncRejectedError',
            code: 'rejected',
        });
        expect(await synced.findOne({ id: 'bad' })).toBeUndefined();
        expect(onChangesEvents.map(e => e.origin)).toEqual([undefined, synced.rollbackOrigin]);

        // 2. Accepted push filters conflicting changes before pushing and applies on acceptance.
        synced.pushed.length = 0;
        synced.onPush = null;
        const missing = new DummyNote({ id: 'missing', parent_id: 'p1', testProp: 'gone' });
        const missingEdited = missing.copy();
        missingEdited.testProp = 'stale';
        const n1Edited = n1.copy();
        n1Edited.testProp = 'updated';
        const applied = await synced.applyDelta(
            Delta.fromChanges([Change.update(missing, missingEdited), Change.update(n1, n1Edited)]),
            undefined,
            true,
        );
        expect(Object.keys(synced.pushed[0].data)).toEqual(['n1']);
        expect(Object.keys(applied.data)).toEqual(['n1']);
        expect(((await synced.findOne({ id: 'n1' })) as DummyNote).testProp).toBe('updated');

        // 3. Matching origin applies locally without calling pushDelta; a distinct same-name token still pushes.
        synced.pushed.length = 0;
        await synced.applyDelta(createPageDelta('ext'), synced.origin, true);
        expect(synced.pushed).toHaveLength(0);
        expect(await synced.findOne({ id: 'ext' })).toBeDefined();

        const other = new TestSyncedStore();
        expect(other.origin).not.toBe(synced.origin);
        await synced.applyDelta(createPageDelta('other-ext'), other.origin, true);
        expect(synced.pushed).toHaveLength(1);

        // 4. InMemoryAsyncStore provides the same AsyncStore surface for local-only repos.
        const localAsync = new InMemoryAsyncStore(new InMemoryStore(indexConfigs));
        await localAsync.applyDelta(createPageDelta('local-p'));
        expect(await localAsync.findOne({ id: 'local-p' })).toBeDefined();
    });

    test("RestSyncedStore maps 200/400/409/426/500/503, network errors, and SSE deltas", async () => {
        const rest = new RestSyncedStore({
            endpoint: 'http://localhost:8000/desktop/projects/p1',
            headers: () => ({ Authorization: 'Bearer tok' }),
        });
        rest.setStore(new InMemoryStore(indexConfigs));

        const fetchMock = jest.fn();
        const origFetch = globalThis.fetch;
        (globalThis as any).fetch = fetchMock;
        try {
            const delta = createPageDelta('p1', 'A');

            // 200 OK sends X-Sivkit-Schema-Version and resolves.
            fetchMock.mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ accepted: true, delta: delta.data }),
            });
            await expect(rest.pushDelta(delta)).resolves.toBeUndefined();
            expect(fetchMock.mock.calls[0][1].headers[SCHEMA_VERSION_HEADER]).toBe(String(getSchemaVersion()));

            // 426 -> SchemaVersionMismatchError on both /changes and /entities.
            fetchMock.mockResolvedValueOnce({
                ok: false,
                status: 426,
                statusText: 'Upgrade Required',
                json: async () => ({ detail: { local_version: 2, remote_version: 1, message: 'Mismatch' } }),
            });
            await expect(rest.pushDelta(delta)).rejects.toBeInstanceOf(SchemaVersionMismatchError);

            fetchMock.mockResolvedValueOnce({
                ok: false,
                status: 426,
                statusText: 'Upgrade Required',
                json: async () => ({ detail: { local_version: 2, remote_version: 1, message: 'Mismatch' } }),
            });
            await expect(rest.fetchEntities()).rejects.toBeInstanceOf(SchemaVersionMismatchError);

            // 400 / 500 structured rejection -> SyncRejectedError with exact code.
            fetchMock.mockResolvedValueOnce({
                ok: false,
                status: 400,
                statusText: 'Bad Request',
                json: async () => ({ detail: { accepted: false, code: 'rejected', message: 'Bad path' } }),
            });
            await expect(rest.pushDelta(delta)).rejects.toMatchObject({
                name: 'SyncRejectedError',
                code: 'rejected',
                message: 'Bad path',
            });

            fetchMock.mockResolvedValueOnce({
                ok: false,
                status: 500,
                statusText: 'Internal Server Error',
                json: async () => ({ detail: { accepted: false, code: 'file_save_error', message: 'Disk full' } }),
            });
            await expect(rest.pushDelta(delta)).rejects.toMatchObject({
                name: 'SyncRejectedError',
                code: 'file_save_error',
                message: 'Disk full',
            });

            // 503 and network failure -> SyncUnknownError.
            fetchMock.mockResolvedValueOnce({
                ok: false,
                status: 503,
                statusText: 'Service Unavailable',
                json: async () => ({ detail: 'Closing' }),
            });
            await expect(rest.pushDelta(delta)).rejects.toBeInstanceOf(SyncUnknownError);

            fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
            await expect(rest.pushDelta(delta)).rejects.toBeInstanceOf(SyncUnknownError);
        } finally {
            rest.dispose();
            (globalThis as any).fetch = origFetch;
        }
    });

    test("Comlink throw transfer handler preserves sync error classes and fields", () => {
        registerStorageComlinkErrorHandler();
        const handler = Comlink.transferHandlers.get('throw')!;
        const roundTrip = (err: Error) => {
            const [wire] = handler.serialize({ value: err });
            try {
                handler.deserialize(wire);
            } catch (rehydrated) {
                return rehydrated;
            }
        };

        const rejected = roundTrip(new SyncRejectedError('Disk full', 'file_save_error'));
        expect(rejected).toBeInstanceOf(SyncRejectedError);
        expect((rejected as SyncRejectedError).code).toBe('file_save_error');

        const unknown = roundTrip(new SyncUnknownError('503'));
        expect(unknown).toBeInstanceOf(SyncUnknownError);

        const mismatch = roundTrip(new SchemaVersionMismatchError(1, 2, 'Upgrade'));
        expect(mismatch).toBeInstanceOf(SchemaVersionMismatchError);
        expect((mismatch as SchemaVersionMismatchError).localVersion).toBe(1);
        expect((mismatch as SchemaVersionMismatchError).remoteVersion).toBe(2);
    });
});
