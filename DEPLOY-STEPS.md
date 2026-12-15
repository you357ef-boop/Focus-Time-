# FocusTime — putting it online

The app is two pieces: the screens (static files, `web-dist/`) and a small API server (`server/`)
that handles sign-in, data, files, live updates, push and email. Both talk to the Supabase project.
That means a static-only host (Cloudflare Pages on its own) is not enough: something has to run the
server. Below are the two free routes that work, in the order I would pick them.

## What the deployment needs from you

1. **An account to run the server on.** Cloudflare (Workers) or Render, free tier, in your name.
   This is the only thing I cannot do without you: it is your account and your acceptance of their
   terms. Everything else is ready.
2. **The secret key and project URL.** Already in the vault and in the project. They go into the
   host's environment variables, never into the app's files and never into a chat.
3. Optional, later: a domain (a free `*.pages.dev` / `*.onrender.com` address works to start) and an
   email provider (Resend free plan) if you want verification codes emailed instead of read from the
   owner panel.

## Route A — Render (simplest, one service)

1. Create a free Render account.
2. New → Web Service → "Deploy from a Git repo" or "Public Git repo"; if you would rather not use
   Git, choose Docker/Node and upload this folder.
3. Start command: `npm install && npm start`. It serves both the API and `web-dist/`.
4. Environment variables (uploads go to Supabase Storage automatically once the project is
   configured, so nothing is lost when the host restarts):
   - `SUPABASE_URL` = the project URL
   - `SUPABASE_KEY_FILE` = path to a file containing the secret key — on Render, paste the key into a
     Secret File named `supabase-key` and set this to `/etc/secrets/supabase-key`
   - `VAPID_SUBJECT` = `mailto:<your email>`
   - optional `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`: set both to keep push subscriptions alive
     across redeploys; without them the server generates a pair on first boot and keeps it in a file
     that a free host wipes
5. Deploy. The first request may take ~30s on the free plan (it sleeps when idle).

## Route B — Cloudflare Workers (fastest, same vendor as the database)

Cloudflare Workers can run the same server, but it needs a Workers-specific entry (the current
`server/index.js` uses Node's `http` module). That is a port, not a rewrite: the request handling is
already one function. It also needs Wrangler and your Cloudflare login, so it is the route to take
when you want the app on a Cloudflare address.

1. Create a free Cloudflare account, install Wrangler, `wrangler login`.
2. Port `server/index.js` to a Worker `fetch` handler (a few hours), keep the Supabase calls as they are.
3. `wrangler deploy`, then add the secret with `wrangler secret put SUPABASE_SECRET_KEY`.

## After either route

1. Open the address. The app should show its landing page.
2. Sign in as the owner account, open the owner panel, and confirm users and entitlements load.
3. On a phone, open the address in Chrome and "Add to home screen" — the manifest, icons and service
   worker are already in `web-dist/`.
4. Tap "allow notifications" once; the server holds the VAPID keys and will send reminders.
5. Only then import the real records: `sql/seed.sql` from the migration package, and the 91 files into
   a Supabase Storage bucket, rewriting stored URLs with `files-map.csv`.

## What is already verified locally

Sign-in, every main screen, the camp room and live sync between two browsers, the owner panel with
its own password, the installable PWA (manifest + service worker), a real Web Push subscription and
delivery accepted by the push service, and the email code flow in outbox mode.
