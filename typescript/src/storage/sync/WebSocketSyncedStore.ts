/**
 * Bidirectional WebSocket synced store.
 *
 * Operates as either **authority** (owns the canonical state, sends `full_state`
 * on connect) or **receiver** (expects `full_state` on connect, loads it into
 * the store).
 *
 * Tracks two independent sequence spaces:
 * - `_txSeq`: outgoing delta sequence for this side's pushes.
 * - `_authoritySeq`: last authority sequence incorporated on the receiver, sent
 *   as `base_seq` on client pushes (never incremented by local pushes).
 * - `_receiverAckedSeq` (authority): highest authority sequence ACKed by the
 *   receiver, used to prune `_deltaHistory`.
 *
 * In `ot` mode (default), implements Jupiter-style centralized OT (Nichols et
 * al., UIST 1995) adapted to entity/field deltas: authority folds
 * `transformClientDelta` sequentially across concurrent authority deltas, and
 * receivers apply incoming authority deltas while local pushes are in flight
 * via scratch-store peel-apply-transform-rebase.
 *
 * When constructed with a `url`, automatically reconnects after transient
 * disconnects (with exponential backoff) and reconciles via a diffed `full_state`
 * so live store listeners and UI projections update automatically.
 *
 * Wire protocol (JSON messages):
 *
 *     {"type": "full_state", "seq": <number>, "schema_version": <number>, "entities": [...]}
 *     {"type": "delta",      "seq": <number>, "base_seq": <number>, "delta": {DeltaData}}
 *     {"type": "ack",        "seq": <number>, "server_seq"?: <number>}
 */

import { getLogger } from "../../logging";
import { Change, ChangeData } from "../../model/Change";
import { Delta, DeltaData } from "../../model/Delta";
import { SerializedEntityData, getSchemaVersion, loadFromDict, dumpToDict } from "../../model/Entity";
import { InMemoryStore } from "../domain-store/InMemoryStore";
import { Origin } from "../domain-store/Origin";
import {
    SCHEMA_VERSION_MISMATCH_WS_CLOSE_CODE,
    SchemaMismatchPolicy,
    SchemaVersionMismatchError,
} from "../repository/VcsAdapter";
import { SyncUnknownError, SyncedStore } from "./SyncedStore";
import { SyncTransport, webSocketTransport } from "./SyncTransport";

export { dataChannelTransport, webSocketTransport } from "./SyncTransport";
export type { SyncTransport } from "./SyncTransport";

const log = getLogger('WebSocketSyncedStore');

const ACK_TIMEOUT_MS = 5000;
const DEFAULT_RECONNECT_DELAY_MS = 1000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 10000;
const DEFAULT_RECONNECT_PUSH_TIMEOUT_MS = 15000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10000;
const MAX_UNACKED_AUTHORITY_DELTAS = 1000;

export type WebSocketSyncedStoreRole = 'authority' | 'receiver';
export type WebSocketSyncMode = 'ot';

/** Close code the authority sends when it already serves another client. */
export const SESSION_ACTIVE_CLOSE_CODE = 4409;
/** Close code for unauthorized connections. */
export const UNAUTHORIZED_WS_CLOSE_CODE = 4401;
export { SCHEMA_VERSION_MISMATCH_WS_CLOSE_CODE, SchemaVersionMismatchError };

const FATAL_CLOSE_CODES = new Set<number>([
    UNAUTHORIZED_WS_CLOSE_CODE,
    SESSION_ACTIVE_CLOSE_CODE,
    SCHEMA_VERSION_MISMATCH_WS_CLOSE_CODE,
]);

export class WebSocketClosedError extends Error {
    constructor(public code: number, reason: string) {
        super(`WebSocket closed (${code})${reason ? `: ${reason}` : ''}`);
        this.name = 'WebSocketClosedError';
    }
}

export interface WebSocketSyncedStoreConfig {
    /** 'authority' sends full_state on connect; 'receiver' expects it. */
    role: WebSocketSyncedStoreRole;
    /** Conflict-resolution mode (defaults to 'ot'). */
    mode?: WebSocketSyncMode;
    /** WebSocket URL, e.g. "ws://localhost:8000/config/store/ws" */
    url?: string;
    /** Optional sub-protocols to pass to the WebSocket constructor. */
    protocols?: string[];
    /** Pre-created transport (e.g. from `dataChannelTransport`). */
    transport?: SyncTransport;
    /** How to handle a remote peer with a different schema version (defaults to 'reject'). */
    onSchemaMismatch?: SchemaMismatchPolicy;
    /** Auto-reconnect on transient close when `url` is configured (defaults to true for url, false for transport). */
    reconnect?: boolean;
    /** Initial reconnect delay in ms (defaults to 1000). */
    reconnectDelayMs?: number;
    /** Maximum reconnect backoff delay in ms (defaults to 10000). */
    maxReconnectDelayMs?: number;
    /** How long `pushDelta` waits while auto-reconnecting before rejecting (defaults to 15000 ms). */
    reconnectPushTimeoutMs?: number;
    /** Maximum time to wait for initial/reconnect handshake completion (defaults to 10000 ms). */
    handshakeTimeoutMs?: number;
    /** Called when an active connection closes. */
    onDisconnected?: () => void;
    /** Called with `true` after initial/reconnect handshake and `false` on disconnect. */
    onConnectionStateChanged?: (connected: boolean) => void;
}

