import { Delta } from "../../model/Delta";
import { InMemoryStore } from "../domain-store/InMemoryStore";
import { DummyPage, indexConfigs } from "../test-utils";
import { dataChannelTransport, WebSocketSyncService } from "./WebSocketSyncService";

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

describe("WebSocketSyncService over dataChannelTransport", () => {
    it("hydrates and syncs deltas bidirectionally on an already-open data channel", async () => {
        const [authCh, recvCh] = fakeDataChannelPair();
        const authStore = new InMemoryStore(indexConfigs);
        const recvStore = new InMemoryStore(indexConfigs);
        authStore.insertOne(new DummyPage({ id: "a1", parent_id: "", name: "from authority" }));

        let recvDisconnected = false;
        const authority = new WebSocketSyncService({
            role: "authority",
            transport: dataChannelTransport(authCh),
        });
        const receiver = new WebSocketSyncService({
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
            if (origin !== "remote") pushedDelta = delta;
        });
        recvStore.insertOne(new DummyPage({ id: "r1", parent_id: "", name: "from phone" }));
        await receiver.pushDelta(pushedDelta!);
        expect((authStore.findOne({ id: "r1" }) as DummyPage)?.name).toBe("from phone");

        // Closing authority notifies receiver's onDisconnected.
        authority.dispose();
        await new Promise((r) => setTimeout(r, 10));
        expect(recvDisconnected).toBe(true);
    });
});
