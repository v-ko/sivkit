// One WebRTC connection to one paired device.

// The answer echoes the offer's call ID, so an answer to an older offer is ignored.
export type Signal = { type: "offer" | "answer"; sdp: string; call: string };
export type LinkStatus = "connecting" | "connected" | "reconnecting" | "offline";
export type MediaKind = "audio" | "video";
export type TrackSpec = MediaStreamTrack | MediaKind;

export type PeerLinkEvents = {
  send: (signal: Signal) => void;
  log: (line: string) => void;
  onStatus?: (status: LinkStatus) => void;
  onTrack?: (track: MediaStreamTrack) => void;
  onDataChannel?: (channel: RTCDataChannel) => void;
  // Optional STUN/TURN servers (e.g. from XEP-0215); queried before each new peer connection.
  getIceServers?: () => RTCIceServer[] | Promise<RTCIceServer[]>;
};

// A disconnected connection often recovers alone, for example after a short Wi-Fi drop.
const recoveryWait = 5000;
// If an offer is dropped (e.g. XMPP offline/half-open) or unanswered, retry instead of wedging in "new".
const OFFER_TIMEOUT_MS = 15_000;
const FAILED_RETRY_BASE_MS = 2000;
const FAILED_RETRY_MAX_MS = 15_000;
// Cap ICE gathering so one unreachable STUN/TURN server cannot stall offer/answer for 30+ seconds.
const GATHERING_TIMEOUT_MS = 4000;
// Once a usable candidate (relay when TURN is configured, else srflx) lands, wait briefly for peers and send.
const ICE_SETTLE_MS = 400;

// The calling side offers its tracks and named data channels, and the other side answers. Each
// side sends its description only after ICE gathering is complete, so one message per side is
// enough. When the connection is lost, the calling side calls again.
export class PeerLink {
  private readonly events: PeerLinkEvents;
  private connection: RTCPeerConnection | null = null;
  private currentCall = "";
  private generation = 0;
  // Set on the calling side, for the next call.
  private tracks: TrackSpec[] | null = null;
  private channels: string[] = [];
  private readonly activeChannels = new Map<string, RTCDataChannel>();
  private readonly dynamicLabels = new Set<string>();
  private retryTimer?: ReturnType<typeof setTimeout>;
  private offerTimer?: ReturnType<typeof setTimeout>;
  private retryBackoffMs = 0;

  constructor(events: PeerLinkEvents) {
    this.events = events;
  }

  get connected(): boolean {
    return this.connection?.connectionState === "connected";
  }

  // Replaces the current connection with a new call that sends these tracks (or pre-negotiated
  // trackless transceivers by media kind) and data channels. Active dynamic channels remain open
  // across restarts until closeDataChannel() or close().
  async call(tracks: TrackSpec[], channels: string[] = []): Promise<void> {
    this.retryBackoffMs = 0;
    await this.startCall(tracks, channels);
  }

  private async startCall(tracks: TrackSpec[], channels: string[]): Promise<void> {
    const gen = ++this.generation;
    this.detachConnection(false);
    this.tracks = [...tracks];
    this.channels = [...channels];
    const call = crypto.randomUUID();
    const iceServers = await this.resolveIceServers();
    if (gen !== this.generation) return;
    const connection = this.newConnection(call, iceServers);
    for (const spec of this.tracks) {
      if (typeof spec === "string") {
        connection.addTransceiver(spec, { direction: "sendonly" });
      } else if (spec.readyState === "ended") {
        connection.addTransceiver(spec.kind, { direction: "sendonly" });
      } else {
        connection.addTransceiver(spec, { direction: "sendonly" });
      }
    }
    for (const label of [...this.channels]) {
      if (this.connection !== connection) return;
      this.ensureChannel(connection, label, false);
    }
    for (const label of [...this.dynamicLabels]) {
      if (this.connection !== connection) return;
      if (!this.dynamicLabels.has(label)) continue;
      this.ensureChannel(connection, label, !this.channels.includes(label));
    }
    if (this.connection !== connection) return;
    await connection.setLocalDescription();
    await this.sendDescription(connection, call, hasTurnServer(iceServers));
  }

  // Replaces the outgoing track on an existing pre-negotiated transceiver of *kind* without SDP
  // renegotiation, and updates the stored track list so reconnects preserve it.
  async setTrack(kind: MediaKind, track: MediaStreamTrack | null): Promise<boolean> {
    if (track !== null && track.kind !== kind) {
      throw new TypeError(`expected ${kind} track, got ${track.kind}`);
    }
    const gen = this.generation;
    const connection = this.connection;
    const updateStoredSlot = () => {
      if (gen !== this.generation || this.tracks === null) return;
      const idx = this.tracks.findIndex((spec) =>
        typeof spec === "string" ? spec === kind : spec.kind === kind,
      );
      if (idx !== -1) {
        this.tracks[idx] = track ?? kind;
      }
    };
    if (!connection || connection.connectionState === "closed") {
      // Queue valid replacements while a call or reconnect is awaiting ICE discovery.
      updateStoredSlot();
      return false;
    }
    const transceiver = connection
      .getTransceivers?.()
      .find((t) => t.sender?.track?.kind === kind || t.receiver?.track?.kind === kind);
    if (!transceiver) return false;
    await transceiver.sender.replaceTrack(track);
    updateStoredSlot();
    return true;
  }

