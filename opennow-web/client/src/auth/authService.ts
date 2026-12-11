import { createClient, type Session, type SupabaseClient, type User } from "@supabase/supabase-js";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim() ?? "";
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim() ?? "";
let rememberSession = true;

const sessionStorageAdapter = {
  getItem(key: string): string | null {
    return localStorage.getItem(key) ?? sessionStorage.getItem(key);
  },
  setItem(key: string, value: string): void {
    const destination = rememberSession ? localStorage : sessionStorage;
    const other = rememberSession ? sessionStorage : localStorage;
    other.removeItem(key);
    destination.setItem(key, value);
  },
  removeItem(key: string): void {
    localStorage.removeItem(key);
    sessionStorage.removeItem(key);
  },
};

export const supabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

export const supabaseClient: SupabaseClient | null = supabaseConfigured
  ? createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        autoRefreshToken: true,
        detectSessionInUrl: false,
        persistSession: true,
        storage: sessionStorageAdapter,
      },
    })
  : null;

function requireClient(): SupabaseClient {
  if (!supabaseClient) throw new Error("Supabase is not configured for this static build.");
  return supabaseClient;
}

function throwOnError(error: { message: string } | null): void {
  if (error) throw new Error(error.message);
}

export async function signUpWithEmail(email: string, password: string): Promise<void> {
  const { data, error } = await requireClient().auth.signUp({
    email: email.trim().toLowerCase(),
    password,
  });
  throwOnError(error);
  if (data.session || data.user?.email_confirmed_at) {
    await requireClient().auth.signOut();
    throw new Error("Email confirmation is disabled in this Supabase project. Enable email confirmation and use a {{ .Token }} email template.");
  }
}

export async function verifyEmailOtp(email: string, token: string): Promise<{ user: User; session: Session }> {
  const { data, error } = await requireClient().auth.verifyOtp({
    email: email.trim().toLowerCase(),
    token: token.replace(/\D/g, ""),
    type: "email",
  });
  throwOnError(error);
  if (!data.user || !data.session || !data.user.email_confirmed_at) {
    throw new Error("Supabase did not return a confirmed user session. Check the email OTP template and verification settings.");
  }
  return { user: data.user, session: data.session };
}

export async function resendEmailOtp(email: string): Promise<void> {
  const { error } = await requireClient().auth.resend({
    email: email.trim().toLowerCase(),
    type: "signup",
  });
  throwOnError(error);
}

export async function signInWithEmail(email: string, password: string): Promise<{ user: User; session: Session }> {
  const { data, error } = await requireClient().auth.signInWithPassword({
    email: email.trim().toLowerCase(),
    password,
  });
  throwOnError(error);
  if (!data.user || !data.session || !data.user.email_confirmed_at) {
    throw new Error("Verify your email address before signing in.");
  }
  return { user: data.user, session: data.session };
}

export async function signOutSupabase(): Promise<void> {
  const { error } = await requireClient().auth.signOut();
  throwOnError(error);
}

export async function currentSupabaseSession(): Promise<Session | null> {
  const { data, error } = await requireClient().auth.getSession();
  throwOnError(error);
  return data.session;
}

export function onSupabaseAuthChange(
  listener: (event: string, session: Session | null) => void,
): { unsubscribe(): void } {
  const { data } = requireClient().auth.onAuthStateChange(listener);
  return data.subscription;
}

export function setRememberSession(remember: boolean): void {
  rememberSession = remember;
}
