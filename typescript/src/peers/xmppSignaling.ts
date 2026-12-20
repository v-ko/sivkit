// XMPP as the signaling channel between the devices of one account.
import { $iq, $msg, $pres, Strophe } from "strophe.js";
import {
  type DeviceIdentity,
  type Sealed,
  type UnsealFailureReason,
  seal,
  unsealDetailed,
} from "./identity";
import type { TrustedDevice, TrustStore } from "./trust";

export type Account = { service: string; account: string; password: string };
// `from` is the sender's public key. It selects the shared key for the sealed message.
export type Envelope = { from: string; sealed: Sealed };
export type SignalingStatus = "connecting" | "online" | "reconnecting" | "offline";
export type RejectionReason = UnsealFailureReason | "unknown_sender";
export type PeerRejection = {
  reason: RejectionReason;
  senderKey: string;
  skewMs?: number;
};

type RejectionNotice = {
  type: "rejected";
  reason: RejectionReason;
  senderKey: string;
  skewMs?: number;
};

const REJECTION_REASONS = new Set<RejectionReason>([
  "decrypt_failed",
  "malformed",
  "clock_skew",
  "unknown_sender",
]);

function parseRejectionNotice(value: unknown): PeerRejection | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.type !== "rejected") return null;
  if (typeof raw.reason !== "string" || !REJECTION_REASONS.has(raw.reason as RejectionReason)) {
    return null;
  }
  if (typeof raw.senderKey !== "string" || !raw.senderKey) return null;
  if (raw.skewMs !== undefined && (typeof raw.skewMs !== "number" || !Number.isFinite(raw.skewMs))) {
    return null;
  }
  const rejection: PeerRejection = {
    reason: raw.reason as RejectionReason,
    senderKey: raw.senderKey,
  };
  if (raw.skewMs !== undefined) rejection.skewMs = raw.skewMs;
  return rejection;
}

function isEnvelope(value: unknown): value is Envelope {
  if (!value || typeof value !== "object") return false;
  const raw = value as Record<string, unknown>;
  if (typeof raw.from !== "string" || !raw.from) return false;
  if (!raw.sealed || typeof raw.sealed !== "object") return false;
  const sealed = raw.sealed as Record<string, unknown>;
  return typeof sealed.iv === "string" && typeof sealed.data === "string";
}

function formatRejection(rejection: PeerRejection): string {
  if (rejection.reason === "clock_skew") {
    const suffix =
      rejection.skewMs !== undefined ? ` (${Math.round(Math.abs(rejection.skewMs) / 1000)}s)` : "";
    return `clock skew${suffix}`;
  }
  if (rejection.reason === "decrypt_failed") return "decryption failed (key mismatch)";
  if (rejection.reason === "unknown_sender") return "device not paired on peer";
  return "malformed payload";
}

export type SignalingEvents = {
  log: (line: string) => void;
  onStatus?: (status: SignalingStatus) => void;
  onPeerOnline?: () => void;
  // A message from a paired device.
  onMessage: (device: TrustedDevice, message: unknown) => Promise<void> | void;
  // An envelope from a key that is not paired, for example a pairing request.
  // Return false to explicitly notify the peer with an "unknown_sender" rejection.
  onUnknownSender?: (envelope: Envelope) => Promise<boolean | void> | boolean | void;
  // Unauthenticated notice from the peer resource explaining why it rejected our message.
  // Surface to the user without auto-deleting saved pairing state.
  onRejected?: (rejection: PeerRejection) => Promise<void> | void;
  // Another password to try after a rejected login, for example after an unconfirmed change.
  onAuthFailed?: () => string | undefined;
};

const firstRetryDelay = 1000;
const maxRetryDelay = 30_000;
const CONNECT_TIMEOUT_MS = 15_000;
const PING_INTERVAL_MS = 45_000;
const PING_TIMEOUT_MS = 10_000;
const PROBE_PING_TIMEOUT_MS = 5_000;
const EXTDISCO_NS = "urn:xmpp:extdisco:2";
const HINTS_NS = "urn:xmpp:hints";
const PING_NS = "urn:xmpp:ping";
const ICE_TYPES = new Set(["stun", "stuns", "turn", "turns"]);
const REPLAY_WINDOW_MS = 2 * 60 * 1000;
const MAX_SEEN_IVS = 512;

export function assertSecureServiceUrl(service: string): void {
  let parsed: URL;
  try {
    parsed = new URL(service);
  } catch {
    throw new Error(`Invalid XMPP service URL: ${service}`);
  }
  if (parsed.protocol !== "wss:" && parsed.protocol !== "https:") {
    throw new Error(`XMPP service URL must use wss:// or https:// (got ${parsed.protocol})`);
  }
}

