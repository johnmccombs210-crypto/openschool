import type { Provider } from "../../shared/contracts";
import { BrowserTransportError, smartFetch } from "./api/transport";

export const NVIDIA_CLIENT_ID = "q61ddeJrVt7O90Nl-P-N7I36yctih4Ml6FyXLrb6j-U";
export const NVIDIA_SERVICE_URLS = "https://pcs.geforcenow.com/v1/serviceUrls";
export const NVIDIA_DEVICE_AUTHORIZE = "https://login.nvidia.com/device/authorize";
export const NVIDIA_TOKEN = "https://login.nvidia.com/token";
export const NVIDIA_CLIENT_TOKEN = "https://login.nvidia.com/client_token";
export const NVIDIA_USER_INFO = "https://login.nvidia.com/userinfo";
export const NVIDIA_PUBLIC_CATALOG = "https://static.nvidiagrid.net/supported-public-game-list/locales/gfnpc-en-US.json";
export const NVIDIA_GRAPHQL = "https://games.geforce.com/graphql";

const DEFAULT_NVIDIA_IDP = "PDiAhv2kJTFeQ7WOPqiQ2tRZ7lGhR2X11dXvM4TZSxg";
const DIGEVO_IDP = "IsvVBA3Aj8KZ7gwwuRUhB6-tOF2o2F1wncD-XjYv100";
const DIGEVO_BASE = "https://latam-west.dig.geforcenow.nvidiagrid.net/";
const OAUTH_SCOPE = "openid consent email tk_client age";
const DEVICE_ID_KEY = "opennow-web-device-id-v1";

export interface ProviderEndpoint extends Provider {
  streamingServiceUrl: string;
}

export interface DeviceChallenge {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresAt: number;
  intervalSeconds: number;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  clientToken?: string;
  accessExpiresAt: number;
  clientTokenExpiresAt?: number;
}

export interface ProviderIdentity {
  userId: string;
  displayName: string;
  email?: string;
  avatarUrl?: string;
}

export interface LinkedAccount {
  provider: ProviderEndpoint;
  identity: ProviderIdentity;
  linkedAt: number;
}

export interface ProviderCredentials {
  providerIdpId: string;
  tokens: OAuthTokens;
}

export class CrossOriginRequestError extends Error {
  constructor(message = "The provider did not allow this browser cross-origin request.") {
    super(message);
    this.name = "CrossOriginRequestError";
  }
}

export class ProviderRequestError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly responseBody?: string,
    public readonly requestUrl?: string,
    public readonly payloadKeys?: string[],
  ) {
    super(message);
    this.name = "ProviderRequestError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function providerFallbacks(): ProviderEndpoint[] {
  return [
    {
      idpId: DEFAULT_NVIDIA_IDP,
      code: "NVIDIA",
      displayName: "NVIDIA GeForce NOW",
      priority: 0,
      streamingServiceUrl: "https://prod.cloudmatchbeta.nvidiagrid.net/",
    },
    {
      idpId: DIGEVO_IDP,
      code: "DIGEVO",
      displayName: "Digevo GeForce NOW",
      priority: 1,
      streamingServiceUrl: DIGEVO_BASE,
    },
  ];
}

function isTrustedStreamingUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password
      && !url.port && url.hostname.endsWith(".nvidiagrid.net");
  } catch {
    return false;
  }
}

export async function discoverProviders(): Promise<{ providers: ProviderEndpoint[]; warning?: string }> {
  try {
    const response = await smartFetch(NVIDIA_SERVICE_URLS, { headers: { Accept: "application/json" } });
    if (!response.ok) throw new ProviderRequestError(`Provider discovery returned HTTP ${response.status}.`, response.status);
    const payload: unknown = await response.json();
    const services = isRecord(payload) && isRecord(payload.gfnServiceInfo)
      && Array.isArray(payload.gfnServiceInfo.gfnServiceEndpoints)
      ? payload.gfnServiceInfo.gfnServiceEndpoints
      : [];
    const providers = services.flatMap((entry, index): ProviderEndpoint[] => {
      if (!isRecord(entry) || typeof entry.idpId !== "string" || typeof entry.loginProviderCode !== "string"
        || !isTrustedStreamingUrl(entry.streamingServiceUrl)) return [];
      return [{
        idpId: entry.idpId,
        code: entry.loginProviderCode,
        displayName: typeof entry.loginProviderDisplayName === "string" && entry.loginProviderDisplayName.trim()
          ? entry.loginProviderDisplayName
          : entry.loginProviderCode === "BPC" ? "bro.game" : entry.loginProviderCode,
        priority: typeof entry.loginProviderPriority === "number" ? entry.loginProviderPriority : index,
        streamingServiceUrl: entry.streamingServiceUrl,
      }];
    });
    if (providers.length === 0) throw new ProviderRequestError("Provider discovery returned no supported endpoints.");
    providers.sort((left, right) => left.priority - right.priority);
    return { providers };
  } catch (error) {
    if (error instanceof ProviderRequestError && error.status) {
      return { providers: providerFallbacks(), warning: error.message };
    }
    return {
      providers: providerFallbacks(),
      warning: "Provider discovery is blocked by browser CORS or network policy. Showing the built-in NVIDIA and Digevo options.",
    };
  }
}