interface PendingAck {
    effectiveDelta: Delta;
    resolve: (effectiveDelta: Delta) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout> | null;
}

interface QueuedReconnectPush {
    delta: Delta;
    resolve: (effectiveDelta: Delta) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

interface InFlightDelta {
    seq: number;
    delta: Delta;
}

class SyncPushError extends SyncUnknownError {
    constructor(message: string, public readonly effectiveDelta: Delta) {
        super(message);
        this.name = 'SyncUnknownError';
    }
}

type WsSyncMessage =
    | { type: 'full_state'; seq: number; schema_version: number; entities: SerializedEntityData[] }
    | { type: 'delta'; seq: number; base_seq: number; delta: DeltaData }
    | { type: 'ack'; seq: number; server_seq?: number };

function isCustomOpEntry(key: string, changeData: ChangeData): boolean {
    return key !== changeData[0];
}

function splitDelta(delta: Delta): [Delta, Delta] {
    const regular: DeltaData = {};
    const custom: DeltaData = {};
    for (const [key, cdata] of Object.entries(delta.data)) {
        if (isCustomOpEntry(key, cdata)) {
            custom[key] = cdata;
        } else {
            regular[key] = cdata;
        }
    }
    return [new Delta(regular), new Delta(custom)];
}

function isThenable(value: unknown): value is Promise<void> {
    return Boolean(value && typeof (value as Promise<void>).then === 'function');
}

/**
 * Transform `clientDelta` against a single `serverDelta` (server-wins).
 * Mirrors Python's `transform_client_delta` in `websocket_sync_service.py`.
 */
export function transformClientDelta(clientDelta: Delta, serverDelta: Delta): Delta {
    if (clientDelta.isEmpty() || serverDelta.isEmpty()) {
        return clientDelta.copy();
    }

    const serverRegular = new Map<string, Change>();
    for (const [key, cdata] of Object.entries(serverDelta.data)) {
        if (!isCustomOpEntry(key, cdata)) {
            serverRegular.set(key, new Change(cdata));
        }
    }

    const resultData: DeltaData = {};
    for (const [key, cdata] of Object.entries(clientDelta.data)) {
        if (isCustomOpEntry(key, cdata)) {
            resultData[key] = cdata;
            continue;
        }

        const clientChange = new Change(cdata);
        const serverChange = serverRegular.get(key);
        if (!serverChange) {
            resultData[key] = clientChange.data;
            continue;
        }

        // Any entity-existence conflict (create/delete on either side) -> server wins.
        if (
            serverChange.isCreate() ||
            serverChange.isDelete() ||
            clientChange.isCreate() ||
            clientChange.isDelete()
        ) {
            continue;
        }

        const serverKeys = new Set<string>([
            ...Object.keys(serverChange.reverseComponent),
            ...Object.keys(serverChange.forwardComponent),
        ]);
        const newForward: Record<string, any> = {};
        for (const [k, v] of Object.entries(clientChange.forwardComponent)) {
            if (!serverKeys.has(k)) newForward[k] = v;
        }
        const newReverse: Record<string, any> = {};
        for (const [k, v] of Object.entries(clientChange.reverseComponent)) {
            if (!serverKeys.has(k)) newReverse[k] = v;
        }
        const transformed = new Change([clientChange.entityId, newReverse, newForward]);
        if (!transformed.isEmpty()) {
            resultData[key] = transformed.data;
        }
    }

    return new Delta(resultData);
}

export class WebSocketSyncedStore extends SyncedStore {
    private _transport: SyncTransport | null = null;
    private _configuredTransport: SyncTransport | undefined;
    private _role: WebSocketSyncedStoreRole;
    private _mode: WebSocketSyncMode;
    private _url: string | undefined;
    private _protocols: string[] | undefined;
    private _onSchemaMismatch: SchemaMismatchPolicy;
    private _reconnect: boolean;
    private _reconnectDelayMs: number;
    private _maxReconnectDelayMs: number;
    private _reconnectPushTimeoutMs: number;
    private _handshakeTimeoutMs: number;
    private _currentReconnectDelayMs: number;
    private _reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private _onDisconnected: (() => void) | undefined;
    private _onConnectionStateChanged: ((connected: boolean) => void) | undefined;
    private _disposed: boolean = false;
    private _hasConnectedOnce: boolean = false;
    private _ready: boolean = false;
    private _reconnecting: boolean = false;
    private _sessionGeneration: number = 0;
    private _connectPromise: Promise<void> | null = null;
    private _pendingConnectReject: ((err: Error) => void) | null = null;
    private _inboundChain: Promise<void> | null = null;

