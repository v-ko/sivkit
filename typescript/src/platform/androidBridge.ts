/**
 * TypeScript client for the Android `SivkitBridge` (`WebViewCompat.addWebMessageListener`).
 *
 * Gracefully detects absence in a plain desktop browser (`hasSivkitHost() === false`).
 */

export type ListenerHandle = { remove: () => void };

interface NativeWebMessagePort {
    postMessage(message: string): void;
    onmessage: ((event: { data: string }) => void) | null;
}

declare global {
    interface Window {
        __sivkitNative?: NativeWebMessagePort;
    }
}

type PendingCall = {
    resolve: (value: any) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout> | null;
};

type EventListener = (data: any) => void;

const DEFAULT_CALL_TIMEOUT_MS = 30_000;

class SivkitAndroidBridge {
    private nextId = 0;
    private initialized = false;
    private ready = false;
    private registeredPlugins = new Set<string>();
    private readonly pending = new Map<string, PendingCall>();
    private readonly listeners = new Map<string, Set<EventListener>>();

    get available(): boolean {
        return typeof window !== 'undefined' && Boolean(window.__sivkitNative);
    }

    get isReady(): boolean {
        return this.ready;
    }

    hasPlugin(name: string): boolean {
        return this.registeredPlugins.has(name);
    }

    private ensureInit(): NativeWebMessagePort | null {
        if (typeof window === 'undefined' || !window.__sivkitNative) return null;
        const port = window.__sivkitNative;
        if (!this.initialized) {
            port.onmessage = (event) => this.handleMessage(event.data);
            port.postMessage(JSON.stringify({ type: 'hello' }));
            this.initialized = true;
        }
        return port;
    }

    call<T = void>(
        plugin: string,
        method: string,
        args: Record<string, unknown> = {},
        timeoutMs: number = DEFAULT_CALL_TIMEOUT_MS,
    ): Promise<T> {
        let port: NativeWebMessagePort | null;
        try {
            port = this.ensureInit();
        } catch (err) {
            return Promise.reject(err instanceof Error ? err : new Error(String(err)));
        }
        if (!port) {
            return Promise.reject(new Error(`Sivkit native host is not available (${plugin}.${method})`));
        }
        const id = `c${++this.nextId}`;
        return new Promise<T>((resolve, reject) => {
            const timer =
                timeoutMs > 0
                    ? setTimeout(() => {
                          if (!this.pending.delete(id)) return;
                          reject(new Error(`Native call timed out: ${plugin}.${method}`));
                      }, timeoutMs)
                    : null;
            this.pending.set(id, { resolve, reject, timer });
            try {
                port.postMessage(JSON.stringify({ type: 'call', id, plugin, method, args }));
            } catch (err) {
                if (timer) clearTimeout(timer);
                this.pending.delete(id);
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }

    addListener(plugin: string, event: string, cb: EventListener): ListenerHandle | undefined {
        let port: NativeWebMessagePort | null;
        try {
            port = this.ensureInit();
        } catch {
            return undefined;
        }
        if (!port) return undefined;
        const key = `${plugin}:${event}`;
        let set = this.listeners.get(key);
        if (!set) {
            set = new Set();
            this.listeners.set(key, set);
        }
        set.add(cb);
        return {
            remove: () => {
                const current = this.listeners.get(key);
                if (!current) return;
                current.delete(cb);
                if (current.size === 0) this.listeners.delete(key);
            },
        };
    }

    private handleMessage(raw: string): void {
        let msg: any;
        try {
            msg = JSON.parse(raw);
        } catch {
            return;
        }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
            this.ready = true;
            if (Array.isArray(msg.plugins)) {
                this.registeredPlugins = new Set(msg.plugins.filter((p: unknown) => typeof p === 'string'));
            }
            return;
        }
        if (msg.type === 'result' && typeof msg.id === 'string') {
            const entry = this.pending.get(msg.id);
            if (!entry) return;
            if (entry.timer) clearTimeout(entry.timer);
            this.pending.delete(msg.id);
            entry.resolve(msg.data);
            return;
        }
        if (msg.type === 'error' && typeof msg.id === 'string') {
            const entry = this.pending.get(msg.id);
            if (!entry) return;
            if (entry.timer) clearTimeout(entry.timer);
            this.pending.delete(msg.id);
            entry.reject(new Error(typeof msg.message === 'string' ? msg.message : 'Native bridge error'));
            return;
        }
        if (msg.type === 'event' && typeof msg.plugin === 'string' && typeof msg.event === 'string') {
            const set = this.listeners.get(`${msg.plugin}:${msg.event}`);
            if (!set) return;
            for (const cb of [...set]) {
                try {
                    cb(msg.data ?? {});
                } catch {
                    // Isolate listener errors.
                }
            }
        }
    }
}

export const sivkitBridge = new SivkitAndroidBridge();

export const hasSivkitHost = (): boolean => sivkitBridge.available;

export const setCanGoBack = (enabled: boolean): Promise<void> | undefined =>
    sivkitBridge.available ? sivkitBridge.call<void>('SivkitNav', 'setCanGoBack', { enabled }) : undefined;

export const onBackButton = (cb: () => void): ListenerHandle | undefined =>
    sivkitBridge.addListener('SivkitNav', 'backButton', () => cb());

export const onAppResumed = (cb: () => void): ListenerHandle | undefined =>
    sivkitBridge.addListener('SivkitLifecycle', 'appResumed', () => cb());

export const onNetworkChanged = (cb: () => void): ListenerHandle | undefined =>
    sivkitBridge.addListener('SivkitLifecycle', 'networkChanged', () => cb());
