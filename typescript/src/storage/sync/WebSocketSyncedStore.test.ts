import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";
import { Change } from "../../model/Change";
import { Delta } from "../../model/Delta";
import { dumpToDict, getSchemaVersion } from "../../model/Entity";
import { InMemoryStore } from "../domain-store/InMemoryStore";
import { DummyNote, DummyPage, indexConfigs } from "../test-utils";
import { SyncTransport } from "./SyncTransport";
import {
    dataChannelTransport,
    SESSION_ACTIVE_CLOSE_CODE,
    transformClientDelta,
    WebSocketSyncedStore,
} from "./WebSocketSyncedStore";

// Minimal in-memory pair of open RTCDataChannel-like objects.
function fakeDataChannelPair() {
    const make = () => ({
        readyState: "open" as RTCDataChannelState,
        onopen: null as ((ev: Event) => void) | null,
        onmessage: null as ((ev: MessageEvent) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        onclose: null as ((ev: Event) => void) | null,
        peer: null as any,
        send(data: string) {
            queueMicrotask(() => this.peer.onmessage?.({ data } as MessageEvent));
        },
        close() {
            if (this.readyState === "closed") return;
            this.readyState = "closed";
            queueMicrotask(() => this.onclose?.({} as Event));
            this.peer.close();
        },
    });
    const a = make();
    const b = make();
    a.peer = b;
    b.peer = a;
    return [a as unknown as RTCDataChannel, b as unknown as RTCDataChannel] as const;
}

class MockTransport implements SyncTransport {
    isOpen = false;
    sent: any[] = [];
    onOpen: (() => void) | null = null;
    onMessage: ((data: string) => void) | null = null;
    onError: (() => void) | null = null;
    onClose: ((code: number, reason: string) => void) | null = null;

    open(): void {
        this.isOpen = true;
        this.onOpen?.();
    }

    receive(msg: object): void {
        this.onMessage?.(JSON.stringify(msg));
    }

    send(data: string): void {
        this.sent.push(JSON.parse(data));
    }

    close(code = 1000, reason = ""): void {
        if (!this.isOpen) return;
        this.isOpen = false;
        this.onClose?.(code, reason);
    }
}

describe("WebSocketSyncedStore", () => {
    it("hydrates and syncs deltas bidirectionally on an already-open data channel", async () => {
        const [authCh, recvCh] = fakeDataChannelPair();
        const authStore = new InMemoryStore(indexConfigs);
        const recvStore = new InMemoryStore(indexConfigs);
        authStore.insertOne(new DummyPage({ id: "a1", parent_id: "", name: "from authority" }));

        let recvDisconnected = false;
        const authority = new WebSocketSyncedStore({
            role: "authority",
            transport: dataChannelTransport(authCh),
        });
        const receiver = new WebSocketSyncedStore({
            role: "receiver",
            transport: dataChannelTransport(recvCh),
            onDisconnected: () => {
                recvDisconnected = true;
            },
        });
        authority.setStore(authStore);
        receiver.setStore(recvStore);

        // Both initialize concurrently; authority pushes full_state once onOpen fires.
        await Promise.all([receiver.initialize(), authority.initialize()]);
        expect((recvStore.findOne({ id: "a1" }) as DummyPage)?.name).toBe("from authority");

        // Receiver pushes a delta to authority and awaits ACK.
        let pushedDelta: Delta | null = null;
        recvStore.addOnChangesCallback((delta, origin) => {
            if (origin !== receiver.origin) pushedDelta = delta;
        });
        recvStore.insertOne(new DummyPage({ id: "r1", parent_id: "", name: "from phone" }));
        await receiver.pushDelta(pushedDelta!);
        expect((authStore.findOne({ id: "r1" }) as DummyPage)?.name).toBe("from phone");

        // Closing authority notifies receiver's onDisconnected.
        authority.dispose();
        await new Promise((r) => setTimeout(r, 10));
        expect(recvDisconnected).toBe(true);
    });

    it("keeps base_seq independent of local pushes and rebases pipelined OT edits & lifecycle conflicts", async () => {
        const transport = new MockTransport();
        const store = new InMemoryStore(indexConfigs);
        const receiver = new WebSocketSyncedStore({ role: "receiver", transport });
        receiver.setStore(store);

        const initPromise = receiver.initialize();
        transport.open();
        const initialPage = new DummyPage({ id: "p1", parent_id: "", name: "v0" });
        transport.receive({
            type: "full_state",
            seq: 0,
            schema_version: getSchemaVersion(),
            entities: [dumpToDict(initialPage)],
        });
        await initPromise;

        // 1. Two pipelined optimistic edits both carry base_seq=0 (never bumped by local pushes).
        const p1a = initialPage.copy();
        p1a.name = "c1";
        const d1 = Delta.fromChanges([store.updateOne(p1a)]);
        const push1 = receiver.pushDelta(d1);

        const p1b = p1a.copy();
        p1b.name = "c2";
        const p2 = new DummyPage({ id: "p2", parent_id: "", name: "local-only" });
        const d2 = Delta.fromChanges([store.updateOne(p1b), store.insertOne(p2)]);
        const push2 = receiver.pushDelta(d2);

        expect(transport.sent.map((m) => [m.seq, m.base_seq])).toEqual([
            [1, 0],
            [2, 0],
        ]);

        // 2. Authority delta S1(seq=1) overwrites p1.name="srv" before ACKs arrive:
        //    receiver peels C2 & C1, applies S1, keeps disjoint p2, and drops conflicting p1 edits.
        const p1Srv = initialPage.copy();
        p1Srv.name = "srv";
        transport.receive({
            type: "delta",
            seq: 1,
            base_seq: 0,
            delta: Delta.fromChanges([Change.update(initialPage, p1Srv)]).data,
        });
        expect((store.findOne({ id: "p1" }) as DummyPage).name).toBe("srv");
        expect((store.findOne({ id: "p2" }) as DummyPage).name).toBe("local-only");
        expect(receiver.authoritySeq).toBe(1);

        // 3. Scenario Y: a new edit C3 after S1 carries base_seq=1 while C1/C2 ACKs are still pending.
        const p1Fresh = p1Srv.copy();
        p1Fresh.name = "fresh";
        const d3 = Delta.fromChanges([store.updateOne(p1Fresh)]);
        const push3 = receiver.pushDelta(d3);
        const c3Msg = transport.sent.find((m) => m.type === "delta" && m.seq === 3);
        expect(c3Msg.base_seq).toBe(1);

        transport.receive({ type: "ack", seq: 1, server_seq: 1 });
        transport.receive({ type: "ack", seq: 2, server_seq: 1 });
        transport.receive({ type: "ack", seq: 3, server_seq: 1 });
        await Promise.all([push1, push2, push3]);
        expect((store.findOne({ id: "p1" }) as DummyPage).name).toBe("fresh");

        // 4. Delete-vs-update race: client deletes p1 while authority updates p1 -> client restores p1.
        const delDelta = Delta.fromChanges([store.removeOne(p1Fresh)]);
        const delPush = receiver.pushDelta(delDelta);
        expect(store.findOne({ id: "p1" })).toBeUndefined();

        const p1Kept = p1Fresh.copy();
        p1Kept.name = "kept-by-server";
        transport.receive({
            type: "delta",
            seq: 2,
            base_seq: 1,
            delta: Delta.fromChanges([Change.update(p1Fresh, p1Kept)]).data,
        });
        expect((store.findOne({ id: "p1" }) as DummyPage)?.name).toBe("kept-by-server");
        transport.receive({ type: "ack", seq: 4, server_seq: 2 });
        await delPush;

        // 5. transformClientDelta preserves custom ops while transforming ordinary `@` entity IDs.
        const customCheck = transformClientDelta(
            new Delta({
                "e@text_append": ["e", { chunk: "x" }, { chunk: "x" }],
                "user@host": ["user@host", { name: "a" }, { name: "client" }],
            }),
            new Delta({
                "user@host": ["user@host", { name: "a" }, { name: "server" }],
            }),
        );
        expect(customCheck.data).toEqual({
            "e@text_append": ["e", { chunk: "x" }, { chunk: "x" }],
        });

        receiver.dispose();
    });

    it("auto-reconnects URL sockets with diff resync, gates pre-hydration pushes, and stops on fatal codes", async () => {
        jest.useFakeTimers();
        const sockets: any[] = [];
        const OrigWS = (globalThis as any).WebSocket;

        class FakeWebSocket {
            static OPEN = 1;
            readyState = 0;
            onopen: (() => void) | null = null;
            onmessage: ((ev: { data: string }) => void) | null = null;
            onerror: (() => void) | null = null;
            onclose: ((ev: { code: number; reason: string }) => void) | null = null;
            sent: any[] = [];

            constructor(public url: string) {
                sockets.push(this);
            }
            send(data: string) {
                this.sent.push(JSON.parse(data));
            }
            close(code = 1000, reason = "") {
                this.readyState = 3;
                this.onclose?.({ code, reason });
            }
            emitOpen() {
                this.readyState = 1;
                this.onopen?.();
            }
            emitMsg(msg: object) {
                this.onmessage?.({ data: JSON.stringify(msg) });
            }
        }
        (globalThis as any).WebSocket = FakeWebSocket;

        const store = new InMemoryStore(indexConfigs);
        const connStates: boolean[] = [];
        const observedChanges: Delta[] = [];
        store.addOnChangesCallback((d) => observedChanges.push(d));

        const client = new WebSocketSyncedStore({
            role: "receiver",
            url: "ws://localhost:9999/ws",
            reconnectDelayMs: 100,
            onConnectionStateChanged: (connected) => connStates.push(connected),
        });
        client.setStore(store);

        try {
            const p0 = new DummyPage({ id: "p1", parent_id: "", name: "initial" });
            const init = client.initialize();
            sockets[0].emitOpen();
            sockets[0].emitMsg({
                type: "full_state",
                seq: 0,
                schema_version: getSchemaVersion(),
                entities: [dumpToDict(p0)],
            });
            await init;
            expect(connStates).toEqual([true]);
            // Initial hydration is silent.
            expect(observedChanges).toHaveLength(0);

            // Transient close triggers reconnect; a push during reconnect waits
            // (not sent before full_state), then re-applies on top of the hydrated
            // snapshot and sends with the fresh base_seq once reconnected.
            sockets[0].close(1006, "abnormal");
            expect(connStates).toEqual([true, false]);
            await jest.advanceTimersByTimeAsync(100);
            expect(sockets).toHaveLength(2);

            const pUpdated = p0.copy();
            pUpdated.name = "changed-while-offline";
            sockets[1].emitOpen();
            const nOffline = new DummyNote({ id: "n-offline", parent_id: "p1", testProp: "queued" });
            const queuedPush = client.applyDelta(Delta.fromChanges([Change.create(nOffline)]));
            expect(sockets[1].sent).toHaveLength(0);

            const changesBeforeReconnect = observedChanges.length;
            sockets[1].emitMsg({
                type: "full_state",
                seq: 7,
                schema_version: getSchemaVersion(),
                entities: [dumpToDict(pUpdated)],
            });
            await Promise.resolve();
            expect(connStates).toEqual([true, false, true]);
            expect((store.findOne({ id: "p1" }) as DummyPage).name).toBe("changed-while-offline");
            expect(store.findOne({ id: "n-offline" })).toBeDefined();
            expect(observedChanges.length).toBeGreaterThan(changesBeforeReconnect);

            // Queued push was sent AFTER full_state with fresh base_seq=7.
            expect(sockets[1].sent).toHaveLength(1);
            expect(sockets[1].sent[0]).toMatchObject({ type: "delta", seq: 1, base_seq: 7 });
            sockets[1].emitMsg({ type: "ack", seq: 1, server_seq: 7 });
            await queuedPush;

            // If reconnect fails with a fatal close code (4409), overlapping queued
            // applyDelta edits (changed-while-offline -> edit-B -> edit-C) reject in
            // LIFO order so rollback cleanly restores "changed-while-offline".
            sockets[1].close(1006, "drop-before-fatal");
            const pEditB = pUpdated.copy(); pEditB.name = "edit-B";
            const pEditC = pEditB.copy(); pEditC.name = "edit-C";
            const doomedB = client.applyDelta(Delta.fromChanges([Change.update(pUpdated, pEditB)]));
            const doomedC = client.applyDelta(Delta.fromChanges([Change.update(pEditB, pEditC)]));
            const expectB = expect(doomedB).rejects.toThrow("4409");
            const expectC = expect(doomedC).rejects.toThrow("4409");
            await jest.advanceTimersByTimeAsync(100);
            expect(sockets).toHaveLength(3);
            sockets[2].close(SESSION_ACTIVE_CLOSE_CODE, "Another session is active");
            await expectC;
            await expectB;
            expect((store.findOne({ id: "p1" }) as DummyPage).name).toBe("changed-while-offline");
            expect(connStates).toEqual([true, false, true, false]);
            await jest.advanceTimersByTimeAsync(5000);
            expect(sockets).toHaveLength(3);

            // Pushing while reconnecting times out cleanly if reconnect stalls.
            const timeoutClient = new WebSocketSyncedStore({
                role: "receiver",
                url: "ws://localhost:9999/ws",
                reconnectDelayMs: 500,
                reconnectPushTimeoutMs: 200,
            });
            timeoutClient.setStore(new InMemoryStore(indexConfigs));
            const tInit = timeoutClient.initialize();
            sockets[3].emitOpen();
            sockets[3].emitMsg({
                type: "full_state",
                seq: 0,
                schema_version: getSchemaVersion(),
                entities: [dumpToDict(p0)],
            });
            await tInit;
            sockets[3].close(1006, "stalled-reconnect");
            const timedOutPush = timeoutClient.pushDelta(Delta.fromChanges([Change.update(p0, pUpdated)]));
            const timedOutExpect = expect(timedOutPush).rejects.toThrow("Reconnect timeout");
            await jest.advanceTimersByTimeAsync(200);
            await timedOutExpect;
            timeoutClient.dispose();

            // Pushing BEFORE initial handshake (not reconnecting) rejects immediately,
            // and disposing while initialize() is still pending rejects promptly.
            const pendingClient = new WebSocketSyncedStore({
                role: "receiver",
                url: "ws://localhost:9999/ws",
            });
            pendingClient.setStore(new InMemoryStore(indexConfigs));
            const pendingInit = pendingClient.initialize();
            await expect(
                pendingClient.pushDelta(Delta.fromChanges([Change.update(p0, pUpdated)])),
            ).rejects.toThrow("Transport not connected");
            pendingClient.dispose();
            await expect(pendingInit).rejects.toThrow("Disposed");
        } finally {
            client.dispose();
            (globalThis as any).WebSocket = OrigWS;
            jest.useRealTimers();
        }
    });

    it("enforces TS authority OT, awaits async onRemoteDelta, and handles inline ACKs", async () => {
        // 1. TS authority OT mode transforms stale client writes against history.
        const authStore = new InMemoryStore(indexConfigs);
        const p0 = new DummyPage({ id: "p1", parent_id: "", name: "v0" });
        const n0 = new DummyNote({ id: "n1", parent_id: "p1", testProp: "v0" });
        authStore.loadData([p0, n0]);

        const authTransport = new MockTransport();
        const authority = new WebSocketSyncedStore({ role: "authority", mode: "ot", transport: authTransport });
        authority.setStore(authStore);
        const initAuth = authority.initialize();
        authTransport.open();
        await initAuth;
        authTransport.sent.length = 0;

        // Authority updates p1 -> "server" (seq 1).
        const pSrv = p0.copy(); pSrv.name = "server";
        const dSrv = Delta.fromChanges([authStore.updateOne(pSrv)]);
        const authPush = authority.pushDelta(dSrv);

        // Stale client (base_seq=0) edits p1 -> "client" (collides) and n1 -> "kept" (disjoint).
        const pCli = p0.copy(); pCli.name = "client";
        const nCli = n0.copy(); nCli.testProp = "kept";
        authTransport.receive({
            type: "delta",
            seq: 1,
            base_seq: 0,
            delta: Delta.fromChanges([Change.update(p0, pCli), Change.update(n0, nCli)]).data,
        });
        expect((authStore.findOne({ id: "p1" }) as DummyPage).name).toBe("server");
        expect((authStore.findOne({ id: "n1" }) as DummyNote).testProp).toBe("kept");
        expect(authTransport.sent.find((m) => m.type === "ack")).toMatchObject({ seq: 1, server_seq: 1 });

        // Async onRemoteDelta failure on OT authority must NOT send an ACK and must
        // close the session so later frames cannot be ACKed over a history hole.
        authTransport.sent.length = 0;
        authority.setOnRemoteDelta(async () => {
            throw new Error("async validation failed");
        });
        const pFail = pSrv.copy(); pFail.name = "bad-async";
        authTransport.receive({
            type: "delta",
            seq: 2,
            base_seq: 1,
            delta: Delta.fromChanges([Change.update(pSrv, pFail)]).data,
        });
        await new Promise((r) => setTimeout(r, 0));
        expect(authTransport.sent).toEqual([]);
        expect(authTransport.isOpen).toBe(false);
        await expect(authPush).rejects.toThrow("Connection closed");
        authority.dispose();

        // 1b. Listener-triggered edit during remote delta apply carries updated base_seq,
        //     and applyDelta under OT conflict returns only the surviving delta.
        const reactiveStore = new InMemoryStore(indexConfigs);
        const reactiveTransport = new MockTransport();
        const reactiveRecv = new WebSocketSyncedStore({ role: "receiver", transport: reactiveTransport });
        reactiveRecv.setStore(reactiveStore);
        const rInit = reactiveRecv.initialize();
        reactiveTransport.open();
        reactiveTransport.receive({
            type: "full_state",
            seq: 0,
            schema_version: getSchemaVersion(),
            entities: [dumpToDict(p0), dumpToDict(n0)],
        });
        await rInit;
        reactiveStore.addOnChangesCallback((_delta, origin) => {
            if (origin !== reactiveRecv.origin) return;
            const page = reactiveStore.findOne({ id: "p1" }) as DummyPage | undefined;
            if (page && page.name === "server-v1") {
                const derived = page.copy();
                derived.name = "derived-after-v1";
                const d = Delta.fromChanges([reactiveStore.updateOne(derived)]);
                void reactiveRecv.pushDelta(d);
            }
        });
        const pSrv1 = p0.copy(); pSrv1.name = "server-v1";
        reactiveTransport.receive({
            type: "delta",
            seq: 1,
            base_seq: 0,
            delta: Delta.fromChanges([Change.update(p0, pSrv1)]).data,
        });
        const derivedMsg = reactiveTransport.sent.find((m) => m.type === "delta");
        expect(derivedMsg).toMatchObject({ type: "delta", base_seq: 1 });
        reactiveTransport.receive({ type: "ack", seq: derivedMsg.seq, server_seq: 1 });

        // applyDelta returns only surviving fields after OT conflict.
        const pBase = reactiveStore.findOne({ id: "p1" }) as DummyPage;
        const pBoth = pBase.copy(); pBoth.name = "cli-loses";
        const nBoth = (reactiveStore.findOne({ id: "n1" }) as DummyNote).copy(); nBoth.testProp = "cli-wins";
        const effectivePromise = reactiveRecv.applyDelta(
            Delta.fromChanges([Change.update(pBase, pBoth), Change.update(n0, nBoth)]),
        );
        const pushMsg = reactiveTransport.sent.filter((m) => m.type === "delta").pop();
        const pSrvWins = pBase.copy(); pSrvWins.name = "srv-wins";
        reactiveTransport.receive({
            type: "delta",
            seq: 2,
            base_seq: 1,
            delta: Delta.fromChanges([Change.update(pBase, pSrvWins)]).data,
        });
        reactiveTransport.receive({ type: "ack", seq: pushMsg.seq, server_seq: 2 });
        const effective = await effectivePromise;
        expect(effective.entityIds()).toEqual(["n1"]);
        expect((reactiveStore.findOne({ id: "p1" }) as DummyPage).name).toBe("srv-wins");
        reactiveRecv.dispose();

        // Stale async handler held across close & reconnect must NOT send ACK or
        // advance _authoritySeq on the replacement connection.
        const genStore = new InMemoryStore(indexConfigs);
        const genSockets: GenWebSocket[] = [];
        const OrigWS2 = (globalThis as any).WebSocket;
        class GenWebSocket {
            static OPEN = 1;
            readyState = 0;
            sent: any[] = [];
            onopen: (() => void) | null = null;
            onmessage: ((ev: { data: string }) => void) | null = null;
            onerror: (() => void) | null = null;
            onclose: ((ev: { code: number; reason: string }) => void) | null = null;
            constructor() { genSockets.push(this as any); }
            send(raw: string) { this.sent.push(JSON.parse(raw)); }
            close(code = 1000, reason = "") {
                if (this.readyState === 3) return;
                this.readyState = 3;
                this.onclose?.({ code, reason });
            }
            emitOpen() { this.readyState = 1; this.onopen?.(); }
            emitMsg(msg: any) { this.onmessage?.({ data: JSON.stringify(msg) }); }
        }
        (globalThis as any).WebSocket = GenWebSocket;
        let releaseStaleDelta!: () => void;
        let holdNextDelta = false;
        const genClient = new WebSocketSyncedStore({
            role: "receiver",
            url: "ws://localhost:9999/gen",
            reconnectDelayMs: 5,
        });
        genClient.setStore(genStore);
        genClient.setOnRemoteDelta(async (delta) => {
            if (holdNextDelta) {
                holdNextDelta = false;
                await new Promise<void>((r) => { releaseStaleDelta = r; });
            }
            genStore.applyDelta(delta, genClient.origin, true);
        });
        try {
            const gInit = genClient.initialize();
            genSockets[0].emitOpen();
            genSockets[0].emitMsg({
                type: "full_state",
                seq: 0,
                schema_version: getSchemaVersion(),
                entities: [dumpToDict(p0)],
            });
            await gInit;

            // Start an async delta on socket 0 with seq=99: while handler is pending,
            // authoritySeq must NOT claim seq=99 yet. Then drop socket 0 before it finishes.
            holdNextDelta = true;
            const pStale = p0.copy(); pStale.name = "from-old-session";
            genSockets[0].emitMsg({
                type: "delta",
                seq: 99,
                base_seq: 0,
                delta: Delta.fromChanges([Change.update(p0, pStale)]).data,
            });
            expect(genClient.authoritySeq).toBe(0);
            genSockets[0].close(1006, "drop");

            // Wait for reconnect socket 1 and hydrate with seq=1.
            await new Promise((r) => setTimeout(r, 20));
            expect(genSockets).toHaveLength(2);
            genSockets[1].emitOpen();
            genSockets[1].emitMsg({
                type: "full_state",
                seq: 1,
                schema_version: getSchemaVersion(),
                entities: [dumpToDict(p0)],
            });
            await new Promise((r) => setTimeout(r, 5));
            expect(genClient.authoritySeq).toBe(1);

            // Releasing the stale handler from socket 0 must NOT send an ACK on socket 1
            // or overwrite authoritySeq.
            releaseStaleDelta();
            await new Promise((r) => setTimeout(r, 5));
            expect(genSockets[1].sent).toEqual([]);
            expect(genClient.authoritySeq).toBe(1);
        } finally {
            genClient.dispose();
            (globalThis as any).WebSocket = OrigWS2;
        }

        // 2. Async setOnRemoteDelta: initialize() and ACK wait until handler resolves;
        //    inline synchronous ACK during transport.send() resolves pushDelta immediately.
        const asyncStore = new InMemoryStore(indexConfigs);
        let releaseRemote!: () => void;
        let resolvedInit = false;
        let inlineOpen = true;
        const inlineTransport: SyncTransport = {
            get isOpen() { return inlineOpen; },
            onOpen: null,
            onMessage: null,
            onError: null,
            onClose: null,
            send(raw: string) {
                const msg = JSON.parse(raw);
                sentByAsync.push(msg);
                if (msg.type === "delta") {
                    inlineTransport.onMessage?.(JSON.stringify({ type: "ack", seq: msg.seq, server_seq: 1 }));
                }
            },
            close() { inlineOpen = false; },
        };
        const sentByAsync: any[] = [];
        const asyncRecv = new WebSocketSyncedStore({ role: "receiver", transport: inlineTransport });
        asyncRecv.setStore(asyncStore);
        asyncRecv.setOnRemoteDelta(async (delta) => {
            await new Promise<void>((r) => { releaseRemote = r; });
            asyncStore.applyDelta(delta, asyncRecv.origin, true);
        });
        const asyncInit = asyncRecv.initialize().then(() => { resolvedInit = true; });
        inlineTransport.onOpen?.();
        inlineTransport.onMessage?.(JSON.stringify({
            type: "full_state",
            seq: 0,
            schema_version: getSchemaVersion(),
            entities: [dumpToDict(p0)],
        }));
        await Promise.resolve();
        expect(resolvedInit).toBe(false);
        releaseRemote();
        await asyncInit;
        expect(resolvedInit).toBe(true);
        expect(asyncStore.findOne({ id: "p1" })).toBeDefined();

        // Delta ACK waits for async onRemoteDelta.
        const pNext = p0.copy(); pNext.name = "async-srv";
        inlineTransport.onMessage?.(JSON.stringify({
            type: "delta",
            seq: 1,
            base_seq: 0,
            delta: Delta.fromChanges([Change.update(p0, pNext)]).data,
        }));
        await Promise.resolve();
        expect(sentByAsync.filter((m) => m.type === "ack")).toHaveLength(0);
        releaseRemote();
        await new Promise((r) => setTimeout(r, 0));
        expect(sentByAsync.filter((m) => m.type === "ack")).toEqual([{ type: "ack", seq: 1 }]);
        expect((asyncStore.findOne({ id: "p1" }) as DummyPage).name).toBe("async-srv");

        // Synchronous inline ACK inside transport.send() resolves immediately.
        const pInline = pNext.copy(); pInline.name = "inline-ack";
        await asyncRecv.pushDelta(Delta.fromChanges([Change.update(pNext, pInline)]));
        asyncRecv.dispose();
    });

    it("converges deterministically between a TS WebSocketSyncedStore receiver and a Python WebSocketSyncService authority", async () => {
        const venvPython = path.resolve(__dirname, "../../../../../dev_venv/bin/python");
        const pythonBin = fs.existsSync(venvPython) ? venvPython : "python3";

        const pyDriver = `
import asyncio, json, sys
from sivkit import Entity, entity_type
from sivkit.storage.in_memory_store import InMemoryStore
from sivkit.storage.websocket_sync_service import WebSocketSyncService

@entity_type
class DummyPage(Entity):
    name: str = ""

async def main():
    store = InMemoryStore()
    store.insert_one(DummyPage(id="p1", parent_id="", name="v0"))
    in_q = asyncio.Queue()
    ready = asyncio.Event()

    async def ws_send(msg):
        sys.stdout.write(json.dumps({"event": "send", "msg": msg}) + "\\n")
        sys.stdout.flush()

    async def ws_recv():
        return await in_q.get()

    sync = WebSocketSyncService(store, role="authority", on_ready=ready.set)
    task = asyncio.create_task(sync.run(ws_send, ws_recv))

    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader()
    protocol = asyncio.StreamReaderProtocol(reader)
    await loop.connect_read_pipe(lambda: protocol, sys.stdin)

    try:
        while True:
            raw = await reader.readline()
            if not raw:
                break
            cmd = json.loads(raw.decode())
            op = cmd["op"]
            if op == "deliver":
                in_q.put_nowait(cmd["msg"])
            elif op == "update":
                store.update_one(DummyPage(id=cmd["id"], parent_id="", name=cmd["name"]))
            elif op == "snapshot":
                for _ in range(5):
                    await asyncio.sleep(0)
                snap = {e.id: e.name for e in store.find()}
                sys.stdout.write(json.dumps({"event": "snapshot", "entities": snap}) + "\\n")
                sys.stdout.flush()
            elif op == "quit":
                break
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

asyncio.run(main())
`;

        const proc = spawn(pythonBin, ["-u", "-c", pyDriver], {
            stdio: ["pipe", "pipe", "pipe"],
        });
        let stderr = "";
        proc.stderr.on("data", (chunk) => { stderr += chunk.toString(); });

        const rl = readline.createInterface({ input: proc.stdout });
        const pyOutQueue: any[] = [];
        const pyWaiters: Array<{ resolve: (ev: any) => void; reject: (err: Error) => void }> = [];
        let childError: Error | null = null;
        const failWaiters = (err: Error) => {
            childError = err;
            while (pyWaiters.length > 0) {
                pyWaiters.shift()!.reject(err);
            }
        };
        proc.on("error", (err) => failWaiters(new Error(`Python driver error: ${err.message}\n${stderr}`)));
        proc.on("exit", (code, signal) => {
            if (pyWaiters.length > 0) {
                failWaiters(new Error(`Python driver exited (${code ?? signal}): ${stderr}`));
            }
        });
        rl.on("line", (line) => {
            const parsed = JSON.parse(line);
            const waiter = pyWaiters.shift();
            if (waiter) waiter.resolve(parsed);
            else pyOutQueue.push(parsed);
        });

        const nextPyEvent = (): Promise<any> =>
            pyOutQueue.length > 0
                ? Promise.resolve(pyOutQueue.shift())
                : childError
                  ? Promise.reject(childError)
                  : new Promise((resolve, reject) => pyWaiters.push({ resolve, reject }));

        const sendCmd = (cmd: object) => {
            proc.stdin.write(JSON.stringify(cmd) + "\n");
        };

        const transport = new MockTransport();
        const tsStore = new InMemoryStore(indexConfigs);
        const receiver = new WebSocketSyncedStore({ role: "receiver", transport });
        receiver.setStore(tsStore);

        const tsSnapshot = () => {
            const out: Record<string, string> = {};
            for (const e of tsStore.find({})) out[e.id] = (e as DummyPage).name;
            return out;
        };

        const flushPair = async () => {
            // Drain all messages both directions until Python reports a snapshot after settling.
            for (let round = 0; round < 10; round++) {
                while (transport.sent.length > 0) {
                    const msg = transport.sent.shift();
                    sendCmd({ op: "deliver", msg });
                }
                sendCmd({ op: "snapshot" });
                let snap: Record<string, string> | null = null;
                while (snap === null) {
                    const ev = await nextPyEvent();
                    if (ev.event === "send") {
                        transport.receive(ev.msg);
                    } else if (ev.event === "snapshot") {
                        snap = ev.entities;
                    }
                }
                if (transport.sent.length === 0) return snap;
            }
            throw new Error(`Cross-language sync did not quiesce. stderr=${stderr}`);
        };

        try {
            const initPromise = receiver.initialize();
            transport.open();
            const firstEv = await nextPyEvent();
            expect(firstEv.event).toBe("send");
            expect(firstEv.msg.type).toBe("full_state");
            transport.receive(firstEv.msg);
            await initPromise;
            expect(tsSnapshot()).toEqual({ p1: "v0" });

            // 1. Pipelined TS pushes vs unseen Python authority update.
            sendCmd({ op: "update", id: "p1", name: "py-srv" });
            const p0 = tsStore.findOne({ id: "p1" }) as DummyPage;
            const p1a = p0.copy(); p1a.name = "ts-1";
            const d1 = Delta.fromChanges([tsStore.updateOne(p1a)]);
            const push1 = receiver.pushDelta(d1);

            const p1b = p1a.copy(); p1b.name = "ts-2";
            const p2 = new DummyPage({ id: "p2", parent_id: "", name: "ts-added" });
            const d2 = Delta.fromChanges([tsStore.updateOne(p1b), tsStore.insertOne(p2)]);
            const push2 = receiver.pushDelta(d2);

            const pySnap1 = await flushPair();
            await Promise.all([push1, push2]);
            expect(pySnap1).toEqual({ p1: "py-srv", p2: "ts-added" });
            expect(tsSnapshot()).toEqual(pySnap1);

            // 2. Scenario Y: TS pushes stale C1, receives S2 from Python, then pushes C2 before ACK(C1).
            sendCmd({ op: "update", id: "p1", name: "py-srv2" });
            const cur = tsStore.findOne({ id: "p1" }) as DummyPage;
            const stale = cur.copy(); stale.name = "ts-stale";
            const pushStale = receiver.pushDelta(Delta.fromChanges([tsStore.updateOne(stale)]));
            // Receive S2 from Python BEFORE delivering TS's pushStale to Python.
            const s2Ev = await nextPyEvent();
            expect(s2Ev.event).toBe("send");
            expect(s2Ev.msg.type).toBe("delta");
            transport.receive(s2Ev.msg);
            expect((tsStore.findOne({ id: "p1" }) as DummyPage).name).toBe("py-srv2");

            // Now TS makes fresh edit C2 on top of S2.
            const afterS2 = tsStore.findOne({ id: "p1" }) as DummyPage;
            const fresh = afterS2.copy(); fresh.name = "ts-fresh";
            const pushFresh = receiver.pushDelta(Delta.fromChanges([tsStore.updateOne(fresh)]));

            const pySnap2 = await flushPair();
            await Promise.all([pushStale, pushFresh]);
            expect(pySnap2).toEqual({ p1: "ts-fresh", p2: "ts-added" });
            expect(tsSnapshot()).toEqual(pySnap2);

            // 3. Delete-vs-update race: TS deletes p1 while Python updates p1 -> server wins.
            sendCmd({ op: "update", id: "p1", name: "py-kept" });
            const delPush = receiver.pushDelta(
                Delta.fromChanges([tsStore.removeOne(tsStore.findOne({ id: "p1" })!)])
            );
            const pySnap3 = await flushPair();
            await delPush;
            expect(pySnap3).toEqual({ p1: "py-kept", p2: "ts-added" });
            expect(tsSnapshot()).toEqual(pySnap3);
        } finally {
            receiver.dispose();
            sendCmd({ op: "quit" });
            rl.close();
            proc.kill();
        }
    });
});
