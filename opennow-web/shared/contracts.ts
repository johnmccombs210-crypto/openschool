export interface Provider {
  idpId: string;
  code: string;
  displayName: string;
  priority: number;
}

export interface GameVariant {
  id: string;
  store?: string;
  libraryStatus?: string;
  inLibrary?: boolean;
  librarySelected?: boolean;
}

export interface CatalogGame {
  id: string;
  title: string;
  developerName?: string;
  publisherName?: string;
  genres?: string[];
  images?: Record<string, string | string[] | null>;
  variants?: GameVariant[];
  favorite?: boolean;
  library?: { favorited?: boolean };
}

export interface Region {
  name: string;
  url: string;
  pingMs?: number | null;
  error?: string;
}

export interface RuntimeCapabilities {
  protocolVersion: 8;
  supportsVideoDecode: true;
  supportsVideoPresent: true;
  nativeHdrSupported: false;
  videoBackends: Array<{
    backend: "web";
    platform: "browser";
    available: true;
    codecs: Array<{
      codec: "h264" | "h265";
      available: boolean;
      colorQualities: string[];
    }>;
  }>;
}

export interface StreamSettings {
  region: string;
  resolution: "1280x720" | "1920x1080" | "2560x1440" | "3840x2160";
  fps: 30 | 60 | 120;
  maxBitrateMbps: number;
  codec: "h264" | "h265" | "av1";
  microphoneEnabled: boolean;
}

export interface SessionInfo {
  sessionId: string;
  status: number;
  phase: string;
  queuePosition?: number | null;
  transportMode?: string;
  signalingUrl?: string | null;
  iceServers?: RTCIceServer[];
  negotiatedStreamProfile?: {
    codec?: string;
    width?: number;
    height?: number;
    fps?: number;
    bitrateMbps?: number;
  };
}
