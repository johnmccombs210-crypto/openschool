import type { SupabaseClient } from "@supabase/supabase-js";
import type { LinkedAccount, ProviderCredentials } from "../providerApi";
import { loadVaultKey, storeVaultKey } from "./keyStore";

export interface VaultEntry {
  account: LinkedAccount;
  credentials: ProviderCredentials;
}

export interface EncryptedVault {
  version: 1;
  salt: string;
  iv: string;
  ciphertext: string;
  activeProviderIdpId?: string;
  updatedAt?: number;
}

export interface OpenVaultResult {
  key: CryptoKey | null;
  salt: string | null;
  entries: VaultEntry[];
  activeProviderIdpId: string;
  warning?: string;
}

const CACHE_PREFIX = "opennow-web-cloud-vault-cache-v1:";
const PBKDF2_ITERATIONS = 310_000;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

function copyToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function validVaultEntries(value: unknown): value is VaultEntry[] {
  return Array.isArray(value) && value.every((entry) => {
    if (!isRecord(entry) || !isRecord(entry.account) || !isRecord(entry.account.provider)
      || !isRecord(entry.account.identity) || !isRecord(entry.credentials) || !isRecord(entry.credentials.tokens)) return false;
    const provider = entry.account.provider;
    const identity = entry.account.identity;
    const tokens = entry.credentials.tokens;
    return typeof provider.idpId === "string" && typeof provider.code === "string"
      && typeof provider.displayName === "string" && typeof provider.priority === "number"
      && typeof provider.streamingServiceUrl === "string"
      && typeof identity.userId === "string" && typeof identity.displayName === "string"
      && typeof entry.account.linkedAt === "number"
      && entry.credentials.providerIdpId === provider.idpId
      && typeof tokens.accessToken === "string" && typeof tokens.accessExpiresAt === "number";
  });
}

export function createVaultSalt(): string {
  return toBase64(crypto.getRandomValues(new Uint8Array(16)));
}

export async function deriveVaultKey(password: string, salt: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: copyToArrayBuffer(fromBase64(salt)), iterations: PBKDF2_ITERATIONS },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptVaultEntries(entries: VaultEntry[], salt: string, key: CryptoKey): Promise<EncryptedVault> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: copyToArrayBuffer(iv) },
    key,
    new TextEncoder().encode(JSON.stringify(entries)),
  );
  return {
    version: 1,
    salt,
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(ciphertext)),
    updatedAt: Date.now(),
  };
}

export async function decryptVaultEntries(envelope: EncryptedVault, key: CryptoKey): Promise<VaultEntry[]> {
  if (envelope.version !== 1) throw new Error("The synced account vault has an unsupported version.");
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: copyToArrayBuffer(fromBase64(envelope.iv)) },
    key,
    copyToArrayBuffer(fromBase64(envelope.ciphertext)),
  );
  const parsed: unknown = JSON.parse(new TextDecoder().decode(plaintext));
  if (!validVaultEntries(parsed)) throw new Error("The synced account vault has an invalid format.");
  return parsed;
}

export async function readCloudVault(
  client: SupabaseClient,
  userId: string,
): Promise<EncryptedVault | null> {
  const { data, error } = await client
    .from("linked_accounts")
    .select("kdf_salt, vault_iv, vault_ciphertext, active_provider_idp_id, updated_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`Could not load synced accounts: ${error.message}`);
  if (!data) return null;
  if (typeof data.kdf_salt !== "string" || typeof data.vault_iv !== "string"
    || typeof data.vault_ciphertext !== "string") {
    throw new Error("The synced account vault row has an invalid format.");
  }
  return {
    version: 1,
    salt: data.kdf_salt,
    iv: data.vault_iv,
    ciphertext: data.vault_ciphertext,
    activeProviderIdpId: typeof data.active_provider_idp_id === "string" ? data.active_provider_idp_id : "",
    updatedAt: typeof data.updated_at === "string" ? Date.parse(data.updated_at) : 0,
  };
}

export async function writeCloudVault(
  client: SupabaseClient,
  userId: string,
  envelope: EncryptedVault,
): Promise<void> {
  const { error } = await client.from("linked_accounts").upsert({
    user_id: userId,
    kdf_salt: envelope.salt,
    vault_iv: envelope.iv,
    vault_ciphertext: envelope.ciphertext,
    active_provider_idp_id: envelope.activeProviderIdpId ?? "",
    updated_at: new Date(envelope.updatedAt ?? Date.now()).toISOString(),
  }, { onConflict: "user_id" });
  if (error) throw new Error(`Could not sync connected accounts: ${error.message}`);
}

function cacheKey(userId: string): string {
  return `${CACHE_PREFIX}${encodeURIComponent(userId)}`;
}

export function readCachedVault(userId: string): EncryptedVault | null {
  const raw = localStorage.getItem(cacheKey(userId));
  if (!raw) return null;
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || value.version !== 1 || typeof value.salt !== "string"
    || typeof value.iv !== "string" || typeof value.ciphertext !== "string"
    || (value.activeProviderIdpId !== undefined && typeof value.activeProviderIdpId !== "string")
    || (value.updatedAt !== undefined && typeof value.updatedAt !== "number")) {
    throw new Error("The offline account cache has an invalid format.");
  }
  return {
    version: 1,
    salt: value.salt,
    iv: value.iv,
    ciphertext: value.ciphertext,
    activeProviderIdpId: typeof value.activeProviderIdpId === "string" ? value.activeProviderIdpId : "",
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
  };
}

