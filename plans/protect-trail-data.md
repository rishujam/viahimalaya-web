# Protect the trail data

Status: step 0 (Cloudflare rules) in progress 2026-12-14; the rest not started. Forced update only if measurement says so (user, 2026-12-14).

## Goal

Only signed-in users of the app get a trek's trail files, at a human pace. Trek photos
stay public. "Trail files" = the three per trek in the `viahimalaya` bucket:
`trek_routes/<id>.json`, `trek_pois/<id>.json`, `trek_coordinates/<id>.json`.

## Why now

Cloudflare analytics, host `assets.viahimalaya.com`, 2026-11-14 to 2026-12-14: 17.95k
requests. The app (`okhttp`, `ktor-client`) is most of it, but ~2.6k are not the app:
desktop browsers ~1.3k, headless Chrome 131 on Linux 860, `curl` 200, `Nx-zDHub` 120,
Googlebot 60. The website loads nothing from this host. All trail files together are
~156 files, so any one of these could hold a full copy. (Which paths they took: not
checked yet - Top paths / Top client IPs with the host filter.)

Today anyone can fetch any trail file with no key: the bucket is public on
`assets.viahimalaya.com` and the ids are guessable. The app's API key is in the APK.

## Design

```
new app ── Firebase token ──> viahimalaya.com/api/treks/<id>/files/<kind>
                                │ verify token, check the daily limit, log the grant
                                └─> R2 binding (bucket stays private) ──> file

old app ──────────────────────> assets.viahimalaya.com/trek_*/<id>.json
                                │ gate Worker: bots refused, rate limit per IP
                                └─> later: 410 "please update the app"

anyone ───────────────────────> assets.viahimalaya.com/trek_images/*  (public, cached)
```

One bucket, one copy of every file, uploads exactly as today.

The new app does not use the file URLs in the trek rows any more; it calls the files
endpoint by trek id. The URL columns stay (old apps read them) and `*_updated_at`
stays the cache key.

## Phase 0. Today, no code: Cloudflare rules on the assets host

Free plan: custom rules and one rate-limiting rule. viahimalaya.com → Security → WAF.

1. Custom rule "block tools on trail files", action Block:
   host is `assets.viahimalaya.com` AND path starts with `/trek_routes/`,
   `/trek_pois/` or `/trek_coordinates/` AND (user agent is empty OR contains `curl`,
   `python`, `wget`, `Go-http-client`, `Scrapy`, `HeadlessChrome`, `Nx-zDHub`, or
   matches the desktop-browser pattern `Windows NT|Macintosh|X11`).
   The app sends `ktor-client` or `okhttp`, so it is not affected. (A determined
   scraper fakes `okhttp`; this stops the casual ones.)
2. Rate-limiting rule: same host and paths, per IP, e.g. 60 requests / 10 s. A trek
   download is 3 requests, so the app never comes close.

Claude writes the exact expressions; the user adds them in the dashboard.

## Phase 1. Server (viahimalaya-web)

1. `wrangler.jsonc`: R2 binding `TREK_DATA` → bucket `viahimalaya` (read only use).
   `src/types/cloudflare-env.d.ts`: the binding's type.
2. Migration 011, `trek_file_grants`:
   `user_id text, trek_id text, first_at timestamptz, last_at timestamptz,
    count int, PRIMARY KEY (user_id, trek_id)`.
3. `src/app/api/treks/[id]/files/[kind]/route.ts` (GET):
   - `verifyFirebaseToken` (src/lib/firebaseAuth.ts, as custom-pois); 401 without it.
   - `kind` ∈ routes | pois | coordinates; `id` must exist in `treks`; else 404.
   - Limit: a trek already granted to this user is always free (re-downloads,
     refreshes). A new trek counts against **N new treks per user per day** (N to
     decide, e.g. 10) and a per-user total per month; over it → 429 with a message.
   - Upsert the grant; read `trek_<kind>/<id>.json` from `TREK_DATA`; return it with
     `Cache-Control: private, no-store` (no edge caching of per-user responses).
4. Monitoring SQL (`database/trek-file-grants.sql`): users by new treks per day, users
   near the limit, users with grants for most of the catalogue.

## Phase 2. App (viahimalaya-mobile)

1. `TrekRepositoryImpl`: routes, POI and coordinate fetches go to the files endpoint
   with the Firebase ID token (the `CustomPoiRepositoryImpl` pattern), for download,
   detail view and the refresh of downloaded treks. 401 → refresh the token once and
   retry; 429 → "Daily download limit reached. Try again tomorrow."
2. Analytics: `download_failed` reason `limit` and `auth`.
3. Not signed in (if the app allows it): ask to sign in before a download.

## Phase 3. Gate Worker on assets.viahimalaya.com

A small separate Worker (`viahimalaya-assets`), bound to the same bucket, attached to
`assets.viahimalaya.com` in place of the bucket's public custom domain:

- `trek_images/*`: served as today, cached at the edge.
- `trek_routes|trek_pois|trek_coordinates/*`: served (old apps), with the Phase 0 bot
  checks in code, until the switch below; then **410** with "update the app".

Switching the domain from the bucket to the Worker takes a minute of the user's time
in the dashboard; Claude gives the exact steps when it is ready.

## Rollout

1. Phase 0 rules (any day).
2. Phase 1 deploy, then the app release with Phase 2.
3. app-config `latest_version` = the new version → soft update prompt.
4. When GA4 shows most users on it (a few weeks): `min_version` → forced update.
5. Phase 3 switch to 410 for trail files on the assets host. Photos unaffected.

## Cost

Requests at today's level: ~1k trail-file requests a day, well inside the Workers and
R2 free allowances (100k Worker requests a day; 10M R2 reads a month). No new paid
product. Not Zero Trust.

## Licence

Trails come from OpenStreetMap (ODbL). Access control (sign-in, limits) is fine. The
files themselves are not encrypted - ODbL limits technical locks on derived data unless
an unlocked copy is also offered - and the app keeps its OSM attribution.

## Later (optional)

- Play Integrity token on the files endpoint: proves the request comes from the real
  app on a real phone.
- A hidden per-user marker in served files, to trace a leaked copy to an account.
- Encrypt trail files on the phone with an Android Keystore key.

## Decisions for the user

- N, the daily limit of new treks per user (suggest 10), and a monthly cap (suggest 30).
- Whether the app can be used without signing in today (then downloads need sign-in).
