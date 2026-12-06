/**
 * Minimal transport interface for store sync (WebSocket or RTCDataChannel).
 */

export interface SyncTransport {
    readonly isOpen: boolean;
    onOpen: (() => void) | null;
    onMessage: ((data: string) => void) | null;
    onError: (() => void) | null;
    onClose: ((code: number, reason: string) => void) | null;
    send(data: string): void;
    close(code?: number, reason?: string): void;
}

export function webSocketTransport(url: string, protocols?: string[]): SyncTransport {
    const ws = new WebSocket(url, protocols);
    const transport: SyncTransport = {
        get isOpen() {
            return ws.readyState === WebSocket.OPEN;
        },
        onOpen: null,
        onMessage: null,
        onError: null,
        onClose: null,
        send(data: string) {
            ws.send(data);
        },
        close(code?: number, reason?: string) {
            ws.close(code, reason);
        },
    };
    ws.onopen = () => transport.onOpen?.();
    ws.onmessage = (event) => transport.onMessage?.(typeof event.data === 'string' ? event.data : String(event.data));
    ws.onerror = () => transport.onError?.();
    ws.onclose = (event) => transport.onClose?.(event.code, event.reason);
    return transport;
}

export const DEFAULT_DC_TEXT_CHUNK_SIZE = 16 * 1024;
const DEFAULT_DC_HIGH_WATER_MARK = 256 * 1024;
const DEFAULT_DC_LOW_WATER_MARK = 64 * 1024;
const DEFAULT_MAX_CHUNKS_PER_MESSAGE = 4096;
const DEFAULT_MAX_ASSEMBLED_CHARS = 64 * 1024 * 1024;
const DEFAULT_MAX_IN_FLIGHT_MESSAGES = 32;
const CHUNK_PREFIX = '\x1eS:';

export interface DataChannelTextFramerOptions {
    chunkSize?: number;
    highWaterMark?: number;
    lowWaterMark?: number;
    maxChunksPerMessage?: number;
    maxAssembledChars?: number;
}

export interface DataChannelTextDeframerOptions {
    maxChunksPerMessage?: number;
    maxAssembledChars?: number;
    maxInFlightMessages?: number;
    onError?: (reason: string) => void;
}

export interface DataChannelTextSender {
    send(data: string): void;
    dispose(): void;
}

export interface DataChannelTextDeframer {
    push(raw: string): void;
    clear(): void;
}

function splitStringChunks(data: string, chunkSize: number): string[] {
    const parts: string[] = [];
    let offset = 0;
    while (offset < data.length) {
        let end = Math.min(offset + chunkSize, data.length);
        // Never split a UTF-16 surrogate pair across SCTP messages.
        if (end < data.length && end - offset > 1) {
            const last = data.charCodeAt(end - 1);
            if (last >= 0xd800 && last <= 0xdbff) {
                end -= 1;
            }
        }
        parts.push(data.slice(offset, end));
        offset = end;
    }
    if (parts.length === 0) parts.push('');
    return parts;
}

/**
 * Sends arbitrarily large strings over an RTCDataChannel without hitting SCTP
 * maxMessageSize limits (64-256 KiB across browsers). Short strings pass
 * through verbatim; oversized strings are chunked with bufferedAmount
 * backpressure while preserving strict FIFO message order.
 */