export function writeCachedVault(userId: string, envelope: EncryptedVault): void {
  localStorage.setItem(cacheKey(userId), JSON.stringify(envelope));
}

export async function openCloudVault(
  client: SupabaseClient,
  userId: string,
  password?: string,
): Promise<OpenVaultResult> {
  let remote: EncryptedVault | null = null;
  let remoteWarning: string | undefined;
  try {
    remote = await readCloudVault(client, userId);
  } catch (error) {
    remoteWarning = error instanceof Error ? error.message : "The cloud vault is temporarily unavailable.";
  }

  let cached: EncryptedVault | null = null;
  try {
    cached = readCachedVault(userId);
  } catch (error) {
    if (!remote) throw error;
  }
  const cachedIsNewer = cached !== null && (!remote || (cached.updatedAt ?? 0) > (remote.updatedAt ?? 0));
  const envelope = cachedIsNewer ? cached : remote ?? cached;
  if (cachedIsNewer && cached && !remoteWarning) {
    try {
      await writeCloudVault(client, userId, cached);
      remote = cached;
    } catch (error) {
      remoteWarning = error instanceof Error ? error.message : "The offline account changes could not be synced.";
    }
  }

  if (!envelope) {
    if (remoteWarning || password === undefined) {
      return { key: null, salt: null, entries: [], activeProviderIdpId: "", warning: remoteWarning };
    }
    const salt = createVaultSalt();
    const key = await deriveVaultKey(password, salt);
    const emptyEnvelope: EncryptedVault = { ...(await encryptVaultEntries([], salt, key)), activeProviderIdpId: "" };
    writeCachedVault(userId, emptyEnvelope);
    let warning: string | undefined;
    try {
      await writeCloudVault(client, userId, emptyEnvelope);
    } catch (error) {
      warning = error instanceof Error ? error.message : "The empty account vault could not be synced.";
    }
    try {
      await storeVaultKey(userId, key);
    } catch {
      warning = `${warning ? `${warning} ` : ""}This browser could not persist the local vault key; unlock again after a reload.`;
    }
    return { key, salt, entries: [], activeProviderIdpId: "", warning };
  }

  const salt = envelope.salt;
  let key: CryptoKey | null = null;
  let warning = remoteWarning;
  try {
    key = password !== undefined ? await deriveVaultKey(password, salt) : await loadVaultKey(userId);
  } catch (error) {
    warning = error instanceof Error ? error.message : "The local vault key is unavailable.";
  }

  if (!key) return { key: null, salt, entries: [], activeProviderIdpId: envelope.activeProviderIdpId ?? "", warning };
  const entries = await decryptVaultEntries(envelope, key);
  if (remote && !cachedIsNewer) writeCachedVault(userId, remote);
  if (password !== undefined) {
    try {
      await storeVaultKey(userId, key);
    } catch {
      warning = `${warning ? `${warning} ` : ""}This browser could not persist the local vault key; unlock again after a reload.`;
    }
  }
  return { key, salt, entries, activeProviderIdpId: envelope.activeProviderIdpId ?? "", warning };
}

export async function persistCloudVault(
  client: SupabaseClient,
  userId: string,
  salt: string,
  key: CryptoKey,
  entries: VaultEntry[],
): Promise<void> {
  const envelope = await encryptVaultEntries(entries, salt, key);
  writeCachedVault(userId, envelope);
  await writeCloudVault(client, userId, envelope);
}
