import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverProviders } from "./providerApi";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("provider discovery", () => {
  it("uses the provider discovery field names and sorts by login priority", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      gfnServiceInfo: {
        gfnServiceEndpoints: [
          {
            idpId: "partner",
            loginProviderCode: "BPC",
            loginProviderDisplayName: "bro.game",
            loginProviderPriority: 20,
            streamingServiceUrl: "https://partner.nvidiagrid.net/",
          },
          {
            idpId: "nvidia",
            loginProviderCode: "NVIDIA",
            loginProviderDisplayName: "NVIDIA",
            loginProviderPriority: 1,
            streamingServiceUrl: "https://prod.nvidiagrid.net/",
          },
        ],
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } })));

    const result = await discoverProviders();

    expect(result.providers.map(({ idpId, displayName }) => [idpId, displayName])).toEqual([
      ["nvidia", "NVIDIA"],
      ["partner", "bro.game"],
    ]);
    expect(result.warning).toBeUndefined();
  });

  it("uses built-in providers when browser CORS blocks discovery", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    const result = await discoverProviders();

    expect(result.providers.map(({ code }) => code)).toEqual(["NVIDIA", "DIGEVO"]);
    expect(result.warning).toContain("CORS");
  });
});