// Parses a XEP-0215 <iq type='result'> or <services> element into deduplicated RTCIceServer entries.
export function parseExternalServices(root: Element): RTCIceServer[] {
  const servers: RTCIceServer[] = [];
  const seen = new Set<string>();
  for (const el of Array.from(root.getElementsByTagName("service"))) {
    const type = el.getAttribute("type")?.toLowerCase();
    const rawHost = el.getAttribute("host");
    if (!type || !ICE_TYPES.has(type) || !rawHost) continue;
    const host = rawHost.includes(":") && !rawHost.startsWith("[") ? `[${rawHost}]` : rawHost;
    const port = el.getAttribute("port");
    const transport = el.getAttribute("transport")?.toLowerCase();
    // Per RFC 7064/7065, ?transport= is valid only on turn:/turns: URIs; browsers reject it on stun:.
    const query = transport && (type === "turn" || type === "turns") ? `?transport=${transport}` : "";
    const urls = `${type}:${host}${port ? `:${port}` : ""}${query}`;
    const username = el.getAttribute("username");
    const password = el.getAttribute("password");
    const dedupKey = `${urls}\0${username ?? ""}\0${password ?? ""}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const server: RTCIceServer = { urls };
    if (username) server.username = username;
    if (password) server.credential = password;
    servers.push(server);
  }
  return servers;
}

const statusNames = new Map<number, string>(
  Object.entries(Strophe.Status).map(([name, value]) => [value, name]),
);

// Logs in as `account/resource` and exchanges sealed messages with the peer resource of the same
// account. It logs in again after a lost connection.
export class XmppSignaling {
  private readonly connection: InstanceType<typeof Strophe.Connection>;
  private readonly account: Account;
  private password: string;
  private readonly resource: string;
  private readonly peerJid: string;
  private readonly identity: DeviceIdentity;
  private readonly trust: TrustStore;
  private readonly events: SignalingEvents;
  private retryDelay = firstRetryDelay;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private connectTimer?: ReturnType<typeof setTimeout>;
  private pingInterval?: ReturnType<typeof setInterval>;
  private pingTimeout?: ReturnType<typeof setTimeout>;
  private connectGen = 0;
  private connected = false;
  private inFlightPing = false;
  private stopped = false;
  private authFailed = false;
  private readonly seenIvs = new Map<string, number>();

  constructor(
    account: Account,
    resource: string,
    peerResource: string,
    identity: DeviceIdentity,
    trust: TrustStore,
    events: SignalingEvents,
  ) {
    assertSecureServiceUrl(account.service);
    this.connection = new Strophe.Connection(account.service);
    this.account = account;
    this.password = account.password;
    this.resource = resource;
    this.peerJid = `${account.account}/${peerResource}`;
    this.identity = identity;
    this.trust = trust;
    this.events = events;
    this.connect("connecting");
  }

  get online(): boolean {
    return this.connected && Boolean(this.connection.authenticated);
  }

  // Called on foreground resume or network switch: cancels reconnect backoff immediately, or
  // sends a short XEP-0199 ping to detect and tear down a half-open socket.
  probe(): void {
    if (this.stopped || this.authFailed) return;
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.retryDelay = firstRetryDelay;
      this.connect("reconnecting");
      return;
    }
    if (this.online) {
      this.sendPing(PROBE_PING_TIMEOUT_MS, true);
    }
  }

  // Seals the message for one paired device.
  async send(publicKey: string, message: unknown): Promise<void> {
    const sealed = await seal(await this.identity.sharedKey(publicKey), message);
    this.sendEnvelope({ from: this.identity.publicKey, sealed });
  }

  sendEnvelope(envelope: Envelope): void {
    // Strophe would keep the message and send it before the next login.
    if (!this.connection.authenticated) return this.events.log("not sent: XMPP is offline");
    this.connection.send(
      $msg({ to: this.peerJid, type: "chat" })
        .c("body")
        .t(JSON.stringify(envelope))
        .up()
        .c("no-store", { xmlns: HINTS_NS }),
    );
  }

  // XEP-0077: the server sets a new password for the logged-in account. Later logins use it.
  changePassword(password: string): Promise<void> {
    const [username, domain] = this.account.account.split("@");
    const request = $iq({ type: "set", to: domain })
      .c("query", { xmlns: "jabber:iq:register" })
      .c("username").t(username).up()
      .c("password").t(password);
    return new Promise((resolve, reject) => {
      this.connection.sendIQ(
        request,
        () => {
          this.password = password;
          resolve();
        },
        (error) => reject(new Error(error ? "the server refused the new password" : "no answer from the server")),
        10_000,
      );
    });
  }

  // XEP-0215: asks the XMPP server for STUN/TURN servers and short-lived credentials.
  // Returns an empty list if offline, unsupported, or timed out so LAN calls still work.
  discoverIceServers(): Promise<RTCIceServer[]> {
    if (!this.connection.authenticated) return Promise.resolve([]);
    const domain = this.account.account.split("@")[1];
    if (!domain) return Promise.resolve([]);
    const request = $iq({ type: "get", to: domain }).c("services", { xmlns: EXTDISCO_NS });
    return new Promise((resolve) => {
      let settled = false;
      const finish = (servers: RTCIceServer[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(servers);
      };
      // Guard with a real timer: Strophe's connection.reset() clears timedHandlers without calling errback.
      const timer = setTimeout(() => {
        this.events.log("XEP-0215 ICE discovery timed out");
        finish([]);
      }, 5_000);
      this.connection.sendIQ(
        request,
        (result) => {
          const servers = parseExternalServices(result);
          this.events.log(`discovered ${servers.length} ICE server(s)`);
          finish(servers);
        },
        (error) => {
          this.events.log(error ? "XEP-0215 ICE discovery unsupported" : "XEP-0215 ICE discovery timed out");
          finish([]);
        },
        5_000,
      );
    });
  }

  disconnect(): void {
    this.stopped = true;
    this.connectGen++;
    this.connected = false;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.clearLivenessTimers();
    this.connection.disconnect();
  }

  private clearLivenessTimers(): void {
    clearTimeout(this.connectTimer);
    this.connectTimer = undefined;
    clearInterval(this.pingInterval);
    this.pingInterval = undefined;
    clearTimeout(this.pingTimeout);
    this.pingTimeout = undefined;
    this.inFlightPing = false;
  }

  private connect(status: SignalingStatus): void {
    const gen = ++this.connectGen;
    this.connected = false;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.clearLivenessTimers();
    this.events.onStatus?.(status);
    const { account, connection, resource, events } = this;
    // Guard stalled handshakes and Strophe's silent pre-connected close when close code != 1006.
    this.connectTimer = setTimeout(() => {
      if (gen !== this.connectGen || this.stopped || this.connected) return;
      this.events.log("XMPP connect timed out");
      this.connectGen++;
      this.clearLivenessTimers();
      try {
        connection.disconnect();
      } catch {
        // Ignore teardown errors on a wedged socket.
      }
      this.onDisconnected();
    }, CONNECT_TIMEOUT_MS);
    // Strophe requires a reset before it reuses a connection. It also drops the old handlers.
    connection.reset();
    connection.connect(`${account.account}/${resource}`, this.password, (stropheStatus, condition) => {
      if (gen !== this.connectGen) return;
      events.log(`XMPP ${statusNames.get(stropheStatus) ?? stropheStatus}${condition ? `: ${condition}` : ""}`);
      if (stropheStatus === Strophe.Status.CONNECTED) this.onConnected(gen);
      if (stropheStatus === Strophe.Status.AUTHFAIL) {
        // A wrong password does not get better with time. A resource conflict with an old
        // session of this device does. Strophe does not disconnect by itself here.
        if (condition !== "conflict") {
          const otherPassword = events.onAuthFailed?.();
          if (otherPassword) this.password = otherPassword;
          else this.authFailed = true;
        }
        connection.disconnect();
      }
      if (stropheStatus === Strophe.Status.DISCONNECTED) this.onDisconnected();
    });
  }

  private onConnected(gen: number): void {
    const { connection, events, peerJid } = this;
    clearTimeout(this.connectTimer);
    this.connectTimer = undefined;
    this.connected = true;
    this.retryDelay = firstRetryDelay;
    events.onStatus?.("online");
    // Resources of one account get each other's presence, so this fires on both sides.
    connection.addHandler(
      (presence) => {
        const online = presence.getAttribute("type") !== "unavailable";
        events.log(`${peerJid} is ${online ? "online" : "offline"}`);
        if (online) events.onPeerOnline?.();
        return true;
      },
      null,
      "presence",
      null,
      null,
      peerJid,
    );
    connection.addHandler(
      (message) => {
        const text = message.getElementsByTagName("body")[0]?.textContent;
        // A handler that throws is removed by Strophe, so the async errors are only logged.
        if (text) this.receive(text).catch((error) => events.log(`ignored a message: ${error}`));
        return true;
      },
      null,
      "message",
      "chat",
      null,
      peerJid,
    );
    connection.send($pres());
    this.pingInterval = setInterval(() => {
      if (gen !== this.connectGen || this.stopped || !this.connected) return;
      this.sendPing(PING_TIMEOUT_MS, false);
    }, PING_INTERVAL_MS);
  }

  // XEP-0199 server ping. Any IQ response (even <service-unavailable/>) proves the stream is alive;
  // only a timeout indicates a dead/half-open socket.
  private sendPing(timeoutMs: number, reconnectImmediately: boolean): void {
    if (!this.online || this.stopped || this.inFlightPing) return;
    const domain = this.account.account.split("@")[1];
    if (!domain) return;
    const gen = this.connectGen;
    this.inFlightPing = true;
    let settled = false;

    const succeed = () => {
      if (settled) return;
      settled = true;
      clearTimeout(this.pingTimeout);
      this.pingTimeout = undefined;
      if (gen === this.connectGen) this.inFlightPing = false;
    };

    const fail = () => {
      if (settled) return;
      settled = true;
      clearTimeout(this.pingTimeout);
      this.pingTimeout = undefined;
      if (gen !== this.connectGen || this.stopped || !this.connected) return;
      this.events.log("XMPP ping timed out");
      this.connected = false;
      this.connectGen++;
      this.clearLivenessTimers();
      try {
        this.connection.disconnect();
      } catch {
        // Ignore teardown errors on a half-open socket.
      }
      this.retryDelay = firstRetryDelay;
      if (reconnectImmediately) {
        this.connect("reconnecting");
      } else {
        this.onDisconnected();
      }
    };

    this.pingTimeout = setTimeout(fail, timeoutMs);
    const request = $iq({ type: "get", to: domain }).c("ping", { xmlns: PING_NS });
    this.connection.sendIQ(
      request,
      () => succeed(),
      (stanza) => {
        if (stanza) succeed();
        else fail();
      },
      timeoutMs,
    );
  }

  private onDisconnected(): void {
    this.connected = false;
    this.clearLivenessTimers();
    if (this.stopped || this.authFailed) return this.events.onStatus?.("offline");
    this.events.log(`logging in again in ${this.retryDelay / 1000} s`);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.connect("reconnecting");
    }, this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, maxRetryDelay);
    this.events.onStatus?.("reconnecting");
  }

  private markSeenIv(senderKey: string, iv: string): boolean {
    const now = Date.now();
    for (const [k, ts] of this.seenIvs) {
      if (now - ts > REPLAY_WINDOW_MS) this.seenIvs.delete(k);
    }
    const key = `${senderKey}:${iv}`;
    if (this.seenIvs.has(key)) return false;
    if (this.seenIvs.size >= MAX_SEEN_IVS) {
      const oldest = this.seenIvs.keys().next().value;
      if (oldest !== undefined) this.seenIvs.delete(oldest);
    }
    this.seenIvs.set(key, now);
    return true;
  }

  private sendRejection(reason: RejectionReason, skewMs?: number): void {
    if (!this.connection.authenticated || this.stopped) return;
    const notice: RejectionNotice = {
      type: "rejected",
      reason,
      senderKey: this.identity.publicKey,
    };
    if (skewMs !== undefined && Number.isFinite(skewMs)) {
      notice.skewMs = skewMs;
    }
    this.connection.send(
      $msg({ to: this.peerJid, type: "chat" })
        .c("body")
        .t(JSON.stringify(notice))
        .up()
        .c("no-store", { xmlns: HINTS_NS }),
    );
  }

  private async receive(text: string): Promise<void> {
    const parsed: unknown = JSON.parse(text);
    const rejection = parseRejectionNotice(parsed);
    if (rejection) {
      if (this.stopped) return;
      this.events.log(`peer rejected message: ${formatRejection(rejection)}`);
      await this.events.onRejected?.(rejection);
      return;
    }
    if (!isEnvelope(parsed)) {
      return this.events.log("ignored a malformed signaling frame");
    }
    const envelope = parsed;
    const device = await this.trust.get(envelope.from);
    if (!device) {
      if (this.events.onUnknownSender) {
        const accepted = await this.events.onUnknownSender(envelope);
        if (accepted === false) this.sendRejection("unknown_sender");
        return;
      }
      this.events.log("ignored a message from an unknown key");
      this.sendRejection("unknown_sender");
      return;
    }
    const result = await unsealDetailed(
      await this.identity.sharedKey(device.publicKey),
      envelope.sealed,
    );
    if (!result.ok) {
      if (result.reason === "clock_skew") {
        const skewSec = Math.round(Math.abs(result.skewMs) / 1000);
        this.events.log(`rejected message from ${device.name}: clock skew (${skewSec}s)`);
        this.sendRejection("clock_skew", result.skewMs);
      } else if (result.reason === "decrypt_failed") {
        this.events.log(`rejected message from ${device.name}: decryption failed (key mismatch)`);
        this.sendRejection("decrypt_failed");
      } else {
        this.events.log(`rejected message from ${device.name}: malformed payload`);
        this.sendRejection("malformed");
      }
      return;
    }
    if (!this.markSeenIv(device.publicKey, envelope.sealed.iv)) {
      return this.events.log(`ignored a replayed message from ${device.name}`);
    }
    // The app can stop the signaling and remove the device while the message decrypts.
    if (this.stopped) return;
    const seen = { ...device, lastSeen: new Date().toISOString() };
    await this.events.onMessage(seen, result.value);
    await this.trust.save(seen);
  }
}
