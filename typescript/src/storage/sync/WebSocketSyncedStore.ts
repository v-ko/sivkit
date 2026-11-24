/**
 * Bidirectional WebSocket synced store.
 *
 * A single class that operates as either **authority** (owns the canonical
 * state, sends `full_state` on connect) or **receiver** (expects `full_state`
 * on connect, loads it into the store). After the handshake both roles are
 * symmetric: local deltas are sent and ACKed, remote deltas are received,
 * applied, and ACKed.
 *
 * Since `loadData` does **not** fire the on-changes callbacks, the hydration
 * delta is invisible to consumers wired via `store.addOnChangesCallback`. Only
 * real user-action deltas trigger the callbacks.
 *
 * Wire protocol (JSON messages):
 *
 *     {"type": "full_state", "seq": <number>, "schema_version": <number>, "entities": [...]}
 *     {"type": "delta",      "seq": <number>, "base_seq": <number>, "delta": {DeltaData}}
 *     {"type": "ack",        "seq": <number>}
 *     {"type": "reject",     "seq": <number>, "server_seq": <number>}
 */

import { getLogger } from "../../logging";
import { Delta, DeltaData } from "../../model/Delta";
import { SerializedEntityData, getSchemaVersion, loadFromDict, dumpToDict } from "../../model/Entity";
import {
    SCHEMA_VERSION_MISMATCH_WS_CLOSE_CODE,
    SchemaMismatchPolicy,
    SchemaVersionMismatchError,
} from "../repository/VcsAdapter";
import { SyncRejectedError, SyncUnknownError, SyncedStore } from "./SyncedStore";
import { SyncTransport, webSocketTransport } from "./SyncTransport";

export { dataChannelTransport, webSocketTransport } from "./SyncTransport";
export type { SyncTransport } from "./SyncTransport";

const log = getLogger('WebSocketSyncedStore');

const ACK_TIMEOUT_MS = 5000;

export type WebSocketSyncedStoreRole = 'authority' | 'receiver';

/** Close code the authority sends when it already serves another client. */
export const SESSION_ACTIVE_CLOSE_CODE = 4409;
export { SCHEMA_VERSION_MISMATCH_WS_CLOSE_CODE, SchemaVersionMismatchError };

export class WebSocketClosedError extends Error {
    constructor(public code: number, reason: string) {
        super(`WebSocket closed (${code})${reason ? `: ${reason}` : ''}`);
        this.name = 'WebSocketClosedError';
    }
}

export interface WebSocketSyncedStoreConfig {
    /** 'authority' sends full_state on connect; 'receiver' expects it. */
    role: WebSocketSyncedStoreRole;
    /** WebSocket URL, e.g. "ws://localhost:8000/config/store/ws" */
    url?: string;
    /** Optional sub-protocols to pass to the WebSocket constructor. */
    protocols?: string[];
    /** Pre-created transport (e.g. from `dataChannelTransport`). */
    transport?: SyncTransport;
    /** How to handle a remote peer with a different schema version (defaults to 'reject'). */
    onSchemaMismatch?: SchemaMismatchPolicy;
    onDisconnected?: () => void;
}

interface PendingAck {
    delta: Delta;
    resolve: (delta: Delta) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

type WsSyncMessage =
    | { type: 'full_state'; seq: number; schema_version: number; entities: SerializedEntityData[] }
    | { type: 'delta'; seq: number; base_seq: number; delta: DeltaData }
    | { type: 'ack'; seq: number }
    | { type: 'reject'; seq: number; server_seq: number };

export class WebSocketSyncedStore extends SyncedStore {
    private _transport: SyncTransport | null = null;
    private _configuredTransport: SyncTransport | undefined;
    private _role: WebSocketSyncedStoreRole;
    private _url: string | undefined;
    private _protocols: string[] | undefined;
    private _onSchemaMismatch: SchemaMismatchPolicy;
    private _onDisconnected: (() => void) | undefined;
    private _seq: number = 0;
    private _pendingAcks: Map<number, PendingAck> = new Map();

    constructor(config: WebSocketSyncedStoreConfig) {
        super();
        if (!config.url && !config.transport) {
            throw new Error('Provide either url or transport');
        }
        this._role = config.role;
        this._url = config.url;
        this._protocols = config.protocols;
        this._configuredTransport = config.transport;
        this._onSchemaMismatch = config.onSchemaMismatch ?? 'reject';
        this._onDisconnected = config.onDisconnected;
    }

    /**
     * Open the transport and complete the handshake.
     *
     * - Authority: sends `full_state` immediately after open.
     * - Receiver: waits for the `full_state` message.
     *
     * Resolves once the handshake is complete and the message loop is
     * running.
     */
    async initialize(): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const transport =
                this._configuredTransport ?? webSocketTransport(this._url!, this._protocols);
            this._transport = transport;
            let handshakeComplete = false;

            transport.onOpen = () => {
                if (this._role === 'authority') {
                    this._sendFullState();
                    handshakeComplete = true;
                    resolve();
                }
                // Receiver: resolve is deferred to onMessage (full_state)
            };