export function createDataChannelTextSender(
    channel: RTCDataChannel,
    opts: DataChannelTextFramerOptions = {},
): DataChannelTextSender {
    const chunkSize = Math.max(256, opts.chunkSize ?? DEFAULT_DC_TEXT_CHUNK_SIZE);
    const highWaterMark = Math.max(chunkSize, opts.highWaterMark ?? DEFAULT_DC_HIGH_WATER_MARK);
    const lowWaterMark = Math.min(highWaterMark, Math.max(0, opts.lowWaterMark ?? DEFAULT_DC_LOW_WATER_MARK));
    const maxChunks = opts.maxChunksPerMessage ?? DEFAULT_MAX_CHUNKS_PER_MESSAGE;
    const maxChars = opts.maxAssembledChars ?? DEFAULT_MAX_ASSEMBLED_CHARS;

    const queue: string[] = [];
    let head = 0;
    let nextId = 0;
    let disposed = false;

    const drain = (fromEvent: boolean) => {
        while (!disposed && head < queue.length) {
            if (channel.readyState !== 'open') {
                if (channel.readyState === 'closing' || channel.readyState === 'closed') {
                    dispose();
                }
                return;
            }
            if ((channel.bufferedAmount ?? 0) > highWaterMark) {
                try {
                    channel.bufferedAmountLowThreshold = lowWaterMark;
                } catch {
                    // Some environments/mocks expose bufferedAmountLowThreshold read-only.
                }
                return;
            }
            const frame = queue[head++];
            if (fromEvent) {
                try {
                    channel.send(frame);
                } catch {
                    dispose();
                    return;
                }
            } else {
                channel.send(frame);
            }
        }
        if (head >= queue.length) {
            queue.length = 0;
            head = 0;
        } else if (head >= 64 && head * 2 >= queue.length) {
            queue.splice(0, head);
            head = 0;
        }
    };

    const onBufferedAmountLow = () => drain(true);
    const onClose = () => dispose();

    channel.addEventListener?.('bufferedamountlow', onBufferedAmountLow);
    channel.addEventListener?.('close', onClose);

    const dispose = () => {
        if (disposed) return;
        disposed = true;
        queue.length = 0;
        head = 0;
        channel.removeEventListener?.('bufferedamountlow', onBufferedAmountLow);
        channel.removeEventListener?.('close', onClose);
    };

    return {
        send(data: string) {
            if (disposed) return;
            if (data.length > maxChars) {
                throw new RangeError(
                    `Message length ${data.length} exceeds maxAssembledChars (${maxChars})`,
                );
            }
            const needsFraming = data.length > chunkSize || data.startsWith(CHUNK_PREFIX);
            if (!needsFraming && head >= queue.length && (channel.bufferedAmount ?? 0) <= highWaterMark) {
                channel.send(data);
                return;
            }
            if (!needsFraming) {
                queue.push(data);
            } else {
                const parts = splitStringChunks(data, chunkSize);
                const total = parts.length;
                if (total > maxChunks) {
                    throw new RangeError(
                        `Message requires ${total} chunks at chunkSize=${chunkSize}, exceeding maxChunksPerMessage (${maxChunks})`,
                    );
                }
                const id = (++nextId).toString(36);
                for (let i = 0; i < total; i++) {
                    queue.push(`${CHUNK_PREFIX}${id}:${i}/${total}:${parts[i]}`);
                }
            }
            drain(false);
        },
        dispose,
    };
}

/**
 * Reassembles chunked text frames produced by `createDataChannelTextSender`,
 * passing unframed strings through untouched. Enforces chunk-count, assembled-size,
 * and concurrent-assembly bounds to prevent peer-controlled heap exhaustion.
 */
