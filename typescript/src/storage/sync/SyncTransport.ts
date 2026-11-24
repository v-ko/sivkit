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

export function dataChannelTransport(channel: RTCDataChannel): SyncTransport {
    let onOpenCb: (() => void) | null = null;
    let onCloseCb: ((code: number, reason: string) => void) | null = null;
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
            channel.send(data);
        },
        close() {
            channel.close();
        },
    };

    channel.onopen = notifyOpen;
    channel.onmessage = (event) =>
        transport.onMessage?.(typeof event.data === 'string' ? event.data : String(event.data));
    channel.onerror = () => transport.onError?.();
    channel.onclose = notifyClose;
    return transport;
}
