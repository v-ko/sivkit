/**
 * Chunked binary FileStoreAdapter over a WebRTC RTCDataChannel or WebSocket,
 * plus a read-through cache wrapper around any local FileStoreAdapter.
 *
 * Wire protocol (serialized per transfer on a dedicated channel):
 *   Client -> Server:
 *     PUT:    JSON { op: "put", id, path, mime, size }
 *             -> N binary ArrayBuffer chunks (<= 16 KiB each)
 *             -> JSON { op: "end", id }
 *     GET:    JSON { op: "get", id, path }
 *     DELETE: JSON { op: "delete", id, path }
 *
 *   Server -> Client:
 *     PUT:    JSON { op: "ok", id, hash, path } | { op: "error", id, message }
 *     GET:    JSON { op: "meta", id, mime, size }
 *             -> N binary ArrayBuffer chunks
 *             -> JSON { op: "end", id }
 *             (or JSON { op: "error", id, message })
 *     DELETE: JSON { op: "ok", id } | { op: "error", id, message }
 */

import { AddFileResult, FileStoreAdapter } from './FileStoreAdapter';

export const BLOB_CHUNK_BYTES = 16 * 1024;
export const BLOB_HIGH_WATER_BYTES = 256 * 1024;
export const BLOB_LOW_WATER_BYTES = 64 * 1024;

export interface BlobTransport {
  readonly isOpen: boolean;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  onOpen: (() => void) | null;
  onMessage: ((data: string | ArrayBuffer) => void) | null;
  onBufferedAmountLow: (() => void) | null;
  onError: (() => void) | null;
  onClose: (() => void) | null;
  send(data: string | ArrayBuffer): void;
  close(): void;
}

export function dataChannelBlobTransport(channel: RTCDataChannel): BlobTransport {
  channel.binaryType = 'arraybuffer';
  let onOpenCb: (() => void) | null = null;
  let onCloseCb: (() => void) | null = null;
  let openNotified = false;
  let closeNotified = false;

  const notifyOpen = () => {
    if (openNotified || !onOpenCb || channel.readyState !== 'open') return;
    openNotified = true;
    onOpenCb();
  };
  const notifyClose = () => {
    if (closeNotified || !onCloseCb) return;
    closeNotified = true;
    onCloseCb();
  };

  const transport: BlobTransport = {
    get isOpen() {
      return channel.readyState === 'open';
    },
    get bufferedAmount() {
      return channel.bufferedAmount;
    },
    get bufferedAmountLowThreshold() {
      return channel.bufferedAmountLowThreshold;
    },
    set bufferedAmountLowThreshold(val: number) {
      channel.bufferedAmountLowThreshold = val;
    },
    get onOpen() {
      return onOpenCb;
    },
    set onOpen(cb: (() => void) | null) {
      onOpenCb = cb;
      if (cb && channel.readyState === 'open' && !openNotified) {
        queueMicrotask(notifyOpen);
      }
    },
    onMessage: null,
    onBufferedAmountLow: null,
    onError: null,
    get onClose() {
      return onCloseCb;
    },
    set onClose(cb: (() => void) | null) {
      onCloseCb = cb;
      if (cb && channel.readyState === 'closed' && !closeNotified) {
        queueMicrotask(notifyClose);
      }
    },
    send(data: string | ArrayBuffer) {
      if (typeof data === 'string') {
        channel.send(data);
      } else {
        channel.send(data);
      }
    },
    close() {
      if (channel.readyState === 'open' || channel.readyState === 'connecting') {
        channel.close();
      }
    },
  };

  channel.onopen = notifyOpen;
  channel.onmessage = (event) => {
    const data = event.data;
    if (typeof data === 'string' || data instanceof ArrayBuffer) {
      transport.onMessage?.(data);
    } else if (ArrayBuffer.isView(data)) {
      const copy = new Uint8Array(data.byteLength);
      copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      transport.onMessage?.(copy.buffer);
    } else if (data instanceof Blob) {
      data.arrayBuffer().then((buf) => transport.onMessage?.(buf), () => {});
    }
  };
  channel.onbufferedamountlow = () => transport.onBufferedAmountLow?.();
  channel.onerror = () => transport.onError?.();
  channel.onclose = notifyClose;
  return transport;
}

