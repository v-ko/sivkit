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
    await this.sendDescription(connection, call);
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
      await this.sendDescription(connection, signal.call);
    } else if (signal.call === this.currentCall) {
      await this.connection?.setRemoteDescription(signal);
    } else {
      this.events.log("ignored answer to an older offer");
    }
  }

  close(): void {
    this.generation++;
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
    if (state === "connected") {
      events.onStatus?.("connected");
    } else if (state === "disconnected") {
      events.onStatus?.("reconnecting");
      if (tracks) this.retryTimer = setTimeout(() => this.callAgain(tracks, channels), recoveryWait);
    } else if (state === "failed") {
      // The answering side waits for a new offer.
      events.onStatus?.(tracks ? "reconnecting" : "offline");
      if (tracks) this.callAgain(tracks, channels);
    }
  }

  private callAgain(tracks: TrackSpec[], channels: string[]): void {
    this.events.log("calling again");
    this.call(tracks, channels).catch((error) => this.events.log(`error: ${error}`));
  }

  private async sendDescription(connection: RTCPeerConnection, call: string): Promise<void> {
    await gatheringComplete(connection);
    if (connection !== this.connection || !connection.localDescription) return;
    const { type, sdp } = connection.localDescription;
    const types = Array.from(new Set(Array.from(sdp.matchAll(/ typ (\w+)/g), (m) => m[1])));
    this.events.send({ type: type as Signal["type"], sdp, call });
    this.events.log(`sent ${type} (${types.join(",") || "no candidates"})`);
  }
}

// Cap ICE gathering so one unreachable STUN/TURN server cannot stall offer/answer for 30+ seconds.
const GATHERING_TIMEOUT_MS = 4000;

function gatheringComplete(connection: RTCPeerConnection): Promise<void> {
  return new Promise((resolve) => {
    if (connection.iceGatheringState === "complete") return resolve();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, GATHERING_TIMEOUT_MS);
    connection.addEventListener("icegatheringstatechange", () => {
      if (connection.iceGatheringState === "complete") finish();
    });
  });
}
