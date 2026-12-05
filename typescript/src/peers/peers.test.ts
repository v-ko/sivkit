jest.mock("strophe.js", () => ({
    $iq: jest.fn(),
    $msg: jest.fn(),
    $pres: jest.fn(),
    Strophe: { Status: {}, Connection: jest.fn() },
}));

import { PeerLink } from "./peerLink";
import { assertSecureServiceUrl, parseExternalServices } from "./xmppSignaling";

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
    it("maps STUN/TURN entries, strips ?transport= on STUN, brackets IPv6, and skips non-ICE", () => {
        const root = extDiscoRoot([
            { type: "stun", transport: "udp", host: "stun.example.org", port: "3478" },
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

        // Reconnect after mic ended degrades safely to a trackless "audio" transceiver.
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
});