export function createDataChannelTextDeframer(
    onMessage: (data: string) => void,
    limits: DataChannelTextDeframerOptions = {},
): DataChannelTextDeframer {
    const maxChunks = limits.maxChunksPerMessage ?? DEFAULT_MAX_CHUNKS_PER_MESSAGE;
    const maxChars = limits.maxAssembledChars ?? DEFAULT_MAX_ASSEMBLED_CHARS;
    const maxInFlight = limits.maxInFlightMessages ?? DEFAULT_MAX_IN_FLIGHT_MESSAGES;
    const onError = limits.onError;
    const maxAbortedIds = Math.max(maxInFlight * 2, 16);

    const inFlight = new Map<string, { parts: Map<number, string>; totalChars: number; total: number }>();
    const abortedIds = new Set<string>();

    const markAborted = (id: string, reason: string) => {
        inFlight.delete(id);
        if (abortedIds.size >= maxAbortedIds) {
            const oldest = abortedIds.values().next().value;
            if (oldest !== undefined) abortedIds.delete(oldest);
        }
        abortedIds.add(id);
        onError?.(reason);
    };

    return {
        push(raw: string) {
            if (!raw.startsWith(CHUNK_PREFIX)) {
                if (raw.length > maxChars) {
                    onError?.(`Unframed message length ${raw.length} exceeds maxAssembledChars (${maxChars})`);
                    return;
                }
                onMessage(raw);
                return;
            }
            const idEnd = raw.indexOf(':', CHUNK_PREFIX.length);
            if (idEnd <= CHUNK_PREFIX.length) {
                onError?.('Malformed chunk header: missing message id');
                return;
            }
            const slash = raw.indexOf('/', idEnd + 1);
            if (slash <= idEnd + 1) {
                onError?.('Malformed chunk header: missing chunk index/total separator');
                return;
            }
            const payloadSep = raw.indexOf(':', slash + 1);
            if (payloadSep <= slash + 1) {
                onError?.('Malformed chunk header: missing payload separator');
                return;
            }

            const id = raw.slice(CHUNK_PREFIX.length, idEnd);
            if (abortedIds.has(id)) return;

            const index = Number(raw.slice(idEnd + 1, slash));
            const total = Number(raw.slice(slash + 1, payloadSep));
            if (
                !Number.isInteger(index) ||
                !Number.isInteger(total) ||
                total < 1 ||
                total > maxChunks ||
                index < 0 ||
                index >= total
            ) {
                markAborted(id, `Invalid chunk header (${index}/${total}, maxChunks=${maxChunks})`);
                return;
            }
            const payload = raw.slice(payloadSep + 1);
            if (payload.length > maxChars) {
                markAborted(id, `Chunk payload length ${payload.length} exceeds maxAssembledChars (${maxChars})`);
                return;
            }

            let entry = inFlight.get(id);
            if (total === 1) {
                if (entry) {
                    markAborted(id, `Chunk total mismatch for message '${id}': expected ${entry.total}, got 1`);
                    return;
                }
                onMessage(payload);
                return;
            }
            if (!entry) {
                while (inFlight.size >= maxInFlight) {
                    const oldest = inFlight.keys().next().value;
                    if (oldest === undefined) break;
                    inFlight.delete(oldest);
                    onError?.(`Evicted incomplete in-flight message '${oldest}' (maxInFlight=${maxInFlight})`);
                }
                entry = { parts: new Map(), totalChars: 0, total };
                inFlight.set(id, entry);
            } else if (entry.total !== total) {
                markAborted(id, `Chunk total mismatch for message '${id}': expected ${entry.total}, got ${total}`);
                return;
            }
            if (!entry.parts.has(index)) {
                if (entry.totalChars + payload.length > maxChars) {
                    markAborted(id, `Assembled message '${id}' exceeds maxAssembledChars (${maxChars})`);
                    return;
                }
                entry.parts.set(index, payload);
                entry.totalChars += payload.length;
            }
            if (entry.parts.size === entry.total) {
                inFlight.delete(id);
                const ordered: string[] = [];
                for (let i = 0; i < entry.total; i++) {
                    const part = entry.parts.get(i);
                    if (part === undefined) return;
                    ordered.push(part);
                }
                onMessage(ordered.join(''));
            }
        },
        clear() {
            inFlight.clear();
            abortedIds.clear();
        },
    };
}

export function dataChannelTransport(channel: RTCDataChannel): SyncTransport {
    let onOpenCb: (() => void) | null = null;
    let onCloseCb: ((code: number, reason: string) => void) | null = null;
    let openNotified = false;
    let closeNotified = false;

    const sender = createDataChannelTextSender(channel);
    const deframer = createDataChannelTextDeframer(
        (data) => transport.onMessage?.(data),
        {
            onError: () => {
                transport.onError?.();
                transport.close();
            },
        },
    );

    const notifyOpen = () => {
        if (openNotified || !onOpenCb || channel.readyState !== 'open') return;
        openNotified = true;
        onOpenCb();
    };
    const notifyClose = () => {
        sender.dispose();
        deframer.clear();
        if (closeNotified || !onCloseCb) return;
        closeNotified = true;
        onCloseCb(1000, '');
    };

    const transport: SyncTransport = {
        get isOpen() {
            return channel.readyState === 'open';
        },
        get onOpen() {
            return onOpenCb;
        },
        set onOpen(cb: (() => void) | null) {
            onOpenCb = cb;
            // A data channel handed in may already be open before the service attaches handlers.
            if (cb && channel.readyState === 'open' && !openNotified) {
                queueMicrotask(notifyOpen);
            }
        },
        onMessage: null,
        onError: null,
        get onClose() {
            return onCloseCb;
        },
        set onClose(cb: ((code: number, reason: string) => void) | null) {
            onCloseCb = cb;
            if (cb && channel.readyState === 'closed' && !closeNotified) {
                queueMicrotask(notifyClose);
            }
        },
        send(data: string) {
            sender.send(data);
        },
        close() {
            sender.dispose();
            deframer.clear();
            channel.close();
        },
    };

    channel.onopen = notifyOpen;
    channel.onmessage = (event) =>
        deframer.push(typeof event.data === 'string' ? event.data : String(event.data));
    channel.onerror = () => transport.onError?.();
    channel.onclose = notifyClose;
    return transport;
}
