jest.mock("strophe.js", () => ({
    $iq: jest.fn(),
    $msg: jest.fn(),
    $pres: jest.fn(),
    Strophe: { Status: {}, Connection: jest.fn() },
}));

import { PeerLink } from "./peerLink";
import { parseExternalServices } from "./xmppSignaling";

const extDiscoRoot = (services: Record<string, string>[]) =>
    ({
        getElementsByTagName: (tag: string) =>
            tag === "service"
                ? services.map((attrs) => ({ getAttribute: (k: string) => attrs[k] ?? null }))
                : [],
    }) as unknown as Element;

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
});
