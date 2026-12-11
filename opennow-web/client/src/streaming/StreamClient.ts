import type { RuntimeCapabilities, SessionInfo, StreamSettings } from "../../../shared/contracts";
import {
  encodeGamepadPacket,
  encodeInputPacket,
  keyVirtualCode,
  modifierMask,
  writeU64Be,
} from "./input";

export { encodeGamepadPacket, encodeInputPacket } from "./input";

export interface StreamStats {
  width: number;
  height: number;
  fps: number;
  rttMs: number | null;
  packetLossPercent: number | null;
  bitrateMbps: number;
}

export interface StreamClientOptions {
  session: SessionInfo;
  signalingUrl: string;
  settings: StreamSettings;
  video: HTMLVideoElement;
  onState(state: "signaling" | "connecting" | "streaming" | "failed" | "closed"): void;
  onStats(stats: StreamStats): void;
  onError(message: string): void;
  onDebug?(message: string): void;
}

type PeerPayload = {
  type?: string;
  sdp?: string;
  candidate?: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
  sdp_mid?: string | null;
  sdp_m_line_index?: number | null;
  username_fragment?: string | null;
};
type SignalFrame = {
  ackid?: number;
  ack?: number;
  hb?: number;
  error?: string;
  peer_info?: { id?: number; name?: string };
  peer_msg?: { from?: number; msg?: string };
};

const SIGNALING_VERSION = "3.0";
const INPUT_PARTIAL_LIFETIME_MS = 30;
const SIGNALING_OFFER_TIMEOUT_MS = 20_000;
const MAX_PENDING_ICE_CANDIDATES = 64;
const MAX_ICE_CANDIDATE_BYTES = 4096;
const MAX_SDP_BYTES = 256 * 1024;

function ownedBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function randomPeerName(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `peer-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function valueForAttribute(sdp: string, prefix: string): string | null {
  return sdp.split(/\r?\n/).find((line) => line.startsWith(prefix))?.slice(prefix.length).trim() ?? null;
}

function summarizeSdp(sdp: string): string {
  const truncatedSdp = sdp.slice(0, 256 * 1024);
  const media = [...truncatedSdp.matchAll(/^m=(audio|video|application)\s/gm)].map((match) => match[1]);
  const codecs = [...truncatedSdp.matchAll(/^a=rtpmap:\d+\s+([^/\r\n]+)/gm)]
    .map((match) => match[1])
    .filter((codec, index, list) => list.indexOf(codec) === index);
  const setup = [...truncatedSdp.matchAll(/^a=setup:([^\r\n]+)/gm)].map((match) => match[1]);
  const h264Profile = truncatedSdp.match(/profile-level-id=([0-9a-f]{6})/i)?.[1];
  const opus = [
    /stereo=1/.test(truncatedSdp) ? "stereo" : null,
    /useinbandfec=1/.test(truncatedSdp) ? "inband-fec" : null,
  ].filter((value): value is string => value !== null);
  return `[SDP omitted: ${sdp.length} chars; media=${media.join(",") || "none"}; codecs=${codecs.join(",") || "none"}; setup=${setup.join(",") || "none"}${h264Profile ? `; H.264 profile-level-id=${h264Profile}` : ""}${opus.length ? `; Opus=${opus.join(",")}` : ""}]`;
}

function safeDebugValue(value: unknown, key = ""): unknown {
  if (/sdp$/i.test(key) && typeof value === "string") return summarizeSdp(value);
  if (/candidate/i.test(key) && typeof value === "string") {
    const parts = value.trim().split(/\s+/);
    const protocol = parts[2]?.toUpperCase() ?? "unknown";
    const typeIndex = parts.indexOf("typ");
    const type = typeIndex >= 0 ? parts[typeIndex + 1] : "unknown";
    return `[ICE candidate omitted: ${protocol}/${type}; ${value.length} chars]`;
  }
  if (/token|password|credential|pairing.?id|peer.?id|username.?fragment/i.test(key)) {
    return typeof value === "string" ? `[REDACTED ${value.length} chars]` : "[REDACTED]";
  }
  if (typeof value === "string") {
    if (key === "msg") {
      try {
        return safeDebugValue(JSON.parse(value));
      } catch {
        return value === "BYE" ? value : `[message omitted: ${value.length} chars]`;
      }
    }
    return value.replace(/((?:token|password|credential|pairing_id|peer_id)=)[^&\s"]+/gi, "$1[REDACTED]")
      .slice(0, 300);
  }
  if (Array.isArray(value)) return value.map((item) => safeDebugValue(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([field, entry]) => [field, safeDebugValue(entry, field)]));
  }
  return value;
}

function redactRawSignalingText(raw: string): string {
  return raw
    .replace(/((?:token|password|credential|pairing_id|peer_id)=)[^&\s"]+/gi, "$1[REDACTED]")
    .replace(/("(?:token|password|credential|ice-pwd|usernameFragment)"\s*:\s*")[^"]*"/gi, '$1[REDACTED]"')
    .replace(/a=ice-pwd:[^\s]+/gi, "a=ice-pwd:[REDACTED]");
}

export function formatSignalingFrameForDebug(frame: string | ArrayBuffer): string {
  const raw = typeof frame === "string" ? frame : new TextDecoder().decode(frame);
  let formatted: string;
  try {
    formatted = JSON.stringify(safeDebugValue(JSON.parse(raw)));
  } catch {
    formatted = redactRawSignalingText(raw);
  }
  const maximum = 3000;
  return formatted.length > maximum
    ? `${formatted.slice(0, maximum)}… [truncated; formatted ${formatted.length} chars, raw ${raw.length} chars]`
    : `${formatted} [raw ${raw.length} chars]`;
}

function safeSignalingUrl(raw: string): string {
  const url = new URL(raw);
  for (const key of ["peer_id", "pairing_id"]) {
    if (url.searchParams.has(key)) url.searchParams.set(key, "[REDACTED]");
  }
  return url.toString();
}

export function iceCandidateSignalPayload(candidate: Pick<RTCIceCandidate, "toJSON">): PeerPayload {
  const json = candidate.toJSON();
  return {
    candidate: json.candidate,
    sdpMid: json.sdpMid,
    sdpMLineIndex: json.sdpMLineIndex,
    usernameFragment: json.usernameFragment,
  };
}

const VIDEO_ATTRIBUTES = [
  "m=video 0 RTP/AVP", "a=msid:fbc-video-0", "a=vqos.fec.rateDropWindow:10",
  "a=vqos.fec.minRequiredFecPackets:2", "a=vqos.fec.repairMinPercent:5",
  "a=vqos.fec.repairPercent:5", "a=vqos.fec.repairMaxPercent:35",
  "a=vqos.bllFec.enable:0", "a=vqos.dynamicStreamingMode:0", "a=vqos.drc.enable:0",
  "a=vqos.dfc.enable:0", "a=vqos.dfc.adjustResAndFps:0",
  "a=vqos.calculateAvgVideoStreamingBitrate:1", "a=video.dx9EnableNv12:1",
  "a=video.dx9EnableHdr:0", "a=vqos.qpg.enable:1", "a=vqos.resControl.qp.qpg.featureSetting:7",
  "a=video.adaptiveQuantization.spatialAQSetting:7", "a=video.adaptiveQuantization.temporalAQSetting:0",
  "a=video.adaptiveQuantization.spatialAQStrength:12", "a=video.adaptiveQuantization.qpThresholdAdjPercent:2",
  "a=video.adaptiveQuantization.saqAdaptMinQpThresholdPercent:40",
  "a=video.adaptiveQuantization.saqAdaptMaxQpThresholdPercent:100",
  "a=video.adaptiveQuantization.saqAdaptDecayStrengthX100:250",
  "a=video.adaptiveQuantization.perfAdjEnablement:1", "a=video.framePacing.mode:2",
  "a=bwe.useOwdCongestionControl:1", "a=video.enableRtpNack:1",
  "a=vqos.bw.txRxLag.minFeedbackTxDeltaMs:200", "a=vqos.drc.bitrateIirFilterFactor:18",
  "a=video.packetSize:1140", "a=packetPacing.version:3", "a=packetPacing.mode:1",
  "a=packetPacing.minNumPacketsPerGroup:15", "a=packetPacing.enableAccurateSleep:1",
  "a=packetPacing.enableSmoothTransition:1", "a=packetPacing.allowFpsBasedToggle:1",
  "a=vqos.relaxMaxBitrate.overrideAvgBitrateThresholdPercent:4",
  "a=vqos.relaxMaxBitrate.customAvgBitrateThresholdPercent:65",
  "a=vqos.relaxMaxBitrate.overrideAvgQpThresholdPercent:7",
  "a=vqos.relaxMaxBitrate.customAvgQpThresholdPercent:51",
  "a=vqos.relaxMaxBitrate.iirFilterFactor:120", "a=vqos.qpDelta.qpDeltaMaxPercent:10",
  "a=vqos.qpDelta.qpDeltaSurfaceAdjustmentStrengthPercent:70",
  "a=vqos.qpDelta.qpDeltaVbvUsageFactorPercentH264:100",
  "a=vqos.qpDelta.qpDeltaVbvUsageFactorPercentH265:100",
  "a=vqos.qpDelta.qpDeltaVbvUsageFactorPercentAv1:100", "a=vqos.qpDelta.qpDeltaMinPercent:60",
  "a=vqos.qpDelta.qpDeltaIirFactor:60", "a=vqos.qpDelta.qpDeltaThrottlePercent:100",
  "a=vqos.adjustStreamingFpsDuringOutOfFocus:0",
  "a=vqos.resControl.cpmRtc.ignoreOutOfFocusWindowState:1",
  "a=vqos.resControl.perfHistory.rtcIgnoreOutOfFocusWindowState:1",
  "a=vqos.resControl.cpmRtc.featureMask:0", "a=vqos.resControl.cpmRtc.enable:0",
  "a=vqos.resControl.cpmRtc.minResolutionPercent:100",
  "a=vqos.resControl.cpmRtc.resolutionChangeHoldonMs:999999", "a=packetPacing.maxDelayUs:1000",
  "a=packetPacing.minNumPacketsFrame:10", "a=video.rtpNackQueueLength:1024",
  "a=video.rtpNackQueueMaxPackets:512", "a=video.rtpNackMaxPacketCount:25",
  "a=vqos.drc.qpMaxResThresholdAdj:4", "a=vqos.grc.qpMaxResThresholdAdj:4",
  "a=vqos.drc.iirFilterFactor:100", "a=vqos.bw.enableBandwidthEstimation:1",
  "a=vqos.bw.disableBitrateLimit:0", "a=vqos.grc.enable:0", "a=video.maxNumReferenceFrames:4",
  "a=video.mapRtpTimestampsToFrames:1", "a=video.encoderCscMode:3",
  "a=video.dynamicRangeMode:0", "a=video.scalingFeature1:0",
  "a=video.prefilterParams.prefilterModel:0",
];

function buildNvstSdp(offer: string, answer: string, settings: StreamSettings): string {
  const ufrag = valueForAttribute(answer, "a=ice-ufrag:");
  const password = valueForAttribute(answer, "a=ice-pwd:");
  const fingerprint = valueForAttribute(answer, "a=fingerprint:sha-256 ");
  if (!ufrag || !password || !fingerprint) throw new Error("Browser SDP answer has no ICE identity or DTLS fingerprint.");
  const [width, height] = settings.resolution.split("x").map(Number);
  const maxKbps = Math.min(200_000, Math.max(1000, Math.round(settings.maxBitrateMbps * 1000)));
  const minKbps = Math.min(maxKbps, 5000);
  const initialKbps = Math.max(minKbps, Math.floor(maxKbps / 4));
  const threshold = Number(valueForAttribute(offer, "a=ri.partialReliableThresholdMs:") ?? "30");
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > 65_535) {
    throw new Error("The signaling offer has an invalid input reliability threshold.");
  }
  const inputMask = (name: string, fallback: number) => {
    const value = valueForAttribute(offer, `a=ri.${name}:`);
    if (value === null) return fallback;
    if (value === "-1") return 0xffff_ffff;
    const parsed = Number(value.startsWith("0x") ? Number.parseInt(value.slice(2), 16) : value);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0xffff_ffff) {
      throw new Error("The signaling offer has an invalid input capability mask.");
    }
    return parsed;
  };
  const bitDepth = 8;
  const frameTime = Math.max(1000, Math.floor(950_000 / settings.fps));
  const lines = [
    "v=0", "o=SdpTest test_id_13 14 IN IPv4 127.0.0.1", "s=-", "t=0 0",
    `a=general.icePassword:${password}`, `a=general.iceUserNameFragment:${ufrag}`,
    `a=general.dtlsFingerprint:${fingerprint}`, ...VIDEO_ATTRIBUTES,
    `a=video.framePacing.pid.minTargetFrameTimeUs:${frameTime}`,
    `a=packetPacing.numGroups:${settings.fps === 120 ? 3 : 5}`,
    `a=video.clientViewportWd:${width}`, `a=video.clientViewportHt:${height}`,
    `a=video.maxFPS:${settings.fps}`, `a=video.bitDepth:${bitDepth}`,
    `a=video.initialBitrateKbps:${initialKbps}`, `a=video.initialPeakBitrateKbps:${initialKbps}`,
    `a=vqos.bw.maximumBitrateKbps:${maxKbps}`, `a=vqos.bw.minimumBitrateKbps:${minKbps}`,
    `a=vqos.bw.peakBitrateKbps:${maxKbps}`, `a=vqos.bw.serverPeakBitrateKbps:${maxKbps}`,
    `a=vqos.grc.maximumBitrateKbps:${maxKbps}`, "m=audio 0 RTP/AVP", "a=msid:audio",
    "m=application 0 RTP/AVP", "a=msid:input_1", `a=ri.partialReliableThresholdMs:${threshold}`,
    `a=ri.hidDeviceMask:${inputMask("hidDeviceMask", 0xffff_ffff)}`,
    `a=ri.enablePartiallyReliableTransferGamepad:${inputMask("enablePartiallyReliableTransferGamepad", 15)}`,
    `a=ri.enablePartiallyReliableTransferHid:${inputMask("enablePartiallyReliableTransferHid", 0xffff_ffff)}`,
    "",
  ];
  return lines.join("\n");
}

export function browserRuntimeCapabilities(): RuntimeCapabilities {
  const codecs = typeof RTCRtpReceiver === "undefined"
    ? []
    : RTCRtpReceiver.getCapabilities?.("video")?.codecs ?? [];
  const hasCodec = (name: string) => codecs.some((codec) => codec.mimeType.toLowerCase() === `video/${name}`);
  return {
    protocolVersion: 8,
    supportsVideoDecode: true,
    supportsVideoPresent: true,
    nativeHdrSupported: false,
    videoBackends: [{
      backend: "web",
      platform: "browser",
      available: true,
      codecs: [
        { codec: "h264", available: hasCodec("h264"), colorQualities: ["8bit_420"] },
        { codec: "h265", available: hasCodec("h265"), colorQualities: ["8bit_420"] },
      ],
    }],
  };
}

export class StreamClient {
  private readonly pc: RTCPeerConnection;
  private readonly signaling: WebSocket;
  private readonly stream = new MediaStream();
  private readonly peerName = randomPeerName();
  private peerId = 0;
  private remoteId = 1;
  private ackId = 0;
  private inputVersion: number | null = null;
  private inputEpoch = 0;
  private heartbeatTimer = 0;
  private offerTimer = 0;
  private statsTimer = 0;
  private gamepadFrame = 0;
  private lastGamepadAt = 0;
  private inputEnabled = false;
  private windowFocused = true;
  private readonly heldKeys = new Map<string, { virtualKey: number; modifiers: number }>();
  private readonly heldMouseButtons = new Set<number>();
  private readonly iceQueue: RTCIceCandidateInit[] = [];
  private readonly previousStats = { bytes: 0, frames: 0, at: 0 };
  private disposed = false;
  private offer: string | null = null;
  private signalingFailureReported = false;
  private readonly onKeyDownBound = (event: KeyboardEvent) => this.onKeyDown(event);
  private readonly onKeyUpBound = (event: KeyboardEvent) => this.onKeyUp(event);
  private readonly onMouseMoveBound = (event: MouseEvent) => this.onMouseMove(event);
  private readonly onMouseDownBound = (event: MouseEvent) => this.onMouseButton(event, true);
  private readonly onMouseUpBound = (event: MouseEvent) => this.onMouseButton(event, false);
  private readonly onWheelBound = (event: WheelEvent) => this.onWheel(event);
  private readonly onBlurBound = () => {
    this.windowFocused = false;
    this.releaseControls();
  };
  private readonly onFocusBound = () => { this.windowFocused = true; };
  private readonly onPointerLockBound = () => {
    if (document.pointerLockElement !== this.options.video) this.releaseControls();
  };

  constructor(private readonly options: StreamClientOptions) {
    if (!("RTCPeerConnection" in window) || !("WebSocket" in window)) {
      throw new Error("This browser does not support WebRTC streaming.");
    }
    if (!options.session.iceServers || options.session.iceServers.length === 0) {
      throw new Error("The session did not provide ICE servers.");
    }
    const signalingUrl = new URL(options.signalingUrl);
    if (signalingUrl.protocol !== "wss:" || signalingUrl.username || signalingUrl.password) {
      throw new Error("The session did not provide a secure signaling URL.");
    }
    if (!signalingUrl.pathname.endsWith("/sign_in")) {
      signalingUrl.pathname = `${signalingUrl.pathname.replace(/\/+$/, "")}/sign_in`;
    }
    signalingUrl.search = "";
    signalingUrl.searchParams.set("peer_id", this.peerName);
    signalingUrl.searchParams.set("version", SIGNALING_VERSION);
    signalingUrl.searchParams.set("peer_role", "1");
    signalingUrl.searchParams.set("pairing_id", options.session.sessionId);
    this.pc = new RTCPeerConnection({ iceServers: options.session.iceServers, bundlePolicy: "max-bundle" });
    try {
      this.signaling = new WebSocket(signalingUrl, `x-nv-sessionid.${options.session.sessionId}`);
    } catch (error) {
      this.pc.close();
      throw error;
    }
    this.signaling.binaryType = "arraybuffer";
    this.options.video.autoplay = true;
    this.options.video.playsInline = true;
    this.options.video.preload = "auto";
    this.options.video.disablePictureInPicture = true;
    this.createInputChannels();
    this.bindPeerEvents();
    this.bindInputEvents();
  }

  async start(): Promise<void> {
    this.options.onState("signaling");
    this.options.onDebug?.(`Signaling URL: ${safeSignalingUrl(this.signaling.url)}`);
    this.options.onDebug?.("Pairing session ID: [REDACTED]");
    await new Promise<void>((resolve, reject) => {
      let opened = false;
      const onOpen = () => {
        if (opened) return;
        opened = true;
        this.signaling.removeEventListener("close", onClose);
        this.signaling.removeEventListener("error", onError);
        this.send({
          ackid: ++this.ackId,
          peer_info: {
            browser: "Chrome",
            browserVersion: "131.0.0.0",
            connected: true,
            id: this.peerId,
            name: this.peerName,
            peer_role: 1,
            resolution: `${this.options.settings.resolution.split("x")[0]}x${this.options.settings.resolution.split("x")[1]}`,
            version: 3,
            signalingVersion: SIGNALING_VERSION,
          },
        });
        this.heartbeatTimer = window.setInterval(() => this.send({ hb: 1 }), 5000);
        this.offerTimer = window.setTimeout(() => {
          if (this.offer || this.disposed) return;
          const message = "Timed out waiting for the WebRTC signaling offer after peer registration.";
          this.signalingFailureReported = true;
          this.options.onDebug?.(message);
          this.options.onState("failed");
          this.options.onError(message);
          this.signaling.close(4000, "Offer timeout");
        }, SIGNALING_OFFER_TIMEOUT_MS);
        resolve();
      };
      const onError = () => {
        this.signaling.removeEventListener("open", onOpen);
        this.signaling.removeEventListener("close", onClose);
        reject(new Error("Could not connect to the session signaling service."));
      };
      const onClose = () => {
        this.signaling.removeEventListener("open", onOpen);
        this.signaling.removeEventListener("error", onError);
        reject(new Error("The signaling service closed before connection setup completed."));
      };
      this.signaling.addEventListener("open", onOpen, { once: true });
      this.signaling.addEventListener("error", onError, { once: true });
      this.signaling.addEventListener("close", onClose, { once: true });
      if (this.signaling.readyState === WebSocket.OPEN) onOpen();
    });
  }

  async getStats(): Promise<StreamStats> {
    const report = await this.pc.getStats();
    let bytes = 0;
    let frames = 0;
    let fps = 0;
    let packetsReceived = 0;
    let packetsLost = 0;
    let rttMs: number | null = null;
    for (const stat of report.values()) {
      if (stat.type === "inbound-rtp" && !stat.isRemote) {
        if (typeof stat.bytesReceived === "number") bytes += stat.bytesReceived;
        if (typeof stat.framesDecoded === "number") frames += stat.framesDecoded;
        if (typeof stat.framesPerSecond === "number") fps = stat.framesPerSecond;
        if (typeof stat.packetsReceived === "number") packetsReceived += stat.packetsReceived;
        if (typeof stat.packetsLost === "number") packetsLost += stat.packetsLost;
      }
      if (stat.type === "candidate-pair" && stat.state === "succeeded" && stat.nominated === true
        && typeof stat.currentRoundTripTime === "number") {
        rttMs = stat.currentRoundTripTime * 1000;
      }
    }
    const now = performance.now();
    const elapsed = this.previousStats.at > 0 ? (now - this.previousStats.at) / 1000 : 0;
    const bitrateMbps = elapsed > 0 ? Math.max(0, (bytes - this.previousStats.bytes) * 8 / elapsed / 1_000_000) : 0;
    if (fps === 0 && elapsed > 0) fps = Math.max(0, (frames - this.previousStats.frames) / elapsed);
    this.previousStats.bytes = bytes;
    this.previousStats.frames = frames;
    this.previousStats.at = now;
    return {
      width: this.options.video.videoWidth,
      height: this.options.video.videoHeight,
      fps,
      rttMs,
      packetLossPercent: packetsReceived + packetsLost > 0
        ? packetsLost * 100 / (packetsReceived + packetsLost)
        : null,
      bitrateMbps,
    };
  }

  requestPointerLock(): void {
    const result = this.options.video.requestPointerLock();
    if (result instanceof Promise) void result.catch(() => this.options.onError("Pointer lock was denied by the browser."));
  }

  async playVideo(): Promise<void> {
    await this.options.video.play();
  }

  setInputEnabled(enabled: boolean): void {
    if (this.inputEnabled === enabled) return;
    this.inputEnabled = enabled;
    if (!enabled) {
      this.releaseControls();
      if (document.pointerLockElement === this.options.video) document.exitPointerLock();
    }
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.clearInterval(this.heartbeatTimer);
    window.clearInterval(this.statsTimer);
    window.clearTimeout(this.offerTimer);
    cancelAnimationFrame(this.gamepadFrame);
    this.releaseControls();
    this.unbindInputEvents();
    if (document.pointerLockElement === this.options.video) document.exitPointerLock();
    this.signaling.close(1000, "Session closed");
    this.pc.close();
    for (const track of this.stream.getTracks()) track.stop();
    this.options.video.srcObject = null;
    this.options.onState("closed");
  }

  private createInputChannels(): void {
    const stats = this.pc.createDataChannel("stats_channel", { ordered: false, maxRetransmits: 0 });
    stats.binaryType = "arraybuffer";
    const reliable = this.pc.createDataChannel("input_channel_v1", { ordered: true });
    const partial = this.pc.createDataChannel("input_channel_partially_reliable", {
      ordered: false,
      maxPacketLifeTime: INPUT_PARTIAL_LIFETIME_MS,
    });
    reliable.binaryType = "arraybuffer";
    partial.binaryType = "arraybuffer";
    reliable.addEventListener("message", (event) => this.receiveInputHandshake(event.data));
    reliable.addEventListener("open", () => this.updateInputReady());
    partial.addEventListener("open", () => this.updateInputReady());
    reliable.addEventListener("close", () => this.inputVersion = null);
    partial.addEventListener("close", () => this.inputVersion = null);
    this.channels = { stats, reliable, partial };
  }

  private channels: { stats: RTCDataChannel; reliable: RTCDataChannel; partial: RTCDataChannel } | null = null;

  private bindPeerEvents(): void {
    this.pc.addEventListener("track", (event) => {
      if (!this.stream.getTracks().some((track) => track.id === event.track.id)) this.stream.addTrack(event.track);
      this.options.video.srcObject = this.stream;
      this.options.video.muted = false;
      this.options.onDebug?.(`Remote track received: ${event.track.kind}/${event.track.id}`);
      void this.options.video.play().catch(() => {
        this.options.video.muted = true;
        void this.options.video.play().catch(() => undefined);
        this.options.onError("Audio autoplay was blocked; click the video to enable unmuted playback.");
      });
    });
    this.pc.addEventListener("connectionstatechange", () => {
      if (this.pc.connectionState === "connected") {
        this.options.onState("streaming");
        this.statsTimer = window.setInterval(() => {
          void this.getStats().then(this.options.onStats).catch((error: unknown) => {
            if (error instanceof Error) this.options.onError(error.message);
          });
        }, 1000);
      } else if (this.pc.connectionState === "connecting") {
        this.options.onState("connecting");
      } else if (this.pc.connectionState === "failed" || this.pc.connectionState === "closed") {
        const failed = this.pc.connectionState === "failed";
        this.options.onState(failed ? "failed" : "closed");
        if (failed) {
          const message = "The WebRTC connection failed. Check direct UDP connectivity and retry.";
          this.options.onDebug?.(message);
          this.options.onError(message);
        }
      }
    });
    this.pc.addEventListener("icecandidate", (event) => {
      if (!event.candidate) return;
      this.sendPeer(iceCandidateSignalPayload(event.candidate));
    });
    this.signaling.addEventListener("message", (event: MessageEvent<string | ArrayBuffer>) => {
      this.options.onDebug?.(`WS <- frame: ${formatSignalingFrameForDebug(event.data)}`);
      void this.receiveSignal(event.data).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "The signaling exchange failed.";
        this.options.onDebug?.(message);
        this.options.onError(message);
      });
    });
    this.signaling.addEventListener("open", () => {
      this.options.onDebug?.(
        `WS open; protocol=${this.signaling.protocol || "<none>"}; origin=${window.location.origin}`,
      );
    });
    this.signaling.addEventListener("error", () => {
      this.options.onDebug?.(
        `WS error event; readyState=${this.signaling.readyState} (the browser hides handshake response details)`,
      );
    });
    this.signaling.addEventListener("close", (event: CloseEvent) => {
      if (this.disposed) return;
      window.clearInterval(this.heartbeatTimer);
      window.clearTimeout(this.offerTimer);
      const reason = redactRawSignalingText(event.reason.replace(/[\r\n]/g, " ")).slice(0, 240) || "<empty>";
      this.options.onDebug?.(
        `WS close; code=${event.code}; reason=${reason}; wasClean=${event.wasClean}; readyState=${this.signaling.readyState}`,
      );
      if (event.code === 1006) {
        this.options.onDebug?.(
          "Abnormal close before a WebSocket close frame; this can be network/TLS or server Origin policy. The browser does not expose the HTTP upgrade response, and page JavaScript cannot set Origin.",
        );
      }
      this.options.onState("failed");
      if (!this.signalingFailureReported) this.options.onError("The signaling connection closed.");
      this.signalingFailureReported = true;
    });
  }

  private bindInputEvents(): void {
    window.addEventListener("keydown", this.onKeyDownBound);
    window.addEventListener("keyup", this.onKeyUpBound);
    window.addEventListener("blur", this.onBlurBound);
    window.addEventListener("focus", this.onFocusBound);
    document.addEventListener("mousemove", this.onMouseMoveBound);
    document.addEventListener("mousedown", this.onMouseDownBound);
    document.addEventListener("mouseup", this.onMouseUpBound);
    document.addEventListener("wheel", this.onWheelBound, { passive: false });
    document.addEventListener("pointerlockchange", this.onPointerLockBound);
    this.pollGamepads();
  }

  private unbindInputEvents(): void {
    window.removeEventListener("keydown", this.onKeyDownBound);
    window.removeEventListener("keyup", this.onKeyUpBound);
    window.removeEventListener("blur", this.onBlurBound);
    window.removeEventListener("focus", this.onFocusBound);
    document.removeEventListener("mousemove", this.onMouseMoveBound);
    document.removeEventListener("mousedown", this.onMouseDownBound);
    document.removeEventListener("mouseup", this.onMouseUpBound);
    document.removeEventListener("wheel", this.onWheelBound);
    document.removeEventListener("pointerlockchange", this.onPointerLockBound);
  }

  private async receiveSignal(raw: string | ArrayBuffer): Promise<void> {
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    if (text.length > 512 * 1024) throw new Error("Signaling payload exceeds the allowed size.");
    const packet = JSON.parse(text) as SignalFrame;
    if (typeof packet.peer_info?.id === "number" && packet.peer_info.name === this.peerName) this.peerId = packet.peer_info.id;
    if (typeof packet.ackid === "number" && packet.peer_info?.id !== this.peerId) this.send({ ack: packet.ackid });
    if (packet.hb) {
      this.send({ hb: 1 });
      return;
    }
    if (packet.error === "peerRemoved") {
      this.options.onError("The streaming server removed this peer.");
      return;
    }
    if (packet.error) throw new Error("The signaling server rejected the connection.");
    const peerMessage = packet.peer_msg;
    if (!peerMessage?.msg) return;
    if (typeof peerMessage.from === "number") this.remoteId = peerMessage.from;
    if (peerMessage.msg.trim() === "BYE") {
      this.options.onError("The remote session ended.");
      return;
    }
    const payload = JSON.parse(peerMessage.msg) as PeerPayload;
    if (payload.type === "offer" && typeof payload.sdp === "string") {
      if (payload.sdp.length > MAX_SDP_BYTES) throw new Error("The signaling offer exceeds the native SDP size limit.");
      if (this.offer) throw new Error("The server attempted an unsupported renegotiation.");
      window.clearTimeout(this.offerTimer);
      this.offer = payload.sdp;
      this.options.onDebug?.(`Offer received (${payload.sdp.length} bytes); creating SDP answer.`);
      await this.acceptOffer(payload.sdp);
      return;
    }
    if (typeof payload.candidate === "string") {
      if (payload.candidate.length > MAX_ICE_CANDIDATE_BYTES) {
        throw new Error("The signaling candidate exceeds the native size limit.");
      }
      this.options.onDebug?.("ICE candidate received.");
      const candidate: RTCIceCandidateInit = {
        candidate: payload.candidate,
        sdpMid: payload.sdpMid ?? payload.sdp_mid ?? null,
        sdpMLineIndex: payload.sdpMLineIndex ?? payload.sdp_m_line_index
          ?? (payload.sdpMid || payload.sdp_mid ? null : 0),
        usernameFragment: payload.usernameFragment ?? payload.username_fragment ?? undefined,
      };
      if (!this.pc.remoteDescription) {
        if (this.iceQueue.length >= MAX_PENDING_ICE_CANDIDATES) {
          throw new Error("Too many ICE candidates arrived before the server offer.");
        }
        this.iceQueue.push(candidate);
      }
      else await this.pc.addIceCandidate(candidate);
    }
  }

  private async acceptOffer(offer: string): Promise<void> {
    await this.pc.setRemoteDescription({ type: "offer", sdp: offer });
    const preferred = this.options.settings.codec === "h265" ? "h265" : "h264";
    const codecs = typeof RTCRtpSender === "undefined"
      ? []
      : RTCRtpSender.getCapabilities?.("video")?.codecs ?? [];
    for (const transceiver of this.pc.getTransceivers()) {
      if (transceiver.receiver.track.kind !== "video") continue;
      const selected = codecs.filter((codec) => codec.mimeType.toLowerCase() === `video/${preferred}`);
      if (selected.length > 0) transceiver.setCodecPreferences(selected);
    }
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    const localSdp = this.pc.localDescription?.sdp;
    if (!localSdp) throw new Error("The browser did not create an SDP answer.");
    const nvstSdp = buildNvstSdp(offer, localSdp, this.options.settings);
    this.options.onDebug?.(`Answer sent (${nvstSdp.length} bytes NVST profile).`);
    this.sendPeer({ type: "answer", sdp: localSdp, nvstSdp });
    for (const candidate of this.iceQueue.splice(0)) await this.pc.addIceCandidate(candidate);
  }

  private send(frame: object): void {
    if (this.signaling.readyState !== WebSocket.OPEN) {
      this.options.onDebug?.(`WS -> skipped; readyState=${this.signaling.readyState}`);
      return;
    }
    const serialized = JSON.stringify(frame);
    this.options.onDebug?.(`WS -> frame: ${formatSignalingFrameForDebug(serialized)}`);
    this.signaling.send(serialized);
  }

  private sendPeer(payload: object): void {
    this.send({
      ackid: ++this.ackId,
      peer_msg: { from: this.peerId, to: this.remoteId, msg: JSON.stringify(payload) },
    });
  }

  private receiveInputHandshake(data: unknown): void {
    if (!(data instanceof ArrayBuffer) || data.byteLength < 2) return;
    const view = new DataView(data);
    const first = view.getUint16(0, true);
    const version = first === 526
      ? (data.byteLength >= 4 ? view.getUint16(2, true) : 2)
      : (view.getUint8(0) === 0x0e ? first : null);
    if (version === null || version === 0) return;
    this.inputVersion = version;
    this.inputEpoch = performance.now();
    this.updateInputReady();
  }

  private updateInputReady(): void {
    if (this.inputVersion !== null && this.channels?.reliable.readyState === "open"
      && this.channels.partial.readyState === "open") {
      this.inputEpoch = performance.now();
      this.options.video.dataset.inputReady = "true";
    } else {
      delete this.options.video.dataset.inputReady;
    }
  }

  private sendInputPacket(packet: Uint8Array, batched: boolean): void {
    const channel = this.channels?.reliable;
    if (this.inputVersion === null || !channel || channel.readyState !== "open") return;
    if (this.inputVersion <= 2 || packet[0] === 2) {
      channel.send(ownedBuffer(packet));
      return;
    }
    const envelope = new Uint8Array(packet.length + (batched ? 12 : 10));
    const view = new DataView(envelope.buffer);
    envelope[0] = 0x23;
    writeU64Be(view, 1, (performance.now() - this.inputEpoch) * 1000);
    let offset = 9;
    if (batched) {
      envelope[offset++] = 0x21;
      view.setUint16(offset, packet.length, false);
      offset += 2;
    } else {
      envelope[offset++] = 0x22;
    }
    envelope.set(packet, offset);
    channel.send(ownedBuffer(envelope));
  }

  private timestampUs(): number {
    return Math.max(0, (performance.now() - this.inputEpoch) * 1000);
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (!this.inputEnabled || !this.windowFocused) return;
    if (event.ctrlKey && event.code === "KeyG") return;
    if (event.shiftKey && event.code === "F3") return;
    const virtualKey = keyVirtualCode(event.code);
    if (virtualKey === null || event.repeat || this.heldKeys.has(event.code)) return;
    event.preventDefault();
    const modifiers = modifierMask(event);
    this.heldKeys.set(event.code, { virtualKey, modifiers });
    this.sendInputPacket(encodeInputPacket(3, [virtualKey, modifiers], this.timestampUs()), false);
  }

  private onKeyUp(event: KeyboardEvent): void {
    const held = this.heldKeys.get(event.code);
    if (!held) return;
    event.preventDefault();
    this.heldKeys.delete(event.code);
    this.sendInputPacket(encodeInputPacket(4, [held.virtualKey, 0], this.timestampUs()), false);
  }

  private onMouseMove(event: MouseEvent): void {
    if (!this.inputEnabled || !this.windowFocused || document.pointerLockElement !== this.options.video
      || (event.movementX === 0 && event.movementY === 0)) return;
    this.sendInputPacket(encodeInputPacket(7, [event.movementX, event.movementY], this.timestampUs()), true);
  }

  private onMouseButton(event: MouseEvent, pressed: boolean): void {
    if (!this.inputEnabled || !this.windowFocused || document.pointerLockElement !== this.options.video) return;
    const button = event.button === 0 ? 1 : event.button === 2 ? 2 : event.button === 1 ? 3 : null;
    if (button === null) return;
    event.preventDefault();
    if (pressed) this.heldMouseButtons.add(button);
    else this.heldMouseButtons.delete(button);
    this.sendInputPacket(encodeInputPacket(pressed ? 8 : 9, [button], this.timestampUs()), false);
  }

  private onWheel(event: WheelEvent): void {
    if (!this.inputEnabled || !this.windowFocused || document.pointerLockElement !== this.options.video) return;
    event.preventDefault();
    const x = Math.round(Math.sign(event.deltaX) * 120);
    const y = Math.round(Math.sign(event.deltaY) * 120);
    if (x !== 0 || y !== 0) this.sendInputPacket(encodeInputPacket(10, [x, y], this.timestampUs()), false);
  }

  private releaseControls(): void {
    for (const [code, held] of this.heldKeys) {
      this.sendInputPacket(encodeInputPacket(4, [held.virtualKey, 0], this.timestampUs()), false);
      this.heldKeys.delete(code);
    }
    for (const button of this.heldMouseButtons) {
      this.sendInputPacket(encodeInputPacket(9, [button], this.timestampUs()), false);
      this.heldMouseButtons.delete(button);
    }
    const pads = navigator.getGamepads?.() ?? [];
    for (let index = 0; index < pads.length; index += 1) {
      if (pads[index]?.connected) {
        this.sendInputPacket(encodeGamepadPacket(index, 0, 0, 0, 0, 0, 0, 0, this.timestampUs()), true);
      }
    }
  }

  private pollGamepads(): void {
    const now = performance.now();
    if (this.inputEnabled && this.windowFocused && now - this.lastGamepadAt >= 33) {
      this.lastGamepadAt = now;
      const pads = navigator.getGamepads?.() ?? [];
      for (let index = 0; index < Math.min(pads.length, 4); index += 1) {
        const pad = pads[index];
        if (!pad?.connected || pad.mapping !== "standard") continue;
        let buttons = 0;
        const buttonOrder = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 15];
        buttonOrder.forEach((source, bit) => {
          if (pad.buttons[source]?.pressed) buttons |= 1 << bit;
        });
        const trigger = (buttonIndex: number) => Math.round((pad.buttons[buttonIndex]?.value ?? 0) * 255);
        const axis = (axisIndex: number) => Math.max(-32768, Math.min(32767, Math.round((pad.axes[axisIndex] ?? 0) * 32767)));
        const packet = encodeGamepadPacket(
          index,
          buttons,
          trigger(6),
          trigger(7),
          axis(0),
          axis(1),
          axis(2),
          axis(3),
          this.timestampUs(),
        );
        this.sendInputPacket(packet, true);
      }
    }
    this.gamepadFrame = requestAnimationFrame(() => this.pollGamepads());
  }
}

export function runtimeCodecNames(capabilities: RuntimeCapabilities): string[] {
  return capabilities.videoBackends[0]?.codecs
    .filter((codec) => codec.available)
    .map((codec) => codec.codec) ?? [];
}
