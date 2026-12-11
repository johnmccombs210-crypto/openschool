import type { CatalogGame, Region, StreamSettings } from "../../shared/contracts";
import { BrowserTransportError, smartFetch } from "./api/transport";
import {
  CrossOriginRequestError,
  NVIDIA_GRAPHQL,
  NVIDIA_PUBLIC_CATALOG,
  ProviderRequestError,
  getDeviceId,
  getServiceToken,
  refreshProviderTokens,
  type LinkedAccount,
  type OAuthTokens,
  type ProviderCredentials,
} from "./providerApi";

const NVIDIA_CLIENT_ID = "ec7e38d4-03af-4b58-b131-cfb0495903ab";
const DEMO_GAMES: CatalogGame[] = [
  { id: "demo-cyberpunk-2077", title: "Cyberpunk 2077", developerName: "CD PROJEKT RED", genres: ["Action"], images: { KEY_ART: null }, variants: [{ id: "demo-cyberpunk-2077" }] },
  { id: "demo-control", title: "Control", developerName: "Remedy Entertainment", genres: ["Action", "Adventure"], variants: [{ id: "demo-control" }] },
  { id: "demo-hades-ii", title: "Hades II", developerName: "Supergiant Games", genres: ["Action", "Roguelike"], variants: [{ id: "demo-hades-ii" }] },
  { id: "demo-baldurs-gate-3", title: "Baldur's Gate 3", developerName: "Larian Studios", genres: ["RPG"], variants: [{ id: "demo-baldurs-gate-3" }] },
  { id: "demo-elden-ring", title: "Elden Ring", developerName: "FromSoftware", genres: ["Action", "RPG"], variants: [{ id: "demo-elden-ring" }] },
  { id: "demo-no-mans-sky", title: "No Man's Sky", developerName: "Hello Games", genres: ["Adventure"], variants: [{ id: "demo-no-mans-sky" }] },
  { id: "demo-stardew-valley", title: "Stardew Valley", developerName: "ConcernedApe", genres: ["Simulation"], variants: [{ id: "demo-stardew-valley" }] },
  { id: "demo-witcher-3", title: "The Witcher 3: Wild Hunt", developerName: "CD PROJEKT RED", genres: ["RPG"], variants: [{ id: "demo-witcher-3" }] },
];

const LIBRARY_QUERY = `query GetLibraryApps(
  $vpcId: String!, $locale: String!, $sortString: String!,
  $fetchCount: Int!, $cursor: String!, $filters: AppFilterFields!
) {
  apps(vpcId: $vpcId, language: $locale, orderBy: $sortString, first: $fetchCount, after: $cursor, filters: $filters) {
    numberReturned numberSupported pageInfo { hasNextPage endCursor totalCount }
    items {
      id title developerName publisherName genres supportedControls
      library { favorited }
      images { KEY_ART KEY_IMAGE GAME_BOX_ART TV_BANNER HERO_IMAGE MARQUEE_HERO_IMAGE FEATURE_IMAGE GAME_LOGO SCREENSHOTS }
      variants {
        id appStore storeUrl supportedControls paymentModels { __typename } subscriptions
        gfn { status library { status selected lastPlayedDate playStatus installed subscription } }
      }
      gfn { playType playabilityState minimumMembershipTierLabel }
    }
  }
}`;

