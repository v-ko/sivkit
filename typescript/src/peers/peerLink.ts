// One WebRTC connection to one paired device.

// The answer echoes the offer's call ID, so an answer to an older offer is ignored.
export type Signal = { type: "offer" | "answer"; sdp: string; call: string };
export type LinkStatus = "connecting" | "connected" | "reconnecting" | "offline";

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
  private tracks: MediaStreamTrack[] | null = null;
  private channels: string[] = [];
  private retryTimer?: ReturnType<typeof setTimeout>;

  constructor(events: PeerLinkEvents) {
    this.events = events;
  }

  get connected(): boolean {
    return this.connection?.connectionState === "connected";
  }

  // Replaces the current connection with a new call that sends these tracks and data channels.
  async call(tracks: MediaStreamTrack[], channels: string[] = []): Promise<void> {
    const gen = ++this.generation;
    this.detachConnection();
    const call = crypto.randomUUID();
    const iceServers = await this.resolveIceServers();
    if (gen !== this.generation) return;
    const connection = this.newConnection(call, iceServers);
    this.tracks = tracks;
    this.channels = channels;
    for (const track of tracks) connection.addTransceiver(track, { direction: "sendonly" });
    for (const label of channels) {
      const channel = connection.createDataChannel(label);
      this.events.onDataChannel?.(channel);
    }
    await connection.setLocalDescription();
    await this.sendDescription(connection, call);
  }

  async receive(signal: Signal): Promise<void> {
    this.events.log(`received ${signal.type}`);
    if (signal.type === "offer") {
      const gen = ++this.generation;
      this.detachConnection();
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
    this.detachConnection();
    this.events.onStatus?.("offline");
  }

  private detachConnection(): void {
    clearTimeout(this.retryTimer);
    this.tracks = null;
    this.channels = [];
    this.connection?.close();
    this.connection = null;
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

  private callAgain(tracks: MediaStreamTrack[], channels: string[]): void {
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