    // Separate outgoing vs authority-incorporated sequence numbers.
    private _txSeq: number = 0;
    private _authoritySeq: number = 0;
    private _receiverAckedSeq: number = 0;
    private _deltaHistory: Map<number, DeltaData> = new Map();
    private _pendingAcks: Map<number, PendingAck> = new Map();
    private _inFlight: InFlightDelta[] = [];
    private _queuedOnReconnect: QueuedReconnectPush[] = [];

    constructor(config: WebSocketSyncedStoreConfig) {
        super();
        if (!config.url && !config.transport) {
            throw new Error('Provide either url or transport');
        }
        if (config.url && config.transport) {
            throw new Error('Provide either url or transport, not both');
        }
        this._role = config.role;
        this._mode = config.mode ?? 'ot';
        this._url = config.url;
        this._protocols = config.protocols;
        this._configuredTransport = config.transport;
        this._onSchemaMismatch = config.onSchemaMismatch ?? 'reject';
        this._reconnect = config.reconnect ?? Boolean(config.url);
        this._reconnectDelayMs = config.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
        this._maxReconnectDelayMs = config.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
        this._reconnectPushTimeoutMs =
            config.reconnectPushTimeoutMs ?? DEFAULT_RECONNECT_PUSH_TIMEOUT_MS;
        this._handshakeTimeoutMs = config.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
        this._currentReconnectDelayMs = this._reconnectDelayMs;
        this._onDisconnected = config.onDisconnected;
        this._onConnectionStateChanged = config.onConnectionStateChanged;
    }

    /** Last authority sequence incorporated locally (receiver role). */
    get authoritySeq(): number {
        return this._authoritySeq;
    }

    /**
     * Open the transport and complete the initial handshake.
     *
     * - Authority: sends `full_state` immediately after open.
     * - Receiver: waits for the `full_state` message and hydrates silently.
     *
     * Single-flight: if a connection attempt is already in progress, returns
     * that promise instead of opening a second overlapping transport.
     */
    async initialize(): Promise<void> {
        if (this._ready) {
            return;
        }
        if (this._connectPromise) {
            return this._connectPromise;
        }
        if (this._reconnecting) {
            if (this._reconnectTimer !== null) {
                clearTimeout(this._reconnectTimer);
                this._reconnectTimer = null;
            }
            await this._runReconnectAttempt();
            return;
        }
        await this._connect(false);
    }

    private _invalidateSession(): void {
        this._sessionGeneration++;
        this._ready = false;
        this._inboundChain = null;
    }

