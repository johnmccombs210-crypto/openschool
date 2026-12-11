const PROFILE_PREFIX = "opennow-web-profile-v1:";
const SESSION_PREFIX = "opennow-web-session-v1:";
const PBKDF2_ITERATIONS = 310_000;

export interface LocalProfile {
  email: string;
  salt: string;
  verifier: string;
  createdAt: number;
}

export interface LocalSession {
  email: string;
  token: string;
  remember: boolean;
}

export interface EncryptedVault {
  version: 1;
  iv: string;
  ciphertext: string;
}

export type ProfileKey = CryptoKey;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

function emailKey(email: string): string {
  return encodeURIComponent(email.trim().toLowerCase());
}

function profileStorageKey(email: string): string {
  return `${PROFILE_PREFIX}${emailKey(email)}`;
}

function vaultStorageKey(email: string): string {
  return `${PROFILE_PREFIX}${emailKey(email)}:vault`;
}

function sessionStorageKey(email: string): string {
  return `${SESSION_PREFIX}${emailKey(email)}`;
}

function copyToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function validateCredentials(email: string, password: string): void {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    throw new Error("Enter a valid email address.");
  }
  if (password.length < 10) throw new Error("Password must contain at least 10 characters.");
}

async function deriveMaterial(password: string, salt: Uint8Array): Promise<{ key: ProfileKey; verifier: string }> {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: copyToArrayBuffer(salt), iterations: PBKDF2_ITERATIONS },
    material,
    256,
  );
  const bytes = new Uint8Array(bits);
  const key = await crypto.subtle.importKey("raw", bits, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  const verifier = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
  return { key, verifier };
}

function makeSession(email: string, remember: boolean): LocalSession {
  const session: LocalSession = {
    email,
    token: bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
    remember,
  };
  const storage = remember ? localStorage : sessionStorage;
  const otherStorage = remember ? sessionStorage : localStorage;
  otherStorage.removeItem(sessionStorageKey(email));
  storage.setItem(sessionStorageKey(email), JSON.stringify(session));
  return session;
}

export function currentSession(): LocalSession | null {
  for (const storage of [sessionStorage, localStorage]) {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (!key?.startsWith(SESSION_PREFIX)) continue;
      try {
        const value = JSON.parse(storage.getItem(key) ?? "null") as LocalSession | null;
        if (value && typeof value.email === "string" && typeof value.token === "string" && value.token.length >= 32) {
          return value;
        }
      } catch (error) {
        console.error("Could not read local OpenNOW session", error);
      }
    }
  }
  return null;
}

export function profileFor(email: string): LocalProfile | null {
  try {
    const raw = localStorage.getItem(profileStorageKey(email));
    if (!raw) return null;
    const profile = JSON.parse(raw) as LocalProfile;
    return typeof profile.email === "string" && typeof profile.salt === "string" && typeof profile.verifier === "string"
      ? profile
      : null;
  } catch (error) {
    console.error("Could not read local OpenNOW profile", error);
    return null;
  }
}

export async function createLocalProfile(emailInput: string, password: string, remember: boolean): Promise<{
  profile: LocalProfile;
  key: ProfileKey;
  session: LocalSession;
}> {
  const email = normalizeEmail(emailInput);
  validateCredentials(email, password);
  if (profileFor(email)) throw new Error("A local profile already exists for this email. Sign in instead.");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const derived = await deriveMaterial(password, salt);
  const profile: LocalProfile = {
    email,
    salt: bytesToBase64(salt),
    verifier: derived.verifier,
    createdAt: Date.now(),
  };
  try {
    localStorage.setItem(profileStorageKey(email), JSON.stringify(profile));
    await saveEncryptedVault(email, derived.key, []);
  } catch (error) {
    localStorage.removeItem(profileStorageKey(email));
    localStorage.removeItem(vaultStorageKey(email));
    throw error;
  }
  return { profile, key: derived.key, session: makeSession(email, remember) };
}

export async function unlockLocalProfile(emailInput: string, password: string, remember: boolean): Promise<{
  profile: LocalProfile;
  key: ProfileKey;
  session: LocalSession;
}> {
  const email = normalizeEmail(emailInput);
  validateCredentials(email, password);
  const profile = profileFor(email);
  if (!profile) throw new Error("No local profile exists for this email. Create a profile first.");
  const derived = await deriveMaterial(password, base64ToBytes(profile.salt));
  if (derived.verifier !== profile.verifier) throw new Error("The email or password is incorrect.");
  return { profile, key: derived.key, session: makeSession(email, remember) };
}

export async function restoreEncryptedVault<T>(email: string, key: ProfileKey): Promise<T> {
  const raw = localStorage.getItem(vaultStorageKey(email));
  if (!raw) return [] as T;
  const envelope = JSON.parse(raw) as EncryptedVault;
  if (envelope.version !== 1) throw new Error("The local account vault uses an unsupported format.");
  const clear = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: copyToArrayBuffer(base64ToBytes(envelope.iv)) },
    key,
    copyToArrayBuffer(base64ToBytes(envelope.ciphertext)),
  );
  return JSON.parse(new TextDecoder().decode(clear)) as T;
}

export async function saveEncryptedVault(email: string, key: ProfileKey, value: unknown): Promise<void> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const clear = new TextEncoder().encode(JSON.stringify(value));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: copyToArrayBuffer(iv) }, key, clear);
  const envelope: EncryptedVault = {
    version: 1,
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
  };
  localStorage.setItem(vaultStorageKey(email), JSON.stringify(envelope));
}

export function endLocalSession(email?: string): void {
  if (email) {
    localStorage.removeItem(sessionStorageKey(email));
    sessionStorage.removeItem(sessionStorageKey(email));
    return;
  }
  for (const storage of [sessionStorage, localStorage]) {
    const keys: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key?.startsWith(SESSION_PREFIX)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  }
}
