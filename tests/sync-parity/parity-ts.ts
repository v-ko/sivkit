/**
 * Sync & OT parity runner — TypeScript side.
 *
 * Verifies `transformClientDelta`, `WebSocketSyncedStore` Jupiter OT convergence,
 * and `SyncTransport` chunked DataChannel text framing against `fixtures/sync-cases.json`.
 */

import { strictEqual } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Delta, type DeltaData } from "../../typescript/src/model/Delta";
import {
    Entity,
    type EntityData,
    type SerializedEntityData,
    dumpToDict,
    entityType,
    loadFromDict,
} from "../../typescript/src/model/Entity";
import { InMemoryStore } from "../../typescript/src/storage/domain-store/InMemoryStore";
import {
    type SyncTransport,
    createDataChannelTextDeframer,
    createDataChannelTextSender,
} from "../../typescript/src/storage/sync/SyncTransport";
import {
    WebSocketSyncedStore,
    transformClientDelta,
} from "../../typescript/src/storage/sync/WebSocketSyncedStore";
import { buildHashTree } from "../../typescript/src/storage/version-control/HashTree";
import { canonicalJson } from "../../typescript/src/util/canonicalJson";

interface TestPageData extends EntityData {
    name: string;
    extra: string;
    note: string | null;
}

@entityType("TestPage")
class TestPage extends Entity<TestPageData> {
    constructor(data: TestPageData) {
        super(data);
    }
}

class ControlledTransport implements SyncTransport {
    isOpen = true;
    onOpen: (() => void) | null = null;
    onMessage: ((data: string) => void) | null = null;
    onError: (() => void) | null = null;
    onClose: ((code: number, reason: string) => void) | null = null;
    outbound: string[] = [];
    autoDeliverFullStateTo: ControlledTransport | null = null;

    send(data: string): void {
        if (this.autoDeliverFullStateTo) {
            const parsed = JSON.parse(data);
            if (parsed.type === "full_state") {
                const target = this.autoDeliverFullStateTo;
                queueMicrotask(() => target.onMessage?.(data));
                return;
            }
        }
        this.outbound.push(data);
    }

    close(): void {
        this.isOpen = false;
    }
}

function tick(): Promise<void> {
    return new Promise((r) => setTimeout(r, 0));
}