export interface CatalogResult {
  games: CatalogGame[];
  source: "provider" | "demo";
  warning?: string;
  regions: Region[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function gameList(value: unknown): CatalogGame[] {
  const rows = Array.isArray(value) ? value : isRecord(value)
    ? [value.games, value.items, value.data, value.supportedGames].find(Array.isArray) as unknown[] | undefined ?? []
    : [];
  return rows.flatMap((item): CatalogGame[] => {
    if (!isRecord(item)) return [];
    const id = item.id ?? item.appId ?? item.appid;
    const title = item.title ?? item.name;
    if (typeof id !== "string" && typeof id !== "number") return [];
    if (typeof title !== "string" || title.length === 0) return [];
    const imageSet = isRecord(item.images) ? item.images : {};
    const art = item.keyArt ?? item.image ?? imageSet.KEY_ART ?? imageSet.GAME_BOX_ART;
    const genres = Array.isArray(item.genres) ? item.genres.filter((genre): genre is string => typeof genre === "string") : [];
    const variants = Array.isArray(item.variants)
      ? item.variants.filter(isRecord).flatMap((variant): NonNullable<CatalogGame["variants"]> => {
          const variantId = variant.id;
          return typeof variantId === "string" || typeof variantId === "number" ? [{ id: String(variantId) }] : [];
        })
      : [{ id: String(id) }];
    return [{
      id: String(id),
      title,
      developerName: typeof item.developerName === "string" ? item.developerName : undefined,
      publisherName: typeof item.publisherName === "string" ? item.publisherName : undefined,
      genres,
      images: typeof art === "string" ? { KEY_ART: art } : undefined,
      variants,
    }];
  });
}

export function demoCatalog(): CatalogGame[] {
  return DEMO_GAMES.map((game) => ({ ...game, variants: game.variants?.map((variant) => ({ ...variant })) }));
}

async function getServerInfo(account: LinkedAccount, tokens: OAuthTokens): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await smartFetch(new URL("v2/serverInfo", account.provider.streamingServiceUrl), {
      headers: new Headers({
        Accept: "application/json, text/plain, */*",
        Authorization: `GFNJWT ${getServiceToken(tokens)}`,
        "nv-client-id": NVIDIA_CLIENT_ID,
        "nv-client-type": "NATIVE",
        "nv-client-streamer": "NVIDIA-CLASSIC",
        "x-device-id": getDeviceId(),
      }),
    });
  } catch (error) {
    if (error instanceof BrowserTransportError) {
      throw new CrossOriginRequestError("Provider server discovery is blocked by browser CORS.");
    }
    throw error;
  }
  if (!response.ok) throw new ProviderRequestError(`Provider server discovery returned HTTP ${response.status}.`, response.status);
  const payload: unknown = await response.json();
  if (!isRecord(payload) || !isRecord(payload.requestStatus) || typeof payload.requestStatus.serverId !== "string") {
    throw new ProviderRequestError("Provider server discovery did not return a verified server ID.");
  }
  return payload;
}

function regionsFromServerInfo(payload: Record<string, unknown>): Region[] {
  const metadata = Array.isArray(payload.metaData) ? payload.metaData.filter(isRecord) : [];
  const values = new Map(metadata.flatMap((entry) =>
    typeof entry.key === "string" && typeof entry.value === "string" ? [[entry.key, entry.value] as const] : []
  ));
  const names = new Set((values.get("gfn-regions") ?? "").split(",").map((name) => name.trim()).filter(Boolean));
  const local = values.get("local-region");
  if (local) names.add(local);
  return [...names].flatMap((name): Region[] => {
    const url = values.get(name);
    if (!url) return [];
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" || !parsed.hostname.endsWith(".nvidiagrid.net")) return [];
      return [{ name, url: parsed.toString(), pingMs: null }];
    } catch {
      return [];
    }
  });
}

async function pingRegions(regions: Region[]): Promise<Region[]> {
  return Promise.all(regions.slice(0, 32).map(async (region) => {
    const started = performance.now();
    try {
      const response = await smartFetch(region.url, { method: "HEAD", mode: "cors", cache: "no-store" });
      return { ...region, pingMs: Math.round(performance.now() - started), error: response.ok ? undefined : `HTTP ${response.status}` };
    } catch (error) {
      return {
        ...region,
        pingMs: null,
        error: error instanceof BrowserTransportError ? "CORS or network blocked" : "Measurement failed",
      };
    }
  }));
}

