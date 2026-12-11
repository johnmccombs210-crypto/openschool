import type { StreamSettings } from "../../../shared/contracts";
import { BrowserTransportError, smartFetch } from "./transport";
import {
  ProviderRequestError,
  getDeviceId,
  getServiceToken,
  refreshProviderTokens,
  type LinkedAccount,
  type ProviderCredentials,
} from "../providerApi";

const CLOUDMATCH_CLIENT_ID = "ec7e38d4-03af-4b58-b131-cfb0495903ab";
const CLOUDMATCH_CLIENT_VERSION = "2.0.87.131";
const CLOUDMATCH_USER_AGENT = "GFN-PC/30.0";

export interface StreamSession {
  sessionId: string;
  status: number;
  phase: string;
  queuePosition: number | null;
  seatSetupStep: number | null;
  transportMode: string;
  signalingUrl: string | null;
  streamingBaseUrl: string;
  iceServers: RTCIceServer[];
}

export interface SessionAllocation {
  session: StreamSession;
  credentials: ProviderCredentials;
}

export interface SessionConflictDescriptor {
  sessionId: string;
  appId: number | null;
  status: number | null;
  controlBaseUrl: string;
  resourcePath: string | null;
}

export class SessionConflictError extends ProviderRequestError {
  constructor(
    message: string,
    status: number | undefined,
    responseBody: string | undefined,
    requestUrl: string | undefined,
    payloadKeys: string[] | undefined,
    public readonly conflicts: SessionConflictDescriptor[],
    public readonly reportedSessions: number,
    public readonly credentials: ProviderCredentials,
  ) {
    super(message, status, responseBody, requestUrl, payloadKeys);
    this.name = "SessionConflictError";
  }
}

interface CloudMatchResponse {
  payload: Record<string, unknown>;
  requestUrl: string;
  responseBody: string;
  status: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isPublicControlHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const octets = host.split(".");
  if (octets.length === 4 && octets.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) {
    const first = Number(octets[0]);
    const second = Number(octets[1]);
    return first !== 0 && first !== 10 && first !== 127 && first < 224
      && !(first === 100 && second >= 64 && second <= 127)
      && !(first === 169 && second === 254)
      && !(first === 172 && second >= 16 && second <= 31)
      && !(first === 192 && second === 168);
  }
  if (host.includes(":")) {
    return host !== "::" && host !== "::1"
      && !host.startsWith("fe8") && !host.startsWith("fe9")
      && !host.startsWith("fea") && !host.startsWith("feb")
      && !host.startsWith("fc") && !host.startsWith("fd")
      && !host.startsWith("ff");
  }
  return host.includes(".") && !host.endsWith(".local");
}

function trustedControlBase(raw: unknown, fallback: string): string {
  if (typeof raw !== "string" || !raw.trim()) return new URL(fallback).origin + "/";
  try {
    const value = raw.trim();
    const bracketedIpv6 = value.includes(":") && !value.startsWith("https://")
      && !value.startsWith("[") && !/^[^:]+:\d+$/.test(value);
    const url = new URL(value.startsWith("https://")
      ? value
      : `https://${bracketedIpv6 ? `[${value}]` : value}`);
    if (url.protocol !== "https:" || url.username || url.password
      || (url.port && url.port !== "443") || !isPublicControlHost(url.hostname)) {
      return new URL(fallback).origin + "/";
    }
    return `${url.origin}/`;
  } catch {
    return new URL(fallback).origin + "/";
  }
}

function controlBaseForSession(session: Record<string, unknown>, fallback: string): string {
  const control = isRecord(session.sessionControlInfo) ? session.sessionControlInfo : {};
  if (control.port !== undefined && control.port !== null && Number(control.port) !== 443) {
    return new URL(fallback).origin + "/";
  }
  const host = typeof control.ip === "string" ? control.ip : session.serverIp;
  return trustedControlBase(host, fallback);
}

function validatedControlBase(raw: string): URL {
  const base = new URL(raw);
  if (base.protocol !== "https:" || base.username || base.password
    || (base.port && base.port !== "443") || !isPublicControlHost(base.hostname)) {
    throw new ProviderRequestError("The session control endpoint is not a trusted public HTTPS endpoint.");
  }
  base.pathname = "/";
  base.search = "";
  base.hash = "";
  return base;
}