            transport.onMessage = (data) => {
                const msg = JSON.parse(data) as WsSyncMessage;

                // Complete receiver handshake on first full_state
                if (!handshakeComplete && this._role === 'receiver') {
                    if (msg.type !== 'full_state') {
                        reject(new Error(
                            `Expected full_state, got ${msg.type}`
                        ));
                        transport.close();
                        return;
                    }
                    try {
                        this._handleFullState(msg);
                    } catch (err) {
                        if (err instanceof SchemaVersionMismatchError) {
                            transport.close(SCHEMA_VERSION_MISMATCH_WS_CLOSE_CODE, err.message);
                        } else {
                            transport.close();
                        }
                        reject(err);
                        return;
                    }
                    handshakeComplete = true;
                    resolve();
                    return;
                }

                this._handleMessage(msg);
            };

            transport.onError = () => {
                if (!handshakeComplete) {
                    reject(new Error('Sync transport connection failed'));
                }
            };

            transport.onClose = (code, reason) => {
                if (!handshakeComplete) {
                    reject(new WebSocketClosedError(code, reason));
                }
                this._rejectPendingAcks('Connection closed');
                this._onDisconnected?.();
            };
        });
    }

    /**
     * Send a local delta to the remote peer.
     *
     * Returns a Promise that resolves with the accepted delta when ACKed,
     * rejects with SyncRejectedError on explicit reject, or SyncUnknownError
     * on timeout/disconnect.
     */
    pushDelta(delta: Delta): Promise<Delta> {
        if (!this._transport || !this._transport.isOpen) {
            log.error('Cannot push delta: transport not connected');
            return Promise.reject(new SyncUnknownError('Transport not connected'));
        }

        const base_seq = this._seq;
        this._seq++;
        const seq = this._seq;

        this._send({ type: 'delta', seq, base_seq, delta: delta.data });

        // Return a promise that resolves on ACK or rejects on timeout
        return new Promise<Delta>((resolve, reject) => {
            const timer = setTimeout(() => {
                if (this._pendingAcks.has(seq)) {
                    this._pendingAcks.delete(seq);
                    reject(new SyncUnknownError(`ACK timeout for seq ${seq}`));
                }
            }, ACK_TIMEOUT_MS);

            this._pendingAcks.set(seq, { delta, resolve, reject, timer });
        });
    }

    dispose(): void {
        if (this._transport) {
            this._transport.close();
            this._transport = null;
        }
        this._rejectPendingAcks('Disposed');
    }

    private _rejectPendingAcks(reason: string): void {
        for (const [, entry] of this._pendingAcks) {
            clearTimeout(entry.timer);
            entry.reject(new SyncUnknownError(reason));
        }
        this._pendingAcks.clear();
    }

    // -- Message handling --------------------------------------------------

    private _handleMessage(msg: WsSyncMessage): void {
        switch (msg.type) {
            case 'full_state':
                this._handleFullState(msg);
                break;

            case 'delta': {
                const delta = new Delta(msg.delta);
                this.applyRemoteDelta(delta);
                this._send({ type: 'ack', seq: msg.seq });
                this._seq = Math.max(this._seq, msg.seq);
                break;
            }

            case 'ack': {
                const entry = this._pendingAcks.get(msg.seq);
                if (entry) {
                    clearTimeout(entry.timer);
                    entry.resolve(entry.delta);
                    this._pendingAcks.delete(msg.seq);
                }
                break;
            }

            case 'reject': {
                log.warning(`Delta seq ${msg.seq} rejected (server_seq=${msg.server_seq})`);
                const rejEntry = this._pendingAcks.get(msg.seq);
                if (rejEntry) {
                    clearTimeout(rejEntry.timer);
                    rejEntry.reject(new SyncRejectedError(
                        `Delta rejected: stale base_seq (server_seq=${msg.server_seq})`,
                        'rejected',
                    ));
                    this._pendingAcks.delete(msg.seq);
                }
                break;
            }

            default:
                log.warning('Unknown WS message type:', (msg as any).type);
        }
    }

    // -- Helpers -----------------------------------------------------------

    private _send(msg: WsSyncMessage): void {
        if (this._transport && this._transport.isOpen) {
            this._transport.send(JSON.stringify(msg));
        }
    }

    private _sendFullState(): void {
        const entities: SerializedEntityData[] = [];
        for (const entity of this.store.find({})) {
            entities.push(dumpToDict(entity));
        }
        this._send({
            type: 'full_state',
            seq: this._seq,
            schema_version: getSchemaVersion(),
            entities,
        });
    }

    private _handleFullState(msg: { seq: number; schema_version?: number; entities: SerializedEntityData[] }): void {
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
        this._seq = msg.seq ?? 0;
        const entities = (msg.entities ?? []).map(
            (d: SerializedEntityData) => loadFromDict(d)
        );
        this.applyRemoteSnapshot(entities);
    }
}
