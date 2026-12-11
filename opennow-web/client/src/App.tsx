import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { QRCodeSVG } from "qrcode.react";
import type { User } from "@supabase/supabase-js";
import type { CatalogGame, Region, StreamSettings } from "../../shared/contracts";
import { EmailVerification } from "./auth/EmailVerification";
import {
  currentSupabaseSession,
  onSupabaseAuthChange,
  resendEmailOtp,
  setRememberSession,
  signInWithEmail,
  signOutSupabase,
  signUpWithEmail,
  supabaseClient,
  supabaseConfigured,
  verifyEmailOtp,
} from "./auth/authService";
import { generateDemoOtp, isValidOtp } from "./auth/demoOtp";
import {
  encryptVaultEntries,
  openCloudVault,
  readCachedVault,
  validVaultEntries,
  writeCachedVault,
  writeCloudVault,
  type VaultEntry,
} from "./accounts/cloudVault";
import {
  createLocalProfile,
  currentSession,
  endLocalSession,
  profileFor,
  restoreEncryptedVault,
  saveEncryptedVault,
  unlockLocalProfile,
  type LocalProfile,
  type LocalSession,
  type ProfileKey,
} from "./localProfile";
import {
  discoverProviders,
  pollDeviceLogin,
  refreshProviderTokens,
  startDeviceLogin,
  ProviderRequestError,
  type DeviceChallenge,
  type LinkedAccount,
  type ProviderCredentials,
  type ProviderEndpoint,
} from "./providerApi";
import {
  checkRegionLatency,
  defaultStreamSettings,
  demoCatalog,
  fetchAccountLibrary,
  fetchPublicCatalog,
  gameIsLaunchable,
} from "./catalogApi";
import {
  closeConflictingSessions,
  pollCloudMatchSession,
  SessionConflictError,
  startCloudMatchSession,
  stopCloudMatchSession,
  type StreamSession,
} from "./sessionApi";
import { StreamClient, type StreamStats } from "./streaming/StreamClient";

type Preferences = {
  stream: StreamSettings;
  activeProviderIdpId: string;
  publicCatalogUrl: string;
};
type LinkChallenge = { provider: ProviderEndpoint; challenge: DeviceChallenge };
type AuthMode = "signin" | "create";
type GameRoute = "library" | "discover";
type StreamState = "idle" | "signaling" | "connecting" | "streaming" | "failed" | "closed";
type VerificationMode = "demo" | "supabase";
type PendingVerification = { email: string; mode: VerificationMode; resendAt: number };
type PendingSessionConflict = {
  error: SessionConflictError;
  providerIdpId: string;
  appId: string;
  title: string;
  settings: StreamSettings;
};

const FAVORITES_PREFIX = "opennow-web-favorites-v1:";
const PREFERENCES_PREFIX = "opennow-web-preferences-v1:";
const ACTIVE_SESSION_KEY = "opennow-web-active-session-v1";
const EMPTY_PREFERENCES: Preferences = {
  stream: defaultStreamSettings(),
  activeProviderIdpId: "",
  publicCatalogUrl: "",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function diagnosticValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.slice(0, 8).map(diagnosticValue);
    if (value.length > 8) items.push(`… ${value.length - 8} more entries omitted`);
    return items;
  }
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, diagnosticValue(item)]));
  }
  return value;
}

function formatResponseBody(body?: string): string {
  if (!body) return "<empty>";
  try {
    const formatted = JSON.stringify(diagnosticValue(JSON.parse(body)), null, 2);
    const maximum = 24 * 1024;
    return formatted.length > maximum
      ? `${formatted.slice(0, maximum)}\n… response truncated for display (${formatted.length} characters)`
      : formatted;
  } catch {
    return body.slice(0, 24 * 1024);
  }
}

function storageSuffix(email: string): string {
  return encodeURIComponent(email.toLowerCase());
}

function readPreferences(email?: string): Preferences {
  if (!email) return EMPTY_PREFERENCES;
  try {
    const raw = localStorage.getItem(`${PREFERENCES_PREFIX}${storageSuffix(email)}`);
    if (!raw) return EMPTY_PREFERENCES;
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return EMPTY_PREFERENCES;
    const storedStream = isRecord(value.stream) ? value.stream : {};
    const defaultStream = defaultStreamSettings();
    const resolution = ["1280x720", "1920x1080", "2560x1440", "3840x2160"].includes(String(storedStream.resolution))
      ? storedStream.resolution as StreamSettings["resolution"]
      : defaultStream.resolution;
    const fps = [30, 60, 120].includes(Number(storedStream.fps))
      ? Number(storedStream.fps) as StreamSettings["fps"]
      : defaultStream.fps;
    const codec = ["h264", "h265", "av1"].includes(String(storedStream.codec))
      ? storedStream.codec as StreamSettings["codec"]
      : defaultStream.codec;
    const bitrate = Number(storedStream.maxBitrateMbps);
    const stream: StreamSettings = {
      region: typeof storedStream.region === "string" ? storedStream.region : "",
      resolution,
      fps,
      maxBitrateMbps: Number.isFinite(bitrate) ? Math.min(200, Math.max(5, bitrate)) : defaultStream.maxBitrateMbps,
      codec,
      microphoneEnabled: storedStream.microphoneEnabled === true,
    };
    return {
      stream,
      activeProviderIdpId: typeof value.activeProviderIdpId === "string" ? value.activeProviderIdpId : "",
      publicCatalogUrl: typeof value.publicCatalogUrl === "string" ? value.publicCatalogUrl : "",
    };
  } catch (error) {
    console.error("Could not read local OpenNOW preferences", error);
    return EMPTY_PREFERENCES;
  }
}

function readFavorites(email?: string): Set<string> {
  if (!email) return new Set();
  try {
    const value: unknown = JSON.parse(localStorage.getItem(`${FAVORITES_PREFIX}${storageSuffix(email)}`) ?? "[]");
    return Array.isArray(value) ? new Set(value.filter((item): item is string => typeof item === "string")) : new Set();
  } catch (error) {
    console.error("Could not read local OpenNOW favorites", error);
    return new Set();
  }
}

function imageUrl(game: CatalogGame): string {
  const images = game.images ?? {};
  for (const key of ["KEY_ART", "KEY_IMAGE", "HERO_IMAGE", "GAME_BOX_ART", "TV_BANNER"]) {
    const value = images[key];
    if (typeof value === "string" && value.trim()) return value;
    if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  }
  return "";
}

function formatQueue(session: StreamSession): string {
  if (typeof session.queuePosition === "number" && session.queuePosition > 0) {
    return `POSITION ${session.queuePosition}`;
  }
  if (session.phase === "launching") return "LAUNCHING YOUR CLOUD SEAT";
  if (session.phase === "preparing" || session.phase === "requesting") return "ALLOCATING YOUR SEAT";
  if (session.phase === "ready" || session.phase === "streaming") return "YOUR SEAT IS READY";
  return session.phase.replaceAll("_", " ").toUpperCase();
}

function restoreActiveSession(): { session: StreamSession; providerIdpId: string } | null {
  try {
    const raw = sessionStorage.getItem(ACTIVE_SESSION_KEY);
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || typeof value.sessionId !== "string"
      || typeof value.providerIdpId !== "string" || typeof value.controlUrl !== "string") return null;
    const sessionId = value.sessionId.trim();
    if (!sessionId || sessionId.length > 256) return null;
    const controlUrl = new URL(value.controlUrl);
    const expectedPath = `/v2/session/${encodeURIComponent(sessionId)}`;
    if (controlUrl.protocol !== "https:" || !controlUrl.hostname.endsWith(".nvidiagrid.net")
      || controlUrl.username || controlUrl.password || controlUrl.port
      || controlUrl.search || controlUrl.hash || controlUrl.pathname !== expectedPath) {
      sessionStorage.removeItem(ACTIVE_SESSION_KEY);
      return null;
    }
    return {
      session: {
        sessionId,
        status: 1,
        phase: "resuming",
        queuePosition: null,
        seatSetupStep: null,
        transportMode: "webrtc",
        signalingUrl: null,
        streamingBaseUrl: `${controlUrl.origin}/`,
        iceServers: [],
      },
      providerIdpId: value.providerIdpId,
    };
  } catch (error) {
    console.error("Could not restore the pending CloudMatch session", error);
    try {
      sessionStorage.removeItem(ACTIVE_SESSION_KEY);
    } catch (storageError) {
      console.error("Could not clear the invalid saved CloudMatch session", storageError);
    }
    return null;
  }
}