function cloudMatchHeaders(token: string): Headers {
  const platform = navigator.userAgent.includes("Windows") ? "Windows NT 10.0"
    : navigator.userAgent.includes("Macintosh") ? "MacOSX"
      : "Linux";
  const os = navigator.userAgent.includes("Windows") ? "WINDOWS"
    : navigator.userAgent.includes("Macintosh") ? "MACOS"
      : "LINUX";
  const clientIdentity = `${CLOUDMATCH_USER_AGENT} (${platform}) BifrostClientSDK/4.9 (38495286)`;
  return new Headers({
    Authorization: `GFNJWT ${token}`,
    "Content-Type": "text/plain",
    "nv-client-id": CLOUDMATCH_CLIENT_ID,
    "nv-client-streamer": "NVIDIA-CLASSIC",
    "nv-client-type": "NATIVE",
    "nv-client-version": CLOUDMATCH_CLIENT_VERSION,
    "nv-device-os": os,
    "nv-device-type": "DESKTOP",
    "nv-device-make": navigator.userAgent.includes("Macintosh") ? "Apple" : "UNKNOWN",
    "nv-device-model": "UNKNOWN",
    "x-device-id": getDeviceId(),
    "x-nv-client-identity": clientIdentity,
  });
}

function safeRequestUrl(url: URL): string {
  const copy = new URL(url);
  copy.username = "";
  copy.password = "";
  for (const key of [...copy.searchParams.keys()]) {
    if (/token|secret|auth|code|key|credential/i.test(key)) copy.searchParams.set(key, "[REDACTED]");
  }
  return copy.toString();
}

function requestPayloadKeys(body: unknown): string[] | undefined {
  if (!isRecord(body)) return undefined;
  const sessionRequestData = body.sessionRequestData;
  return isRecord(sessionRequestData) ? Object.keys(sessionRequestData) : Object.keys(body);
}

async function cloudMatchRequest(
  url: URL,
  method: "GET" | "POST" | "PUT" | "DELETE",
  token: string,
  body?: unknown,
  keepAlive = false,
): Promise<CloudMatchResponse> {
  const diagnosticUrl = safeRequestUrl(url);
  const payloadKeys = requestPayloadKeys(body);
  let response: Response;
  try {
    response = await smartFetch(url, {
      method,
      headers: cloudMatchHeaders(token),
      body: body === undefined ? undefined : JSON.stringify(body),
      keepalive: keepAlive,
    });
  } catch (error) {
    if (error instanceof BrowserTransportError) {
      throw new ProviderRequestError(
        `${error.message}\nURL: ${diagnosticUrl}\nHTTP status: unavailable (blocked before a response)`,
        undefined,
        "<unavailable: browser CORS/network restriction>",
        diagnosticUrl,
        payloadKeys,
      );
    }
    throw error;
  }
  let payload: unknown;
  const bodyText = await response.text();
  const responseBody = bodyText;
  if (method === "DELETE" && response.ok && !responseBody.trim()) {
    return { payload: {}, requestUrl: diagnosticUrl, responseBody, status: response.status };
  }
  try {
    payload = responseBody ? JSON.parse(responseBody) : null;
  } catch {
    throw new ProviderRequestError(
      `CloudMatch returned HTTP ${response.status} with a non-JSON response.\nURL: ${diagnosticUrl}\nPayload keys: ${payloadKeys?.join(", ") ?? "<none>"}`,
      response.status,
      responseBody,
      diagnosticUrl,
      payloadKeys,
    );
  }
  if (!isRecord(payload)) {
    throw new ProviderRequestError(
      `CloudMatch returned an invalid session response (HTTP ${response.status}).\nURL: ${diagnosticUrl}\nPayload keys: ${payloadKeys?.join(", ") ?? "<none>"}`,
      response.status,
      responseBody,
      diagnosticUrl,
      payloadKeys,
    );
  }
  if (!response.ok) {
    const statusDescription = isRecord(payload.requestStatus) && typeof payload.requestStatus.statusDescription === "string"
      ? payload.requestStatus.statusDescription
      : isRecord(payload.status) && typeof payload.status.message === "string"
        ? payload.status.message
        : `HTTP ${response.status}`;
    throw new ProviderRequestError(
      `CloudMatch session request failed: HTTP ${response.status}: ${statusDescription}\nURL: ${diagnosticUrl}\nPayload keys: ${payloadKeys?.join(", ") ?? "<none>"}`,
      response.status,
      responseBody,
      diagnosticUrl,
      payloadKeys,
    );
  }
  const requestStatus = isRecord(payload.requestStatus) ? payload.requestStatus : null;
  if (requestStatus && Number(requestStatus.statusCode) !== 1) {
    const statusDescription = typeof requestStatus.statusDescription === "string"
      ? requestStatus.statusDescription
      : "CloudMatch rejected the session request";
    throw new ProviderRequestError(
      `CloudMatch session request failed: HTTP ${response.status}: ${statusDescription}\nURL: ${diagnosticUrl}\nPayload keys: ${payloadKeys?.join(", ") ?? "<none>"}`,
      response.status,
      responseBody,
      diagnosticUrl,
      payloadKeys,
    );
  }
  return {
    payload,
    requestUrl: diagnosticUrl,
    responseBody,
    status: response.status,
  };
}