export async function fetchPublicCatalog(endpointOverride = ""): Promise<CatalogResult> {
  const endpoint = endpointOverride.trim() || NVIDIA_PUBLIC_CATALOG;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return {
      games: demoCatalog(),
      source: "demo",
      warning: "The public catalog URL is invalid. Showing the included demo library.",
      regions: [],
    };
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    return {
      games: demoCatalog(),
      source: "demo",
      warning: "The public catalog override must use HTTPS and cannot include credentials or fragments. Showing the demo library.",
      regions: [],
    };
  }
  let response: Response;
  try {
    response = await smartFetch(url, { headers: { Accept: "application/json" } });
  } catch (error) {
    if (error instanceof BrowserTransportError) {
      return {
        games: demoCatalog(),
        source: "demo",
        warning: "The public provider catalog is blocked by browser CORS. Showing the included demo library.",
        regions: [],
      };
    }
    throw error;
  }
  if (!response.ok) {
    return {
      games: demoCatalog(),
      source: "demo",
      warning: `The public provider catalog returned HTTP ${response.status}. Showing the included demo library.`,
      regions: [],
    };
  }
  const payload: unknown = await response.json();
  const games = gameList(payload);
  return games.length > 0
    ? { games, source: "provider", regions: [] }
    : { games: demoCatalog(), source: "demo", warning: "The public catalog format was not recognized. Showing the included demo library.", regions: [] };
}

export async function fetchAccountLibrary(
  account: LinkedAccount,
  credentials: ProviderCredentials,
): Promise<{ games: CatalogGame[]; tokens: ProviderCredentials; regions: Region[] }> {
  const refreshed = await refreshProviderTokens(credentials, account.identity);
  const serverInfo = await getServerInfo(account, refreshed.tokens);
  const regions = await pingRegions(regionsFromServerInfo(serverInfo));
  const headers = new Headers({
    Accept: "application/json, text/plain, */*",
    Authorization: `GFNJWT ${getServiceToken(refreshed.tokens)}`,
    "nv-client-id": NVIDIA_CLIENT_ID,
    "nv-client-type": "NATIVE",
    "nv-client-streamer": "NVIDIA-CLASSIC",
    "nv-browser-type": "CHROME",
    "x-device-id": getDeviceId(),
    "Content-Type": "application/json",
  });
  let response: Response;
  try {
    response = await smartFetch(NVIDIA_GRAPHQL, {
      method: "POST",
      headers,
      body: JSON.stringify({
        query: LIBRARY_QUERY,
        variables: {
          vpcId: serverInfo.requestStatus && isRecord(serverInfo.requestStatus) ? serverInfo.requestStatus.serverId : "",
          locale: "en_US",
          sortString: "variants.gfn.library.lastPlayedDate:DESC,computedValues.libraryAddedDate:DESC,sortName:ASC",
          fetchCount: 80,
          cursor: "",
          filters: { variants: { gfn: { library: { status: { notEquals: "NOT_OWNED" } } } } },
        },
      }),
    });
  } catch (error) {
    if (error instanceof BrowserTransportError) {
      throw new CrossOriginRequestError("The authenticated game library is blocked by browser CORS.");
    }
    throw error;
  }
  if (!response.ok) throw new ProviderRequestError(`The account library returned HTTP ${response.status}.`, response.status);
  const payload: unknown = await response.json();
  const data = isRecord(payload) && isRecord(payload.data) && isRecord(payload.data.apps) ? payload.data.apps : null;
  const games = data ? gameList(data.items) : [];
  if (!games.length) {
    const errors = isRecord(payload) && Array.isArray(payload.errors) ? payload.errors.length : 0;
    throw new ProviderRequestError(errors ? "The account library returned a GraphQL error." : "The account library response was empty.");
  }
  return { games, tokens: refreshed, regions };
}

export async function checkRegionLatency(regions: Region[]): Promise<Region[]> {
  return pingRegions(regions);
}

export function gameIsLaunchable(game: CatalogGame): boolean {
  return Boolean(game.variants?.some((variant) => variant.id));
}

export function defaultStreamSettings(): StreamSettings {
  return {
    region: "",
    resolution: "1920x1080",
    fps: 60,
    maxBitrateMbps: 75,
    codec: "h264",
    microphoneEnabled: false,
  };
}
