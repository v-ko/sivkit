import {
  BlobTransport,
  CachedFileStoreAdapter,
  DataChannelFileStoreAdapter,
} from './DataChannelFileStoreAdapter';
import { InMemoryFileStoreAdapter } from './InMemoryFileStoreAdapter';

function createLoopbackBlobTransport(options?: { chunkSize?: number }) {
  const stored = new Map<string, { mime: string; data: Uint8Array }>();
  let rxChunks: Uint8Array[] = [];
  let rxHeader: { id: string; path: string; mime: string } | null = null;
  const sentFrames: Array<string | ArrayBuffer> = [];
  let backpressureTriggered = false;

  const transport: BlobTransport = {
    isOpen: true,
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    onOpen: null,
    onMessage: null,
    onBufferedAmountLow: null,
    onError: null,
    onClose: null,
    send(data) {
      sentFrames.push(data);
      if (data instanceof ArrayBuffer) {
        rxChunks.push(new Uint8Array(data));
        // Simulate SCTP send buffer pressure once on large uploads.
        if (!backpressureTriggered && rxChunks.length === 1) {
          backpressureTriggered = true;
          (transport as { bufferedAmount: number }).bufferedAmount = 512 * 1024;
          setTimeout(() => {
            (transport as { bufferedAmount: number }).bufferedAmount = 0;
            transport.onBufferedAmountLow?.();
          }, 5);
        }
        return;
      }

      const msg = JSON.parse(data);
      if (msg.op === 'put') {
        rxHeader = { id: msg.id, path: msg.path, mime: msg.mime };
        rxChunks = [];
      } else if (msg.op === 'end' && rxHeader && rxHeader.id === msg.id) {
        const total = rxChunks.reduce((acc, c) => acc + c.byteLength, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const c of rxChunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        const canonicalPath = `ab/${rxHeader.path}`;
        stored.set(canonicalPath, { mime: rxHeader.mime, data: merged });
        const id = rxHeader.id;
        rxHeader = null;
        rxChunks = [];
        queueMicrotask(() =>
          transport.onMessage?.(
            JSON.stringify({ op: 'ok', id, hash: 'deadbeef', path: canonicalPath }),
          ),
        );
      } else if (msg.op === 'get') {
        const entry = stored.get(msg.path);
        if (!entry) {
          queueMicrotask(() =>
            transport.onMessage?.(JSON.stringify({ op: 'error', id: msg.id, message: 'not found' })),
          );
          return;
        }
        const chunkSize = options?.chunkSize ?? 16 * 1024;
        queueMicrotask(() => {
          transport.onMessage?.(
            JSON.stringify({ op: 'meta', id: msg.id, mime: entry.mime, size: entry.data.byteLength }),
          );
          for (let i = 0; i < entry.data.byteLength; i += chunkSize) {
            const slice = entry.data.slice(i, Math.min(i + chunkSize, entry.data.byteLength));
            transport.onMessage?.(slice.buffer);
          }
          transport.onMessage?.(JSON.stringify({ op: 'end', id: msg.id }));
        });
      } else if (msg.op === 'delete') {
        stored.delete(msg.path);
        queueMicrotask(() => transport.onMessage?.(JSON.stringify({ op: 'ok', id: msg.id })));
      }
    },
    close() {
      (transport as { isOpen: boolean }).isOpen = false;
    },
  };

  return { transport, stored, sentFrames };
}

describe('DataChannelFileStoreAdapter & CachedFileStoreAdapter', () => {
  it('streams multi-chunk binary uploads with backpressure, fetches back, and caches locally', async () => {
    const { transport, stored, sentFrames } = createLoopbackBlobTransport({ chunkSize: 4096 });
    const remote = new DataChannelFileStoreAdapter(transport, {
      chunkBytes: 4096,
      highWaterBytes: 8192,
      lowWaterBytes: 2048,
    });
    const local = new InMemoryFileStoreAdapter();
    const cached = new CachedFileStoreAdapter(local, remote);

    // 1. Multi-chunk binary upload (10 KiB -> 3 binary chunks + header/end JSON).
    const payload = new Uint8Array(10 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
    const blob = new Blob([payload], { type: 'image/webp' });

    const added = await cached.addFile(blob, 'photo.webp');
    expect(added).toEqual({ hash: 'deadbeef', path: 'ab/photo.webp' });
    const binaryFrames = sentFrames.filter((f) => f instanceof ArrayBuffer);
    expect(binaryFrames).toHaveLength(3);
    expect(stored.get('ab/photo.webp')?.data).toEqual(payload);

    // 2. Reading via CachedFileStoreAdapter hits local cache without hitting remote again.
    const framesBeforeCachedRead = sentFrames.length;
    const fromCache = await cached.getFile('ab/photo.webp');
    expect(new Uint8Array(await fromCache.arrayBuffer())).toEqual(payload);
    expect(sentFrames.length).toBe(framesBeforeCachedRead);

    // 3. Clearing local cache triggers a remote chunked binary fetch and repopulates local cache.
    await local.eraseStorage();
    const fromRemote = await cached.getFile('ab/photo.webp');
    expect(fromRemote.type).toBe('image/webp');
    expect(new Uint8Array(await fromRemote.arrayBuffer())).toEqual(payload);
    expect(sentFrames.length).toBeGreaterThan(framesBeforeCachedRead);

    // 4. Missing remote path rejects cleanly.
    await expect(cached.getFile('ab/missing.webp')).rejects.toThrow(/not found/);
  });
});