    private _connect(isReconnect: boolean): Promise<void> {
        const promise = new Promise<void>((resolve, reject) => {
            if (this._disposed) {
                reject(new SyncUnknownError('Disposed'));
                return;
            }
            const gen = ++this._sessionGeneration;
            const transport =
                this._configuredTransport ?? webSocketTransport(this._url!, this._protocols);
            this._transport = transport;
            this._ready = false;
            this._txSeq = 0;
            this._receiverAckedSeq = 0;
            this._deltaHistory.clear();
            this._inFlight = [];
            this._inboundChain = null;
            let handshakeComplete = false;
            let settled = false;

            const isCurrent = () =>
                this._sessionGeneration === gen &&
                this._transport === transport &&
                !this._disposed;

            let handshakeTimer: ReturnType<typeof setTimeout> | null =
                this._handshakeTimeoutMs > 0
                    ? setTimeout(() => {
                          handshakeTimer = null;
                          if (!isCurrent() || handshakeComplete) return;
                          const err = new SyncUnknownError('Handshake timeout');
                          finishReject(err);
                          transport.close();
                      }, this._handshakeTimeoutMs)
                    : null;

            const clearHandshakeTimer = () => {
                if (handshakeTimer !== null) {
                    clearTimeout(handshakeTimer);
                    handshakeTimer = null;
                }
            };

            const finishResolve = () => {
                if (settled) return;
                settled = true;
                clearHandshakeTimer();
                if (this._reconnectTimer !== null) {
                    clearTimeout(this._reconnectTimer);
                    this._reconnectTimer = null;
                }
                this._pendingConnectReject = null;
                this._connectPromise = null;
                this._ready = true;
                this._reconnecting = false;
                this._hasConnectedOnce = true;
                this._currentReconnectDelayMs = this._reconnectDelayMs;
                // Drain queued offline writes before notifying listeners so
                // older edits preserve FIFO order ahead of post-reconnect writes.
                this._drainReconnectQueue();
                this._onConnectionStateChanged?.(true);
                resolve();
            };

            const finishReject = (err: Error) => {
                if (settled) return;
                settled = true;
                clearHandshakeTimer();
                this._invalidateSession();
                this._pendingConnectReject = null;
                this._connectPromise = null;
                reject(err);
            };

            this._pendingConnectReject = finishReject;

            transport.onOpen = () => {
                if (!isCurrent()) return;
                if (this._role === 'authority') {
                    this._sendFullState();
                    handshakeComplete = true;
                    finishResolve();
                }
                // Receiver: resolve is deferred to onMessage (full_state)
            };

            const failInbound = (err: unknown) => {
                log.error('WebSocketSyncedStore: inbound handler error:', err);
                if (!isCurrent()) return;
                const error = err instanceof Error ? err : new Error(String(err));
                // Invalidate generation *before* close() so already-queued work
                // on _inboundChain cannot mutate state while close is pending.
                this._invalidateSession();
                if (!handshakeComplete) {
                    finishReject(error);
                }
                transport.close();
            };

            const runSerialized = (work: () => Promise<void> | void) => {
                const runStep = (): Promise<void> | void => {
                    if (!isCurrent()) return;
                    try {
                        return work();
                    } catch (err) {
                        failInbound(err);
                        return;
                    }
                };

                if (this._inboundChain) {
                    const next = this._inboundChain.then(() => runStep());
                    let tracked: Promise<void>;
                    tracked = next.then(
                        () => {
                            if (this._inboundChain === tracked) this._inboundChain = null;
                        },
                        (err) => {
                            if (this._inboundChain === tracked) this._inboundChain = null;
                            failInbound(err);
                        },
                    );
                    this._inboundChain = tracked;
                    return;
                }
                const result = runStep();
                if (isThenable(result)) {
                    let tracked: Promise<void>;
                    tracked = result.then(
                        () => {
                            if (this._inboundChain === tracked) this._inboundChain = null;
                        },
                        (err) => {
                            if (this._inboundChain === tracked) this._inboundChain = null;
                            failInbound(err);
                        },
                    );
                    this._inboundChain = tracked;
                }
            };

            transport.onMessage = (data) => {
                if (!isCurrent()) return;
                let msg: WsSyncMessage;
                try {
                    msg = JSON.parse(data) as WsSyncMessage;
                } catch (err) {
                    failInbound(err);
                    return;
                }

                runSerialized(() => {
                    if (!isCurrent()) return;

                    // Complete receiver handshake on first full_state
                    if (!handshakeComplete && this._role === 'receiver') {
                        if (msg.type !== 'full_state') {
                            finishReject(new Error(`Expected full_state, got ${msg.type}`));
                            transport.close();
                            return;
                        }
                        let applied: Promise<void> | void;
                        try {
                            applied = this._handleFullState(msg, !isReconnect);
                        } catch (err) {
                            if (err instanceof SchemaVersionMismatchError) {
                                transport.close(SCHEMA_VERSION_MISMATCH_WS_CLOSE_CODE, err.message);
                            } else {
                                transport.close();
                            }
                            finishReject(err instanceof Error ? err : new Error(String(err)));
                            return;
                        }
                        if (isThenable(applied)) {
                            return applied.then(
                                () => {
                                    if (!isCurrent()) return;
                                    handshakeComplete = true;
                                    finishResolve();
                                },
                                (err) => {
                                    if (!isCurrent()) return;
                                    transport.close();
                                    finishReject(err instanceof Error ? err : new Error(String(err)));
                                },
                            );
                        }
                        handshakeComplete = true;
                        finishResolve();
                        return;
                    }

                    return this._handleMessage(msg, gen, transport);
                });
            };

            transport.onError = () => {
                if (!isCurrent()) return;
                if (!handshakeComplete) {
                    finishReject(new Error('Sync transport connection failed'));
                    transport.close();
                }
            };

            transport.onClose = (code, reason) => {
                if (this._transport !== transport) return;
                clearHandshakeTimer();
                this._invalidateSession();
                this._transport = null;
                this._rejectPendingAcks('Connection closed');
                this._inFlight = [];
                this._deltaHistory.clear();

                if (!handshakeComplete) {
                    finishReject(new WebSocketClosedError(code, reason));
                }

                if (this._disposed) return;

                if (handshakeComplete) {
                    const willReconnect =
                        this._hasConnectedOnce &&
                        this._reconnect &&
                        Boolean(this._url) &&
                        !FATAL_CLOSE_CODES.has(code);
                    // Publish internal state before callbacks so writes inside
                    // onDisconnected / onConnectionStateChanged queue cleanly.
                    this._reconnecting = willReconnect;
                    this._onDisconnected?.();
                    this._onConnectionStateChanged?.(false);
                    if (willReconnect) {
                        this._scheduleReconnect();
                    } else {
                        this._rejectReconnectQueue(new WebSocketClosedError(code, reason));
                    }
                }
            };
        });
        this._connectPromise = promise;
        return promise;
    }

