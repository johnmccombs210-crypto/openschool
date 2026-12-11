import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserTransportError, smartFetch } from "./transport";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("smartFetch", () => {
  it("classifies browser fetch failures as likely CORS/network restrictions", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    await expect(smartFetch("https://provider.example/api")).rejects.toBeInstanceOf(BrowserTransportError);
  });

  it("returns upstream HTTP responses without converting them into transport errors", async () => {
    const response = new Response("denied", { status: 403 });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    await expect(smartFetch("https://provider.example/api")).resolves.toBe(response);
  });
});