export function webSocketBlobTransport(url: string, protocols?: string[]): BlobTransport {
  const ws = new WebSocket(url, protocols);
  ws.binaryType = 'arraybuffer';
  let lowThreshold = BLOB_LOW_WATER_BYTES;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  const stopPoll = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const transport: BlobTransport = {
    get isOpen() {
      return ws.readyState === WebSocket.OPEN;
    },
    get bufferedAmount() {
      return ws.bufferedAmount;
    },
    get bufferedAmountLowThreshold() {
      return lowThreshold;
    },
    set bufferedAmountLowThreshold(val: number) {
      lowThreshold = val;
    },
    onOpen: null,
    onMessage: null,
    onBufferedAmountLow: null,
    onError: null,
    onClose: null,
    send(data: string | ArrayBuffer) {
      ws.send(data);
      if (ws.bufferedAmount > lowThreshold && pollTimer === null) {
        pollTimer = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount <= lowThreshold) {
            stopPoll();
            transport.onBufferedAmountLow?.();
          }
        }, 15);
      }
    },
    close() {
      stopPoll();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    },
  };

  ws.onopen = () => transport.onOpen?.();
  ws.onmessage = (event) => {
    const data = event.data;
    if (typeof data === 'string' || data instanceof ArrayBuffer) {
      transport.onMessage?.(data);
    } else if (data instanceof Blob) {
      data.arrayBuffer().then((buf) => transport.onMessage?.(buf), () => {});
    }
  };
  ws.onerror = () => transport.onError?.();
  ws.onclose = () => {
    stopPoll();
    transport.onClose?.();
  };
  return transport;
}

type ServerControlMessage =
  | { op: 'ok'; id: string; hash?: string; path?: string }
  | { op: 'meta'; id: string; mime?: string; size?: number }
  | { op: 'end'; id: string }
  | { op: 'error'; id: string; message?: string };

interface ActiveOp {
  id: string;
  kind: 'put' | 'get' | 'delete';
  mime: string;
  expectedSize?: number;
  receivedBytes: number;
  metaReceived: boolean;
  chunks: ArrayBuffer[];
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

const DEFAULT_MAX_RECEIVE_BYTES = 50 * 1024 * 1024;

export class DataChannelFileStoreAdapter implements FileStoreAdapter {
  private readonly transport: BlobTransport;
  private readonly chunkBytes: number;
  private readonly highWaterBytes: number;
  private readonly maxReceiveBytes: number;
  private readonly openWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private drainWaiter: (() => void) | null = null;
  private queue: Promise<void> = Promise.resolve();
  private activeOp: ActiveOp | null = null;
  private nextId = 0;
  private closed = false;

  constructor(
    transport: BlobTransport,
    options?: {
      chunkBytes?: number;
      highWaterBytes?: number;
      lowWaterBytes?: number;
      maxReceiveBytes?: number;
    },
  ) {
    this.transport = transport;
    this.chunkBytes = options?.chunkBytes ?? BLOB_CHUNK_BYTES;
    this.highWaterBytes = options?.highWaterBytes ?? BLOB_HIGH_WATER_BYTES;
    this.maxReceiveBytes = options?.maxReceiveBytes ?? DEFAULT_MAX_RECEIVE_BYTES;
    transport.bufferedAmountLowThreshold = options?.lowWaterBytes ?? BLOB_LOW_WATER_BYTES;

    transport.onOpen = () => {
      const waiters = this.openWaiters.splice(0, this.openWaiters.length);
      for (const w of waiters) w.resolve();
    };
    transport.onBufferedAmountLow = () => {
      const w = this.drainWaiter;
      this.drainWaiter = null;
      w?.();
    };
    transport.onMessage = (data) => this.handleMessage(data);
    transport.onError = () => this.failAll(new Error('Blob transport error'));
    transport.onClose = () => this.failAll(new Error('Blob transport closed'));
  }