    private _runReconnectAttempt(): Promise<void> {
        return this._connect(true).catch((err) => {
            log.warning('WebSocketSyncedStore: reconnect attempt failed:', err);
            const fatal =
                (err instanceof WebSocketClosedError && FATAL_CLOSE_CODES.has(err.code)) ||
                err instanceof SchemaVersionMismatchError;
            if (fatal || this._disposed || !this._reconnect || !this._url) {
                this._reconnecting = false;
                this._rejectReconnectQueue(
                    err instanceof Error ? err : new SyncUnknownError(String(err)),
                );
                throw err;
            }
            this._scheduleReconnect();
            throw err;
        });
    }

    private _scheduleReconnect(): void {
        if (
            this._disposed ||
            this._reconnectTimer !== null ||
            !this._reconnecting ||
            this._ready ||
            this._connectPromise !== null
        ) {
            return;
        }
        const delay = this._currentReconnectDelayMs;
        this._currentReconnectDelayMs = Math.min(
            this._currentReconnectDelayMs * 2,
            this._maxReconnectDelayMs,
        );
        log.info(`WebSocketSyncedStore: reconnecting in ${delay}ms`);
        this._reconnectTimer = setTimeout(() => {
            this._reconnectTimer = null;
            if (
                this._disposed ||
                !this._reconnecting ||
                this._ready ||
                this._connectPromise !== null
            ) {
                return;
            }
            void this._runReconnectAttempt().catch(() => {});
        }, delay);
    }

    private _drainReconnectQueue(): void {
        if (this._queuedOnReconnect.length === 0) return;
        const queued = this._queuedOnReconnect.splice(0);
        const emptyDelta = new Delta({});
        for (const entry of queued) {
            clearTimeout(entry.timer);
            if (!this._ready || this._disposed) {
                // Reconnect full_state already replaced the live store; pass an
                // empty rollback target so applyDelta does not undo snapshot state.
                entry.reject(new SyncPushError('Transport not connected', emptyDelta));
                continue;
            }
            // Re-apply the edit on top of the freshly hydrated snapshot so the
            // local store matches what we push and reverse components are fresh.
            let toPush = entry.delta;
            if (this._store) {
                try {
                    toPush = this._applyLocalDelta(entry.delta, this.origin, true);
                } catch (err) {
                    entry.reject(
                        new SyncPushError(
                            err instanceof Error ? err.message : String(err),
                            emptyDelta,
                        ),
                    );
                    continue;
                }
            }
            if (toPush.isEmpty()) {
                entry.resolve(toPush);
                continue;
            }
            this._pushDeltaNow(toPush).then(entry.resolve, entry.reject);
        }
    }

    private _rejectReconnectQueue(err: Error): void {
        const queued = this._queuedOnReconnect.splice(0);
        // Reject in reverse (LIFO) order so overlapping applyDelta rollbacks
        // unwind cleanly (C -> B -> A).
        for (let i = queued.length - 1; i >= 0; i--) {
            const entry = queued[i];
            clearTimeout(entry.timer);
            entry.reject(new SyncPushError(err.message, entry.delta));
        }
    }

    override async applyDelta(
        delta: Delta,
        origin?: Origin,
        skipIrrationalOperations: boolean = false,
    ): Promise<Delta> {
        const applied = this._applyLocalDelta(delta, origin, skipIrrationalOperations);
        if (applied.isEmpty() || origin === this.origin) {
            return applied;
        }
        try {
            return await this._pushDeltaInternal(applied);
        } catch (err) {
            const rollbackTarget =
                err instanceof SyncPushError ? err.effectiveDelta : applied;
            if (!rollbackTarget.isEmpty()) {
                this._applyLocalDelta(rollbackTarget.reversed(), this.rollbackOrigin, true);
            }
            throw err;
        }
    }

    /**
     * Send a local delta to the remote peer.
     *
     * While auto-reconnecting after a transient disconnect, waits up to
     * `reconnectPushTimeoutMs` for the reconnect handshake to complete before
     * re-applying and sending the delta (rejecting if reconnect fails or times
     * out). Returns a Promise that resolves when ACKed, or rejects with
     * SyncUnknownError on timeout/disconnect/not-ready.
     */
    pushDelta(delta: Delta): Promise<void> {
        return this._pushDeltaInternal(delta).then(() => undefined);
    }

