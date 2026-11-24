import { getLogger } from "../../logging";
import { Delta, DeltaData } from "../../model/Delta";
import { SerializedEntityData, getSchemaVersion, loadFromDict } from "../../model/Entity";
import {
    SCHEMA_VERSION_HEADER,
    SCHEMA_VERSION_MISMATCH_HTTP_STATUS,
    SchemaMismatchPolicy,
    SchemaVersionMismatchError,
} from "../repository/VcsAdapter";
import { SyncErrorCode, SyncRejectedError, SyncUnknownError, SyncedStore } from "./SyncedStore";

const log = getLogger('RestSyncedStore');

export interface RestSyncedStoreConfig {
    /** Base URL for the remote store endpoint, e.g. "http://localhost:8000/desktop/projects/p1" */
    endpoint: string;
    /** Optional headers to include in every request (e.g. auth) */
    headers?: () => HeadersInit;
    /** How to handle a remote peer with a different schema version (defaults to 'reject'). */
    onSchemaMismatch?: SchemaMismatchPolicy;
    /** Called when the SSE stream stops due to a fatal HTTP error. */
    onStreamError?: (message: string) => void;
    /** Reconnect delay in ms after transient SSE errors or EOF (defaults to 2000). */
    reconnectDelayMs?: number;
}

export class RestSyncedStore extends SyncedStore {
    private _endpoint: string;
    private _headers: (() => HeadersInit) | undefined;
    private _onSchemaMismatch: SchemaMismatchPolicy;
    private _onStreamError: ((message: string) => void) | undefined;
    private _reconnectDelayMs: number;
    private _seq: number = 0;
    private _ownSeqs: Set<number> = new Set();
    private _abortController: AbortController | null = null;
    private _disposed: boolean = false;

    constructor(config: RestSyncedStoreConfig) {
        super();
        this._endpoint = config.endpoint.replace(/\/+$/, '');
        this._headers = config.headers;
        this._onSchemaMismatch = config.onSchemaMismatch ?? 'reject';
        this._onStreamError = config.onStreamError;
        this._reconnectDelayMs = config.reconnectDelayMs ?? 2000;
    }

    private _buildHeaders(): Record<string, string> {
        const base: Record<string, string> = {
            [SCHEMA_VERSION_HEADER]: String(getSchemaVersion()),
        };
        if (this._headers) {
            Object.assign(base, this._headers());
        }
        return base;
    }

    private _throwIfSchemaMismatch(response: Response, payload: any): void {
        if (response.status !== SCHEMA_VERSION_MISMATCH_HTTP_STATUS) return;
        const info = payload?.detail ?? payload;
        const remoteVersion = typeof info?.local_version === 'number'
            ? info.local_version
            : (typeof info?.remote_version === 'number' ? info.remote_version : -1);
        if (this._onSchemaMismatch === 'buffer') {
            throw new Error('Communication-boundary unknown-field buffering is not implemented yet');
        }
        throw new SchemaVersionMismatchError(
            getSchemaVersion(),
            remoteVersion,
            typeof info?.message === 'string' ? info.message : undefined,
        );
    }

    // -- Snapshot & initialization -----------------------------------------

    async fetchEntities(filter?: Record<string, unknown>): Promise<SerializedEntityData[]> {
        const url = new URL(`${this._endpoint}/entities`);
        if (filter) {
            for (const [key, value] of Object.entries(filter)) {
                if (value !== undefined) {
                    url.searchParams.set(key, String(value));
                }
            }
        }
        const response = await fetch(url, {
            method: 'GET',
            headers: this._buildHeaders(),
            cache: 'no-store',
        });
        if (!response.ok) {
            const payload = await response.json().catch(() => null);
            this._throwIfSchemaMismatch(response, payload);
            throw new Error(`Failed to fetch entities (${response.status} ${response.statusText})`);
        }
        const payload = await response.json() as {
            entities?: SerializedEntityData[];
            seq?: number;
        };
        if (typeof payload.seq === 'number') {
            this._seq = payload.seq;
        }
        return payload.entities ?? [];
    }

    async initialize(): Promise<void> {
        const entityDicts = await this.fetchEntities();
        if (this._store) {
            const entities = entityDicts.map(d => loadFromDict(d));
            this._store.clear();
            this._store.loadData(entities, 'remote');
        }
        this.startStream();
    }

    // -- Push (3-outcome acceptance contract) ------------------------------

    async pushDelta(delta: Delta): Promise<Delta> {
        let response: Response;
        try {
            response = await fetch(`${this._endpoint}/changes`, {
                method: 'POST',
                headers: { ...this._buildHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ delta: delta.data }),
            });
        } catch (err) {
            throw new SyncUnknownError(
                err instanceof Error ? err.message : String(err),
            );
        }