function persistActiveSession(session: StreamSession | null, providerIdpId: string | null): void {
  try {
    if (!session || !providerIdpId) {
      sessionStorage.removeItem(ACTIVE_SESSION_KEY);
      return;
    }
    const base = new URL(session.streamingBaseUrl);
    const controlUrl = new URL(`v2/session/${encodeURIComponent(session.sessionId)}`, base).toString();
    sessionStorage.setItem(ACTIVE_SESSION_KEY, JSON.stringify({
      sessionId: session.sessionId,
      controlUrl,
      providerIdpId,
    }));
  } catch (error) {
    console.error("Could not persist the pending CloudMatch session", error);
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return "The request could not be completed.";
}

function displayName(profile: LocalProfile | null, session: LocalSession | null): string {
  return profile?.email || session?.email || "Player";
}

function localSessionForCloudUser(user: User, remember: boolean): LocalSession {
  return { email: user.email ?? "", token: `supabase:${user.id}`, remember };
}

function localProfileForCloudUser(user: User): LocalProfile {
  return {
    email: user.email ?? "",
    salt: "",
    verifier: "",
    createdAt: Date.parse(user.created_at) || Date.now(),
  };
}

function App() {
  const [restoredActiveSession] = useState(restoreActiveSession);
  const [localSession, setLocalSession] = useState<LocalSession | null>(() => supabaseConfigured ? null : currentSession());
  const [profile, setProfile] = useState<LocalProfile | null>(() => {
    const restored = supabaseConfigured ? null : currentSession();
    return restored ? profileFor(restored.email) : null;
  });
  const [cloudUser, setCloudUser] = useState<User | null>(null);
  const [authInitializing, setAuthInitializing] = useState(supabaseConfigured);
  const [profileKey, setProfileKey] = useState<ProfileKey | null>(null);
  const [vaultSalt, setVaultSalt] = useState<string | null>(null);
  const [authMode, setAuthMode] = useState<AuthMode>("signin");
  const [email, setEmail] = useState(() => supabaseConfigured ? "" : currentSession()?.email ?? "");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);
  const [authBusy, setAuthBusy] = useState(false);
  const [pendingVerification, setPendingVerification] = useState<PendingVerification | null>(null);
  const [pendingPassword, setPendingPassword] = useState("");
  const [otpCode, setOtpCode] = useState("");
  const [demoCode, setDemoCode] = useState<string | null>(null);
  const [resendSeconds, setResendSeconds] = useState(0);
  const [vaultEntries, setVaultEntries] = useState<VaultEntry[]>([]);
  const [preferences, setPreferences] = useState(() => readPreferences(supabaseConfigured ? undefined : currentSession()?.email));
  const [favorites, setFavorites] = useState(() => readFavorites(supabaseConfigured ? undefined : currentSession()?.email));
  const [providers, setProviders] = useState<ProviderEndpoint[]>([]);
  const [providerDiscoveryWarning, setProviderDiscoveryWarning] = useState("");
  const [linkChallenge, setLinkChallenge] = useState<LinkChallenge | null>(null);
  const [linkBusy, setLinkBusy] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<"accounts" | "stream">("accounts");
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [unlockPassword, setUnlockPassword] = useState("");
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [pendingProvider, setPendingProvider] = useState<ProviderEndpoint | null>(null);
  const [catalogGames, setCatalogGames] = useState<CatalogGame[]>(() => demoCatalog());
  const [catalogMode, setCatalogMode] = useState<"demo" | "public">("demo");
  const [accountLibrary, setAccountLibrary] = useState<{ email: string; providerId: string; games: CatalogGame[] } | null>(null);
  const [regions, setRegions] = useState<Region[]>([]);
  const [route, setRoute] = useState<GameRoute>("library");
  const [search, setSearch] = useState("");
  const [genre, setGenre] = useState("");
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [notice, setNotice] = useState("");
  const [selectedGame, setSelectedGame] = useState<CatalogGame | null>(null);
  const [session, setSession] = useState<StreamSession | null>(restoredActiveSession?.session ?? null);
  const [sessionProviderIdpId, setSessionProviderIdpId] = useState<string | null>(restoredActiveSession?.providerIdpId ?? null);
  const [sessionConflict, setSessionConflict] = useState<PendingSessionConflict | null>(null);
  const [sessionBusy, setSessionBusy] = useState(false);
  const [streamState, setStreamState] = useState<StreamState>("idle");
  const [streamError, setStreamError] = useState("");
  const [streamDebugOpen, setStreamDebugOpen] = useState(false);
  const [streamDebug, setStreamDebug] = useState<string[]>([]);
  const [launchDebugOpen, setLaunchDebugOpen] = useState(false);
  const [streamStats, setStreamStats] = useState<StreamStats | null>(null);
  const [hudOpen, setHudOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [exitConfirm, setExitConfirm] = useState(false);
  const [streamRetry, setStreamRetry] = useState(0);
  const vaultEntriesRef = useRef(vaultEntries);
  vaultEntriesRef.current = vaultEntries;
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamClientRef = useRef<StreamClient | null>(null);
  const escTimer = useRef<number | null>(null);
  const activeEntry = useMemo(
    () => vaultEntries.find((entry) => entry.account.provider.idpId === preferences.activeProviderIdpId) ?? vaultEntries[0] ?? null,
    [preferences.activeProviderIdpId, vaultEntries],
  );
  const activeAccountGames = accountLibrary && accountLibrary.email === localSession?.email
    && accountLibrary.providerId === activeEntry?.account.provider.idpId
    ? accountLibrary.games
    : null;
  const visibleGames = route === "library" && activeAccountGames ? activeAccountGames : catalogGames;
  const visibleCatalogMode = route === "library" && activeAccountGames ? "account" : catalogMode;
  const sessionReady = session !== null && ["ready", "streaming"].includes(session.phase);
  const unlocked = profileKey !== null;

  const activateCloudUser = useCallback(async (user: User, value: string | undefined, keep: boolean) => {
    if (!supabaseClient) throw new Error("Supabase is not configured for this static build.");
    setCloudUser(user);
    setProfile(localProfileForCloudUser(user));
    setLocalSession(localSessionForCloudUser(user, keep));
    setPreferences(readPreferences(user.email));
    setFavorites(readFavorites(user.email));
    try {
      const restored = await openCloudVault(supabaseClient, user.id, value);
      setProfileKey(restored.key);
      setVaultSalt(restored.salt);
      vaultEntriesRef.current = restored.entries;
      setVaultEntries(restored.entries);
      const restoredPreferences = {
        ...readPreferences(user.email),
        activeProviderIdpId: restored.activeProviderIdpId || readPreferences(user.email).activeProviderIdpId,
      };
      setPreferences(restoredPreferences);
      if (user.email) {
        try {
          localStorage.setItem(`${PREFERENCES_PREFIX}${storageSuffix(user.email)}`, JSON.stringify(restoredPreferences));
        } catch (error) {
          console.error("Could not cache synced OpenNOW preferences", error);
        }
      }
      setUnlockOpen(restored.salt !== null && restored.key === null);
      setNotice(restored.warning ?? (restored.key === null && restored.salt !== null
        ? "Unlock the synced account vault with your password to use connected accounts."
        : ""));
    } catch (error) {
      setProfileKey(null);
      setVaultSalt(null);
      vaultEntriesRef.current = [];
      setVaultEntries([]);
      setNotice(`Signed in, but connected accounts could not be unlocked: ${errorText(error)}`);
    }
  }, []);

  const persistVault = useCallback(async (
    entries: VaultEntry[],
    key = profileKey,
    owner = localSession?.email,
    activeProviderIdpId = preferences.activeProviderIdpId,
  ) => {
    if (!key || !owner) throw new Error("Unlock this profile before changing connected accounts.");
    if (cloudUser) {
      if (!vaultSalt || !supabaseClient) throw new Error("The synced account vault is not ready to save.");
      const envelope = {
        ...(await encryptVaultEntries(entries, vaultSalt, key)),
        activeProviderIdpId,
        updatedAt: Math.max(Date.now(), (readCachedVault(cloudUser.id)?.updatedAt ?? 0) + 1),
      };
      writeCachedVault(cloudUser.id, envelope);
      vaultEntriesRef.current = entries;
      setVaultEntries(entries);
      await writeCloudVault(supabaseClient, cloudUser.id, envelope);
      return;
    }
    await saveEncryptedVault(owner, key, entries);
    vaultEntriesRef.current = entries;
    setVaultEntries(entries);
  }, [cloudUser, localSession?.email, preferences.activeProviderIdpId, profileKey, vaultSalt]);

  const unlockWithPassword = async (targetEmail: string, value: string, keep: boolean) => {
    if (cloudUser && supabaseClient) {
      const restored = await openCloudVault(supabaseClient, cloudUser.id, value);
      if (!restored.key) throw new Error(restored.warning ?? "The synced account vault is not available on this device.");
      setProfile(localProfileForCloudUser(cloudUser));
      setProfileKey(restored.key);
      setVaultSalt(restored.salt);
      setLocalSession(localSessionForCloudUser(cloudUser, keep));
      vaultEntriesRef.current = restored.entries;
      setVaultEntries(restored.entries);
      setPreferences(readPreferences(targetEmail));
      setFavorites(readFavorites(targetEmail));
      setPassword("");
      setNotice(restored.warning ?? "Synced connected accounts are unlocked on this device.");
      return;
    }
    const result = await unlockLocalProfile(targetEmail, value, keep);
    const restored: unknown = await restoreEncryptedVault<unknown>(targetEmail, result.key);
    if (!validVaultEntries(restored)) throw new Error("The encrypted connected-account vault is invalid.");
    setProfile(result.profile);
    setProfileKey(result.key);
    setLocalSession(result.session);
    setVaultEntries(restored);
    setPreferences(readPreferences(targetEmail));
    setFavorites(readFavorites(targetEmail));
    setPassword("");
    setNotice("Local profile unlocked. Provider credentials remain encrypted at rest.");
    return result;
  };

  const authenticate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setAuthBusy(true);
    setNotice("");
    try {
      const normalizedEmail = email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) throw new Error("Enter a valid email address.");
      if (!password) throw new Error("Enter your password.");
      if (authMode === "create" && password.length < 10) throw new Error("Use a password with at least 10 characters.");
      setEmail(normalizedEmail);
      setRememberSession(remember);
      if (authMode === "create") {
        if (supabaseConfigured) {
          await signUpWithEmail(normalizedEmail, password);
          setPendingVerification({ email: normalizedEmail, mode: "supabase", resendAt: Date.now() + 60_000 });
          setPendingPassword(password);
          setOtpCode("");
          setDemoCode(null);
          setPassword("");
        } else {
          const code = generateDemoOtp();
          setPendingVerification({ email: normalizedEmail, mode: "demo", resendAt: Date.now() + 60_000 });
          setPendingPassword(password);
          setOtpCode("");
          setDemoCode(code);
          setPassword("");
          setNotice("Demo mode is active because Supabase is not configured. Use the preview code to verify your email.");
        }
      } else {
        if (supabaseConfigured) {
          const result = await signInWithEmail(normalizedEmail, password);
          await activateCloudUser(result.user, password, remember);
          setPassword("");
        } else {
          await unlockWithPassword(normalizedEmail, password, remember);
        }
      }
    } catch (error) {
      setNotice(errorText(error));
    } finally {
      setAuthBusy(false);
    }
  };

  const forceCloseAndRestart = async () => {
    if (!sessionConflict) return;
    const conflict = sessionConflict;
    const entry = vaultEntriesRef.current.find(
      (item) => item.account.provider.idpId === conflict.providerIdpId,
    );
    if (!entry || !profileKey || conflict.error.conflicts.length === 0
      || conflict.error.conflicts.length !== conflict.error.reportedSessions) {
      setNotice("The provider returned session details that cannot all be safely addressed. Reconnect the provider or end the session from its official client.");
      return;
    }

    setSessionBusy(true);
    setNotice("Closing the provider's existing session(s) before retrying…");
    setStreamError("");
    try {
      const renewed = await closeConflictingSessions(
        entry.account,
        conflict.error.credentials,
        conflict.error.conflicts,
      );
      await applyRefreshedCredentials(conflict.providerIdpId, renewed);
      await new Promise<void>((resolve) => window.setTimeout(resolve, 1200));
      const allocation = await startCloudMatchSession(
        entry.account,
        renewed,
        conflict.appId,
        conflict.title,
        conflict.settings,
        true,
      );
      await applyRefreshedCredentials(conflict.providerIdpId, allocation.credentials);
      setSessionProviderIdpId(conflict.providerIdpId);
      setSession(allocation.session);
      persistActiveSession(allocation.session, conflict.providerIdpId);
      setSessionConflict(null);
      setNotice("");
      setStreamState("idle");
      setStreamStats(null);
      setStreamDebug([]);
      setLaunchDebugOpen(false);
    } catch (error) {
      const message = errorText(error);
      setSelectedGame(null);
      setNotice(message);
      setStreamError(message);
      if (error instanceof SessionConflictError) {
        setSessionConflict({ ...conflict, error });
      }
      if (error instanceof ProviderRequestError) {
        setStreamDebug([
          error.requestUrl ? `Request URL: ${error.requestUrl}` : "Request URL: unavailable",
          `HTTP status: ${error.status ?? "unavailable"}`,
          `Payload keys: ${error.payloadKeys?.join(", ") ?? "<none>"}`,
          "Authorization: [REDACTED]",
          `Response body:\n${formatResponseBody(error.responseBody)}`,
        ]);
      } else {
        setStreamDebug([message]);
      }
      setStreamDebugOpen(true);
      setLaunchDebugOpen(true);
    } finally {
      setSessionBusy(false);
    }
  };

  const verifyPendingEmail = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!pendingVerification || !isValidOtp(otpCode)) return;
    setAuthBusy(true);
    setNotice("");
    try {
      if (pendingVerification.mode === "demo") {
        if (!demoCode || otpCode !== demoCode) throw new Error("That verification code is incorrect.");
        const result = await createLocalProfile(pendingVerification.email, pendingPassword, remember);
        setProfile(result.profile);
        setProfileKey(result.key);
        setLocalSession(result.session);
        setVaultEntries([]);
        vaultEntriesRef.current = [];
        setPreferences(readPreferences(result.profile.email));
        setFavorites(readFavorites(result.profile.email));
        setNotice("Email verified. Your local demo profile is ready.");
      } else {
        const result = await verifyEmailOtp(pendingVerification.email, otpCode);
        await activateCloudUser(result.user, pendingPassword, remember);
      }
      setPendingVerification(null);
      setPendingPassword("");
      setOtpCode("");
      setDemoCode(null);
    } catch (error) {
      setNotice(errorText(error));
    } finally {
      setAuthBusy(false);
    }
  };

  const resendVerificationCode = async () => {
    if (!pendingVerification || resendSeconds > 0) return;
    setAuthBusy(true);
    setNotice("");
    try {
      if (pendingVerification.mode === "demo") {
        setDemoCode(generateDemoOtp());
        setNotice("A new local demo verification code has been generated.");
      } else {
        await resendEmailOtp(pendingVerification.email);
        setNotice("A new verification code was sent to your email.");
      }
      setOtpCode("");
      setPendingVerification({ ...pendingVerification, resendAt: Date.now() + 60_000 });
    } catch (error) {
      setNotice(errorText(error));
    } finally {
      setAuthBusy(false);
    }
  };

  const cancelVerification = () => {
    setPendingVerification(null);
    setPendingPassword("");
    setOtpCode("");
    setDemoCode(null);
    setNotice("");
  };

  useEffect(() => {
    if (!pendingVerification) {
      setResendSeconds(0);
      return;
    }
    const updateCountdown = () => setResendSeconds(Math.max(0, Math.ceil((pendingVerification.resendAt - Date.now()) / 1000)));
    updateCountdown();
    const timer = window.setInterval(updateCountdown, 1000);
    return () => window.clearInterval(timer);
  }, [pendingVerification]);

  useEffect(() => {
    if (!supabaseConfigured || !supabaseClient) return;
    let active = true;
    const subscription = onSupabaseAuthChange((event) => {
      if (event === "SIGNED_OUT" && active) {
        setCloudUser(null);
        setLocalSession(null);
        setProfile(null);
        setProfileKey(null);
        setVaultSalt(null);
        setVaultEntries([]);
        vaultEntriesRef.current = [];
      }
    });
    void currentSupabaseSession()
      .then(async (restored) => {
        if (active && restored?.user) await activateCloudUser(restored.user, undefined, true);
      })
      .catch((error: unknown) => {
        if (active) setNotice(`Could not restore your sign-in: ${errorText(error)}`);
      })
      .finally(() => {
        if (active) setAuthInitializing(false);
      });
    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, [activateCloudUser]);
  const savePreferences = (next: Preferences) => {
    setPreferences(next);
    if (localSession) {
      try {
        localStorage.setItem(`${PREFERENCES_PREFIX}${storageSuffix(localSession.email)}`, JSON.stringify(next));
      } catch (error) {
        console.error("Could not save local OpenNOW preferences", error);
        setNotice("Browser storage is unavailable; your settings may not be saved.");
      }
    }
  };

  const selectActiveProvider = (providerIdpId: string) => {
    savePreferences({ ...preferences, activeProviderIdpId: providerIdpId });
    if (cloudUser && profileKey && localSession) {
      void persistVault(vaultEntriesRef.current, profileKey, localSession.email, providerIdpId)
        .catch((error: unknown) => setNotice(errorText(error)));
    }
  };

  const setFavoriteState = (next: Set<string>) => {
    setFavorites(next);
    if (!localSession) return;
    try {
      localStorage.setItem(`${FAVORITES_PREFIX}${storageSuffix(localSession.email)}`, JSON.stringify([...next]));
    } catch (error) {
      console.error("Could not save local OpenNOW favorites", error);
      setNotice("Browser storage is unavailable; your favorites may not be saved.");
    }
  };

  const refreshProviderList = useCallback(async () => {
    const result = await discoverProviders();
    setProviders(result.providers);
    setProviderDiscoveryWarning(result.warning ?? "");
  }, []);

  useEffect(() => {
    if (!localSession) return;
    void refreshProviderList();
  }, [localSession?.email, refreshProviderList]);

  useEffect(() => {
    if (!localSession) return;
    let active = true;
    const activeProviderIdpId = activeEntry?.account.provider.idpId;
    const load = async () => {
      const publicResult = await fetchPublicCatalog(preferences.publicCatalogUrl);
      if (!active) return;
      setCatalogGames(publicResult.games);
      setCatalogMode(publicResult.source === "provider" ? "public" : "demo");
      setRegions(publicResult.regions);
      if (publicResult.warning) setNotice(publicResult.warning);
      const currentEntry = activeProviderIdpId
        ? vaultEntriesRef.current.find((entry) => entry.account.provider.idpId === activeProviderIdpId)
        : null;
      if (!profileKey || !currentEntry) {
        if (publicResult.source === "demo") setCatalogGames(demoCatalog());
        return;
      }
      try {
        const accountLibrary = await fetchAccountLibrary(currentEntry.account, currentEntry.credentials);
        if (!active) return;
        const updated = vaultEntriesRef.current.map((entry) => entry.account.provider.idpId === currentEntry.account.provider.idpId
          ? { ...entry, credentials: accountLibrary.tokens }
          : entry);
        await persistVault(updated, profileKey, localSession.email);
        setAccountLibrary({
          email: localSession.email,
          providerId: currentEntry.account.provider.idpId,
          games: accountLibrary.games,
        });
        setRegions(accountLibrary.regions);
      } catch (error) {
        if (!active) return;
        setNotice(`${errorText(error)} Showing the ${publicResult.source === "demo" ? "demo" : "public"} catalog instead.`);
      }
    };
    void load().catch((error: unknown) => {
      if (active) setNotice(errorText(error));
    });
    return () => { active = false; };
  }, [activeEntry?.account.provider.idpId, localSession?.email, persistVault, preferences.publicCatalogUrl, profileKey]);

  useEffect(() => {
    if (!linkChallenge || !profileKey || !localSession) return;
    let cancelled = false;
    let timer = 0;
    let intervalMs = linkChallenge.challenge.intervalSeconds * 1000;
    const poll = async (delayMs: number) => {
      timer = window.setTimeout(async () => {
        try {
          const result = await pollDeviceLogin(linkChallenge.provider, linkChallenge.challenge);
          if (cancelled) return;
          if (result.status === "authorized") {
            const account: LinkedAccount = {
              provider: linkChallenge.provider,
              identity: result.identity,
              linkedAt: Date.now(),
            };
            const next = [
              ...vaultEntriesRef.current.filter((entry) => entry.account.provider.idpId !== account.provider.idpId),
              { account, credentials: result.credentials },
            ];
            savePreferences({ ...preferences, activeProviderIdpId: account.provider.idpId });
            await persistVault(next, profileKey, localSession.email, account.provider.idpId);
            setLinkChallenge(null);
            setLinkBusy(false);
            setNotice(`${account.provider.displayName} linked and encrypted account data synced.`);
            return;
          }
          if (result.status === "expired" || result.status === "access_denied" || result.status === "error") {
            setLinkChallenge(null);
            setLinkBusy(false);
            setNotice(result.message);
            return;
          }
          if ("retryAfterMs" in result) {
            if (result.status === "slow_down") intervalMs = Math.min(intervalMs + 5000, 60_000);
            else intervalMs = Math.max(intervalMs, result.retryAfterMs);
            poll(intervalMs);
          }
        } catch (error) {
          if (cancelled) return;
          setLinkChallenge(null);
          setLinkBusy(false);
          setNotice(errorText(error));
        }
      }, Math.max(1000, delayMs));
    };
    poll(linkChallenge.challenge.intervalSeconds * 1000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [linkChallenge, localSession?.email, persistVault, preferences, profileKey]);

  const beginProviderLink = async (provider: ProviderEndpoint) => {
    setNotice("");
    setLinkBusy(true);
    const verificationTab = window.open("about:blank", "_blank");
    if (verificationTab) {
      verificationTab.opener = null;
      verificationTab.document.title = "OpenNOW · Starting provider sign-in";
      verificationTab.document.body.innerText = "OpenNOW is requesting a secure sign-in code…";
    }
    try {
      const challenge = await startDeviceLogin(provider);
      if (verificationTab && !verificationTab.closed) {
        verificationTab.location.replace(challenge.verificationUriComplete || challenge.verificationUri);
      }
      setLinkChallenge({ provider, challenge });
    } catch (error) {
      verificationTab?.close();
      setLinkBusy(false);
      setNotice(errorText(error));
    }
  };

  const beginLink = async (provider: ProviderEndpoint) => {
    if (!profileKey) {
      setPendingProvider(provider);
      setUnlockPassword("");
      setUnlockOpen(true);
      return;
    }
    await beginProviderLink(provider);
  };

  const unlockForPendingProvider = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!localSession || !pendingProvider) return;
    setUnlockBusy(true);
    try {
      await unlockWithPassword(localSession.email, unlockPassword, localSession.remember);
      setUnlockOpen(false);
      setUnlockPassword("");
      const provider = pendingProvider;
      setPendingProvider(null);
      await beginProviderLink(provider);
    } catch (error) {
      setNotice(errorText(error));
    } finally {
      setUnlockBusy(false);
    }
  };

  const refreshAccount = async (entry: VaultEntry) => {
    if (!profileKey || !localSession) {
      setPendingProvider(entry.account.provider);
      setUnlockOpen(true);
      return;
    }
    try {
      const credentials = await refreshProviderTokens(entry.credentials, entry.account.identity, true);
      const updated = vaultEntries.map((current) => current.account.provider.idpId === entry.account.provider.idpId
        ? { ...current, credentials }
        : current);
      await persistVault(updated, profileKey, localSession.email);
      setNotice(`${entry.account.provider.displayName} session refreshed.`);
    } catch (error) {
      setNotice(errorText(error));
    }
  };

  const disconnectAccount = async (entry: VaultEntry) => {
    if (!profileKey || !localSession) {
      setPendingProvider(entry.account.provider);
      setUnlockOpen(true);
      return;
    }
    const next = vaultEntries.filter((current) => current.account.provider.idpId !== entry.account.provider.idpId);
    const nextActiveProvider = next[0]?.account.provider.idpId ?? "";
    savePreferences({
      ...preferences,
      activeProviderIdpId: nextActiveProvider,
    });
    await persistVault(next, profileKey, localSession.email, nextActiveProvider);
    setNotice(`${entry.account.provider.displayName} disconnected and account sync updated.`);
  };

  const unlockExistingVault = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!localSession) return;
    setUnlockBusy(true);
    try {
      await unlockWithPassword(localSession.email, unlockPassword, localSession.remember);
      setUnlockOpen(false);
      setUnlockPassword("");
    } catch (error) {
      setNotice(errorText(error));
    } finally {
      setUnlockBusy(false);
    }
  };

  const signOut = async () => {
    try {
      if (cloudUser) await signOutSupabase();
      else if (localSession) endLocalSession(localSession.email);
      setCloudUser(null);
      setLocalSession(null);
      setProfile(null);
      setProfileKey(null);
      setVaultSalt(null);
      setVaultEntries([]);
      vaultEntriesRef.current = [];
      setLinkChallenge(null);
      setSession(null);
      setSessionProviderIdpId(null);
      setNotice("");
    } catch (error) {
      setNotice(`Could not sign out cleanly: ${errorText(error)}`);
    }
  };

  const filteredGames = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    return visibleGames.filter((game) => {
      if (favoriteOnly && !favorites.has(game.id)) return false;
      if (genre && !(game.genres ?? []).some((value) => value.toLocaleLowerCase() === genre.toLocaleLowerCase())) return false;
      return !query || `${game.title} ${game.developerName ?? ""} ${game.publisherName ?? ""}`
        .toLocaleLowerCase().includes(query);
    });
  }, [visibleGames, favorites, favoriteOnly, genre, search]);

  const availableGenres = useMemo(
    () => [...new Set(visibleGames.flatMap((game) => game.genres ?? []).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    [visibleGames],
  );
  const corsBlocked = /cors|cross-origin/i.test(notice);

  const applyRefreshedCredentials = useCallback(async (providerIdpId: string, credentials: ProviderCredentials) => {
    if (!profileKey || !localSession) return;
    const next = vaultEntriesRef.current.map((current) => current.account.provider.idpId === providerIdpId
      ? { ...current, credentials }
      : current);
    await persistVault(next, profileKey, localSession.email);
  }, [localSession?.email, persistVault, profileKey]);

  const launchGame = async (game: CatalogGame) => {
    setSelectedGame(game);
    if (visibleCatalogMode === "demo" || game.id.startsWith("demo-")) {
      setNotice("Demo titles are for browsing only. Link a provider account to load and launch your library.");
      return;
    }
    if (route === "discover") {
      setNotice("Switch to your account library to launch a title.");
      return;
    }
    if (!activeEntry || !profileKey) {
      setSettingsOpen(true);
      setSettingsTab("accounts");
      if (!profileKey) setUnlockOpen(true);
      return;
    }
    if (!gameIsLaunchable(game)) {
      setNotice("This catalog entry does not include a launchable provider variant.");
      return;
    }
    setSessionBusy(true);
    setNotice("");
    setSessionConflict(null);
    setStreamError("");
    setStreamDebug([]);
    setStreamDebugOpen(false);
    setLaunchDebugOpen(false);
    try {
      const variant = game.variants?.find((item) => item.id);
      if (!variant) throw new Error("No launch variant was returned for this title.");
      const allocated = await startCloudMatchSession(
        activeEntry.account,
        activeEntry.credentials,
        variant.id,
        game.title,
        preferences.stream,
      );
      await applyRefreshedCredentials(activeEntry.account.provider.idpId, allocated.credentials);
      setSessionProviderIdpId(activeEntry.account.provider.idpId);
      setSession(allocated.session);
      persistActiveSession(allocated.session, activeEntry.account.provider.idpId);
      setStreamState("idle");
      setStreamStats(null);
    } catch (error) {
      const message = errorText(error);
      setSelectedGame(null);
      setNotice(message);
      setStreamError(message);
      if (error instanceof SessionConflictError) {
        setSessionConflict({
          error,
          providerIdpId: activeEntry.account.provider.idpId,
          appId: game.variants?.find((item) => item.id)?.id ?? game.id,
          title: game.title,
          settings: preferences.stream,
        });
      } else {
        setSessionConflict(null);
      }
      setStreamDebugOpen(true);
      setLaunchDebugOpen(true);
      if (error instanceof ProviderRequestError) {
        setStreamDebug([
          error.requestUrl ? `Request URL: ${error.requestUrl}` : "Request URL: unavailable",
          `HTTP status: ${error.status ?? "unavailable"}`,
          `Payload keys: ${error.payloadKeys?.join(", ") ?? "sessionRequestData"}`,
          "Authorization: [REDACTED]",
          `Response body:\n${formatResponseBody(error.responseBody)}`,
        ]);
      } else {
        setStreamDebug([message]);
      }
    } finally {
      setSessionBusy(false);
    }
  };

  useEffect(() => {
    if (!session || !sessionProviderIdpId || !profileKey || !localSession || !unlocked
      || sessionReady || ["finished", "failed"].includes(session.phase)) return;
    let cancelled = false;
    let timer = 0;
    const poll = async () => {
      try {
        const entry = vaultEntriesRef.current.find((item) => item.account.provider.idpId === sessionProviderIdpId);
        if (!entry) throw new Error("Reconnect the provider account to check this session.");
        const result = await pollCloudMatchSession(entry.account, entry.credentials, session);
        if (cancelled) return;
        setSession(result.session);
        if (["finished", "failed"].includes(result.session.phase)) {
          persistActiveSession(null, null);
        } else {
          persistActiveSession(result.session, sessionProviderIdpId);
        }
        await applyRefreshedCredentials(sessionProviderIdpId, result.credentials);
        timer = window.setTimeout(poll, 1800);
      } catch (error) {
        if (cancelled) return;
        const message = errorText(error);
        setStreamError(message);
        if (error instanceof ProviderRequestError && (error.status === 404 || error.status === 410)) {
          setSession(null);
          setSessionProviderIdpId(null);
          persistActiveSession(null, null);
          setNotice("The saved CloudMatch session has ended or expired.");
          setSelectedGame(null);
          return;
        }
        setStreamDebugOpen(true);
        setLaunchDebugOpen(true);
        if (error instanceof ProviderRequestError) {
          setStreamDebug([
            error.requestUrl ? `Request URL: ${error.requestUrl}` : "Request URL: unavailable",
            `HTTP status: ${error.status ?? "unavailable"}`,
            `Payload keys: ${error.payloadKeys?.join(", ") ?? "<none>"}`,
            "Authorization: [REDACTED]",
            `Response body:\n${formatResponseBody(error.responseBody)}`,
          ]);
        } else {
          setStreamDebug([message]);
        }
        timer = window.setTimeout(poll, 4000);
      }
    };
    timer = window.setTimeout(poll, 1800);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [session?.sessionId, session?.phase, sessionReady, sessionProviderIdpId, applyRefreshedCredentials, profileKey, localSession?.email, unlocked]);

  useEffect(() => {
    if (!sessionReady || !session?.signalingUrl
      || streamClientRef.current || !videoRef.current) return;
    let client: StreamClient;
    try {
      client = new StreamClient({
        session,
        signalingUrl: session.signalingUrl,
        settings: preferences.stream,
        video: videoRef.current,
        onState: setStreamState,
        onStats: setStreamStats,
        onError: setStreamError,
        onDebug: (message) => {
          setStreamDebug((entries) => [...entries.slice(-1999), `${new Date().toISOString()} ${message}`]);
          setStreamDebugOpen(true);
        },
      });
    } catch (error) {
      setStreamError(errorText(error));
      setStreamState("closed");
      return;
    }
    streamClientRef.current = client;
    void client.start().catch((error: unknown) => {
      setStreamError(errorText(error));
      setStreamState("closed");
    });
    return () => {
      client.close();
      if (streamClientRef.current === client) streamClientRef.current = null;
    };
  }, [session?.sessionId, session?.signalingUrl, sessionReady, preferences.stream, streamRetry]);

  useEffect(() => {
    streamClientRef.current?.setInputEnabled(streamState === "streaming" && !menuOpen && !exitConfirm);
  }, [streamState, menuOpen, exitConfirm]);

  const stopSession = async () => {
    if (!session) return;
    const ownerEntry = sessionProviderIdpId
      ? vaultEntriesRef.current.find((entry) => entry.account.provider.idpId === sessionProviderIdpId)
      : null;
    if (!ownerEntry) {
      setStreamError("Unlock the provider account to end this session.");
      setUnlockOpen(true);
      return;
    }
    streamClientRef.current?.close();
    streamClientRef.current = null;
    setSessionBusy(true);
    try {
      await stopCloudMatchSession(ownerEntry.account, ownerEntry.credentials, session);
      setSession(null);
      persistActiveSession(null, null);
      setSessionProviderIdpId(null);
      setSessionConflict(null);
      setStreamState("idle");
      setStreamError("");
      setExitConfirm(false);
      setMenuOpen(false);
    } catch (error) {
      setStreamError(errorText(error));
    } finally {
      setSessionBusy(false);
    }
  };

  useEffect(() => {
    if (!session) return;
    let teardownRequested = false;
    const teardownOnUnload = () => {
      if (teardownRequested) return;
      teardownRequested = true;
      streamClientRef.current?.close();
      streamClientRef.current = null;
      const ownerEntry = sessionProviderIdpId
        ? vaultEntriesRef.current.find((entry) => entry.account.provider.idpId === sessionProviderIdpId)
        : null;
      if (ownerEntry) {
        void stopCloudMatchSession(ownerEntry.account, ownerEntry.credentials, session, { bestEffort: true })
          .catch((error: unknown) => console.error("Could not stop the CloudMatch session during page close", error));
      }
    };
    window.addEventListener("beforeunload", teardownOnUnload);
    window.addEventListener("pagehide", teardownOnUnload);
    return () => {
      window.removeEventListener("beforeunload", teardownOnUnload);
      window.removeEventListener("pagehide", teardownOnUnload);
    };
  }, [session, sessionProviderIdpId]);

  useEffect(() => {
    if (!session) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.code === "KeyG") {
        event.preventDefault();
        setHudOpen((open) => !open);
      } else if (event.shiftKey && event.code === "F3") {
        event.preventDefault();
        setHudOpen((open) => !open);
      } else if (event.code === "Escape" && escTimer.current === null) {
        escTimer.current = window.setTimeout(() => {
          escTimer.current = null;
          setExitConfirm(true);
        }, 1500);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Escape" && escTimer.current !== null) {
        window.clearTimeout(escTimer.current);
        escTimer.current = null;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      if (escTimer.current !== null) window.clearTimeout(escTimer.current);
      escTimer.current = null;
    };
  }, [session?.sessionId]);

  const toggleFavorite = (game: CatalogGame) => {
    const next = new Set(favorites);
    if (next.has(game.id)) next.delete(game.id);
    else next.add(game.id);
    setFavoriteState(next);
  };

  const checkRegions = async () => {
    try {
      const measured = await checkRegionLatency(regions);
      setRegions(measured);
    } catch (error) {
      setNotice(errorText(error));
    }
  };

  if (authInitializing) {
    return <main className="login-shell auth-loading"><div className="brand-mark"><span /></div><p className="eyebrow">RESTORING SECURE SESSION</p></main>;
  }

  if (pendingVerification) {
    return <EmailVerification
      email={pendingVerification.email}
      code={otpCode}
      resendSeconds={resendSeconds}
      demoCode={demoCode}
      busy={authBusy}
      notice={notice}
      onCodeChange={setOtpCode}
      onVerify={(event) => void verifyPendingEmail(event)}
      onResend={() => void resendVerificationCode()}
      onBack={cancelVerification}
    />;
  }

  if (!localSession || !profile) {
    if (supabaseConfigured && !supabaseClient) {
      return <main className="login-shell"><div className="error-banner" role="alert">Supabase configuration is incomplete. Check your build environment.</div></main>;
    }
    return (
      <main className="login-shell">
        <div className="login-grain" />
        <header className="brand-lockup">
          <div className="brand-mark"><span /></div>
          <span>OPEN<span className="brand-light">NOW</span></span>
          <span className="brand-edition">{supabaseConfigured ? "STATIC WEB / SUPABASE AUTH" : "STATIC WEB / LOCAL DEMO"}</span>
        </header>
        <section className="login-layout">
          <div className="login-story">
            <p className="eyebrow"><span className="live-dot" /> YOUR LIBRARY, IN ORBIT</p>
            <h1>Play beyond<br /><em>the machine.</em></h1>
            <p className="login-lede">A browser-native OpenNOW interface. {supabaseConfigured ? "Your sign-in and encrypted account vault sync across devices." : "Local demo access is available before Supabase is configured."}</p>
            <div className="login-coordinates">
              <span>01 / LOCAL PROFILE</span><i /><span>02 / LINK PROVIDER</span><i /><span>03 / CONNECT</span>
            </div>
          </div>
          <form className="login-card" onSubmit={(event) => void authenticate(event)}>
            <div className="card-index">{supabaseConfigured ? "ACCOUNT ACCESS" : "LOCAL DEMO ACCESS"} <span>{supabaseConfigured ? "EMAIL VERIFICATION REQUIRED" : "NO CLOUD SERVICE CONFIGURED"}</span></div>
            <h2>{authMode === "signin" ? "Sign in" : "Create an account"}</h2>
            <p className="muted">{supabaseConfigured
              ? "Create an account to receive a six-digit email verification code. Provider credentials are encrypted before account sync."
              : "This local demo profile exists only in this browser. Sign-up uses an in-memory preview code until Supabase is configured."}</p>
            <label className="field-label" htmlFor="local-email">EMAIL</label>
            <input id="local-email" className="form-input" type="email" autoComplete="email" required value={email} onChange={(event) => setEmail(event.target.value)} />
            <label className="field-label" htmlFor="local-password">PASSWORD <span className="field-hint">10 CHARACTERS MINIMUM</span></label>
            <input id="local-password" className="form-input" type="password" autoComplete={authMode === "signin" ? "current-password" : "new-password"} minLength={authMode === "create" ? 10 : undefined} required value={password} onChange={(event) => setPassword(event.target.value)} />
            <label className="check-row">
              <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
              <span>{supabaseConfigured ? "Remember me on this device" : "Remember this local profile on this device"}</span>
            </label>
            <button className="button button-lime button-wide" type="submit" disabled={authBusy}>
              {authBusy ? "PLEASE WAIT…" : authMode === "signin" ? "SIGN IN" : supabaseConfigured ? "CREATE ACCOUNT" : "CREATE LOCAL PROFILE"}<span aria-hidden="true">↗</span>
            </button>
            <button type="button" className="text-button auth-mode-toggle" onClick={() => setAuthMode((mode) => mode === "signin" ? "create" : "signin")}>
              {authMode === "signin" ? "Create an account" : "I already have an account"}
            </button>
            {notice && <p className="inline-error" role="alert">{notice}</p>}
            <div className="card-footnote"><span>{supabaseConfigured ? "SUPABASE AUTH" : "PBKDF2 LOCAL PROFILE"}</span><span>AES-GCM TOKEN VAULT</span></div>
          </form>
        </section>
        <footer className="login-footer"><span>OPENNOW / CLOUD PLAY</span><span>PROVIDER CALLS ARE DIRECT FROM THIS BROWSER</span></footer>
      </main>
    );
  }

  if (session) {
    return (
      <main className="stream-shell">
        <div className="stream-topbar">
          <button className="stream-brand" onClick={() => setMenuOpen((open) => !open)} aria-label="Open stream menu">
            <span className="brand-mark small"><span /></span><span>OPENNOW</span>
          </button>
          <div className="stream-title"><span className="live-dot" /> {selectedGame?.title ?? "LIVE SESSION"}</div>
          <div className="stream-actions">
            <button className="icon-button" onClick={() => setHudOpen((open) => !open)} aria-label="Toggle performance HUD">F3</button>
            <button className="icon-button" onClick={() => void document.documentElement.requestFullscreen()} aria-label="Enter fullscreen">⛶</button>
            <button className="icon-button exit-icon" onClick={() => void stopSession()} aria-label="End stream">×</button>
          </div>
        </div>
        <div className="video-stage" onClick={() => {
          if (streamState === "streaming" && !menuOpen && !exitConfirm
            && document.pointerLockElement !== videoRef.current) {
            try { streamClientRef.current?.requestPointerLock(); } catch (error) { setStreamError(errorText(error)); }
          }
        }}>
          <video ref={videoRef} className="stream-video" autoPlay playsInline />
          {streamState !== "streaming" && (
            <div className="stream-waiting">
              <div className="orbital-loader"><span /><i /><b /></div>
              <p className="eyebrow">{session.phase === "preparing" || session.phase === "requesting" ? "ALLOCATING CLOUD SEAT" : "ESTABLISHING SIGNAL"}</p>
              <h2>{formatQueue(session)}</h2>
              <p className="muted">Keep this window open while the provider prepares a WebRTC-compatible session.</p>
              {session.queuePosition && <div className="queue-number">{String(session.queuePosition).padStart(2, "0")}<span> IN QUEUE</span></div>}
              {!unlocked && <button className="button button-quiet" onClick={() => setUnlockOpen(true)}>UNLOCK CONNECTION VAULT</button>}
              {!sessionReady && <button className="button button-quiet" disabled={sessionBusy} onClick={() => void stopSession()}>
                {sessionBusy ? "CANCELING…" : "CANCEL QUEUE"}
              </button>}
              {(streamState === "closed" || streamState === "failed") && <button className="button button-lime" onClick={() => {
                streamClientRef.current?.close();
                streamClientRef.current = null;
                setStreamError("");
                setStreamState("idle");
                setStreamRetry((retry) => retry + 1);
              }}>RETRY CONNECTION</button>}
              {streamError && <p className="inline-error">{streamError}</p>}
              <button className="text-button stream-debug-toggle" onClick={() => setStreamDebugOpen((open) => !open)}>
                {streamDebugOpen ? "HIDE SIGNALING DEBUG" : "SHOW SIGNALING DEBUG"}
              </button>
              {streamDebugOpen && <pre className="stream-debug-panel" aria-label="Signaling debug log">{streamDebug.length > 0
                ? streamDebug.join("\n")
                : "No signaling events recorded."}</pre>}
            </div>
          )}
          {streamState === "streaming" && <div className="stream-hints"><span><kbd>CTRL</kbd> + <kbd>G</kbd> HUD</span><span><kbd>SHIFT</kbd> + <kbd>F3</kbd> HUD</span><span>CLICK TO CAPTURE</span></div>}
          {hudOpen && <HudOverlay stats={streamStats} />}
          {menuOpen && <div className="stream-menu"><button onClick={() => setHudOpen((open) => !open)}>Toggle performance HUD</button><button onClick={() => setExitConfirm(true)}>End session…</button></div>}
          {exitConfirm && <div className="exit-confirm"><h2>End this session?</h2><p>The provider seat will be released.</p><div className="button-row"><button className="button button-quiet" onClick={() => setExitConfirm(false)}>KEEP PLAYING</button><button className="button button-danger" disabled={sessionBusy} onClick={() => void stopSession()}>{sessionBusy ? "ENDING…" : "END SESSION"}</button></div></div>}
        </div>
        <footer className="stream-statusbar"><span><span className={streamState === "streaming" ? "status-led on" : "status-led"} /> {streamState.toUpperCase()}</span><span>{session.transportMode.toUpperCase()} WEBRTC</span><span>{streamError || "Browser WebRTC compatibility receives SDR video and stereo audio."}</span></footer>
        {unlockOpen && <div className="modal-scrim"><form className="unlock-modal" onSubmit={(event) => void unlockExistingVault(event)}>
          <div className="settings-heading"><div><p className="eyebrow">{cloudUser ? "SYNCED CREDENTIAL VAULT" : "LOCAL CREDENTIAL VAULT"}</p><h2>Unlock saved connections</h2></div>
            <button type="button" className="modal-close" onClick={() => setUnlockOpen(false)} aria-label="Close unlock dialog">×</button></div>
          <p className="muted">Unlock the encrypted provider credentials to resume polling or end this session.</p>
          <input className="form-input" type="password" autoComplete="current-password" minLength={10} required value={unlockPassword} onChange={(event) => setUnlockPassword(event.target.value)} aria-label="Account password" />
          <div className="button-row"><button type="button" className="button button-quiet" onClick={() => setUnlockOpen(false)}>CANCEL</button>
            <button className="button button-lime" disabled={unlockBusy}>{unlockBusy ? "UNLOCKING…" : "UNLOCK"}</button></div>
        </form></div>}
      </main>
    );
  }

  return (
    <main className="app-shell">
      <aside className="rail">
        <div className="brand-mark"><span /></div><div className="rail-line" />
        <button className={`rail-button ${route === "library" ? "active" : ""}`} onClick={() => setRoute("library")} aria-label="Library">▤</button>
        <button className={`rail-button ${route === "discover" ? "active" : ""}`} onClick={() => setRoute("discover")} aria-label="Discover">⌕</button>
        <div className="rail-spacer" />
        <button className="rail-button" onClick={() => { setSettingsOpen(true); setSettingsTab("stream"); }} aria-label="Settings">⚙</button>
        <button className="avatar-button" onClick={signOut} title="Sign out">{displayName(profile, localSession).slice(0, 2).toUpperCase()}</button>
      </aside>
      <section className="dashboard">
        <header className="dash-header">
          <div><div className="breadcrumb"><span>OPENNOW</span><b>/</b><span>{route === "library" ? "YOUR LIBRARY" : "DISCOVER"}</span></div><h1>{route === "library" ? "Good to see you." : "Find your next world."}</h1></div>
          <div className="header-controls">
            <div className={`connection-pill ${visibleCatalogMode === "demo" ? "offline-pill" : ""}`}><span className="status-led on" /> {visibleCatalogMode === "account" ? "ACCOUNT LIBRARY" : visibleCatalogMode === "public" ? "PUBLIC CATALOG" : "DEMO MODE"}</div>
            <button className="settings-chip" onClick={() => { setSettingsOpen(true); setSettingsTab("accounts"); }}><span className="chip-globe">◎</span>CONNECTED ACCOUNTS <span className="count-badge">{vaultEntries.length}</span></button>
            <button className="account-chip" onClick={signOut}><span className="account-avatar">{displayName(profile, localSession).slice(0, 2).toUpperCase()}</span><span>{displayName(profile, localSession)}</span><span className="chevron">↗</span></button>
          </div>
        </header>
        {notice && <div className={`error-banner ${corsBlocked ? "cors-banner" : ""}`} role="status">
          <span>!</span>
          <div className="error-banner-content">
            {notice}
            {corsBlocked && <small className="cors-explainer">A static site cannot change provider CORS policy. Requests work only when the provider allows this origin or through a trusted local browser tool you control; such tools can access OAuth tokens. OpenNOW Web does not relay authenticated traffic. A public catalog URL override is available in Settings → Stream &amp; Data.</small>}
            {sessionConflict && <div className="conflict-actions">
              <small>
                {sessionConflict.error.reportedSessions} existing provider session(s) reported.
                {sessionConflict.error.conflicts.length !== sessionConflict.error.reportedSessions
                  ? " Some session details are not safely addressable; automatic cleanup is disabled."
                  : " Force close will end them, then retry this launch."}
              </small>
              <button
                type="button"
                className="button button-danger"
                disabled={sessionBusy || sessionConflict.error.conflicts.length === 0
                  || sessionConflict.error.conflicts.length !== sessionConflict.error.reportedSessions}
                onClick={() => void forceCloseAndRestart()}
              >
                {sessionBusy ? "CLOSING…" : "FORCE CLOSE EXISTING SESSION & RETRY"}
              </button>
            </div>}
          </div>
          <button type="button" className="error-dismiss" onClick={() => { setNotice(""); setSessionConflict(null); }}>×</button>
        </div>}
        {launchDebugOpen && streamDebug.length > 0 && <details className="launch-debug-panel" open><summary>CloudMatch launch diagnostics · Authorization redacted</summary><pre>{streamDebug.join("\n")}</pre></details>}
        {providerDiscoveryWarning && vaultEntries.length === 0 && <div className="info-banner">{providerDiscoveryWarning}</div>}
        {!unlocked && <div className="info-banner">Your {cloudUser ? "synced account" : "local profile"} is active, but its encrypted provider vault is locked. <button className="text-button" onClick={() => setUnlockOpen(true)}>Unlock connections</button></div>}
        <section className="hero-strip">
          <div className="hero-copy"><span className="eyebrow"><span className="live-dot" /> {visibleCatalogMode === "demo" ? "BROWSER DEMO LIBRARY" : route === "discover" ? "PUBLIC CATALOG / READY" : "CLOUD LIBRARY / READY"}</span><h2>{visibleCatalogMode === "demo" ? <>Browse the<br /><em>possibilities.</em></> : route === "discover" ? <>Explore new<br /><em>worlds.</em></> : <>Pick up where<br /><em>you left off.</em></>}</h2><p>{visibleCatalogMode === "demo" ? "Provider APIs may require CORS permission from their operators." : `${visibleGames.length} titles available in this catalog`}</p></div>
          <div className="hero-decoration" aria-hidden="true"><div className="hero-ring ring-one" /><div className="hero-ring ring-two" /><div className="hero-ring ring-three" /><div className="hero-signal">G<br /><span>F<br />N</span></div><div className="hero-crosshair">+</div><div className="hero-coords">37° 46′ N<br />122° 25′ W</div></div>
          <div className="hero-index">OPEN / 001</div>
        </section>
        {vaultEntries.length === 0 && <section className="connect-prompt"><div><p className="eyebrow">FIRST, CONNECT A PROVIDER</p><h2>Your library starts with an account link.</h2><p>OAuth and catalog requests go directly from this browser. Providers that do not grant CORS access will remain unavailable here.</p></div><button className="button button-lime" onClick={() => { setSettingsOpen(true); setSettingsTab("accounts"); }}>CONNECT ACCOUNTS ↗</button></section>}
        <div className="library-toolbar">
          <div className="section-title"><span className="section-mark" /><h2>{route === "library" ? "YOUR GAMES" : "DISCOVER"}</h2><span className="count-badge">{filteredGames.length.toString().padStart(2, "0")}</span></div>
          <div className="browse-tools">
            <div className="search-field"><span>⌕</span><input aria-label="Search games" placeholder="Search title or studio" value={search} onChange={(event) => setSearch(event.target.value)} /><kbd>/</kbd></div>
            <div className="filter-tabs" role="group" aria-label="Filter games"><button className={!favoriteOnly ? "selected" : ""} onClick={() => setFavoriteOnly(false)}>ALL</button><button className={favoriteOnly ? "selected" : ""} onClick={() => setFavoriteOnly(true)}>★ SAVED</button></div>
            <label className="category-filter"><span className="sr-only">Filter games by genre</span><select aria-label="Filter games by genre" value={genre} onChange={(event) => setGenre(event.target.value)}><option value="">ALL GENRES</option>{availableGenres.map((value) => <option key={value} value={value}>{value.toUpperCase()}</option>)}</select></label>
            <div className="route-tabs"><button className={route === "library" ? "selected" : ""} onClick={() => setRoute("library")}>LIBRARY</button><button className={route === "discover" ? "selected" : ""} onClick={() => setRoute("discover")}>CATALOG</button></div>
          </div>
        </div>
        <section className="game-grid" aria-live="polite">
          {filteredGames.length === 0 && <div className="empty-state"><span className="empty-mark">∅</span><p>NO MATCHING TITLES</p><small>Try another search or clear the saved filter.</small></div>}
          {filteredGames.map((game, index) => {
            const art = imageUrl(game);
            const isFavorite = favorites.has(game.id);
            return (
              <article className="game-card" key={`${route}-${game.id}`} style={{ animationDelay: `${Math.min(index, 12) * 35}ms` }}>
                <button className="game-art" onClick={() => setSelectedGame(game)} aria-label={`Details for ${game.title}`}>
                  {art ? <img src={art} alt="" loading="lazy" /> : <div className="art-placeholder"><span>{game.title.slice(0, 1)}</span><small>{visibleCatalogMode === "demo" ? "DEMO / TITLE" : "OPEN / NOW"}</small></div>}
                  <span className="art-grain" /><span className="game-index">{String(index + 1).padStart(2, "0")}</span>
                </button>
                <button className={`favorite-button ${isFavorite ? "saved" : ""}`} onClick={() => toggleFavorite(game)} aria-label={isFavorite ? `Remove ${game.title} from favorites` : `Save ${game.title}`}>{isFavorite ? "★" : "☆"}</button>
                <div className="game-meta"><div className="game-title-row"><h3 title={game.title}>{game.title}</h3><span className={`availability ${visibleCatalogMode !== "demo" && gameIsLaunchable(game) ? "available" : ""}`} /></div><div className="game-subline"><span>{game.developerName || game.publisherName || "GEFORCE NOW"}</span><button disabled={sessionBusy} onClick={() => void launchGame(game)}>{sessionBusy && selectedGame?.id === game.id ? "WAIT…" : visibleCatalogMode === "demo" ? "PREVIEW" : "PLAY ↗"}</button></div></div>
              </article>
            );
          })}
        </section>
        <footer className="dash-footer"><span>OPENNOW / CLOUD PLAY</span><span>{visibleCatalogMode.toUpperCase()} · {preferences.stream.fps} FPS</span><span>STATIC / NO BACKEND</span></footer>
      </section>
      {selectedGame && !session && <div className="modal-scrim" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelectedGame(null); }}><section className="game-detail-card" role="dialog" aria-modal="true"><button className="modal-close" onClick={() => setSelectedGame(null)} aria-label="Close game details">×</button><div className="detail-art">{imageUrl(selectedGame) ? <img src={imageUrl(selectedGame)} alt="" /> : <div className="art-placeholder"><span>{selectedGame.title[0]}</span></div>}</div><div className="detail-copy"><p className="eyebrow">{visibleCatalogMode === "demo" ? "FIXTURE TITLE" : "GAME DETAILS"}</p><h2>{selectedGame.title}</h2><p>{selectedGame.developerName || selectedGame.publisherName || "GeForce NOW catalog"}</p><p className="muted">{(selectedGame.genres ?? []).join(" · ") || "Cloud gaming"}</p><button className="button button-lime" onClick={() => void launchGame(selectedGame)}>{visibleCatalogMode === "demo" ? "LINK A PROVIDER TO PLAY" : "PLAY THIS GAME ↗"}</button></div></section></div>}
      {settingsOpen && <SettingsModal
        accounts={vaultEntries}
        activeProviderIdpId={preferences.activeProviderIdpId}
        availableProviders={providers}
        discoveryWarning={providerDiscoveryWarning}
        linkChallenge={linkChallenge}
        linkBusy={linkBusy}
        onClose={() => { setSettingsOpen(false); setLinkChallenge(null); setLinkBusy(false); }}
        onCancelLink={() => { setLinkChallenge(null); setLinkBusy(false); }}
        onConnect={(provider) => void beginLink(provider)}
        onDisconnect={(entry) => void disconnectAccount(entry)}
        onRefresh={(entry) => void refreshAccount(entry)}
        onActiveProvider={selectActiveProvider}
        settings={preferences.stream}
        regions={regions}
        tab={settingsTab}
        publicCatalogUrl={preferences.publicCatalogUrl}
        onTab={setSettingsTab}
        onSettings={(stream) => savePreferences({ ...preferences, stream })}
        onCatalogUrl={(url) => savePreferences({ ...preferences, publicCatalogUrl: url })}
        onMeasure={() => void checkRegions()}
        locked={!unlocked}
        cloudSynced={cloudUser !== null}
        onUnlock={() => setUnlockOpen(true)}
      />}
      {unlockOpen && <div className="modal-scrim"><form className="unlock-modal" onSubmit={(event) => {
        if (pendingProvider) void unlockForPendingProvider(event);
        else void unlockExistingVault(event);
      }}><div className="settings-heading"><div><p className="eyebrow">{cloudUser ? "SYNCED CREDENTIAL VAULT" : "LOCAL CREDENTIAL VAULT"}</p><h2>Unlock saved connections</h2></div><button type="button" className="modal-close" onClick={() => { setUnlockOpen(false); setPendingProvider(null); }}>×</button></div><p className="muted">Your password derives the encryption key in this browser; the key is never sent to Supabase.</p><input className="form-input" type="password" autoComplete="current-password" minLength={10} required value={unlockPassword} onChange={(event) => setUnlockPassword(event.target.value)} aria-label="Account password" /><div className="button-row"><button type="button" className="button button-quiet" onClick={() => { setUnlockOpen(false); setPendingProvider(null); }}>CANCEL</button><button className="button button-lime" disabled={unlockBusy}>{unlockBusy ? "UNLOCKING…" : "UNLOCK"}</button></div></form></div>}
    </main>
  );
}