  get isOpen(): boolean {
    return !this.closed && this.transport.isOpen;
  }

  addFile(blob: Blob, path: string): Promise<AddFileResult> {
    return this.enqueue(async () => {
      await this.ensureOpen();
      const id = `blob-${++this.nextId}`;
      const mime = blob.type || 'application/octet-stream';
      const buffer = await blob.arrayBuffer();

      const responsePromise = new Promise<AddFileResult>((resolve, reject) => {
        this.activeOp = {
          id,
          kind: 'put',
          mime,
          receivedBytes: 0,
          metaReceived: false,
          chunks: [],
          resolve,
          reject,
        };
      });

      try {
        this.transport.send(
          JSON.stringify({ op: 'put', id, path, mime, size: buffer.byteLength }),
        );
        for (let offset = 0; offset < buffer.byteLength; offset += this.chunkBytes) {
          if (this.closed || !this.transport.isOpen) {
            throw new Error('Blob transport closed during upload');
          }
          if (this.transport.bufferedAmount > this.highWaterBytes) {
            await this.waitForDrain();
          }
          const slice = buffer.slice(offset, Math.min(offset + this.chunkBytes, buffer.byteLength));
          this.transport.send(slice);
        }
        this.transport.send(JSON.stringify({ op: 'end', id }));
      } catch (err) {
        if (this.activeOp?.id === id) {
          this.activeOp = null;
        }
        throw err;
      }
      return await responsePromise;
    });
  }

  getFile(path: string): Promise<Blob> {
    return this.enqueue(async () => {
      await this.ensureOpen();
      const id = `blob-${++this.nextId}`;
      const responsePromise = new Promise<Blob>((resolve, reject) => {
        this.activeOp = {
          id,
          kind: 'get',
          mime: 'application/octet-stream',
          receivedBytes: 0,
          metaReceived: false,
          chunks: [],
          resolve,
          reject,
        };
      });
      try {
        this.transport.send(JSON.stringify({ op: 'get', id, path }));
      } catch (err) {
        if (this.activeOp?.id === id) this.activeOp = null;
        throw err;
      }
      return await responsePromise;
    });
  }