    private _pushDeltaInternal(delta: Delta): Promise<Delta> {
        if (!this._transport || !this._transport.isOpen || !this._ready) {
            if (this._reconnecting && !this._disposed) {
                return new Promise<Delta>((resolve, reject) => {
                    const entry: QueuedReconnectPush = {
                        delta: delta.copy(),
                        resolve,
                        reject,
                        timer: setTimeout(() => {
                            if (this._queuedOnReconnect.includes(entry)) {
                                this._rejectReconnectQueue(
                                    new SyncUnknownError('Reconnect timeout while pushing delta'),
                                );
                            }
                        }, this._reconnectPushTimeoutMs),
                    };
                    this._queuedOnReconnect.push(entry);
                });
            }
            log.error('Cannot push delta: transport not ready');
            return Promise.reject(new SyncPushError('Transport not connected', delta));
        }
        return this._pushDeltaNow(delta);
    }

    private _pushDeltaNow(delta: Delta): Promise<Delta> {
        if (!this._transport || !this._transport.isOpen || !this._ready) {
            log.error('Cannot push delta: transport not ready');
            return Promise.reject(new SyncPushError('Transport not connected', delta));
        }

        if (
            this._role === 'authority' &&
            this._txSeq - this._receiverAckedSeq >= MAX_UNACKED_AUTHORITY_DELTAS
        ) {
            log.warning('Closing slow receiver connection (max unacked authority deltas exceeded)');
            const transport = this._transport;
            transport.close();
            return Promise.reject(
                new SyncPushError('Receiver exceeded maximum unacked delta buffer', delta),
            );
        }

        const seq = ++this._txSeq;
        const base_seq = this._role === 'receiver' ? this._authoritySeq : seq - 1;
        const deltaCopy = delta.copy();

        if (this._role === 'authority' && this._mode === 'ot') {
            this._deltaHistory.set(seq, deltaCopy.data);
        } else if (this._role === 'receiver') {
            this._inFlight.push({ seq, delta: deltaCopy });
        }

        const transport = this._transport;

        // Register pending ACK *before* sending so synchronous transports
        // replying inline during send() resolve it cleanly. Only receivers arm
        // a 5 s ACK timeout — authority owns canonical state and uses the
        // MAX_UNACKED_AUTHORITY_DELTAS bound instead of rolling back on slow clients.
        const promise = new Promise<Delta>((resolve, reject) => {
            const timer =
                this._role === 'receiver'
                    ? setTimeout(() => {
                          if (!this._pendingAcks.has(seq)) return;
                          // Reject all in-flight pushes in LIFO order before closing
                          // so overlapping applyDelta rollbacks unwind cleanly (C -> B -> A),
                          // while still letting transport.onClose schedule reconnect.
                          this._invalidateSession();
                          this._inFlight = [];
                          this._rejectPendingAcks(`ACK timeout for seq ${seq}`);
                          if (this._transport === transport && transport.isOpen) {
                              transport.close();
                          }
                      }, ACK_TIMEOUT_MS)
                    : null;

            this._pendingAcks.set(seq, {
                effectiveDelta: deltaCopy,
                resolve,
                reject,
                timer,
            });
        });

        try {
            this._send({ type: 'delta', seq, base_seq, delta: deltaCopy.data });
        } catch (err) {
            const pending = this._pendingAcks.get(seq);
            if (pending) {
                if (pending.timer !== null) clearTimeout(pending.timer);
                this._pendingAcks.delete(seq);
                this._popInFlight(seq);
                this._deltaHistory.delete(seq);
                pending.reject(
                    new SyncPushError(
                        err instanceof Error ? err.message : String(err),
                        pending.effectiveDelta,
                    ),
                );
            }
        }
        return promise;
    }

    dispose(): void {
        this._disposed = true;
        this._reconnecting = false;
        this._invalidateSession();
        this._connectPromise = null;
        if (this._reconnectTimer !== null) {
            clearTimeout(this._reconnectTimer);
            this._reconnectTimer = null;
        }
        const rejectConnect = this._pendingConnectReject;
        this._pendingConnectReject = null;
        if (this._transport) {
            const transport = this._transport;
            this._transport = null;
            transport.close();
        }
        this._inFlight = [];
        this._deltaHistory.clear();
        this._rejectPendingAcks('Disposed');
        this._rejectReconnectQueue(new SyncUnknownError('Disposed'));
        if (rejectConnect) {
            rejectConnect(new SyncUnknownError('Disposed'));
        }
    }

    private _rejectPendingAcks(reason: string, overrideEffectiveDelta?: Delta): void {
        const entries = Array.from(this._pendingAcks.values());
        this._pendingAcks.clear();
        // Reject in reverse (LIFO) order so overlapping applyDelta rollbacks
        // unwind cleanly (C -> B -> A).
        for (let i = entries.length - 1; i >= 0; i--) {
            const entry = entries[i];
            if (entry.timer !== null) clearTimeout(entry.timer);
            entry.reject(
                new SyncPushError(reason, overrideEffectiveDelta ?? entry.effectiveDelta),
            );
        }
    }

