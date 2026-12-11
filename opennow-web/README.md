# OpenNOW Web

OpenNOW Web is a static React + TypeScript client built with Vite. It lives alongside the existing
Qt desktop application and Rust services and does not modify or replace them. The production build
contains no application server and uses Vite's relative `./` base path for subdirectory hosting.

## Requirements and local development

- Node.js 20 or newer and npm
- A modern browser with Web Crypto, IndexedDB, and WebRTC

From `opennow-web/`:

```sh
npm install
npm run dev
```

Open <http://127.0.0.1:6767>. The development server binds to loopback and uses a strict port, so it
fails instead of silently choosing another port if 6767 is busy.

## Supabase setup: email OTP and cross-device account sync

Supabase is optional. Without its environment variables, the app provides a local-only demo signup
with a six-digit verification code shown in a developer preview banner. Demo users and provider
vaults stay in that browser and do not sync.

To enable Supabase:

1. Create a Supabase project and enable email/password sign-in in **Authentication → Providers**.
   Keep email confirmation enabled.
2. In **Authentication → Email Templates → Confirm signup**, use the six-digit token variable
   `{{ .Token }}` in the message (not only the confirmation link). Configure the email provider and
   token expiry to match your deployment requirements.
3. Run [`supabase/schema.sql`](./supabase/schema.sql) in the Supabase SQL editor. It creates a
   per-user encrypted vault row and enables Row-Level Security policies restricting access to
   `auth.uid()`. The table contains ciphertext, its random KDF salt/IV, and the active provider ID;
   it does not store provider OAuth tokens as plaintext.
4. Copy [`.env.example`](./.env.example) to `.env.local` in `opennow-web/`, then set the project's
   **Project URL** and **publishable/anon key**:

   ```dotenv
   VITE_SUPABASE_URL=https://YOUR_PROJECT.supabase.co
   VITE_SUPABASE_ANON_KEY=YOUR_PUBLIC_ANON_KEY
   ```

   Never put a Supabase service-role key in this static app. Vite embeds `VITE_*` values into the
   public build; only the public anon key belongs here.
5. Build and deploy the static output. Add your actual site URL to Supabase's allowed site/redirect
   URL settings. The app verifies the OTP in-place and does not require an OAuth redirect.

The app encrypts provider account data in the browser with AES-GCM. A PBKDF2 key is derived from
the account password and the vault salt; the password-derived key is not sent to Supabase. On a
returning browser, a non-extractable key can be cached in IndexedDB. On another device, signing in
with the same password unlocks and downloads the synced vault. Account settings and favorites are
also cached locally; the provider vault and active provider selection are synced.

Changing the Supabase password outside the app does not re-encrypt an existing vault. Before
changing it, disconnect/export is not currently supported; keep the old password available so you
can unlock the existing encrypted vault. If you lose that password, the encrypted provider tokens
cannot be recovered from Supabase.

## Build, test, and deploy

Run from `opennow-web/`:

```sh
npm run typecheck
npm test
npm run build
```

Vite writes the static site to `client/dist`. Deploy the contents of that directory to GitHub Pages,
Cloudflare Pages, Netlify, or another static host. For GitHub Pages, configure the project base path
as needed by the host; the generated asset links are relative.

## Provider access and browser CORS

OAuth, provider catalogs, region discovery, and CloudMatch requests are direct browser requests.
Provider CORS rules may block them. The app displays a CORS/network warning and keeps the demo
catalog and settings available; it cannot set provider-controlled `Origin`/`User-Agent` headers or
grant the browser additional cross-origin permissions.

The optional Worker at [`worker/public-catalog-relay.js`](./worker/public-catalog-relay.js) fetches
one fixed, unauthenticated public NVIDIA catalog. It accepts only GET/HEAD/OPTIONS and never forwards
cookies or authorization headers. Its URL can be set as the public catalog source in Settings.
There is deliberately no arbitrary relay or extension that rewrites CORS headers: forwarding
provider OAuth tokens to a user-configured endpoint would expose credentials.

## Streaming limitations

The browser client implements the WebRTC compatibility signaling and input path. It does not
implement NVIDIA's native NVST transport. OAuth device authorization, signaling, CloudMatch, and
direct ICE may still be blocked by provider policy, browser CORS, or network topology. A successful
static build does not verify upstream access or guarantee that a provider can establish a playable
browser stream.