function SettingsModal(props: {
  accounts: VaultEntry[];
  activeProviderIdpId: string;
  availableProviders: ProviderEndpoint[];
  discoveryWarning: string;
  linkChallenge: LinkChallenge | null;
  linkBusy: boolean;
  onClose(): void;
  onCancelLink(): void;
  onConnect(provider: ProviderEndpoint): void;
  onDisconnect(entry: VaultEntry): void;
  onRefresh(entry: VaultEntry): void;
  onActiveProvider(id: string): void;
  settings: StreamSettings;
  regions: Region[];
  tab: "accounts" | "stream";
  publicCatalogUrl: string;
  onTab(tab: "accounts" | "stream"): void;
  onSettings(settings: StreamSettings): void;
  onCatalogUrl(url: string): void;
  onMeasure(): void;
  locked: boolean;
  cloudSynced: boolean;
  onUnlock(): void;
}) {
  const update = <K extends keyof StreamSettings>(key: K, value: StreamSettings[K]) => props.onSettings({ ...props.settings, [key]: value });
  const [showCatalogOverride, setShowCatalogOverride] = useState(false);
  const [catalogUrlDraft, setCatalogUrlDraft] = useState(props.publicCatalogUrl);
  const [copyStatus, setCopyStatus] = useState("");
  const copyUserCode = async () => {
    if (!props.linkChallenge) return;
    try {
      await navigator.clipboard.writeText(props.linkChallenge.challenge.userCode);
      setCopyStatus("CODE COPIED");
    } catch (error) {
      setCopyStatus(`COPY FAILED: ${errorText(error)}`);
    }
  };
  return (
    <div className="modal-scrim" onMouseDown={(event) => { if (event.target === event.currentTarget) props.onClose(); }}>
      <section className="settings-modal accounts-settings" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <div className="settings-heading"><div><p className="eyebrow">SYSTEM CONFIGURATION / 02</p><h2 id="settings-title">OpenNOW settings</h2></div><button className="modal-close" onClick={props.onClose} aria-label="Close settings">×</button></div>
        <div className="settings-tabs"><button className={props.tab === "accounts" ? "selected" : ""} onClick={() => props.onTab("accounts")}>CONNECTED ACCOUNTS</button><button className={props.tab === "stream" ? "selected" : ""} onClick={() => props.onTab("stream")}>STREAM & DATA</button></div>
        {props.tab === "accounts" ? <div className="settings-content account-manager">
          <div className="account-manager-intro"><div><p className="eyebrow">PROVIDER CONNECTIONS</p><h3>Connected Accounts</h3></div><span className="account-count">{props.accounts.length.toString().padStart(2, "0")} LINKED</span></div>
          {props.locked && <div className="info-banner">Saved account tokens are encrypted. Unlock your {props.cloudSynced ? "synced" : "local"} vault to view or change connections. <button className="text-button" onClick={props.onUnlock}>UNLOCK</button></div>}
          {props.accounts.map((entry) => <article className="linked-account" key={entry.account.provider.idpId}>
            <div className="account-provider-mark">{entry.account.provider.code.slice(0, 2)}</div>
            <div className="linked-account-info"><strong>{entry.account.provider.displayName}</strong><span>{entry.account.identity.email || entry.account.identity.displayName}</span></div>
            <span className="linked-state"><i /> CONNECTED</span>
            <button className="text-button" disabled={props.locked} onClick={() => props.onRefresh(entry)}>REFRESH</button>
            <button className="text-button disconnect-link" disabled={props.locked} onClick={() => props.onDisconnect(entry)}>DISCONNECT</button>
          </article>)}
          <div className="provider-list-heading"><span>LINK AN ACCOUNT</span><button className="text-button" onClick={() => window.location.reload()}>RELOAD OPTIONS</button></div>
          {props.discoveryWarning && <p className="settings-warning">{props.discoveryWarning}</p>}
          {props.availableProviders.map((provider) => <article className="provider-option" key={provider.idpId}>
            <div><strong>{provider.displayName}</strong><small>OAuth device authorization · encrypted {props.cloudSynced ? "cross-device sync" : "local storage"}</small></div>
            <button className="button button-quiet" disabled={props.linkBusy || props.accounts.some((entry) => entry.account.provider.idpId === provider.idpId)} onClick={() => props.onConnect(provider)}>
              {props.linkBusy && props.linkChallenge?.provider.idpId === provider.idpId ? "WAITING…" : props.accounts.some((entry) => entry.account.provider.idpId === provider.idpId) ? "LINKED" : "LINK ↗"}
            </button>
          </article>)}
          {props.linkChallenge && <div className="device-code-panel">
            <div className="qr-box"><QRCodeSVG value={props.linkChallenge.challenge.verificationUriComplete} size={138} bgColor="#f4f3ed" fgColor="#171916" /></div>
            <div className="device-code-copy"><span className="field-label">ENTER THIS CODE</span><strong className="user-code">{props.linkChallenge.challenge.userCode}</strong><button className="text-button" onClick={() => void copyUserCode()}>COPY CODE ↗</button>{copyStatus && <small>{copyStatus}</small>}<a href={props.linkChallenge.challenge.verificationUriComplete || props.linkChallenge.challenge.verificationUri} target="_blank" rel="noopener noreferrer">OPEN PROVIDER VERIFICATION ↗</a><span className="polling-state"><span className="pulse-dot" /> WAITING FOR APPROVAL</span><small>The provider verification page was opened in a separate tab when available. CORS restrictions may block authorization.</small><button className="text-button" onClick={props.onCancelLink}>CANCEL SIGN-IN</button></div>
          </div>}
          <p className="settings-notice">{props.cloudSynced
            ? "Provider access and refresh tokens are encrypted in your browser before cross-device sync. Your password is never used as the encryption key directly."
            : "Provider access and refresh tokens are encrypted with your local profile password. The encryption key stays in this browser profile."} Encryption cannot protect against malicious same-origin scripts or browser extensions.</p>
        </div> : <div className="settings-content">
          <label className="setting-row"><span><strong>ACTIVE ACCOUNT</strong><small>Used for account library and new session requests.</small></span><select value={props.activeProviderIdpId} onChange={(event) => props.onActiveProvider(event.target.value)} disabled={props.accounts.length === 0 || props.locked}><option value="">No active account</option>{props.accounts.map((entry) => <option key={entry.account.provider.idpId} value={entry.account.provider.idpId}>{entry.account.provider.displayName}</option>)}</select></label>
          <label className="setting-row"><span><strong>SERVER REGION</strong><small>Measured directly from this browser when CORS permits.</small></span><select value={props.settings.region} onChange={(event) => update("region", event.target.value as StreamSettings["region"])}><option value="">Automatic region</option>{props.regions.map((region) => <option key={region.url} value={region.url}>{region.name}{region.pingMs != null ? ` · ${Math.round(region.pingMs)} ms` : ""}</option>)}</select></label>
          <div className="setting-row measure-row"><span><strong>REGION LATENCY</strong><small>Browser HEAD timing is approximate and may be CORS-blocked.</small></span><button className="button button-quiet" onClick={props.onMeasure}>MEASURE ↻</button></div>
          <label className="setting-row"><span><strong>OUTPUT RESOLUTION</strong><small>WebRTC compatibility operates in SDR.</small></span><select value={props.settings.resolution} onChange={(event) => update("resolution", event.target.value as StreamSettings["resolution"])}><option value="1280x720">720p</option><option value="1920x1080">1080p</option><option value="2560x1440">1440p</option><option value="3840x2160">4K</option></select></label>
          <label className="setting-row"><span><strong>FRAME RATE</strong><small>Higher rates depend on provider entitlement.</small></span><select value={props.settings.fps} onChange={(event) => update("fps", Number(event.target.value) as StreamSettings["fps"])}><option value={30}>30 FPS</option><option value={60}>60 FPS</option><option value={120}>120 FPS</option></select></label>
          <div className="setting-row bitrate-row"><span><strong>MAX BITRATE</strong><small>Requested ceiling for the WebRTC session.</small></span><div className="slider-control"><input type="range" min="5" max="200" value={props.settings.maxBitrateMbps} onChange={(event) => update("maxBitrateMbps", Number(event.target.value))} /><output>{props.settings.maxBitrateMbps} <small>Mb/s</small></output></div></div>
          <label className="setting-row"><span><strong>CODEC PREFERENCE</strong><small>H.264 is widely available; HEVC is browser-dependent.</small></span><select value={props.settings.codec} onChange={(event) => update("codec", event.target.value as StreamSettings["codec"])}><option value="h264">H.264</option><option value="h265">HEVC</option><option value="av1" disabled>AV1 · unavailable on compatibility transport</option></select></label>
          <div className="setting-row microphone-row"><span><strong>MICROPHONE</strong><small>Compatibility transport currently receives audio only.</small></span><button type="button" className={`toggle ${props.settings.microphoneEnabled ? "enabled" : ""}`} aria-pressed={props.settings.microphoneEnabled} onClick={() => update("microphoneEnabled", !props.settings.microphoneEnabled)}><i /></button></div>
          <section className="catalog-override">
            <button className="text-button" onClick={() => setShowCatalogOverride((shown) => !shown)}>{showCatalogOverride ? "HIDE" : "SHOW"} PUBLIC CATALOG SOURCE OVERRIDE</button>
            {showCatalogOverride && <><p className="settings-warning">This URL is used only for unauthenticated public catalog GETs. Provider tokens are never sent to it. A custom CORS relay for authenticated requests is intentionally not supported.</p><input className="form-input" type="url" placeholder="https://trusted.example/catalog.json" value={catalogUrlDraft} onChange={(event) => setCatalogUrlDraft(event.target.value)} /><button className="button button-quiet" onClick={() => {
              if (catalogUrlDraft && !catalogUrlDraft.startsWith("https://")) return;
              props.onCatalogUrl(catalogUrlDraft);
              setShowCatalogOverride(false);
            }}>SAVE PUBLIC SOURCE</button></>}
          </section>
          <p className="settings-notice">Static browser clients cannot add provider-controlled Origin/User-Agent headers. When an upstream rejects CORS, the app keeps its fixture library available instead of bypassing that policy.</p>
        </div>}
        <div className="settings-footer"><span>{props.cloudSynced ? "ACCOUNT SYNC" : "LOCAL PREFERENCE"} / {props.settings.codec.toUpperCase()} · {props.settings.fps} FPS</span><div className="button-row"><button className="button button-quiet" onClick={props.onClose}>CLOSE</button></div></div>
      </section>
    </div>
  );
}

function HudOverlay({ stats }: { stats: StreamStats | null }) {
  return <div className="hud-overlay"><p>OPENNOW / WEBRTC TELEMETRY</p><strong>{stats ? `${stats.width} × ${stats.height}` : "—"}</strong><span>{stats ? `${stats.fps.toFixed(1)} FPS` : "WAITING FOR VIDEO"}</span><span>{stats?.rttMs != null ? `${stats.rttMs.toFixed(0)} ms RTT` : "RTT —"}</span><span>{stats?.packetLossPercent != null ? `${stats.packetLossPercent.toFixed(2)}% LOSS` : "LOSS —"}</span><span>{stats ? `${stats.bitrateMbps.toFixed(1)} Mb/s` : "BITRATE —"}</span></div>;
}

export default App;