  removeFile(path: string): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureOpen();
      const id = `blob-${++this.nextId}`;
      const responsePromise = new Promise<void>((resolve, reject) => {
        this.activeOp = {
          id,
          kind: 'delete',
          mime: '',
          receivedBytes: 0,
          metaReceived: false,
          chunks: [],
          resolve,
          reject,
        };
      });
      try {
        this.transport.send(JSON.stringify({ op: 'delete', id, path }));
      } catch (err) {
        if (this.activeOp?.id === id) this.activeOp = null;
        throw err;
      }
      await responsePromise;
    });
  }

  async eraseStorage(): Promise<void> {
    // Remote authority owns blobs; nothing to wipe locally.
  }

  close(): void {
    if (this.closed) return;
    this.failAll(new Error('Blob adapter closed'));
    this.transport.close();
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private ensureOpen(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Blob transport closed'));
    if (this.transport.isOpen) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.openWaiters.push({ resolve, reject });
    });
  }

  private waitForDrain(): Promise<void> {
    if (this.closed || !this.transport.isOpen) {
      return Promise.reject(new Error('Blob transport closed while draining'));
    }
    return new Promise<void>((resolve) => {
      this.drainWaiter = resolve;
    });
  }

  private handleMessage(data: string | ArrayBuffer): void {
    const op = this.activeOp;
    if (!op) return;

    if (data instanceof ArrayBuffer) {
      if (op.kind === 'get') {
        op.receivedBytes += data.byteLength;
        if (
          op.receivedBytes > this.maxReceiveBytes ||
          (op.expectedSize !== undefined && op.receivedBytes > op.expectedSize)
        ) {
          this.failAll(
            new Error(
              `Blob transfer exceeded expected/max size (${op.receivedBytes} bytes)`,
            ),
          );
          this.transport.close();
          return;
        }
        op.chunks.push(data);
      }
      return;
    }

    let msg: ServerControlMessage;
    try {
      msg = JSON.parse(data) as ServerControlMessage;
    } catch {
      return;
    }
    if (msg.id !== op.id) return;

    if (msg.op === 'error') {
      this.activeOp = null;
      op.reject(new Error(msg.message || 'Blob transfer failed'));
      return;
    }
    if (op.kind === 'put' && msg.op === 'ok') {
      this.activeOp = null;
      op.resolve({ hash: msg.hash ?? '', path: msg.path ?? '' } satisfies AddFileResult);
      return;
    }
    if (op.kind === 'delete' && msg.op === 'ok') {
      this.activeOp = null;
      op.resolve(undefined);
      return;
    }
    if (op.kind === 'get' && msg.op === 'meta') {
      op.mime = msg.mime || 'application/octet-stream';
      op.metaReceived = true;
      if (typeof msg.size === 'number') {
        if (!Number.isFinite(msg.size) || msg.size < 0 || msg.size > this.maxReceiveBytes) {
          this.failAll(
            new Error(`Blob size ${msg.size} exceeds maxReceiveBytes (${this.maxReceiveBytes})`),
          );
          this.transport.close();
          return;
        }
        op.expectedSize = msg.size;
      }
      return;
    }
    if (op.kind === 'get' && msg.op === 'end') {
      this.activeOp = null;
      if (!op.metaReceived) {
        op.reject(new Error('Blob transfer ended without metadata'));
        return;
      }
      if (op.expectedSize !== undefined && op.receivedBytes !== op.expectedSize) {
        op.reject(
          new Error(
            `Truncated blob transfer: expected ${op.expectedSize} bytes, received ${op.receivedBytes}`,
          ),
        );
        return;
      }
      op.resolve(new Blob(op.chunks, { type: op.mime }));
    }
  }

  private failAll(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    const waiters = this.openWaiters.splice(0, this.openWaiters.length);
    for (const w of waiters) w.reject(err);
    const drain = this.drainWaiter;
    this.drainWaiter = null;
    drain?.();
    const op = this.activeOp;
    this.activeOp = null;
    op?.reject(err);
  }
}

/**
 * Read-through cache composing a local FileStoreAdapter (e.g. CacheFileStoreAdapter)
 * with a remote FileStoreAdapter (e.g. DataChannelFileStoreAdapter).
 */
export class CachedFileStoreAdapter implements FileStoreAdapter {
  constructor(
    private readonly local: FileStoreAdapter,
    private readonly remote: FileStoreAdapter,
  ) {}

  async addFile(blob: Blob, path: string): Promise<AddFileResult> {
    const res = await this.remote.addFile(blob, path);
    try {
      await this.local.addFile(blob, res.path || path);
    } catch {
      // Cache write failure is non-fatal.
    }
    return res;
  }

  async getFile(path: string): Promise<Blob> {
    try {
      return await this.local.getFile(path);
    } catch {
      const blob = await this.remote.getFile(path);
      try {
        await this.local.addFile(blob, path);
      } catch {
        // Cache write failure is non-fatal.
      }
      return blob;
    }
  }

  async removeFile(path: string): Promise<void> {
    await this.remote.removeFile(path);
    try {
      await this.local.removeFile(path);
    } catch {
      // Best-effort local cleanup.
    }
  }

  async eraseStorage(): Promise<void> {
    await this.local.eraseStorage();
  }
}
