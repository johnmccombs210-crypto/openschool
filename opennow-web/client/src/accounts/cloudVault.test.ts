import { describe, expect, it } from "vitest";
import {
  decryptVaultEntries,
  deriveVaultKey,
  encryptVaultEntries,
  validVaultEntries,
  type VaultEntry,
} from "./cloudVault";

const entries: VaultEntry[] = [{
  account: {
    provider: {
      idpId: "nvidia",
      code: "NVIDIA",
      displayName: "NVIDIA",
      priority: 1,
      streamingServiceUrl: "https://prod.nvidiagrid.net/",
    },
    identity: { userId: "user-1", displayName: "Player" },
    linkedAt: 1,
  },
  credentials: {
    providerIdpId: "nvidia",
    tokens: { accessToken: "secret-access-token", accessExpiresAt: 2 },
  },
}];

describe("encrypted synced account vault", () => {
  it("round-trips provider credentials with a password-derived key", async () => {
    const salt = "c2FsdC1mb3ItdGVzdC0xMjM0NQ==";
    const key = await deriveVaultKey("long-enough-password", salt);
    const envelope = await encryptVaultEntries(entries, salt, key);

    await expect(decryptVaultEntries(envelope, key)).resolves.toEqual(entries);
    expect(envelope.ciphertext).not.toContain("secret-access-token");
  });

  it("rejects a wrong key and validates account payloads", async () => {
    const salt = "c2FsdC1mb3ItdGVzdC0xMjM0NQ==";
    const key = await deriveVaultKey("long-enough-password", salt);
    const wrongKey = await deriveVaultKey("another-long-password", salt);
    const envelope = await encryptVaultEntries(entries, salt, key);

    await expect(decryptVaultEntries(envelope, wrongKey)).rejects.toThrow();
    expect(validVaultEntries(entries)).toBe(true);
    expect(validVaultEntries([{ credentials: { tokens: {} } }])).toBe(false);
  });
});