  // Opens (or returns the existing live) named data channel on a calling PeerLink whose initial
  // call() established an SCTP association (at least one base channel). Newly created channels
  // are delivered to onDataChannel, and active dynamic labels are recreated across call() and
  // reconnects until closed via closeDataChannel(label) (preferred) or channel.close().
  openDataChannel(label: string): RTCDataChannel | null {
    // Only the calling side with an initial data-channel SCTP association can open channels
    // in-band without SDP renegotiation and replay them across reconnects.
    if (this.tracks === null || this.channels.length === 0) return null;
    const existing = this.activeChannels.get(label);
    if (existing && existing.readyState !== "closing" && existing.readyState !== "closed") {
      return existing;
    }
    const isDynamic = !this.channels.includes(label);
    if (this.connection && this.connection.connectionState !== "closed") {
      return this.ensureChannel(this.connection, label, isDynamic);
    }
    // While a call or reconnect is awaiting ICE discovery, remember the label so call() opens it.
    if (isDynamic) {
      this.dynamicLabels.add(label);
    }
    return null;
  }

  // Closes a named data channel and stops recreating it on future reconnects.
  closeDataChannel(label: string): void {
    this.dynamicLabels.delete(label);
    const channel = this.activeChannels.get(label);
    if (!channel) return;
    this.activeChannels.delete(label);
    channel.close();
  }

  async receive(signal: Signal): Promise<void> {
    this.events.log(`received ${signal.type}`);
    if (signal.type === "offer") {
      const gen = ++this.generation;
      this.detachConnection(true);
      const iceServers = await this.resolveIceServers();
      if (gen !== this.generation) return;
      const connection = this.newConnection(signal.call, iceServers);
      await connection.setRemoteDescription(signal);
      await connection.setLocalDescription();
      await this.sendDescription(connection, signal.call, hasTurnServer(iceServers));
    } else if (signal.call === this.currentCall) {
      clearTimeout(this.offerTimer);
      this.offerTimer = undefined;
      await this.connection?.setRemoteDescription(signal);
    } else {
      this.events.log("ignored answer to an older offer");
    }
  }

  close(): void {
    this.generation++;
    this.retryBackoffMs = 0;
    this.detachConnection(true);
    this.events.onStatus?.("offline");
  }

  private ensureChannel(
    connection: RTCPeerConnection,
    label: string,
    dynamic: boolean,
  ): RTCDataChannel {
    const existing = this.activeChannels.get(label);
    if (existing && existing.readyState !== "closing" && existing.readyState !== "closed") {
      return existing;
    }
    const channel = connection.createDataChannel(label);
    this.activeChannels.set(label, channel);
    if (dynamic) this.dynamicLabels.add(label);
    channel.addEventListener?.("close", () => {
      if (this.activeChannels.get(label) !== channel) return;
      this.activeChannels.delete(label);
      if (dynamic && this.connection === connection) {
        this.dynamicLabels.delete(label);
      }
    });
    this.events.onDataChannel?.(channel);
    return channel;
  }