function phaseFor(status: number): string {
  if (status === 0) return "requesting";
  if (status === 1) return "queued";
  if (status === 2) return "ready";
  if (status === 3) return "streaming";
  if (status === 4 || status === 5) return "paused";
  if (status === 6) return "resuming";
  if (status === 7) return "finished";
  return status > 7 ? "failed" : "requesting";
}

function valueAsString(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const result = valueAsString(item);
      if (result) return result;
    }
  }
  return null;
}

function secureSignalingUrl(raw: string): string | null {
  try {
    const rtsp = /^rtsps?:\/\//i.test(raw);
    const candidate = rtsp ? raw.replace(/^rtsps?:/i, "wss:") : raw.replace(/^https:/i, "wss:");
    const url = new URL(candidate);
    if (rtsp) {
      url.port = "";
      url.pathname = "/nvst/";
      url.search = "";
    }
    if (url.protocol !== "wss:" || url.username || url.password || url.hash) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function connectionSignalingUrl(connection: Record<string, unknown>): string | null {
  const usage = Number(connection.usage);
  if (usage !== 14 && usage !== 16) return null;
  const resource = valueAsString(connection.resourcePath) ?? "/nvst/";
  const isRtsp = /^rtsps?:\/\//i.test(resource);
  const appProtocol = Number(connection.appLevelProtocol);
  const nativeDescriptor = usage === 16 || appProtocol === 1 || appProtocol === 6;
  const isAbsolute = /^(?:wss|https|rtsps?):\/\//i.test(resource);

  if (isAbsolute) return secureSignalingUrl(resource);
  if (!resource.startsWith("/") || resource.includes("://") || isRtsp) return null;
  const host = valueAsString(connection.ip);
  if (!host) return null;
  const port = Number(connection.port);
  if (!nativeDescriptor && Number.isInteger(port) && port > 0 && port <= 65535) {
    try {
      const authority = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
      const url = new URL(`wss://${authority}${resource}`);
      url.port = String(port);
      return url.toString();
    } catch {
      return null;
    }
  }
  return secureSignalingUrl(`wss://${host}${resource}`);
}

function metadataSignalingUrl(session: Record<string, unknown>): string | null {
  const rows = Array.isArray(session.metaData) ? session.metaData.filter(isRecord) : [];
  const sessionRequest = isRecord(session.sessionRequestData) ? session.sessionRequestData : {};
  const requestRows = Array.isArray(sessionRequest.metaData) ? sessionRequest.metaData.filter(isRecord) : [];
  for (const row of [...rows, ...requestRows]) {
    const key = String(row.key ?? "").toLowerCase();
    if (!/signal|webrtc|websocket/.test(key)) continue;
    const value = valueAsString(row.value);
    if (value) {
      const result = secureSignalingUrl(value);
      if (result) return result;
    }
  }
  return null;
}

function safeSignalingUrl(session: Record<string, unknown>): string | null {
  const webrtc = isRecord(session.webrtc) ? session.webrtc : {};
  const signaling = isRecord(session.signaling) ? session.signaling : {};
  const directCandidates = [
    session.signalingUrl,
    session.signalingServer,
    webrtc.signalingUrl,
    webrtc.signalingServer,
    webrtc.url,
    signaling.url,
    signaling.signalingUrl,
    signaling.server,
  ];
  for (const value of directCandidates) {
    const raw = valueAsString(value);
    if (raw) {
      const result = secureSignalingUrl(raw.includes("://") ? raw : `wss://${raw}`);
      if (result) return result;
    }
  }

  const connections = [
    ...(Array.isArray(session.connectionInfo) ? session.connectionInfo : []),
    ...(Array.isArray(webrtc.connectionInfo) ? webrtc.connectionInfo : []),
  ].filter(isRecord);
  const preferred = connections.filter((item) => {
    const resource = valueAsString(item.resourcePath) ?? "";
    const usage = Number(item.usage);
    const protocol = Number(item.appLevelProtocol);
    return /^(?:wss|https):\/\//i.test(resource)
      || (usage === 14 && protocol !== 1 && protocol !== 6 && !/^rtsps?:\/\//i.test(resource));
  });
  const secondary = connections.filter((item) => Number(item.usage) === 14);
  const tertiary = connections.filter((item) => Number(item.usage) === 16);
  for (const connection of [...preferred, ...secondary, ...tertiary]) {
    const result = connectionSignalingUrl(connection);
    if (result) return result;
  }

  const serverIp = valueAsString(session.serverIp)
    ?? valueAsString(webrtc.serverIp)
    ?? valueAsString(signaling.serverIp)
    ?? valueAsString(signaling.host);
  const resource = valueAsString(webrtc.resourcePath)
    ?? valueAsString(signaling.resourcePath)
    ?? "/nvst/";
  const port = Number(webrtc.port ?? signaling.port);
  if (serverIp && resource.startsWith("/")) {
    try {
      const authority = serverIp.includes(":") && !serverIp.startsWith("[") ? `[${serverIp}]` : serverIp;
      const url = new URL(`wss://${authority}${resource}`);
      if (Number.isInteger(port) && port > 0 && port <= 65535) url.port = String(port);
      return url.toString();
    } catch {
      return null;
    }
  }
  return metadataSignalingUrl(session);
}

function iceServersFrom(session: Record<string, unknown>): RTCIceServer[] {
  const webrtc = isRecord(session.webrtc) ? session.webrtc : {};
  const configuration = isRecord(session.iceServerConfiguration)
    ? session.iceServerConfiguration
    : isRecord(webrtc.iceServerConfiguration)
      ? webrtc.iceServerConfiguration
      : {};
  const rows = Array.isArray(configuration.iceServers)
    ? configuration.iceServers
    : Array.isArray(session.iceServers)
      ? session.iceServers
      : Array.isArray(webrtc.iceServers)
        ? webrtc.iceServers
        : [];
  const servers = rows.flatMap((entry): RTCIceServer[] => {
    if (!isRecord(entry)) return [];
    const urls = entry.urls;
    if (!(typeof urls === "string" || (Array.isArray(urls) && urls.every((url) => typeof url === "string")))) return [];
    const server: RTCIceServer = { urls };
    if (typeof entry.username === "string") server.username = entry.username;
    if (typeof entry.credential === "string") server.credential = entry.credential;
    return [server];
  });
  return servers.length > 0
    ? servers
    : [{ urls: "stun:s1.stun.gamestream.nvidia.com:19308" }];
}

function isWebRtcSession(session: Record<string, unknown>): boolean {
  if (session.transportMode === "webrtc" || isRecord(session.webrtc)) return true;
  const request = isRecord(session.sessionRequestData) ? session.sessionRequestData : {};
  const metadata = Array.isArray(request.metaData) ? request.metaData.filter(isRecord) : [];
  return request.secureRTSPSupported === false
    && metadata.some((entry) => entry.key === "GSStreamerType" && entry.value === "WebRTC");
}

function isNativeSession(session: Record<string, unknown>): boolean {
  const request = isRecord(session.sessionRequestData) ? session.sessionRequestData : {};
  return request.secureRTSPSupported === true || Number(request.streamerVersion) === 14;
}

export function normalizeSession(
  payload: Record<string, unknown>,
  providerBase: string,
  expectedTransport: "webrtc" | "nvst",
  diagnostic?: { requestUrl: string; responseBody: string },
): StreamSession {
  const raw = isRecord(payload.session) ? payload.session : payload;
  const sessionId = raw.sessionId;
  if (typeof sessionId !== "string" || !sessionId) {
    throw new ProviderRequestError(
      `CloudMatch did not return a session ID.\nURL: ${diagnostic?.requestUrl ?? "<unknown>"}`,
      undefined,
      diagnostic?.responseBody ?? JSON.stringify(payload),
      diagnostic?.requestUrl,
    );
  }
  const statusValue = raw.status;
  const status = typeof statusValue === "number" ? statusValue : Number(statusValue) || 0;
  const queueInfo = isRecord(raw.seatSetupInfo) ? raw.seatSetupInfo.queuePosition : raw.queuePosition;
  const queuePosition = typeof queueInfo === "number" && queueInfo > 0 ? queueInfo : null;
  const seatSetupStepValue = isRecord(raw.seatSetupInfo) ? raw.seatSetupInfo.seatSetupStep : null;
  const seatSetupStep = typeof seatSetupStepValue === "number" ? seatSetupStepValue : null;
  const phase = status === 1
    ? (seatSetupStep !== null && seatSetupStep > 0 ? "launching" : "queued")
    : phaseFor(status);
  const signalingSource = { ...payload, ...raw };
  const transportMode = isNativeSession(signalingSource)
    ? "nvst"
    : isWebRtcSession(signalingSource) ? "webrtc" : expectedTransport;
  const controlBase = controlBaseForSession(raw, providerBase);
  return {
    sessionId,
    status,
    phase,
    queuePosition,
    seatSetupStep,
    transportMode,
    signalingUrl: safeSignalingUrl(signalingSource),
    streamingBaseUrl: controlBase,
    iceServers: iceServersFrom(signalingSource),
  };
}

export function makeSessionRequest(
  gameId: string,
  title: string,
  settings: StreamSettings,
  webrtcCompatibility: boolean,
): Record<string, unknown> {
  const [width = 1920, height = 1080] = settings.resolution.split("x").map(Number);
  const deviceHashId = getDeviceId();
  const platform = navigator.userAgent.includes("Windows") ? "Windows"
    : navigator.userAgent.includes("Macintosh") ? "MacOSX"
      : navigator.userAgent.includes("Linux") ? "Linux" : "Linux";
  const appId = Number.parseInt(gameId, 10);
  if (!Number.isSafeInteger(appId) || appId <= 0) {
    throw new ProviderRequestError("The selected game does not have a valid numeric provider app ID.");
  }
  const metadata = [
    { key: "wssignaling", value: "1" },
    { key: "SubSessionId", value: crypto.randomUUID() },
    { key: "surroundAudioInfo", value: "2" },
  ];
  if (webrtcCompatibility) metadata.push({ key: "GSStreamerType", value: "WebRTC" });
  const requestedCodec = settings.codec === "h265" ? "h265" : "h264";
  const [selectedWidth, selectedHeight] = requestedCodec === "h264" && (width > 1920 || height > 1080)
    ? [1920, 1080]
    : [width, height];
  const body: Record<string, unknown> = {
    sessionRequestData: {
      appId,
      internalTitle: title,
      availableSupportedControllers: [2],
      preferredController: 2,
      networkTestSessionId: null,
      parentSessionId: null,
      clientIdentification: "GFN-PC",
      deviceHashId,
      clientVersion: "30.0",
      sdkVersion: webrtcCompatibility ? "1.0" : "2.0",
      streamerVersion: webrtcCompatibility ? 1 : 14,
      clientPlatformName: platform,
      clientRequestMonitorSettings: [{
        monitorId: 0,
        positionX: 0,
        positionY: 0,
        widthInPixels: selectedWidth,
        heightInPixels: selectedHeight,
        framesPerSecond: requestedCodec === "h264" ? Math.min(settings.fps, 60) : settings.fps,
        sdrHdrMode: 0,
        displayData: null,
        hdr10PlusGamingData: null,
        dpi: 96,
      }],
      audioMode: 2,
      metaData: metadata,
      sdrHdrMode: 0,
      clientDisplayHdrCapabilities: null,
      surroundAudioInfo: 0,
      remoteControllersBitmap: webrtcCompatibility ? 1 : 0,
      clientTimezoneOffset: new Date().getTimezoneOffset() * -60_000,
      enhancedStreamMode: webrtcCompatibility ? 1 : 0,
      appLaunchMode: 1,
      secureRTSPSupported: !webrtcCompatibility,
      partnerCustomData: null,
      accountLinked: false,
      enablePersistingInGameSettings: true,
      requestedAudioFormat: 0,
      userAge: 25,
      requestedStreamingFeatures: {
        reflex: (webrtcCompatibility ? requestedCodec === "h265" : true) && settings.fps >= 120,
        bitDepth: 0,
        cloudGsync: false,
        enabledL4S: false,
        supportedHidDevices: 0,
        profile: 0,
        fallbackToLogicalResolution: false,
        chromaFormat: 0,
        prefilterMode: 0,
        prefilterSharpness: 0,
        prefilterNoiseReduction: 0,
        hudStreamingMode: 0,
        dlssOverrides: null,
        mouseMovementFlags: 0,
        trueHdr: false,
        hidDevices: null,
      },
      transport: null,
    },
  };
  if (webrtcCompatibility) {
    const request = body.sessionRequestData;
    if (isRecord(request)) {
      delete request.requestedAudioFormat;
      delete request.transport;
    }
  }
  return body;
}

function positiveAppId(value: unknown): number | null {
  const parsed = typeof value === "number" ? value
    : typeof value === "string" && /^\d+$/.test(value) ? Number(value)
      : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function isSessionLimitResponse(payload: Record<string, unknown>): boolean {
  const requestStatus = isRecord(payload.requestStatus) ? payload.requestStatus : {};
  const description = typeof requestStatus.statusDescription === "string"
    ? requestStatus.statusDescription.toUpperCase()
    : "";
  const statusCode = Number(requestStatus.statusCode);
  const errorCodes = [requestStatus.unifiedErrorCode, isRecord(payload.session) ? payload.session.errorCode : null];
  const knownCode = errorCodes.some((value) => {
    if (typeof value === "number") return (value >>> 0) === 0x4af1201e;
    if (typeof value !== "string") return false;
    const text = value.trim();
    const parsed = /^0x/i.test(text) ? Number.parseInt(text.slice(2), 16)
      : /^\d+$/.test(text) ? Number(text)
        : /^[\da-f]+$/i.test(text) ? Number.parseInt(text, 16)
          : Number.NaN;
    return Number.isFinite(parsed) && (parsed >>> 0) === 0x4af1201e;
  });
  return statusCode === 11 || description.includes("SESSION_LIMIT") || knownCode;
}

export function conflictSessionsFrom(
  payload: Record<string, unknown>,
  fallbackBase: string,
): { conflicts: SessionConflictDescriptor[]; reportedSessions: number } {
  const otherSessions = Array.isArray(payload.otherUserSessions) ? payload.otherUserSessions : [];
  const rows = otherSessions.filter(isRecord);
  const unique = new Map<string, SessionConflictDescriptor>();
  for (const row of rows) {
    const sessionId = typeof row.sessionId === "string" ? row.sessionId.trim() : "";
    const status = Number(row.status);
    const request = isRecord(row.sessionRequestData) ? row.sessionRequestData : {};
    const appId = positiveAppId(request.appId ?? row.appId);
    if (!sessionId || sessionId.length > 256) continue;
    unique.set(sessionId, {
      sessionId,
      appId,
      status: Number.isInteger(status) && status >= 1 && status <= 6 ? status : null,
      controlBaseUrl: controlBaseForSession(row, fallbackBase),
      resourcePath: isRecord(row.sessionControlInfo)
        && typeof row.sessionControlInfo.resourcePath === "string"
        ? row.sessionControlInfo.resourcePath
        : null,
    });
  }
  return { conflicts: [...unique.values()], reportedSessions: otherSessions.length };
}

function makeResumeRequest(
  session: Record<string, unknown>,
  appId: number,
  settings: StreamSettings,
): Record<string, unknown> {
  const source = isRecord(session.sessionRequestData) ? session.sessionRequestData : {};
  const fallbackBody = makeSessionRequest(String(appId), String(source.internalTitle ?? ""), settings, true);
  const fallback = isRecord(fallbackBody.sessionRequestData) ? fallbackBody.sessionRequestData : {};
  const request: Record<string, unknown> = {};
  const keys = [
    "appId",
    "audioMode",
    "remoteControllersBitmap",
    "sdrHdrMode",
    "networkTestSessionId",
    "availableSupportedControllers",
    "preferredController",
    "clientVersion",
    "deviceHashId",
    "internalTitle",
    "clientPlatformName",
    "surroundAudioInfo",
    "clientTimezoneOffset",
    "clientIdentification",
    "parentSessionId",
    "streamerVersion",
    "secureRTSPSupported",
  ];
  for (const key of keys) request[key] = fallback[key];
  request.appId = appId;
  request.sdkVersion = "1.0";
  request.enhancedStreamMode = 1;
  request.sdrHdrMode = 0;
  const metadata = Array.isArray(fallback.metaData) ? fallback.metaData.filter(isRecord) : [];
  request.metaData = metadata.filter((entry) => entry.key !== "clientPhysicalResolution");
  for (const key of ["appLaunchMode", "enablePersistingInGameSettings", "clientPlatformName"]) {
    if (source[key] !== undefined && source[key] !== null) request[key] = source[key];
  }
  return { action: 2, data: "RESUME", sessionRequestData: request, metaData: null, adUpdates: null };
}

function sessionNotPausedError(error: unknown): boolean {
  if (!(error instanceof ProviderRequestError) || !error.responseBody) return false;
  try {
    const payload: unknown = JSON.parse(error.responseBody);
    if (!isRecord(payload)) return false;
    const requestStatus = isRecord(payload.requestStatus) ? payload.requestStatus : {};
    return Number(requestStatus.statusCode) === 34
      || (typeof requestStatus.statusDescription === "string"
        && requestStatus.statusDescription.includes("SESSION_NOT_PAUSED"));
  } catch {
    return false;
  }
}

export async function resumeConflictingSession(
  account: LinkedAccount,
  credentials: ProviderCredentials,
  conflict: SessionConflictDescriptor,
  requestedAppId: string,
  settings: StreamSettings,
): Promise<SessionAllocation> {
  const renewed = await refreshProviderTokens(credentials, account.identity);
  const requested = positiveAppId(requestedAppId);
  if (!requested || requested !== conflict.appId) {
    throw new ProviderRequestError("The existing CloudMatch seat belongs to a different game.");
  }
  const base = new URL(trustedControlBase(conflict.controlBaseUrl, account.provider.streamingServiceUrl));
  const url = new URL(`v2/session/${encodeURIComponent(conflict.sessionId)}`, base);
  const token = getServiceToken(renewed.tokens);
  const response = await cloudMatchRequest(url, "GET", token);
  const raw = isRecord(response.payload.session) ? response.payload.session : response.payload;
  if (raw.sessionId !== conflict.sessionId) {
    throw new ProviderRequestError(
      `CloudMatch returned a different session ID while resuming.\nURL: ${response.requestUrl}`,
      response.status,
      response.responseBody,
      response.requestUrl,
    );
  }
  const rawRequest = isRecord(raw.sessionRequestData) ? raw.sessionRequestData : {};
  if (positiveAppId(rawRequest.appId) !== requested) {
    throw new ProviderRequestError(
      `The existing CloudMatch seat no longer matches the requested game.\nURL: ${response.requestUrl}`,
      response.status,
      response.responseBody,
      response.requestUrl,
    );
  }
  const status = Number(raw.status);
  if (!Number.isInteger(status) || status < 1 || status > 6) {
    throw new ProviderRequestError(
      `The existing CloudMatch seat is no longer resumable (status ${String(raw.status)}).\nURL: ${response.requestUrl}`,
      response.status,
      response.responseBody,
      response.requestUrl,
    );
  }
  const session = normalizeSession(response.payload, base.toString(), "webrtc", {
    requestUrl: response.requestUrl,
    responseBody: response.responseBody,
  });
  if (session.transportMode !== "webrtc") {
    throw new ProviderRequestError(
      `The existing game session uses native NVST and cannot be resumed by the static browser client.\nURL: ${response.requestUrl}`,
      response.status,
      response.responseBody,
      response.requestUrl,
    );
  }
  if (status >= 2 && status <= 5) {
    const resumeUrl = new URL(`v2/session/${encodeURIComponent(conflict.sessionId)}`, base);
    resumeUrl.searchParams.set("keyboardLayout", "en-US");
    resumeUrl.searchParams.set("languageCode", "en_US");
    try {
      await cloudMatchRequest(resumeUrl, "PUT", getServiceToken(renewed.tokens), makeResumeRequest(raw, requested, settings));
    } catch (error) {
      if (!sessionNotPausedError(error)) throw error;
    }
  }
  session.phase = "resuming";
  return { session, credentials: renewed };
}

export async function closeConflictingSessions(
  account: LinkedAccount,
  credentials: ProviderCredentials,
  conflicts: SessionConflictDescriptor[],
): Promise<ProviderCredentials> {
  if (conflicts.length === 0) throw new ProviderRequestError("No safely addressable existing sessions were returned.");
  const renewed = await refreshProviderTokens(credentials, account.identity);
  const token = getServiceToken(renewed.tokens);
  const stopped = new Set<string>();
  for (const conflict of conflicts) {
    if (stopped.has(conflict.sessionId)) continue;
    const base = new URL(trustedControlBase(conflict.controlBaseUrl, account.provider.streamingServiceUrl));
    const url = new URL(`v2/session/${encodeURIComponent(conflict.sessionId)}`, base);
    try {
      await cloudMatchRequest(url, "DELETE", token);
    } catch (error) {
      if (!(error instanceof ProviderRequestError) || (error.status !== 404 && error.status !== 410)) {
        throw error;
      }
    }
    stopped.add(conflict.sessionId);
  }
  return renewed;
}

export async function startCloudMatchSession(
  account: LinkedAccount,
  credentials: ProviderCredentials,
  gameId: string,
  title: string,
  settings: StreamSettings,
  conflictRecoveryAttempted = false,
): Promise<SessionAllocation> {
  const renewed = await refreshProviderTokens(credentials, account.identity);
  const controlBase = settings.region || account.provider.streamingServiceUrl;
  const base = new URL(controlBase);
  if (base.protocol !== "https:" || !base.hostname.endsWith(".nvidiagrid.net")
    || base.username || base.password || base.port) {
    throw new ProviderRequestError("The selected CloudMatch region is not a trusted NVIDIA Grid endpoint.");
  }
  // Browser-native delivery is only possible through the compatibility WebRTC
  // profile. It is used for NVIDIA and alliance providers alike.
  const webrtcCompatibility = true;
  const url = new URL("v2/session", base);
  url.searchParams.set("keyboardLayout", "en-US");
  url.searchParams.set("languageCode", "en_US");
  const requestBody = makeSessionRequest(gameId, title, settings, webrtcCompatibility);
  let response: CloudMatchResponse;
  try {
    response = await cloudMatchRequest(
      url,
      "POST",
      getServiceToken(renewed.tokens),
      requestBody,
    );
  } catch (error) {
    if (!(error instanceof ProviderRequestError) || !error.responseBody || error.status === 401) throw error;
    let payload: unknown;
    try {
      payload = JSON.parse(error.responseBody);
    } catch {
      throw error;
    }
    if (!isRecord(payload)) throw error;
    const parsed = conflictSessionsFrom(payload, base.toString());
    const hasConflicts = parsed.reportedSessions > 0 && error.status === 403;
    if (!isSessionLimitResponse(payload) && !hasConflicts) throw error;
    const sameGame = parsed.conflicts.find((candidate) => candidate.appId === Number(gameId));
    if (sameGame) {
      try {
        return await resumeConflictingSession(account, renewed, sameGame, gameId, settings);
      } catch (resumeError) {
        if (conflictRecoveryAttempted) {
          const detail = resumeError instanceof Error ? resumeError.message : "unknown resume failure";
          throw new SessionConflictError(
            `An existing session for this game was found, but it could not be resumed: ${detail}`,
            error.status,
            error.responseBody,
            error.requestUrl,
            error.payloadKeys,
            parsed.conflicts,
            parsed.reportedSessions,
            renewed,
          );
        }
      }
    }
    if (!conflictRecoveryAttempted && parsed.conflicts.length > 0
      && parsed.conflicts.length === parsed.reportedSessions) {
      let cleaned: ProviderCredentials;
      try {
        cleaned = await closeConflictingSessions(account, renewed, parsed.conflicts);
      } catch (cleanupError) {
        const detail = cleanupError instanceof Error ? cleanupError.message : "unknown cleanup failure";
        throw new SessionConflictError(
          `CloudMatch reported existing sessions and automatic cleanup/retry failed: ${detail}`,
          error.status,
          error.responseBody,
          error.requestUrl,
          error.payloadKeys,
          parsed.conflicts,
          parsed.reportedSessions,
          renewed,
        );
      }
      await new Promise<void>((resolve) => window.setTimeout(resolve, 1200));
      return await startCloudMatchSession(account, cleaned, gameId, title, settings, true);
    }
    throw new SessionConflictError(
      "CloudMatch already has an active session for this account. Resume that session or force close it before starting another game.",
      error.status,
      error.responseBody,
      error.requestUrl,
      error.payloadKeys,
      parsed.conflicts,
      parsed.reportedSessions,
      renewed,
    );
  }
  const session = normalizeSession(
    response.payload,
    base.toString(),
    webrtcCompatibility ? "webrtc" : "nvst",
    { requestUrl: response.requestUrl, responseBody: response.responseBody },
  );
  if (session.transportMode !== "webrtc" || (session.status >= 2 && !session.signalingUrl)) {
    let cleanupDetail = "";
    try {
      await stopCloudMatchSession(account, renewed, session);
    } catch (error) {
      cleanupDetail = `\nSession cleanup failed: ${error instanceof Error ? error.message : "unknown error"}`;
    }
    throw new ProviderRequestError(
      `The CloudMatch response did not contain a usable WebRTC signaling endpoint (transport: ${session.transportMode}).\nURL: ${response.requestUrl}\nPayload keys: ${requestPayloadKeys(requestBody)?.join(", ") ?? "<none>"}${cleanupDetail}`,
      response.status,
      response.responseBody,
      response.requestUrl,
      requestPayloadKeys(requestBody),
    );
  }
  return { session, credentials: renewed };
}

export async function pollCloudMatchSession(
  account: LinkedAccount,
  credentials: ProviderCredentials,
  session: StreamSession,
): Promise<{ session: StreamSession; credentials: ProviderCredentials }> {
  const renewed = await refreshProviderTokens(credentials, account.identity);
  const base = validatedControlBase(session.streamingBaseUrl);
  const url = new URL(`v2/session/${encodeURIComponent(session.sessionId)}`, base);
  const response = await cloudMatchRequest(url, "GET", getServiceToken(renewed.tokens));
  const updated = normalizeSession(
    response.payload,
    session.streamingBaseUrl,
    session.transportMode === "webrtc" ? "webrtc" : "nvst",
    { requestUrl: response.requestUrl, responseBody: response.responseBody },
  );
  if (updated.transportMode === "webrtc" && updated.status >= 2 && !updated.signalingUrl) {
    throw new ProviderRequestError(
      `CloudMatch poll response omitted a usable WebRTC signaling endpoint.\nURL: ${response.requestUrl}`,
      response.status,
      response.responseBody,
      response.requestUrl,
    );
  }
  return { session: updated, credentials: renewed };
}

export async function stopCloudMatchSession(
  account: LinkedAccount,
  credentials: ProviderCredentials,
  session: StreamSession,
  options: { bestEffort?: boolean } = {},
): Promise<void> {
  const activeCredentials = options.bestEffort
    ? credentials
    : await refreshProviderTokens(credentials, account.identity);
  const base = validatedControlBase(session.streamingBaseUrl);
  const url = new URL(`v2/session/${encodeURIComponent(session.sessionId)}`, base);
  try {
    await cloudMatchRequest(url, "DELETE", getServiceToken(activeCredentials.tokens), undefined, true);
  } catch (error) {
    if (!(error instanceof ProviderRequestError) || (error.status !== 404 && error.status !== 410)) {
      throw error;
    }
  }
}

export const createSession = startCloudMatchSession;
export const pollSessionStatus = pollCloudMatchSession;
export const stopSession = stopCloudMatchSession;

export function corsTransportNotice(): string {
  return "Provider OAuth and CloudMatch require browser CORS permission. A static site cannot add the provider's Origin/User-Agent headers or relay around its CORS policy.";
}