export function getDeviceId(): string {
  const existing = localStorage.getItem(DEVICE_ID_KEY);
  if (existing && /^[a-f0-9-]{36}$/i.test(existing)) return existing;
  const value = crypto.randomUUID();
  localStorage.setItem(DEVICE_ID_KEY, value);
  return value;
}

function oauthHeaders(): Headers {
  const headers = new Headers({
    Accept: "application/json, text/plain, */*",
    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    "nv-client-id": NVIDIA_CLIENT_ID,
    "nv-client-streamer": "WEBRTC",
    "nv-client-type": "BROWSER",
    "nv-client-platform-name": "browser",
    "nv-browser-type": "CHROME",
    "nv-device-os": "STEAMOS",
    "nv-device-type": "CONSOLE",
    "nv-device-model": "STEAMDECK",
    "nv-device-make": "VALVE",
    "x-device-id": getDeviceId(),
  });
  return headers;
}

async function requestJson(url: string, init: RequestInit): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await smartFetch(url, init);
  } catch (error) {
    if (error instanceof BrowserTransportError) {
      throw new CrossOriginRequestError(
        "The browser could not read the provider response. The provider may block CORS for static web clients.",
      );
    }
    throw error;
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ProviderRequestError(`The provider returned an unreadable response (HTTP ${response.status}).`, response.status);
  }
  if (!isRecord(payload)) throw new ProviderRequestError("The provider returned an invalid response.", response.status);
  if (!response.ok) {
    const code = typeof payload.error === "string" ? payload.error : `HTTP ${response.status}`;
    if (code === "authorization_pending") return { ...payload, pending: true };
    if (code === "slow_down") return { ...payload, pending: true, slowDown: true };
    throw new ProviderRequestError(`Provider request failed: ${code}.`, response.status);
  }
  return payload;
}

function encodeForm(values: Record<string, string>): URLSearchParams {
  return new URLSearchParams(values);
}

export async function startDeviceLogin(provider: ProviderEndpoint): Promise<DeviceChallenge> {
  const payload = await requestJson(NVIDIA_DEVICE_AUTHORIZE, {
    method: "POST",
    headers: oauthHeaders(),
    body: encodeForm({
      client_id: NVIDIA_CLIENT_ID,
      scope: OAUTH_SCOPE,
      device_id: getDeviceId(),
      display_name: "OpenNOW Web",
      idp_id: provider.idpId,
    }),
  });
  const deviceCode = payload.device_code;
  const userCode = payload.user_code;
  const verificationUri = payload.verification_uri;
  const verificationUriComplete = payload.verification_uri_complete;
  if ([deviceCode, userCode, verificationUri, verificationUriComplete].some((value) => typeof value !== "string")) {
    throw new ProviderRequestError("The provider did not return a complete device authorization challenge.");
  }
  const expiresIn = typeof payload.expires_in === "number" && payload.expires_in > 0 ? Math.min(payload.expires_in, 3600) : 600;
  const intervalSeconds = typeof payload.interval === "number" && payload.interval > 0 ? Math.min(payload.interval, 3600) : 5;
  return {
    deviceCode: deviceCode as string,
    userCode: userCode as string,
    verificationUri: verificationUri as string,
    verificationUriComplete: verificationUriComplete as string,
    expiresAt: Date.now() + expiresIn * 1000,
    intervalSeconds,
  };
}

