# Shotlog security

Shotlog holds two things worth protecting: **your data** (coffees, shots, photos) and **your Claude API key**
(anyone who can use the app can spend your credits). This page explains how both are protected and what you
need to set up.

## What protects what

```
Browser ──► Cloudflare Access ──► Worker ──────────────────────► D1 / R2 / Claude API
            (login wall)          1. verifies the Access token     (key = Worker secret,
                                  2. refuses cross-site changes     never sent to the browser)
                                  3. caps AI calls per day
```

| Layer | What it stops | Where |
|---|---|---|
| **Cloudflare Access** | Anyone who isn't you reaching the app at all. Only your email can sign in (one-time code). | Cloudflare dashboard (setup in CLOUDFLARE.md §4 step 5) |
| **Token check in the Worker** | Requests that bypass or slip past Access: a preview URL you forgot to protect, a misconfigured policy, a token for another Access app, or an expired or forged token. Fails closed: if Access isn't configured, every API call is refused. | `src/worker/security.ts` → `requireAccess` |
| **Local-only bypass** | `AUTH_DISABLED=true` (for development) only works on `localhost`, so setting it by mistake can't open the deployed app. | `isLocalRequest` |
| **Cross-site request protection** | Another website you visit while signed in can't make Shotlog change data or call the AI with your login cookie. Changes must come from Shotlog's own pages, and JSON must be sent as JSON. | `sameOriginOnly`, `body()` |
| **Browser security headers** | Shotlog can't be framed by another site (clickjacking); only its own scripts run (content security policy); no referrer leaks. | `public/_headers`, `secureHeaders` |
| **API key as a Worker secret** | The key is never in GitHub, the browser or the logs. | Worker → Settings → Variables and Secrets |
| **Spend caps** | A bug or misuse can't run up a bill: 30 AI calls a day in the app, plus your Anthropic workspace limit and prepaid credits. | `AI_DAILY_CALL_LIMIT`, Anthropic Console |
| **Input validation** | Bad or hostile input: every field is checked, every database query uses bound parameters, and uploads are limited to JPEG/PNG/WebP up to 8 MB. | `schemas.ts`, `db.ts`, `images.ts` |
| **AI output is never trusted** | Text on a bag that tries to manipulate the model ("ignore instructions…"). The AI only returns schema-checked drafts that you review. Advice must change one variable within machine limits, or the built-in advice is used. AI text is displayed as plain text. | `src/worker/ai/*` |

All of these have automated tests (`tests/api/security.test.ts`, `tests/api/ai.test.ts`). The login tests use a
real signed token: valid header, valid cookie, then wrong audience, wrong issuer, expired and forged.

## Your checklist

1. **Access policy: allow only your email.** In Zero Trust → Access → Applications → the Shotlog app → Policies:
   one *Allow* policy with *Emails* = your address. Nothing else.
2. **Protect preview URLs too.** Turn on Access for both the `workers.dev` URL and the preview URLs. (The
   Worker would still refuse unauthenticated API calls on an unprotected preview, but the app shell would load.)
3. **Session length.** In the same Access app, a session of 1 week to 1 month keeps you from re-entering a code
   every day without leaving a login open forever.
4. **Your email account is the key to the door.** The one-time code goes to your email, so make sure that
   account has two-factor authentication. (Alternatively, add Google or GitHub as a login method in Zero Trust →
   Settings → Authentication, with 2FA on that account.)
5. **Copy two values into `wrangler.jsonc`:** the Access app's *Audience (AUD) tag* and your team domain
   (`<team>.cloudflareaccess.com`). These identify your Access app; they aren't secrets.
6. **API key:** created in a dedicated Anthropic workspace with a monthly spend limit, prepaid credits with
   auto-reload off, stored only as the `ANTHROPIC_API_KEY` Worker secret (CLOUDFLARE.md §6).

## If something goes wrong

| Situation | What to do |
|---|---|
| Lost phone / suspect someone has your session | Zero Trust → My Team → Users → your user → *Revoke sessions*. Then sign in again. |
| API key might have leaked | Delete it in the Anthropic Console, create a new one, paste it into the Worker secret. Check Settings → AI usage for calls you didn't make. |
| Data deleted or damaged | D1 → `shotlog` → Time Travel to restore an earlier point (about the last week on the free plan), or re-import from a JSON export. |
| Unexpected AI usage | Lower `AI_DAILY_CALL_LIMIT` in `wrangler.jsonc` (or remove the secret to switch AI off), then investigate. |

## Privacy notes

- Photos and coffee data live in your Cloudflare account (D1 and R2), and the R2 bucket is private.
- AI calls send the photos and the relevant coffee and shot details to Anthropic's API, and nothing else.
  As far as I know, Anthropic's commercial terms say API data isn't used to train models by default; check their
  current policy if that matters to you.
- Exports (JSON/CSV) contain everything. Treat the files like the data itself.