  private detachConnection(clearDynamic: boolean): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    clearTimeout(this.offerTimer);
    this.offerTimer = undefined;
    const prev = this.connection;
    this.connection = null;
    this.tracks = null;
    this.channels = [];
    if (clearDynamic) {
      this.dynamicLabels.clear();
    } else {
      // Drop channels whose close() already started before this reconnect so they do not reopen.
      for (const [label, ch] of this.activeChannels) {
        if (ch.readyState === "closing" || ch.readyState === "closed") {
          this.dynamicLabels.delete(label);
        }
      }
    }
    this.activeChannels.clear();
    prev?.close();
  }

  private async resolveIceServers(): Promise<RTCIceServer[]> {
    if (!this.events.getIceServers) return [];
    try {
      return await this.events.getIceServers();
    } catch (error) {
      this.events.log(`ICE server lookup failed: ${error}`);
      return [];
    }
  }

  private newConnection(call: string, iceServers: RTCIceServer[]): RTCPeerConnection {
    clearTimeout(this.retryTimer);
    this.connection?.close();
    const connection = new RTCPeerConnection({ iceServers });
    connection.onconnectionstatechange = () => {
      // A replaced connection reports nothing.
      if (connection === this.connection) this.onStateChange(connection.connectionState);
    };
    connection.oniceconnectionstatechange = () => {
      if (connection === this.connection) {
        this.events.log(`ice ${connection.iceConnectionState}`);
      }
    };
    connection.ontrack = ({ track }) => {
      if (connection === this.connection) this.events.onTrack?.(track);
    };
    connection.ondatachannel = ({ channel }) => {
      if (connection === this.connection) this.events.onDataChannel?.(channel);
    };
    this.connection = connection;
    this.currentCall = call;
    this.events.onStatus?.("connecting");
    return connection;
  }

  private onStateChange(state: RTCPeerConnectionState): void {
    const { events, tracks, channels } = this;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (state === "connected") {
      clearTimeout(this.offerTimer);
      this.offerTimer = undefined;
      this.retryBackoffMs = 0;
      events.onStatus?.("connected");
    } else if (state === "disconnected") {
      events.onStatus?.("reconnecting");
      if (tracks) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined;
          this.callAgain(tracks, channels);
        }, recoveryWait);
      }
    } else if (state === "failed") {
      clearTimeout(this.offerTimer);
      this.offerTimer = undefined;
      // The answering side waits for a new offer.
      events.onStatus?.(tracks ? "reconnecting" : "offline");
      if (tracks) this.scheduleBackoffRetry(tracks, channels);
    }
  }

  private armOfferTimeout(connection: RTCPeerConnection): void {
    clearTimeout(this.offerTimer);
    this.offerTimer = setTimeout(() => {
      this.offerTimer = undefined;
      if (connection !== this.connection || connection.connectionState === "connected") return;
      const { tracks, channels } = this;
      if (!tracks) return;
      this.events.log("offer timed out");
      this.events.onStatus?.("reconnecting");
      this.scheduleBackoffRetry(tracks, channels);
    }, OFFER_TIMEOUT_MS);
  }

  private scheduleBackoffRetry(tracks: TrackSpec[], channels: string[]): void {
    const delay = this.retryBackoffMs;
    this.retryBackoffMs =
      delay === 0 ? FAILED_RETRY_BASE_MS : Math.min(delay * 2, FAILED_RETRY_MAX_MS);
    if (delay === 0) {
      this.callAgain(tracks, channels);
      return;
    }
    this.events.log(`calling again in ${delay / 1000} s`);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.callAgain(tracks, channels);
    }, delay);
  }

  private callAgain(tracks: TrackSpec[], channels: string[]): void {
    this.events.log("calling again");
    this.startCall(tracks, channels).catch((error) => this.events.log(`error: ${error}`));
  }

  private async sendDescription(
    connection: RTCPeerConnection,
    call: string,
    hasTurn: boolean,
  ): Promise<void> {
    await gatheringComplete(connection, hasTurn);
    if (connection !== this.connection || !connection.localDescription) return;
    const { type, sdp } = connection.localDescription;
    const types = Array.from(new Set(Array.from(sdp.matchAll(/ typ (\w+)/g), (m) => m[1])));
    if (type === "offer") {
      this.armOfferTimeout(connection);
    }
    this.events.send({ type: type as Signal["type"], sdp, call });
    this.events.log(`sent ${type} (${types.join(",") || "no candidates"})`);
  }
}

function hasTurnServer(iceServers: RTCIceServer[]): boolean {
  return iceServers.some((server) => {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    return urls.some((u) => /^turns?:/i.test(u));
  });
}

function candidateType(candidate: RTCIceCandidate): string | undefined {
  if (candidate.type) return candidate.type;
  return /\btyp\s+(\w+)/.exec(candidate.candidate ?? "")?.[1];
}

function gatheringComplete(connection: RTCPeerConnection, hasTurn: boolean): Promise<void> {
  return new Promise((resolve) => {
    if (connection.iceGatheringState === "complete") return resolve();
    let done = false;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const targetType = hasTurn ? "relay" : "srflx";

    const armSettle = () => {
      if (settleTimer === undefined) {
        settleTimer = setTimeout(finish, ICE_SETTLE_MS);
      }
    };
    const onGatheringChange = () => {
      if (connection.iceGatheringState === "complete") finish();
    };
    const onIceCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (!event.candidate) {
        finish();
        return;
      }
      const kind = candidateType(event.candidate);
      if (kind === targetType || kind === "relay") {
        armSettle();
      }
    };
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(hardTimer);
      clearTimeout(settleTimer);
      connection.removeEventListener?.("icegatheringstatechange", onGatheringChange);
      connection.removeEventListener?.("icecandidate", onIceCandidate);
      resolve();
    };
    const hardTimer = setTimeout(finish, GATHERING_TIMEOUT_MS);
    connection.addEventListener?.("icegatheringstatechange", onGatheringChange);
    connection.addEventListener?.("icecandidate", onIceCandidate);
    const initialSdp = connection.localDescription?.sdp ?? "";
    if (new RegExp(`\\btyp\\s+(?:${targetType}|relay)\\b`).test(initialSdp)) {
      armSettle();
    }
  });
}