function jwtPayload(token: string): Record<string, unknown> | null {
  try {
    const segment = token.split(".")[1];
    if (!segment) return null;
    const normalized = segment.replaceAll("-", "+").replaceAll("_", "/");
    const decoded = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="));
    const bytes = Uint8Array.from(decoded, (value) => value.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function tokensFrom(payload: Record<string, unknown>, previous?: OAuthTokens): OAuthTokens {
  if (typeof payload.access_token !== "string" && !previous?.accessToken) {
    throw new ProviderRequestError("The provider response did not contain an access token.");
  }
  const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : 3600;
  return {
    accessToken: typeof payload.access_token === "string" ? payload.access_token : previous?.accessToken ?? "",
    refreshToken: typeof payload.refresh_token === "string" ? payload.refresh_token : previous?.refreshToken,
    idToken: typeof payload.id_token === "string" ? payload.id_token : previous?.idToken,
    clientToken: typeof payload.client_token === "string" ? payload.client_token : previous?.clientToken,
    accessExpiresAt: Date.now() + expiresIn * 1000,
    clientTokenExpiresAt: typeof payload.client_token_expires_in === "number"
      ? Date.now() + payload.client_token_expires_in * 1000
      : previous?.clientTokenExpiresAt,
  };
}

export type DevicePollResult =
  | { status: "pending" | "slow_down"; retryAfterMs: number }
  | { status: "authorized"; credentials: ProviderCredentials; identity: ProviderIdentity }
  | { status: "expired" | "access_denied" | "error"; message: string };

export async function pollDeviceLogin(
  provider: ProviderEndpoint,
  challenge: DeviceChallenge,
): Promise<DevicePollResult> {
  if (Date.now() >= challenge.expiresAt) return { status: "expired", message: "The sign-in code expired." };
  let payload: Record<string, unknown>;
  try {
    payload = await requestJson(NVIDIA_TOKEN, {
      method: "POST",
      headers: oauthHeaders(),
      body: encodeForm({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: challenge.deviceCode,
        client_id: NVIDIA_CLIENT_ID,
      }),
    });
  } catch (error) {
    if (error instanceof ProviderRequestError && /authorization_pending/.test(error.message)) {
      return { status: "pending", retryAfterMs: challenge.intervalSeconds * 1000 };
    }
    if (error instanceof ProviderRequestError && /slow_down/.test(error.message)) {
      return { status: "slow_down", retryAfterMs: (challenge.intervalSeconds + 5) * 1000 };
    }
    if (error instanceof ProviderRequestError && /expired_token/.test(error.message)) {
      return { status: "expired", message: "The sign-in code expired." };
    }
    if (error instanceof ProviderRequestError && /access_denied/.test(error.message)) {
      return { status: "access_denied", message: "Provider sign-in was declined." };
    }
    throw error;
  }
  if (payload.pending === true) {
    return { status: payload.slowDown === true ? "slow_down" : "pending", retryAfterMs: challenge.intervalSeconds * 1000 };
  }
  let tokens = tokensFrom(payload);
  tokens = await ensureClientToken(tokens);
  const identity = identityFromTokens(tokens);
  return { status: "authorized", credentials: { providerIdpId: provider.idpId, tokens }, identity };
}

export function identityFromTokens(tokens: OAuthTokens): ProviderIdentity {
  const claims = tokens.idToken ? jwtPayload(tokens.idToken) : null;
  const subject = claims?.sub;
  const email = claims?.email;
  return {
    userId: typeof subject === "string" ? subject : "provider-user",
    displayName: typeof claims?.preferred_username === "string"
      ? claims.preferred_username
      : typeof email === "string" ? email.split("@")[0] ?? "Player" : "Player",
    email: typeof email === "string" ? email : undefined,
    avatarUrl: typeof claims?.picture === "string" ? claims.picture : undefined,
  };
}

async function ensureClientToken(tokens: OAuthTokens): Promise<OAuthTokens> {
  if (tokens.clientToken && tokens.clientTokenExpiresAt && tokens.clientTokenExpiresAt > Date.now() + 5 * 60_000) {
    return tokens;
  }
  const payload = await requestJson(NVIDIA_CLIENT_TOKEN, {
    method: "GET",
    headers: new Headers({
      Accept: "application/json, text/plain, */*",
      Authorization: `Bearer ${tokens.accessToken}`,
    }),
  });
  return {
    ...tokensFrom(payload, tokens),
    clientTokenExpiresAt: Date.now() + (typeof payload.expires_in === "number" ? payload.expires_in : 3600) * 1000,
  };
}

async function refreshWithForm(form: Record<string, string>, previous: OAuthTokens): Promise<OAuthTokens> {
  const payload = await requestJson(NVIDIA_TOKEN, {
    method: "POST",
    headers: oauthHeaders(),
    body: encodeForm(form),
  });
  return tokensFrom(payload, previous);
}

export async function refreshProviderTokens(
  credentials: ProviderCredentials,
  identity: ProviderIdentity,
  force = false,
): Promise<ProviderCredentials> {
  const current = credentials.tokens;
  if (!force && current.accessExpiresAt > Date.now() + 10 * 60_000) return credentials;
  if (current.clientToken && current.clientTokenExpiresAt && current.clientTokenExpiresAt > Date.now()) {
    try {
      const refreshed = await refreshWithForm({
        grant_type: "urn:ietf:params:oauth:grant-type:client_token",
        client_token: current.clientToken,
        client_id: NVIDIA_CLIENT_ID,
        sub: identity.userId,
      }, current);
      return { ...credentials, tokens: await ensureClientToken(refreshed) };
    } catch (error) {
      if (error instanceof CrossOriginRequestError) throw error;
    }
  }
  if (current.refreshToken) {
    const refreshed = await refreshWithForm({
      grant_type: "refresh_token",
      refresh_token: current.refreshToken,
      client_id: NVIDIA_CLIENT_ID,
    }, current);
    return { ...credentials, tokens: await ensureClientToken(refreshed) };
  }
  throw new ProviderRequestError("The provider session expired and did not include a refresh token. Link the account again.");
}

export function getServiceToken(tokens: OAuthTokens): string {
  return tokens.idToken || tokens.accessToken;
}

export function deviceLinkUrl(provider: ProviderEndpoint): string {
  return provider.streamingServiceUrl;
}