    private _popInFlight(seq: number): void {
        const idx = this._inFlight.findIndex((entry) => entry.seq === seq);
        if (idx !== -1) {
            this._inFlight.splice(idx, 1);
        }
    }

    // -- Message handling --------------------------------------------------

    private _handleMessage(
        msg: WsSyncMessage,
        gen: number,
        transport: SyncTransport,
    ): Promise<void> | void {
        const isCurrent = () =>
            this._sessionGeneration === gen &&
            this._transport === transport &&
            !this._disposed;

        switch (msg.type) {
            case 'full_state':
                if (this._role === 'authority') {
                    throw new Error('Authority does not accept full_state');
                }
                return this._handleFullState(msg, false);

            case 'delta': {
                const delta = new Delta(msg.delta);
                if (this._role === 'receiver') {
                    // Advance _authoritySeq before synchronous store apply so
                    // onChanges listeners see the new base_seq; if apply is async,
                    // hold the old sequence until the promise settles.
                    const prevAuthoritySeq = this._authoritySeq;
                    this._authoritySeq = Math.max(this._authoritySeq, msg.seq);
                    const finishReceiverDelta = () => {
                        if (!isCurrent()) return;
                        this._authoritySeq = Math.max(this._authoritySeq, msg.seq);
                        this._send({ type: 'ack', seq: msg.seq });
                    };
                    let applyResult: Promise<void> | void;
                    try {
                        applyResult =
                            this._inFlight.length > 0
                                ? this._applyAuthorityDeltaWithRebase(delta, gen, transport)
                                : this.applyRemoteDelta(delta, true);
                    } catch (err) {
                        this._authoritySeq = prevAuthoritySeq;
                        throw err;
                    }
                    if (isThenable(applyResult)) {
                        this._authoritySeq = prevAuthoritySeq;
                        return applyResult.then(() => {
                            finishReceiverDelta();
                        });
                    }
                    finishReceiverDelta();
                    return;
                }
                return this._handleAuthorityIncomingDelta(
                    msg.seq,
                    msg.base_seq ?? 0,
                    delta,
                    gen,
                    transport,
                );
            }

            case 'ack': {
                if (this._role === 'authority') {
                    if (msg.seq > this._receiverAckedSeq && msg.seq <= this._txSeq) {
                        this._receiverAckedSeq = msg.seq;
                        for (const oldSeq of Array.from(this._deltaHistory.keys())) {
                            if (oldSeq <= this._receiverAckedSeq) {
                                this._deltaHistory.delete(oldSeq);
                            }
                        }
                    }
                } else {
                    this._popInFlight(msg.seq);
                }
                const entry = this._pendingAcks.get(msg.seq);
                if (entry) {
                    if (entry.timer !== null) clearTimeout(entry.timer);
                    entry.resolve(entry.effectiveDelta);
                    this._pendingAcks.delete(msg.seq);
                }
                return;
            }

            default:
                log.warning('Unknown WS message type:', (msg as any).type);
                return;
        }
    }

    private _handleAuthorityIncomingDelta(
        remoteSeq: number,
        baseSeq: number,
        clientDelta: Delta,
        gen: number,
        transport: SyncTransport,
    ): Promise<void> | void {
        // OT mode: fold clientDelta sequentially across concurrent authority deltas.
        if (baseSeq < this._receiverAckedSeq) {
            throw new Error(
                `Client base_seq ${baseSeq} predates pruned authority history (${this._receiverAckedSeq})`,
            );
        }
        let transformed = clientDelta;
        if (baseSeq < this._txSeq) {
            for (let seqI = baseSeq + 1; seqI <= this._txSeq; seqI++) {
                const hist = this._deltaHistory.get(seqI);
                if (hist) {
                    transformed = transformClientDelta(transformed, new Delta(hist));
                    if (transformed.isEmpty()) break;
                }
            }
        }

        const sendAck = () => {
            if (
                this._sessionGeneration !== gen ||
                this._transport !== transport ||
                this._disposed
            ) {
                return;
            }
            this._send({ type: 'ack', seq: remoteSeq, server_seq: this._txSeq });
        };

        if (!transformed.isEmpty()) {
            const applyResult = this.applyRemoteDelta(transformed);
            if (isThenable(applyResult)) {
                return applyResult.then(sendAck);
            }
        }
        sendAck();
    }

