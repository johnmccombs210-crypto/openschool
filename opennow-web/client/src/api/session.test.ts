import { afterEach, describe, expect, it, vi } from "vitest";
import type { StreamSettings } from "../../../shared/contracts";
import { conflictSessionsFrom, makeSessionRequest, normalizeSession } from "./session";

afterEach(() => {
  vi.unstubAllGlobals();
});

const settings: StreamSettings = {
  region: "",
  resolution: "1920x1080",
  fps: 60,
  maxBitrateMbps: 50,
  codec: "h264",
  microphoneEnabled: false,
};

function installBrowserGlobals(): void {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  vi.stubGlobal("navigator", { userAgent: "Linux" });
  vi.stubGlobal("crypto", { randomUUID: () => "00000000-0000-4000-8000-000000000001" });
}

describe("CloudMatch WebRTC session compatibility", () => {
  it("retains reported sessions with control details even when app metadata is absent", () => {
    const parsed = conflictSessionsFrom({
      otherUserSessions: [{
        sessionId: "seat-active",
        status: 1,
        sessionControlInfo: {
          ip: "np-ams-05.cloudmatchbeta.nvidiagrid.net",
          resourcePath: "/v2/session/seat-active",
        },
        seatSetupInfo: { queuePosition: 2 },
      }],
    }, "https://prod.cloudmatchbeta.nvidiagrid.net/");

    expect(parsed.reportedSessions).toBe(1);
    expect(parsed.conflicts).toEqual([{
      sessionId: "seat-active",
      appId: null,
      status: 1,
      controlBaseUrl: "https://np-ams-05.cloudmatchbeta.nvidiagrid.net/",
      resourcePath: "/v2/session/seat-active",
    }]);
  });

  it("does not use a non-HTTPS or private control host for conflict cleanup", () => {
    const parsed = conflictSessionsFrom({
      otherUserSessions: [{
        sessionId: "seat-untrusted",
        sessionRequestData: { appId: 123 },
        sessionControlInfo: {
          ip: "192.168.1.10",
          resourcePath: "/v2/session/seat-untrusted",
        },
      }],
    }, "https://prod.cloudmatchbeta.nvidiagrid.net/");

    expect(parsed.conflicts[0]?.controlBaseUrl).toBe("https://prod.cloudmatchbeta.nvidiagrid.net/");
  });

  it("parses usage 14 app protocol 4 signaling paths and preserves their port", () => {
    const result = normalizeSession({
      session: {
        sessionId: "seat-1",
        status: 2,
        connectionInfo: [{
          usage: 14,
          appLevelProtocol: 4,
          ip: "stream.example",
          port: 8443,
          resourcePath: "/nvst/",
        }],
        sessionRequestData: {
          secureRTSPSupported: false,
          metaData: [{ key: "GSStreamerType", value: "WebRTC" }],
        },
      },
    }, "https://prod.cloudmatchbeta.nvidiagrid.net/", "webrtc");

    expect(result.transportMode).toBe("webrtc");
    expect(result.signalingUrl).toBe("wss://stream.example:8443/nvst/");
  });

  it("accepts signaling fields alongside the nested session object", () => {
    const result = normalizeSession({
      session: { sessionId: "seat-2", status: 2 },
      signalingUrl: "wss://signal.example:9443/connect",
    }, "https://prod.cloudmatchbeta.nvidiagrid.net/", "webrtc");

    expect(result.signalingUrl).toBe("wss://signal.example:9443/connect");
  });

  it("normalizes legacy RTSPS descriptors to the WebRTC signaling path", () => {
    const result = normalizeSession({
      sessionId: "seat-3",
      status: 2,
      connectionInfo: [{
        usage: 14,
        appLevelProtocol: 1,
        ip: "stream.example",
        port: 48010,
        resourcePath: "rtsps://stream.example:48010/old?token=ignored",
      }],
    }, "https://prod.cloudmatchbeta.nvidiagrid.net/", "webrtc");

    expect(result.signalingUrl).toBe("wss://stream.example/nvst/");
  });

  it("does not mistake an explicitly native seat for the requested WebRTC mode", () => {
    const result = normalizeSession({
      sessionId: "seat-native",
      status: 2,
      sessionRequestData: { secureRTSPSupported: true, streamerVersion: "14" },
      connectionInfo: [{
        usage: 16,
        ip: "stream.example",
        port: 48010,
        resourcePath: "rtsps://stream.example:48010/",
      }],
    }, "https://prod.cloudmatchbeta.nvidiagrid.net/", "webrtc");

    expect(result.transportMode).toBe("nvst");
  });

  it("sends the native WebRTC allocation markers with numeric app and streamer IDs", () => {
    installBrowserGlobals();
    const body = makeSessionRequest("12345", "Example Game", {
      ...settings,
      resolution: "3840x2160",
      fps: 120,
    }, true);
    const request = body.sessionRequestData as Record<string, unknown>;
    const monitor = (request.clientRequestMonitorSettings as Array<Record<string, unknown>>)[0];
    const features = request.requestedStreamingFeatures as Record<string, unknown>;

    expect(request.appId).toBe(12345);
    expect(request.streamerVersion).toBe(1);
    expect(request.sdkVersion).toBe("1.0");
    expect(request.secureRTSPSupported).toBe(false);
    expect(request.enhancedStreamMode).toBe(1);
    expect(request.remoteControllersBitmap).toBe(1);
    expect((request.metaData as Array<{ key: string; value: string }>))
      .toContainEqual({ key: "GSStreamerType", value: "WebRTC" });
    expect(monitor).toMatchObject({ widthInPixels: 1920, heightInPixels: 1080, framesPerSecond: 60 });
    expect(features.reflex).toBe(false);
    expect(request).not.toHaveProperty("requestedAudioFormat");
    expect(request).not.toHaveProperty("transport");
    expect(request).not.toHaveProperty("useOps");
  });
});