        const payload = await response.json().catch(() => null);
        if (response.ok) {
            if (typeof payload?.seq === 'number') {
                this._ownSeqs.add(payload.seq);
            }
            if (payload?.accepted === true && payload?.delta && typeof payload.delta === 'object') {
                return new Delta(payload.delta as DeltaData);
            }
            throw new SyncUnknownError('Malformed /changes acceptance response');
        }

        this._throwIfSchemaMismatch(response, payload);

        const detail = payload?.detail ?? payload;
        const fallback = `Failed to apply delta (${response.status} ${response.statusText})`;
        const message = typeof detail === 'string'
            ? detail
            : (typeof detail?.message === 'string' ? detail.message : fallback);

        if (response.status === 502 || response.status === 503 || response.status === 504) {
            throw new SyncUnknownError(message);
        }
        if (detail && typeof detail === 'object' && detail.accepted === false) {
            const code: SyncErrorCode =
                detail.code === 'file_save_error' ? 'file_save_error' : 'rejected';
            throw new SyncRejectedError(message, code);
        }
        if (response.status === 400 || response.status === 409) {
            throw new SyncRejectedError(message, 'rejected');
        }
        throw new SyncUnknownError(message);
    }

    // -- SSE stream --------------------------------------------------------

    startStream(): void {
        if (this._disposed || this._abortController) return;
        const controller = new AbortController();
        this._abortController = controller;
        void this._connectStream(controller.signal);
    }

    stopStream(): void {
        if (this._abortController) {
            this._abortController.abort();
            this._abortController = null;
        }
    }

    private async _connectStream(signal: AbortSignal): Promise<void> {
        let reported = false;
        while (!this._disposed && !signal.aborted) {
            try {
                await this._streamOnce(signal);
            } catch (e) {
                if (this._disposed || signal.aborted) break;
                if (e instanceof SchemaVersionMismatchError) {
                    this.stopStream();
                    this._onStreamError?.(e.message);
                    break;
                }
                if (!reported) log.error('RestSyncedStore: stream error:', e);
                reported = true;
            }
            if (this._disposed || signal.aborted) break;
            await new Promise(r => setTimeout(r, this._reconnectDelayMs));
        }
    }

    private async _streamOnce(signal: AbortSignal): Promise<void> {
        const headers = this._buildHeaders();
        if (this._seq > 0) {
            headers['Last-Event-ID'] = String(this._seq);
        }

        const response = await fetch(`${this._endpoint}/changes/stream`, {
            method: 'GET',
            headers,
            cache: 'no-store',
            signal,
        });

        if (!response.ok) {
            const payload = await response.json().catch(() => null);
            this._throwIfSchemaMismatch(response, payload);
            if (this._disposed || signal.aborted) return;
            const detail = typeof payload?.detail === 'string' ? `: ${payload.detail}` : '';
            const status = `${response.status} ${response.statusText}`.trim();
            this.stopStream();
            this._onStreamError?.(`External change updates stopped (${status})${detail}`);
            return;
        }

        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                const parts = buffer.split('\n\n');
                buffer = parts.pop()!;

                for (const part of parts) {
                    if (!part.trim()) continue;
                    const event = this._parseSSEEvent(part);

                    if (event.type === 'stale') {
                        log.info('RestSyncedStore: stale, reloading snapshot');
                        const entityDicts = await this.fetchEntities();
                        if (this._store) {
                            this.applyRemoteSnapshot(entityDicts.map(d => loadFromDict(d)));
                        }
                        return;
                    }

                    if (event.id) {
                        const seq = parseInt(event.id, 10);
                        if (!isNaN(seq)) {
                            this._seq = seq;
                            if (this._ownSeqs.has(seq)) {
                                this._ownSeqs.delete(seq);
                                continue;
                            }
                        }
                    }

                    if (!event.data) continue;
                    const parsed = JSON.parse(event.data);
                    const rawDelta: DeltaData | undefined =
                        parsed && typeof parsed === 'object' && 'delta' in parsed && typeof parsed.delta === 'object'
                            ? parsed.delta
                            : parsed;
                    if (rawDelta && Object.keys(rawDelta).length > 0) {
                        this.applyRemoteDelta(new Delta(rawDelta), true);
                    }
                }
            }
        } finally {
            reader.releaseLock();
        }
    }

    private _parseSSEEvent(raw: string): { type: string; id: string; data: string } {
        let type = 'message';
        let id = '';
        let data = '';
        for (const line of raw.split('\n')) {
            if (line.startsWith('event: ')) type = line.slice(7);
            else if (line.startsWith('id: ')) id = line.slice(4);
            else if (line.startsWith('data: ')) data += line.slice(6);
        }
        return { type, id, data };
    }

    dispose(): void {
        this._disposed = true;
        this.stopStream();
    }
}
