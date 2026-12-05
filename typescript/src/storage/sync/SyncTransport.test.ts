import {
    createDataChannelTextDeframer,
    createDataChannelTextSender,
    dataChannelTransport,
} from './SyncTransport';

type Listener = (event: any) => void;

class FakeDataChannel {
    readyState: RTCDataChannelState = 'open';
    bufferedAmount = 0;
    bufferedAmountLowThreshold = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;

    readonly sentFrames: string[] = [];
    private listeners = new Map<string, Set<Listener>>();
    peer: FakeDataChannel | null = null;
    private readonly maxFrameChars: number;
    private readonly simulateBackpressure: boolean;

    constructor(opts: { maxFrameChars?: number; simulateBackpressure?: boolean } = {}) {
        this.maxFrameChars = opts.maxFrameChars ?? 32 * 1024;
        this.simulateBackpressure = opts.simulateBackpressure ?? false;
    }

    addEventListener(type: string, cb: Listener): void {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(cb);
    }

    removeEventListener(type: string, cb: Listener): void {
        this.listeners.get(type)?.delete(cb);
    }

    send(data: string): void {
        if (this.readyState !== 'open') throw new Error('channel not open');
        if (data.length > this.maxFrameChars) {
            throw new Error(`SCTP frame exceeded max size (${data.length} > ${this.maxFrameChars})`);
        }
        this.sentFrames.push(data);
        if (this.simulateBackpressure) {
            this.bufferedAmount += data.length;
        }
        this.peer?.onmessage?.({ data });
    }

    flushBuffer(): void {
        this.bufferedAmount = 0;
        for (const cb of [...(this.listeners.get('bufferedamountlow') ?? [])]) {
            cb({});
        }
    }

    close(): void {
        if (this.readyState === 'closed') return;
        this.readyState = 'closed';
        this.onclose?.();
        for (const cb of [...(this.listeners.get('close') ?? [])]) {
            cb({});
        }
    }
}

function linkedChannels(opts?: { maxFrameChars?: number; simulateBackpressure?: boolean }) {
    const a = new FakeDataChannel(opts);
    const b = new FakeDataChannel(opts);
    a.peer = b;
    b.peer = a;
    return [a, b] as const;
}

describe('SyncTransport RTCDataChannel text chunking', () => {
    it('chunks oversized payloads with backpressure while preserving FIFO order, emojis, and small pass-through', () => {
        const [txCh, rxCh] = linkedChannels({ maxFrameChars: 20 * 1024, simulateBackpressure: true });
        const received: string[] = [];

        const sender = createDataChannelTextSender(txCh as unknown as RTCDataChannel, {
            chunkSize: 16 * 1024,
            highWaterMark: 64 * 1024,
            lowWaterMark: 16 * 1024,
        });
        const deframer = createDataChannelTextDeframer((msg) => received.push(msg));
        rxCh.onmessage = (event) => deframer.push(event.data);

        // 1. Small JSON passes through verbatim without chunk headers.
        const small = JSON.stringify({ type: 'ack', seq: 1 });
        sender.send(small);
        expect(txCh.sentFrames).toEqual([small]);
        expect(received).toEqual([small]);

        // 2. Oversized >300 KiB JSON with emoji positioned right on a 16 KiB boundary,
        //    followed immediately by a small trailing delta that must stay in FIFO order.
        const pad = 'a'.repeat(16 * 1024 - 20);
        const oversized = JSON.stringify({
            type: 'full_state',
            seq: 2,
            items: Array.from({ length: 20 }, (_, i) => `${pad}🚀item-${i}`),
        });
        expect(oversized.length).toBeGreaterThan(300 * 1024);
        const trailingDelta = JSON.stringify({ type: 'delta', seq: 3 });

        sender.send(oversized);
        sender.send(trailingDelta);

        // Backpressure should have paused partway through, so neither message has completed yet.
        expect(received).toHaveLength(1);
        expect(txCh.bufferedAmount).toBeGreaterThan(64 * 1024);

        // Drain the SCTP buffer until all queued frames are delivered.
        let flushes = 0;
        while (received.length < 3 && flushes < 50) {
            txCh.flushBuffer();
            flushes += 1;
        }

        expect(received).toEqual([small, oversized, trailingDelta]);
        expect(JSON.parse(received[1])).toEqual(JSON.parse(oversized));

        // 3. A short payload that happens to start with the chunk prefix round-trips losslessly.
        const tricky = '\x1eS:literal-prefix';
        sender.send(tricky);
        txCh.flushBuffer();
        expect(received[3]).toBe(tricky);

        sender.dispose();
        deframer.clear();
    });

    it('wires transparent chunking into dataChannelTransport end-to-end', () => {
        const [a, b] = linkedChannels({ maxFrameChars: 20 * 1024 });
        const ta = dataChannelTransport(a as unknown as RTCDataChannel);
        const tb = dataChannelTransport(b as unknown as RTCDataChannel);
        const got: string[] = [];
        tb.onMessage = (msg) => got.push(msg);

        const big = JSON.stringify({ type: 'full_state', blob: 'x'.repeat(280 * 1024) });
        ta.send(big);
        expect(got).toEqual([big]);
        expect(a.sentFrames.length).toBeGreaterThan(16);

        ta.close();
        tb.close();
    });
});
