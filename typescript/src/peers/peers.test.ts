const stropheMock = {
    $iq: jest.fn(() => ({ c: jest.fn().mockReturnThis() })),
    $msg: jest.fn(() => ({ c: jest.fn().mockReturnThis(), t: jest.fn().mockReturnThis(), up: jest.fn().mockReturnThis() })),
    $pres: jest.fn(() => ({})),
    Strophe: {
        Status: {
            CONNECTING: 1,
            CONNFAIL: 2,
            AUTHFAIL: 4,
            CONNECTED: 5,
            DISCONNECTED: 6,
        },
        Connection: jest.fn(),
    },
};

jest.mock("strophe.js", () => stropheMock);

import { seal, unseal, unsealDetailed } from "./identity";
import { PeerLink } from "./peerLink";
import {
    assertSecureServiceUrl,
    parseExternalServices,
    type PeerRejection,
    XmppSignaling,
} from "./xmppSignaling";

const extDiscoRoot = (services: Record<string, string>[]) =>
    ({
        getElementsByTagName: (tag: string) =>
            tag === "service"
                ? services.map((attrs) => ({ getAttribute: (k: string) => attrs[k] ?? null }))
                : [],
    }) as unknown as Element;

describe("assertSecureServiceUrl", () => {
    it("accepts wss:// and https:// and rejects cleartext ws:// or http://", () => {
        expect(() => assertSecureServiceUrl("wss://xmpp.example.org/xmpp-websocket")).not.toThrow();
        expect(() => assertSecureServiceUrl("https://xmpp.example.org/http-bind")).not.toThrow();
        expect(() => assertSecureServiceUrl("ws://xmpp.example.org/xmpp-websocket")).toThrow(/wss:\/\//);
        expect(() => assertSecureServiceUrl("http://xmpp.example.org/http-bind")).toThrow(/wss:\/\//);
        expect(() => assertSecureServiceUrl("not a url")).toThrow(/Invalid/);
    });
});

describe("parseExternalServices (XEP-0215)", () => {
    it("maps STUN/TURN entries, strips ?transport= on STUN, brackets IPv6, deduplicates, and skips non-ICE", () => {
        const root = extDiscoRoot([
            { type: "stun", transport: "udp", host: "stun.example.org", port: "3478" },
            { type: "stun", transport: "tcp", host: "stun.example.org", port: "3478" },
            {
                type: "turn",
                transport: "udp",
                host: "turn.example.org",
                port: "3478",
                username: "1700000:user",
                password: "secret",
            },
            {
                type: "turn",
                transport: "udp",
                host: "turn.example.org",
                port: "3478",
                username: "1700000:user",
                password: "secret",
            },
            { type: "turns", transport: "tcp", host: "2001:db8::1", port: "5349" },
            { type: "ftp", host: "files.example.org", port: "21" },
            { type: "stun" },
        ]);

        expect(parseExternalServices(root)).toEqual([
            { urls: "stun:stun.example.org:3478" },
            {
                urls: "turn:turn.example.org:3478?transport=udp",
                username: "1700000:user",
                credential: "secret",
            },
            { urls: "turns:[2001:db8::1]:5349?transport=tcp" },
        ]);
    });
});

describe("PeerLink", () => {
    const origRTC = (globalThis as any).RTCPeerConnection;
    afterEach(() => {
        (globalThis as any).RTCPeerConnection = origRTC;
    });

    it("passes discovered ICE servers and recreates named data channels on reconnect", async () => {
        const created: any[] = [];
        (globalThis as any).RTCPeerConnection = class {
            connectionState = "new";
            iceGatheringState = "complete";
            localDescription: any = null;
            onconnectionstatechange: (() => void) | null = null;
            channels: string[] = [];
            constructor(public config: RTCConfiguration = {}) {
                created.push(this);
            }
            createDataChannel(label: string) {
                this.channels.push(label);
                return { label } as RTCDataChannel;
            }
            async setLocalDescription() {
                this.localDescription = { type: "offer", sdp: "v=0" };
            }
            addEventListener() {}
            close() {}
        };

        const opened: string[] = [];
        const ice: RTCIceServer[] = [{ urls: "turn:turn.example.org:3478", username: "u", credential: "p" }];
        const link = new PeerLink({
            send: () => {},
            log: () => {},
            getIceServers: async () => ice,
            onDataChannel: (ch) => opened.push(ch.label),
        });

        await link.call([], ["agent-sync"]);
        expect(created[0].config.iceServers).toEqual(ice);
        expect(opened).toEqual(["agent-sync"]);

        // On connection failure, callAgain preserves the data channel list.
        created[0].connectionState = "failed";
        created[0].onconnectionstatechange?.();
        await new Promise((r) => setTimeout(r, 10));

        expect(created).toHaveLength(2);
        expect(created[1].channels).toEqual(["agent-sync"]);
        link.close();
    });

    it("opens dynamic data channels on demand, drops closing/closed ones, and reopens active ones without duplicates", async () => {
        type FakeChannel = {
            label: string;
            readyState: RTCDataChannelState;
            listeners: Map<string, Array<() => void>>;
            addEventListener: (event: string, cb: () => void) => void;
            close: () => void;
            emitClose: () => void;
        };

        const makeChannel = (label: string, deferClose = false): FakeChannel => {
            const ch: FakeChannel = {
                label,
                readyState: "open",
                listeners: new Map(),
                addEventListener(event, cb) {
                    const list = this.listeners.get(event) ?? [];
                    list.push(cb);
                    this.listeners.set(event, list);
                },
                emitClose() {
                    this.readyState = "closed";
                    for (const cb of this.listeners.get("close") ?? []) cb();
                },
                close() {
                    this.readyState = "closing";
                    if (!deferClose) this.emitClose();
                },
            };
            return ch;
        };

        const created: any[] = [];
        let holdIce: (() => void) | null = null;
        let deferNextClose = false;
        let nextOfferResolve: (() => void) | null = null;
        const awaitNextOffer = () =>
            new Promise<void>((resolve) => {
                nextOfferResolve = resolve;
            });

        (globalThis as any).RTCPeerConnection = class {
            connectionState: RTCPeerConnectionState = "connected";
            iceGatheringState = "complete";
            localDescription: any = null;
            onconnectionstatechange: (() => void) | null = null;
            channelObjs: FakeChannel[] = [];
            get channels() {
                return this.channelObjs.map((c) => c.label);
            }
            constructor() {
                created.push(this);
            }
            createDataChannel(label: string) {
                const ch = makeChannel(label, deferNextClose);
                deferNextClose = false;
                this.channelObjs.push(ch);
                return ch as unknown as RTCDataChannel;
            }
            async setRemoteDescription() {}
            async setLocalDescription() {
                this.localDescription = { type: "offer", sdp: "v=0" };
            }
            addEventListener() {}
            close() {
                // Match WebRTC abrupt close: mark closed without running channel closing events.
                this.connectionState = "closed";
            }
        };

        const opened: string[] = [];
        let reopenInCallback = false;
        const link = new PeerLink({
            send: () => {
                const resolve = nextOfferResolve;
                nextOfferResolve = null;
                resolve?.();
            },
            log: () => {},
            getIceServers: async () => {
                if (holdIce) {
                    await new Promise<void>((resolve) => {
                        const prev = holdIce!;
                        holdIce = () => {
                            holdIce = null;
                            prev();
                            resolve();
                        };
                    });
                }
                return [];
            },
            onDataChannel: (ch) => {
                opened.push(ch.label);
                // Re-opening a retained dynamic channel from inside onDataChannel must not duplicate it.
                if (reopenInCallback && ch.label === "agent-sync") {
                    link.openDataChannel("chat:s2");
                }
            },
        });

        // Offline, answer-side, and media-only (no SCTP channels) calls reject dynamic opens.
        expect(link.openDataChannel("chat:stale")).toBeNull();
        await link.receive({ type: "offer", sdp: "v=0", call: "remote-1" });
        expect(link.openDataChannel("chat:answer-side")).toBeNull();
        await link.call([], []);
        expect(link.openDataChannel("chat:no-sctp")).toBeNull();

        await link.call([], ["agent-sync"]);
        expect(opened).toEqual(["agent-sync"]);

        // On-demand open creates the channel once and is idempotent while live.
        deferNextClose = true;
        const chat1 = link.openDataChannel("chat:s1");
        expect(chat1).not.toBeNull();
        expect(link.openDataChannel("chat:s1")).toBe(chat1);
        expect(opened).toEqual(["agent-sync", "chat:s1"]);

        // Direct channel.close() leaving the channel in "closing" must not reopen it on reconnect.
        chat1!.close();
        expect(chat1!.readyState).toBe("closing");

        // Closing via closeDataChannel() then immediately reopening ignores a late close event.
        deferNextClose = true;
        const chat2Old = link.openDataChannel("chat:s2") as unknown as FakeChannel;
        link.closeDataChannel("chat:s2");
        const chat2New = link.openDataChannel("chat:s2");
        expect(chat2New).not.toBe(chat2Old);
        chat2Old.emitClose();

        // On reconnect, hold ICE discovery to verify a channel opened mid-reconnect is also created,
        // and verify re-opening chat:s2 inside onDataChannel does not create a duplicate.
        const reconnectOffer = awaitNextOffer();
        reopenInCallback = true;
        holdIce = () => {};
        created[created.length - 1].connectionState = "failed";
        created[created.length - 1].onconnectionstatechange?.();
        expect(link.openDataChannel("chat:s3")).toBeNull();
        holdIce();
        await reconnectOffer;
        reopenInCallback = false;

        expect(created[created.length - 1].channels).toEqual(["agent-sync", "chat:s2", "chat:s3"]);

        // Restarting the peer via explicit call() (e.g. XMPP peer-online) preserves active chats.
        await link.call([], ["agent-sync"]);
        expect(created[created.length - 1].channels).toEqual(["agent-sync", "chat:s2", "chat:s3"]);

        // Closing the link clears dynamic channels so a subsequent fresh call starts clean.
        link.close();
        await link.call([], ["agent-sync"]);
        expect(created[created.length - 1].channels).toEqual(["agent-sync"]);
        link.close();
    });

    it("pre-negotiates trackless transceivers, swaps tracks via setTrack, and degrades ended tracks on reconnect", async () => {
        type FakeTransceiver = {
            arg: string | MediaStreamTrack;
            sender: {
                track: MediaStreamTrack | null;
                replaceTrack: (t: MediaStreamTrack | null) => Promise<void>;
            };
            receiver: { track: { kind: string } };
        };

        const created: any[] = [];
        (globalThis as any).RTCPeerConnection = class {
            connectionState: RTCPeerConnectionState = "connected";
            iceGatheringState = "complete";
            localDescription: any = null;
            onconnectionstatechange: (() => void) | null = null;
            transceivers: FakeTransceiver[] = [];
            constructor() {
                created.push(this);
            }
            addTransceiver(arg: string | MediaStreamTrack) {
                const kind = typeof arg === "string" ? arg : arg.kind;
                const sender = {
                    track: typeof arg === "string" ? null : arg,
                    async replaceTrack(t: MediaStreamTrack | null) {
                        this.track = t;
                    },
                };
                const tr: FakeTransceiver = { arg, sender, receiver: { track: { kind } } };
                this.transceivers.push(tr);
                return tr;
            }
            getTransceivers() {
                return this.transceivers;
            }
            createDataChannel(label: string) {
                return { label, readyState: "open", addEventListener() {}, close() {} } as unknown as RTCDataChannel;
            }
            async setLocalDescription() {
                this.localDescription = { type: "offer", sdp: "v=0" };
            }
            addEventListener() {}
            close() {
                this.connectionState = "closed";
            }
        };

        const link = new PeerLink({ send: () => {}, log: () => {} });
        await link.call(["audio"], ["agent-sync"]);
        expect(created[0].transceivers).toHaveLength(1);
        expect(created[0].transceivers[0].arg).toBe("audio");
        expect(created[0].transceivers[0].sender.track).toBeNull();

        // Attach a live mic track in-place without renegotiating.
        const mic = { kind: "audio", readyState: "live" } as MediaStreamTrack;
        expect(await link.setTrack("audio", mic)).toBe(true);
        expect(created[0].transceivers[0].sender.track).toBe(mic);

        // Reconnect while mic is live preserves the track.
        created[0].connectionState = "failed";
        created[0].onconnectionstatechange?.();
        await new Promise((r) => setTimeout(r, 10));
        expect(created[1].transceivers[0].arg).toBe(mic);

        // Once reconnected, a subsequent failure retries immediately and degrades an ended mic track.
        created[1].connectionState = "connected";
        created[1].onconnectionstatechange?.();
        (mic as any).readyState = "ended";
        created[1].connectionState = "failed";
        created[1].onconnectionstatechange?.();
        await new Promise((r) => setTimeout(r, 10));
        expect(created[2].transceivers[0].arg).toBe("audio");

        // Wrong-kind track rejects and must not corrupt the stored audio slot.
        const videoTrack = { kind: "video", readyState: "live" } as MediaStreamTrack;
        await expect(link.setTrack("audio", videoTrack)).rejects.toThrow(/expected audio track/);
        expect(created[2].transceivers[0].sender.track).toBeNull();

        // Clearing the track resets the sender to null.
        const mic2 = { kind: "audio", readyState: "live" } as MediaStreamTrack;
        expect(await link.setTrack("audio", mic2)).toBe(true);
        expect(await link.setTrack("audio", null)).toBe(true);
        expect(created[2].transceivers[0].sender.track).toBeNull();
        link.close();
    });

    it("settles ICE early on relay/srflx, recovers from unanswered offers, and backs off repeated failures", async () => {
        jest.useFakeTimers();
        try {
            const created: any[] = [];
            (globalThis as any).RTCPeerConnection = class {
                connectionState: RTCPeerConnectionState = "new";
                iceGatheringState: RTCIceGatheringState = "gathering";
                localDescription: any = null;
                onconnectionstatechange: (() => void) | null = null;
                listeners = new Map<string, Set<(e: any) => void>>();
                constructor(public config: RTCConfiguration = {}) {
                    created.push(this);
                }
                createDataChannel(label: string) {
                    return { label, readyState: "connecting", addEventListener() {}, close() {} } as unknown as RTCDataChannel;
                }
                async setLocalDescription() {
                    this.localDescription = { type: "offer", sdp: "v=0" };
                }
                async setRemoteDescription() {}
                addEventListener(type: string, cb: (e: any) => void) {
                    let set = this.listeners.get(type);
                    if (!set) {
                        set = new Set();
                        this.listeners.set(type, set);
                    }
                    set.add(cb);
                }
                removeEventListener(type: string, cb: (e: any) => void) {
                    this.listeners.get(type)?.delete(cb);
                }
                emitCandidate(type: string | null) {
                    const event = type ? { candidate: { type, candidate: `candidate:1 1 udp 1 1.2.3.4 9 typ ${type}` } } : { candidate: null };
                    for (const cb of [...(this.listeners.get("icecandidate") ?? [])]) cb(event);
                }
                close() {
                    this.connectionState = "closed";
                }
            };

            const sent: any[] = [];
            const link = new PeerLink({
                send: (sig) => sent.push(sig),
                log: () => {},
                getIceServers: async () => [{ urls: "turn:turn.example.org:3478?transport=udp" }],
            });

            // 1. With TURN configured, srflx alone does not settle early; relay settles after 400ms.
            const callPromise = link.call([], ["agent-sync"]);
            await jest.advanceTimersByTimeAsync(0);
            created[0].emitCandidate("srflx");
            await jest.advanceTimersByTimeAsync(500);
            expect(sent).toHaveLength(0);

            created[0].emitCandidate("relay");
            await jest.advanceTimersByTimeAsync(399);
            expect(sent).toHaveLength(0);
            await jest.advanceTimersByTimeAsync(1);
            await callPromise;
            expect(sent).toHaveLength(1);

            // 2. Unanswered offer triggers retry after 15s offer timeout (first retry is immediate).
            await jest.advanceTimersByTimeAsync(15_000);
            expect(created).toHaveLength(2);

            // 3. Consecutive failures back off (2s, then 4s) instead of looping immediately.
            created[1].connectionState = "failed";
            created[1].onconnectionstatechange?.();
            await jest.advanceTimersByTimeAsync(1999);
            expect(created).toHaveLength(2);
            await jest.advanceTimersByTimeAsync(1);
            expect(created).toHaveLength(3);

            created[2].connectionState = "failed";
            created[2].onconnectionstatechange?.();
            await jest.advanceTimersByTimeAsync(3999);
            expect(created).toHaveLength(3);
            await jest.advanceTimersByTimeAsync(1);
            expect(created).toHaveLength(4);

            // 4. Explicit call() resets backoff so immediate reconnect works on peer-online / probe.
            const freshCall = link.call([], ["agent-sync"]);
            await jest.advanceTimersByTimeAsync(0);
            created[4].emitCandidate("relay");
            await jest.advanceTimersByTimeAsync(400);
            await freshCall;
            created[4].connectionState = "failed";
            created[4].onconnectionstatechange?.();
            await jest.advanceTimersByTimeAsync(0);
            expect(created).toHaveLength(6);

            link.close();
        } finally {
            jest.useRealTimers();
        }
    });
});

describe("XmppSignaling liveness", () => {
    it("recovers from stalled handshake, keeps alive on XEP-0199 ping, and probes half-open sockets", () => {
        jest.useFakeTimers();
        try {
            let connectCalls = 0;
            let lastCb: ((status: number, cond?: string) => void) | null = null;
            let iqCalls: Array<{ ok: (s: any) => void; err: (s: any) => void }> = [];
            const fakeConn = {
                authenticated: false,
                reset: jest.fn(),
                connect: jest.fn((_jid: string, _pw: string, cb: (s: number, c?: string) => void) => {
                    connectCalls++;
                    lastCb = cb;
                }),
                disconnect: jest.fn(() => {
                    fakeConn.authenticated = false;
                }),
                addHandler: jest.fn(),
                send: jest.fn(),
                sendIQ: jest.fn((_iq: any, ok: (s: any) => void, err: (s: any) => void) => {
                    iqCalls.push({ ok, err });
                }),
            };
            stropheMock.Strophe.Connection.mockImplementation(() => fakeConn);

            const statuses: string[] = [];
            const xmpp = new XmppSignaling(
                { service: "wss://xmpp.example.org/ws", account: "u@example.org", password: "pw" },
                "phone",
                "desktop",
                { publicKey: "pk" } as any,
                { get: async () => undefined, save: async () => {} },
                { log: () => {}, onStatus: (s) => statuses.push(s), onMessage: () => {} },
            );

            // 1. Stalled handshake (no CONNECTED/DISCONNECTED) times out after 15s and schedules reconnect.
            expect(connectCalls).toBe(1);
            jest.advanceTimersByTime(15_000);
            expect(fakeConn.disconnect).toHaveBeenCalledTimes(1);
            expect(statuses[statuses.length - 1]).toBe("reconnecting");

            // 2. probe() cancels backoff timer and reconnects immediately.
            xmpp.probe();
            expect(connectCalls).toBe(2);

            // 3. Connected -> periodic XEP-0199 ping treats an error stanza (e.g. service-unavailable) as alive.
            fakeConn.authenticated = true;
            lastCb!(stropheMock.Strophe.Status.CONNECTED);
            expect(xmpp.online).toBe(true);
            jest.advanceTimersByTime(45_000);
            expect(iqCalls).toHaveLength(1);
            iqCalls[0].err({ nodeName: "iq" });
            jest.advanceTimersByTime(10_000);
            expect(xmpp.online).toBe(true);

            // 4. probe() on a half-open socket sends a 5s ping and reconnects immediately when it times out.
            xmpp.probe();
            expect(iqCalls).toHaveLength(2);
            jest.advanceTimersByTime(5_000);
            expect(connectCalls).toBe(3);

            xmpp.disconnect();
        } finally {
            jest.useRealTimers();
        }
    });
});

describe("unsealDetailed & XmppSignaling peer rejections", () => {
    async function makeAesKey(): Promise<CryptoKey> {
        return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
            "encrypt",
            "decrypt",
        ]);
    }

    it("distinguishes decrypt_failed (key mismatch), clock_skew, and malformed payloads", async () => {
        const keyA = await makeAesKey();
        const keyB = await makeAesKey();

        const sealed = await seal(keyA, { type: "offer", call: "c1" });
        expect(await unsealDetailed(keyA, sealed)).toEqual({
            ok: true,
            value: { type: "offer", call: "c1" },
        });
        expect(await unsealDetailed(keyB, sealed)).toEqual({
            ok: false,
            reason: "decrypt_failed",
        });
        expect(await unseal(keyB, sealed)).toBeNull();

        // Simulate a 5-minute clock skew using Date.now spy
        const realNow = Date.now;
        try {
            Date.now = () => realNow() - 5 * 60 * 1000;
            const stale = await seal(keyA, { type: "offer", call: "old" });
            Date.now = realNow;
            const staleResult = await unsealDetailed(keyA, stale);
            expect(staleResult.ok).toBe(false);
            if (!staleResult.ok && staleResult.reason === "clock_skew") {
                expect(staleResult.skewMs).toBeGreaterThan(4 * 60 * 1000);
            } else {
                throw new Error(`expected clock_skew, got ${JSON.stringify(staleResult)}`);
            }
        } finally {
            Date.now = realNow;
        }

        // Malformed plaintext (not JSON with sentAt)
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const badCipher = await crypto.subtle.encrypt(
            { name: "AES-GCM", iv },
            keyA,
            new TextEncoder().encode("not-json"),
        );
        const toBase64 = (buf: ArrayBuffer | Uint8Array) =>
            btoa(String.fromCharCode(...new Uint8Array(buf)));
        expect(
            await unsealDetailed(keyA, { iv: toBase64(iv), data: toBase64(badCipher) }),
        ).toEqual({ ok: false, reason: "malformed" });
    });

    it("sends structured rejection notices on decrypt_failed, clock_skew, and unknown_sender and surfaces them to onRejected", async () => {
        const sentBodies: string[] = [];
        stropheMock.$msg.mockImplementation(() => {
            const builder: { c: jest.Mock; t: jest.Mock; up: jest.Mock } = {
                c: jest.fn(),
                t: jest.fn(),
                up: jest.fn(),
            };
            builder.c.mockReturnValue(builder);
            builder.up.mockReturnValue(builder);
            builder.t.mockImplementation((text: string) => {
                sentBodies.push(text);
                return builder;
            });
            return builder;
        });

        let msgHandler: ((el: any) => boolean) | null = null;
        let connectCb: ((s: number) => void) | null = null;
        const fakeConn = {
            authenticated: true,
            reset: jest.fn(),
            connect: jest.fn((_jid: string, _pw: string, cb: (s: number) => void) => {
                connectCb = cb;
            }),
            disconnect: jest.fn(),
            addHandler: jest.fn((fn: any, _ns: any, name: string) => {
                if (name === "message") msgHandler = fn;
            }),
            send: jest.fn(),
            sendIQ: jest.fn(),
        };
        stropheMock.Strophe.Connection.mockImplementation(() => fakeConn);

        const keyDesktop = await makeAesKey();
        const keyWrong = await makeAesKey();
        const logs: string[] = [];
        const rejections: PeerRejection[] = [];

        const xmpp = new XmppSignaling(
            { service: "wss://xmpp.example.org/ws", account: "u@example.org", password: "pw" },
            "desktop",
            "phone",
            {
                publicKey: "DESKTOP_KEY_NEW",
                sharedKey: async () => keyDesktop,
            } as any,
            {
                get: async (k) =>
                    k === "PHONE_KEY"
                        ? { publicKey: "PHONE_KEY", name: "Test Phone", pairedAt: "" }
                        : undefined,
                save: async () => {},
            },
            {
                log: (line) => logs.push(line),
                onMessage: () => {},
                onUnknownSender: () => false,
                onRejected: (r) => {
                    rejections.push(r);
                },
            },
        );
        connectCb!(stropheMock.Strophe.Status.CONNECTED);

        const deliver = async (payload: unknown) => {
            const body = JSON.stringify(payload);
            msgHandler!({
                getElementsByTagName: () => [{ textContent: body }],
            });
            await new Promise((r) => setTimeout(r, 20));
        };

        // 1. Key mismatch -> logs decryption failed and sends decrypt_failed rejection notice
        const wrongKeySealed = await seal(keyWrong, { type: "offer", sdp: "v=0", call: "1" });
        await deliver({ from: "PHONE_KEY", sealed: wrongKeySealed });
        expect(logs.some((l) => l.includes("decryption failed (key mismatch)"))).toBe(true);
        expect(JSON.parse(sentBodies[sentBodies.length - 1])).toEqual({
            type: "rejected",
            reason: "decrypt_failed",
            senderKey: "DESKTOP_KEY_NEW",
        });

        // 2. Unknown sender explicitly rejected (onUnknownSender returns false) -> sends unknown_sender
        await deliver({ from: "STRANGER_KEY", sealed: wrongKeySealed });
        expect(JSON.parse(sentBodies[sentBodies.length - 1])).toEqual({
            type: "rejected",
            reason: "unknown_sender",
            senderKey: "DESKTOP_KEY_NEW",
        });

        // 3. Receiving a rejection notice triggers onRejected and does NOT echo another rejection
        const beforeCount = sentBodies.length;
        await deliver({
            type: "rejected",
            reason: "decrypt_failed",
            senderKey: "DESKTOP_KEY_NEW",
        });
        expect(rejections).toEqual([
            { reason: "decrypt_failed", senderKey: "DESKTOP_KEY_NEW" },
        ]);
        expect(sentBodies.length).toBe(beforeCount);

        xmpp.disconnect();
    });
});
