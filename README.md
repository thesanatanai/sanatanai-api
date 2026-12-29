<p align="center">
  <img src="public/logo.png" width="160" alt="Sanatan AI logo" />
</p>

<h1 align="center">Sanatan AI</h1>

<p align="center">
  <strong>The Soul of Intelligence</strong><br />
  A bilingual, dharma-focused conversational AI built with Next.js and Google Gemini.
</p>

<p align="center">
  <a href="#run-it">Get started</a> ·
  <a href="#api">API</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#layout">Layout</a>
  <a href="#tests">Tests</a> ·
  <a href="#deploying">Deploying</a>
</p>

The backend of [Sanatan AI](https://github.com/thesanatanai/sanatanai), as a separate service. It owns sign-in, profiles and memories, saved chats, and the Gemini conversation (web search, page reading and memory tools). Clients talk to it with JSON requests. Browsers get their session in HttpOnly cookies (which the site's server can read) and keep the access token in memory as a bearer token; apps use bearer tokens only.

- Express 5, TypeScript (strict, ESM), Node 22 or 24, pnpm
- Access token: short-lived JWT (HS256). Refresh token: opaque, rotated on every use, stored only as a hash
- Replies stream as server-sent events
- MongoDB (collections `users` and `chats` are the ones the Next.js app already uses) or an in-memory store for local work

## Run it

```bash
pnpm install
cp .env.example .env     # then edit it
pnpm dev                 # http://localhost:8080
```

For a first look with no database, no email and no keys, put this in `.env`:

```dotenv
STORE=memory             # forgets everything on restart
MAILER=console           # sign-in codes are printed in the log
JWT_SECRET=any-string-of-at-least-32-characters
GOOGLE_CLIENT_ID=x
GENAI=x                  # chat replies need a real Gemini key
TAVILY_API=x
```

```bash
pnpm check               # typecheck + tests
pnpm test:coverage       # with coverage thresholds
pnpm build && pnpm start # production build
```

The server refuses to start, and lists every problem at once, when the configuration is wrong. In production it also refuses `STORE=memory` and `MAILER=console`.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `NODE_ENV` | `development` | `production` turns on the strict checks above |
| `PORT` | `8080` | Port |
| `LOG_LEVEL` | `info` | pino level. Tokens, codes and credentials are never logged |
| `TRUST_PROXY` | `0` | Reverse proxies in front (1 on Vercel, Render, nginx) so limits see the visitor's IP |
| `CORS_ORIGINS` | empty | Browser origins allowed to call the API, comma separated. Listed origins may send cookies; `*` allows everyone but never cookies. Also the origins allowed to use a session cookie (CSRF check) |
| `COOKIE_DOMAIN` | empty | Bare domain the session cookies are shared with, e.g. `example.com` so `example.com` and `api.example.com` both see them. Empty = the API's own host |
| `COOKIE_SECURE` | on in production | `true` or `false`. Production refuses `false` |
| `COOKIE_SAMESITE` | `lax` | `lax`, `strict` or `none` (`none` needs secure cookies; use it only if the site and API are on different domains) |
| `BODY_LIMIT` | `20mb` | Largest JSON body (attachments are sent inline as base64) |
| `STORE` | `mongo` | `mongo` or `memory` |
| `MONGO_URI` | | Needed for `mongo`; production deployments must use a remotely reachable MongoDB host, not localhost |
| `MAILER` | `resend` | `resend` or `console` |
| `RESEND_API`, `MAIL_FROM` | | Needed for `resend` |
| `JWT_SECRET` | | At least 32 characters. `openssl rand -base64 48` |
| `ACCESS_TOKEN_TTL_SECONDS` | `900` | Access token life |
| `REFRESH_TOKEN_TTL_DAYS` | `30` | Refresh token life; every use slides it forward |
| `GOOGLE_CLIENT_ID` | | The OAuth web client id that Google ID tokens must be issued for |
| `GENAI`, `TAVILY_API` | | Gemini and Tavily keys |
| `CHAT_MODEL`, `TITLE_MODEL`, `ENHANCE_MODEL` | see `.env.example` | Models. The client cannot choose one |
| `CHAT_THINKING` | `low` | Default thinking level for chat (`minimal`, `low`, `medium`, `high`). Higher means a longer silent wait before the first letter; a client-sent level wins |
| `MAX_TOOL_CALLS` | `8` | Most chained tool calls for one message |
| `RATE_LIMIT_AUTH` | `40` | Requests per IP per 15 minutes on `/v1/auth`. `0` = off |
| `RATE_LIMIT_CHAT` | `20` | AI requests per user per minute (messages, titles and enhance share it). `0` = off |

## API

All paths start with `/v1`. Bodies are JSON. Errors are `{ "error": "message", "code": "machine_readable" }`, and invalid input is `400` with the `issues` that failed. Everything except `/v1/auth/*`, `/healthz` and `/readyz` needs the access token in `Authorization: Bearer <token>`. It is never read from a cookie.

### Sign-in

| Request | Body | Answer |
| --- | --- | --- |
| `POST /auth/google` | `{ credential, locale? }` | session |
| `POST /auth/otp/request` | `{ email }` | `{ message, newIn }` (seconds until another code may be asked for) |
| `POST /auth/otp/verify` | `{ email, otp, locale? }` | session |
| `POST /auth/refresh` | none (cookie mode) or `{ refreshToken }` (bearer mode) | session (a new refresh token: the old one is now spent) |
| `POST /auth/logout` | none, or `{ refreshToken }` | `204`, and the cookies are cleared |
| `POST /auth/confirm/code` | (access token) `{ action }` | `{ message, newIn }`, emails a code for that action |
| `POST /auth/confirm/google` | (access token) `{ action }` | `{ nonce }` for a Google sign-in that confirms that action |
| `POST /auth/logout-all` | (access token) `{ otp }` or `{ credential }` | `204`, every session of the user ends, cookies cleared |

**Two modes.** By default (browsers) the API sets one cookie and answers `{ accessToken, expiresIn, user }`:

- `refresh_token`: opaque, `Max-Age` 30 days, slides on every refresh. `HttpOnly`, `Path=/`, `SameSite=Lax` (see `COOKIE_*`).

The access token is **never a cookie**: it is in the body, so a page keeps it in memory and sends it as a bearer token. The refresh token is never in a body, so **a renewal is a plain `POST /auth/refresh` with no body**: the API reads the cookie.

Send `X-Auth-Mode: bearer` (apps) and nothing is set as a cookie: the answer is `{ tokenType: "Bearer", accessToken, expiresIn, refreshToken, user }`, and refresh and logout take `{ refreshToken }`.

A refresh that fails for good (`invalid_refresh_token`, `refresh_reused`) also clears the cookies; a lost race (`refresh_race`) does not.

**CSRF.** A request that changes something, carries our cookies, and has an `Origin` that is not in `CORS_ORIGINS` is refused with `403 bad_origin`. Calls made with a bearer header and no cookies are not forgeable from another site.

**Confirming.** `POST /auth/logout-all` and `DELETE /me` also need proof that it is really the account's owner. `action` is `logout_all` or `delete_account`, and the body is one of:

- `{ otp }`: the code emailed by `POST /auth/confirm/code` for that action. A sign-in code, or the code of the other action, does not work. A `429` with `newIn` means the earlier code for this action is still valid.
- `{ credential }`: a Google ID token of the same email address, made with the `nonce` from `POST /auth/confirm/google` for that action. Each nonce works once, for ten minutes.

A missing or wrong proof is `400` and nothing changes.

Email codes are six digits, valid ten minutes, one per two minutes. Five wrong tries lock that email for fifteen minutes. Google sign-in needs a verified email address.

### Profile

| Request | Notes |
| --- | --- |
| `GET /me` | `{ id, name, email, picture, preferredLocale, memories }` |
| `PATCH /me` | `{ name?, preferredLocale? }` (`en` or `hi`) |
| `DELETE /me` | Body `{ otp }` or `{ credential }` (see below). Deletes the account with its chats, memories and sessions. `204` |
| `GET /me/memories` | `string[]` |
| `DELETE /me/memories` | JSON body `{ memory }`, removes that one |

### Chats

| Request | Notes |
| --- | --- |
| `GET /chats` | The user's chats, newest first. A user with none gets a new empty one |
| `POST /chats` | `{ id }` of a new chat (an empty one that already exists is reused) |
| `GET /chats/:id` | `{ id, title, timestamp, messages }`. Opening a chat moves it to the top of the list |
| `PATCH /chats/:id` | `{ title?, timestamp?, messages? }` |
| `DELETE /chats/:id` | `204` |
| `GET /chats/:id/export` | The chat as a [chat file](#chat-files) (`application/zip`). An empty chat is `400 empty_chat` |
| `POST /chats/import` | Body: the bytes of a chat file (`Content-Type: application/zip`). Makes a **new** chat and answers `201 { id, title, timestamp }` |
| `POST /chats/:id/title` | `{ message }` → `{ title }` |
| `POST /enhance` | `{ message }` → `{ message }` (a better-worded prompt) |

A chat that is not the caller's is `404`, the same as one that does not exist.

### Chat files

What "Export chat" saves and "Import chat" reads: `<chat name>.sanatan`, a ZIP archive holding `chat.json`. The clients only move the file, so a chat exported from one can be imported in any other, by any account. `chat.json` looks like this:

```json
{
  "format": "sanatan-ai-chat",
  "version": 1,
  "exportedAt": "2026-12-25T06:00:00.000Z",
  "title": "About Arjuna",
  "messages": [
    { "role": "user", "parts": [{ "text": "Who is Arjuna?" }] },
    { "role": "model", "parts": [{ "text": "Arjuna is a Pandava prince." }] }
  ]
}
```

Attachments are included, as `inlineData` parts. A file that is not a chat file is `400`. A chat too large to store (15 MB once unpacked) is `413 chat_too_large`; a file over `BODY_LIMIT` is `413` too.

### Sending a message

`POST /chats/:id/messages`

```json
{ "message": { "parts": [ { "text": "Who is Arjuna?" }, { "inlineData": { "data": "<base64>", "mimeType": "text/plain" } } ] },
  "thinking": "medium",
  "persona": "Answer briefly" }
```

`persona` is optional: the user's custom instruction, up to 2000 characters. It applies to this reply only and is not stored.

`thinking` is `low`, `medium` or `high`. The answer is `text/event-stream`:

```text
data: {"type":"text","text":"Arjuna is "}

data: {"type":"text","text":"a Pandava prince."}

data: {"type":"done"}
```

A failure after the stream has started is an event, not a status: `data: {"type":"error","code":"generation_failed"|"no_answer","message":"…"}`. Lines starting with `:` are keep-alive pings every 15 seconds; skip them. When the client disconnects, the server stops the Gemini call and saves what was written so far. The finished conversation is saved by the server; the client does not send it back.

## Keeping a client signed in

**Browser (what the Sanatan AI site does):**

1. A freshly loaded page has no access token. It gets one with a bodiless `POST /auth/refresh` (`credentials: "include"`) and keeps it **in memory** (never in `localStorage` or a cookie). Only the browser spends the refresh token, because only the browser can store the new cookie atomically. The site's server never renews a session: a refresh token works once, and a server-rendered page cannot set cookies.
2. The page sends `Authorization: Bearer <token>` with `credentials: "omit"`. On a `401`, it renews with `POST /auth/refresh` (`credentials: "include"`, no body), keeps the new `accessToken`, and repeats the call once.
3. **Renew with one request at a time.** A refresh token works once. Use a lock (`navigator.locks`) for several tabs. Two renewals at the same moment spend the same token; the loser gets `401 refresh_race` (inside a ten-second grace) and must wait a moment and renew again with the newer cookie, not sign out.
4. Sign out on `401` with `invalid_refresh_token` or `refresh_reused` (a spent token came back after the grace: the whole session is revoked on purpose). Do **not** sign out on network errors, `5xx` or `429`.

**Apps:** use `X-Auth-Mode: bearer`, keep both tokens, send the access token as a bearer token, and renew a little before it ends or on a `401`, with the same rules 3 and 4.

The reference implementation is `src/utils/api.ts` in the Sanatan AI site.

## Layout

```text
src/
├── app.ts            createApp(deps): the whole Express app, built from injected parts (tested without a server)
├── server.ts         listens, shuts down gracefully
├── config.ts         environment → typed config
├── auth/             tokens, sessions, email codes, Google, mail, routes, middleware
├── users/ chats/     routes
├── ai/               Gemini loop (engine), tools, prompts, history, Panchanga, routes
├── stores/           interfaces + memory and Mongo implementations
└── lib/              errors, schemas, rate limits, logger
tests/                Vitest + supertest; fake Gemini, mailer, Google and web tools
```

## Tests

`pnpm test` runs the suite with no network, database or keys. The store contract tests run against the memory store, and against MongoDB too when you give them a throwaway database:

```bash
MONGO_TEST_URI=mongodb://127.0.0.1:27017/sanatanai_test pnpm test
```

CI runs them against a MongoDB service (`.github/workflows/ci.yml`).

## Deploying

- Set `NODE_ENV=production`, `STORE=mongo`, `MAILER=resend`, a strong `JWT_SECRET`, `CORS_ORIGINS` (your site) and `TRUST_PROXY` (number of proxies).
- Set `MONGO_URI` to the connection string for your hosted MongoDB deployment in the hosting provider's production environment variables; a localhost URI cannot be reached by a serverless function.
- **Cookies need the site and the API to be same-site**: for example `example.com` and `api.example.com` with `COOKIE_DOMAIN=example.com`. On `localhost`, any ports work. For unrelated domains use `COOKIE_SAMESITE=none` (secure cookies), or make the API same-origin with a rewrite on the site.
- Streaming needs a host that does not buffer responses and allows connections that last a minute or more. The server sends `X-Accel-Buffering: no` and a keep-alive every 15 seconds. This is not a fit for functions with short time limits.
- `GET /healthz` is the liveness check, `GET /readyz` also checks the database.
- A `Dockerfile` is included.
- Using the same MongoDB as the existing Next.js app keeps users and chats. New collections (`sessions`, `otp_codes`, `otp_attempts`) and their indexes are created by the server.