function sortedEntities(store: InMemoryStore): SerializedEntityData[] {
    return Array.from(store.find())
        .map((e) => dumpToDict(e))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

async function runSessionCase(testCase: any): Promise<string> {
    const authStore = new InMemoryStore();
    for (const ent of testCase.initial_entities) {
        authStore.insertOne(loadFromDict(structuredClone(ent)));
    }
    const rxStore = new InMemoryStore();

    const authTransport = new ControlledTransport();
    const rxTransport = new ControlledTransport();
    authTransport.autoDeliverFullStateTo = rxTransport;

    const authSync = new WebSocketSyncedStore({ role: "authority", transport: authTransport });
    const rxSync = new WebSocketSyncedStore({ role: "receiver", transport: rxTransport });
    authSync.setStore(authStore);
    rxSync.setStore(rxStore);

    const initRx = rxSync.initialize();
    const initAuth = authSync.initialize();
    authTransport.onOpen?.();
    rxTransport.onOpen?.();
    await Promise.all([initAuth, initRx]);

    const pushPromises: Promise<void>[] = [];
    try {
        for (const step of testCase.steps) {
            if (step.op === "authority_edit") {
                const d = new Delta(structuredClone(step.delta));
                authStore.applyDelta(d);
                pushPromises.push(authSync.pushDelta(d));
                await tick();
            } else if (step.op === "receiver_edit") {
                const d = new Delta(structuredClone(step.delta));
                rxStore.applyDelta(d);
                pushPromises.push(rxSync.pushDelta(d));
                await tick();
            } else if (step.op === "deliver_to_receiver") {
                for (let i = 0; i < step.count && authTransport.outbound.length > 0; i++) {
                    rxTransport.onMessage?.(authTransport.outbound.shift()!);
                    await tick();
                }
            } else if (step.op === "deliver_to_authority") {
                for (let i = 0; i < step.count && rxTransport.outbound.length > 0; i++) {
                    authTransport.onMessage?.(rxTransport.outbound.shift()!);
                    await tick();
                }
            } else {
                throw new Error(`Unknown step op: ${step.op}`);
            }
        }

        // Drain any remaining ACKs.
        for (let round = 0; round < 10; round++) {
            let progressed = false;
            while (authTransport.outbound.length > 0) {
                rxTransport.onMessage?.(authTransport.outbound.shift()!);
                progressed = true;
            }
            while (rxTransport.outbound.length > 0) {
                authTransport.onMessage?.(rxTransport.outbound.shift()!);
                progressed = true;
            }
            await tick();
            if (!progressed) break;
        }

        // Every pushed delta MUST have been ACKed cleanly without error.
        await Promise.all(pushPromises);
        strictEqual(authTransport.outbound.length, 0, "undelivered authority frames remain");
        strictEqual(rxTransport.outbound.length, 0, "undelivered receiver frames remain");

        const expected = canonicalJson(
            [...testCase.expected_entities].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
        );
        strictEqual(canonicalJson(sortedEntities(authStore)), expected, "authority state mismatch");
        strictEqual(canonicalJson(sortedEntities(rxStore)), expected, "receiver state mismatch");

        const authHash = (await buildHashTree(authStore)).rootHash();
        const rxHash = (await buildHashTree(rxStore)).rootHash();
        strictEqual(authHash, rxHash, "authority/receiver root hash mismatch");
        const authTx = (authSync as any)._txSeq as number;
        const authAcked = (authSync as any)._receiverAckedSeq as number;
        const rxAuthSeq = (rxSync as any)._authoritySeq as number;
        strictEqual(authAcked, authTx, "authority acked seq mismatch");
        strictEqual(rxAuthSeq, authTx, "receiver authority seq mismatch");
        return `${authHash}:authTx=${authTx}:acked=${authAcked}:rxAuthSeq=${rxAuthSeq}`;
    } finally {
        authSync.dispose();
        rxSync.dispose();
    }
}

function runFramingCase(testCase: any): string {
    const payload: string =
        typeof testCase.payload === "string"
            ? testCase.payload
            : "a".repeat(testCase.repeat_prefix_len) + testCase.suffix;

    const sent: string[] = [];
    const fakeChannel = {
        readyState: "open",
        bufferedAmount: 0,
        bufferedAmountLowThreshold: 0,
        send: (data: string) => sent.push(data),
        addEventListener: () => {},
        removeEventListener: () => {},
    } as unknown as RTCDataChannel;

    const sender = createDataChannelTextSender(fakeChannel, { chunkSize: testCase.chunk_size });
    sender.send(payload);
    sender.dispose();

    const received: string[] = [];
    const deframer = createDataChannelTextDeframer((msg) => received.push(msg));
    for (const f of sent) deframer.push(f);
    strictEqual(received.length, 1);
    strictEqual(received[0], payload);
    return canonicalJson(sent);
}

async function main() {
    const here = dirname(fileURLToPath(import.meta.url));
    const fixturePath = process.argv[2]
        ? resolve(process.argv[2])
        : resolve(here, "fixtures", "sync-cases.json");
    const data = JSON.parse(readFileSync(fixturePath, "utf-8"));

    for (const tc of data.transform_cases) {
        let transformed = new Delta(structuredClone(tc.client_delta) as DeltaData);
        for (const srv of tc.server_deltas) {
            transformed = transformClientDelta(transformed, new Delta(structuredClone(srv) as DeltaData));
        }
        const actual = canonicalJson(transformed.data);
        const expected = canonicalJson(tc.expected);
        strictEqual(actual, expected, `transform ${tc.name} mismatch`);
        console.log(`Transform: ${tc.name}:${actual}`);
    }

    for (const sc of data.session_cases) {
        const rootHash = await runSessionCase(sc);
        console.log(`Session: ${sc.name}:${rootHash}`);
    }

    for (const fc of data.framing_cases) {
        const wire = runFramingCase(fc);
        console.log(`Framing: ${fc.name}:${wire}`);
    }

    console.log("PASS: sync-parity-ts");
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