    /**
     * Peel unacknowledged optimistic deltas off affected entities, apply
     * regular changes from `serverDelta`, transform and re-apply remaining
     * in-flight deltas, emit one net diff to `this.store`, and apply any
     * server custom ops directly.
     */
    private _applyAuthorityDeltaWithRebase(
        serverDelta: Delta,
        gen: number,
        transport: SyncTransport,
    ): Promise<void> | void {
        const [serverRegular, serverCustom] = splitDelta(serverDelta);

        let regResult: Promise<void> | void = undefined;
        if (!serverRegular.isEmpty()) {
            const affectedIds = new Set<string>(serverRegular.entityIds());
            for (const entry of this._inFlight) {
                for (const id of entry.delta.entityIds()) affectedIds.add(id);
            }

            const scratch = new InMemoryStore();
            for (const id of affectedIds) {
                const existing = this.store.findOne({ id });
                if (existing) scratch.insertOne(existing);
            }

            try {
                // 1. Peel optimistic local overlay to recover canonical base.
                for (let i = this._inFlight.length - 1; i >= 0; i--) {
                    const pending = this._inFlight[i].delta;
                    if (!pending.isEmpty()) {
                        scratch.applyDelta(pending.reversed(), undefined, true);
                    }
                }

                // 2. Apply authority regular delta to canonical base.
                scratch.applyDelta(serverRegular, undefined, true);

                // 3. Transform and re-apply each in-flight delta, rebasing reverse components.
                const rebased: InFlightDelta[] = [];
                for (const { seq, delta } of this._inFlight) {
                    const transformed = transformClientDelta(delta, serverRegular);
                    let finalDelta: Delta;
                    if (transformed.isEmpty()) {
                        finalDelta = transformed;
                    } else {
                        finalDelta = scratch.applyDelta(transformed, undefined, true);
                    }
                    rebased.push({ seq, delta: finalDelta });
                    const pendingAck = this._pendingAcks.get(seq);
                    if (pendingAck) {
                        pendingAck.effectiveDelta = finalDelta;
                    }
                }
                this._inFlight = rebased;
            } catch (err) {
                log.warning('WebSocketSyncedStore: rebase fell back to direct apply:', err);
                this._inFlight = [];
                return this.applyRemoteDelta(serverDelta, true);
            }

            regResult = this._applyScratchDiff(affectedIds, scratch);
        }

        if (serverCustom.isEmpty()) {
            return regResult;
        }
        if (isThenable(regResult)) {
            return regResult.then(() => {
                if (
                    this._sessionGeneration !== gen ||
                    this._transport !== transport ||
                    this._disposed
                ) {
                    return;
                }
                return this.applyRemoteDelta(serverCustom, true);
            });
        }
        return this.applyRemoteDelta(serverCustom, true);
    }

    private _applyScratchDiff(
        affectedIds: Set<string>,
        scratch: InMemoryStore,
    ): Promise<void> | void {
        const netChanges: Change[] = [];
        for (const id of affectedIds) {
            const before = this.store.findOne({ id });
            const after = scratch.findOne({ id });
            if (!before && after) {
                netChanges.push(Change.create(after));
            } else if (before && !after) {
                netChanges.push(Change.delete(before));
            } else if (before && after) {
                const update = Change.update(before, after);
                if (!update.isEmpty()) netChanges.push(update);
            }
        }
        const netDelta = Delta.fromChanges(netChanges);
        if (!netDelta.isEmpty()) {
            return this.applyRemoteDelta(netDelta, true);
        }
    }

    // -- Helpers -----------------------------------------------------------

    private _send(msg: WsSyncMessage): void {
        const transport = this._transport;
        if (transport && transport.isOpen) {
            try {
                transport.send(JSON.stringify(msg));
            } catch (err) {
                try {
                    transport.close();
                } catch {
                    // Preserve the original send error if close also fails.
                }
                throw err;
            }
        }
    }

    private _sendFullState(): void {
        const entities: SerializedEntityData[] = [];
        for (const entity of this.store.find({})) {
            entities.push(dumpToDict(entity));
        }
        this._send({
            type: 'full_state',
            seq: this._txSeq,
            schema_version: getSchemaVersion(),
            entities,
        });
    }

    private _handleFullState(
        msg: { seq: number; schema_version?: number; entities: SerializedEntityData[] },
        initial: boolean,
    ): Promise<void> | void {
        const localVersion = getSchemaVersion();
        if (msg.schema_version === undefined || msg.schema_version === null) {
            throw new SchemaVersionMismatchError(localVersion, -1, 'Missing schema_version in full_state');
        }
        if (msg.schema_version !== localVersion) {
            if (this._onSchemaMismatch === 'buffer') {
                throw new Error('Communication-boundary unknown-field buffering is not implemented yet');
            }
            throw new SchemaVersionMismatchError(localVersion, msg.schema_version);
        }
        this._authoritySeq = msg.seq ?? 0;
        const entities = (msg.entities ?? []).map(
            (d: SerializedEntityData) => loadFromDict(d)
        );
        if (!initial && this._pendingAcks.size > 0) {
            this._rejectPendingAcks('Superseded by full_state snapshot', new Delta({}));
        }
        this._inFlight = [];
        return this.applyRemoteSnapshot(entities, !initial);
    }
}
