# PING — Backend API

![Node.js](https://img.shields.io/badge/Node.js-24-339933?logo=node.js&logoColor=white)
![Express](https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=white)
![Supabase](https://img.shields.io/badge/Supabase-Postgres-3FCF8E?logo=supabase&logoColor=black)
![Socket.IO](https://img.shields.io/badge/Socket.IO-4-010101?logo=socketdotio&logoColor=white)
![Render](https://img.shields.io/badge/Hosted%20on-Render-46E3B7?logo=render&logoColor=black)

**Repository:** https://github.com/CodeJoker24/ping-backend.git  
**Live API:** https://ping-backend-f4fe.onrender.com  
**Health check:** https://ping-backend-f4fe.onrender.com/health  
**Frontend repository:** https://github.com/CodeJoker24/ping-frontend.git

---

## Overview

PING is a real-time team chat application. This repository contains the trusted Node.js backend: an Express REST API, a Socket.IO realtime layer, Supabase persistence, JWT authentication, attachment handling, and the database schema/RLS policies.

The backend is the **only** component allowed to use the Supabase service-role key. Browser clients receive only the anon/publishable key and always authenticate to this API with a PING-issued JWT.

```mermaid
flowchart LR
  Browser[React frontend] -->|REST + Bearer JWT| API[Express API]
  Browser -->|Socket.IO + JWT handshake| Realtime[Socket.IO server]
  API --> DB[(Supabase Postgres)]
  Realtime --> DB
  API --> Storage[(Supabase Storage)]
```

---

## Table of contents

- [Features](#features)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [Repository structure](#repository-structure)
- [Prerequisites](#prerequisites)
- [Local setup](#local-setup)
- [Environment variables](#environment-variables)
- [Supabase setup](#supabase-setup)
- [Database model](#database-model)
- [REST API](#rest-api)
- [Socket.IO events](#socketio-events)
- [Security model](#security-model)
- [Deployment on Render](#deployment-on-render)
- [Health and diagnostics](#health-and-diagnostics)
- [Troubleshooting](#troubleshooting)
- [Scripts](#scripts)

---

## Features

- **JWT authentication** — bcrypt password hashing, signed 7-day tokens, protected REST routes, and authenticated Socket.IO connections.
- **Channels, groups, and direct messages** — deterministic DM room IDs (`<smallerUuid>_<largerUuid>`).
- **Realtime messaging** — send, edit, delete, react to, and read messages over Socket.IO.
- **Read receipts and typing indicators** — per-user last-read timestamps and live typing state.
- **Paginated history** — `GET /api/messages/:roomId?before=&limit=` powered infinite scroll.
- **Scoped global search** — optional `roomId`; without it, allowed rooms are derived from the authenticated user's memberships, never from client-supplied room lists.
- **Attachments** — server-side uploads to a public-read Supabase Storage bucket, max 10 MB.
- **Password reset** — single-use hashed reset tokens with expirations and email delivery via Brevo.
- **Onboarding** — register/login automatically ensure the user belongs to the seeded `#general` channel.
- **Rate limiting** — distinct limits for general API, auth, password reset, and uploads.
- **CORS allowlist** — browser origins configured through `CLIENT_URL`.
- **Deny-by-default RLS** — Supabase tables are locked for anon/authenticated clients; the service role bypasses RLS server-side.

---

## Architecture

### Request pipeline

1. Express applies `trust proxy`, CORS, JSON parsing, and the general API rate limiter.
2. Public routes (`/api/auth`, `/api/password`) apply stricter, route-specific limits.
3. Protected routes run `requireAuth`, which verifies `Authorization: Bearer <token>` and sets `req.user`.
4. Route handlers derive identity from `req.user.id`; client-supplied IDs are validated or ignored.
5. Errors flow into one centralized handler that logs 5xx errors and returns safe JSON messages.

### Realtime pipeline

1. The client connects with a JWT in `socket.handshake.auth` and emits `setup`.
2. The server verifies the token and stores `socket.userId`.
3. `join_room` / `join_dm` validate membership or friendship before joining.
4. Message mutations are persisted to Supabase, then broadcast only to authorized room sockets.
5. Identity for every socket event comes from `socket.userId`, never from event payloads.

---

## Tech stack

| Layer | Technology |
|---|---|
| Runtime | Node.js |
| HTTP framework | Express 5 |
| Realtime | Socket.IO 4 |
| Database | Supabase Postgres |
| Storage | Supabase Storage |
| Auth | `jsonwebtoken`, `bcryptjs` |
| Validation | Hand-rolled middleware in `middleware/validate.js` |
| Uploads | `multer` (memory storage) |
| Email | Brevo (`@getbrevo/brevo`), with Nodemailer/Resend dependencies available |
| Config | `dotenv` |
| Logging | Structured stdout logger in `lib/logger.js` |

---

## Repository structure

```text
backend/
├── server.js                 # Express app, Socket.IO, CORS, rate limits, shutdown
├── schema.sql                # Complete schema, seed data, RLS policies, storage bucket
├── migrate.sql               # Idempotent migrations for existing databases
├── .env.example              # Safe configuration template (no real secrets)
├── lib/
│   ├── db.js                 # Centralized Supabase client; service key preferred
│   └── logger.js             # Timestamped structured logging
├── middleware/
│   ├── auth.js               # JWT Bearer verification
│   └── validate.js           # Body/query/UUID validation helpers
└── routes/
    ├── auth_routes.js        # Register, login, general-channel onboarding
    ├── password_routes.js    # Forgot/reset password
    ├── user_routes.js        # User search, profile update
    ├── channel_routes.js     # Channels, membership, leave
    ├── group_routes.js       # Groups, members, roles, delete
    ├── friend_routes.js      # Contacts
    ├── message_routes.js     # History, pagination, scoped search
    └── attachment_routes.js  # Uploads to Supabase Storage
```

---

## Prerequisites

- Node.js 20+ (Node 24 used in development)
- npm
- A Supabase project
- A Render account for production deployment
- A Brevo account if password-reset email is enabled

---

## Local setup

```powershell
cd backend
npm ci
Copy-Item .env.example .env
```

Edit `.env` with real values, then start:

```powershell
npm run dev      # nodemon
# or
npm start        # production-style start
```

The API listens on `http://localhost:4000` by default.

Verify:

```powershell
Invoke-RestMethod http://localhost:4000/health
```

Expected:

```json
{ "ok": true, "status": "healthy", "uptime": 0.123, "timestamp": "..." }
```

---

## Environment variables

Copy `.env.example` to `.env`. **Never commit `.env`.**

| Variable | Required | Description |
|---|---:|---|
| `PORT` | No | Server port. Defaults to `4000`. Render injects its own `PORT`. |
| `CLIENT_URL` | Production | Comma-separated browser origins allowed by CORS. Include the Vercel URL and local dev origins. |
| `SUPABASE_URL` | Yes | Supabase project URL. |
| `SUPABASE_ANON_KEY` | Yes | Publishable/anon key. Used only when no service key is configured. |
| `SUPABASE_SERVICE_ROLE_KEY` | Strongly recommended | Server-only secret key. Must be a real secret key; bypasses RLS. Never expose to the frontend. |
| `SUPABASE_STORAGE_BUCKET` | No | Attachment bucket name. Defaults to `attachments`. |
| `JWT_SECRET` | Yes | Long random secret used to sign PING auth tokens. Unrelated to Supabase's JWT secret. |
| `BREVO_API_KEY` | No | Enables password-reset email delivery. |
| `EMAIL_USER` | No | Sender address for password-reset email. |

### Service key rule

At boot, the server logs only the **kind** of key, never the key itself:

```text
[INFO] Supabase server key check {"kind":"secret"}
```

Accepted as `secret`:

- New Supabase keys beginning with `sb_secret_`
- Legacy JWTs whose payload has `"role":"service_role"`

Rejected:

- `sb_publishable_...`
- Legacy `anon` JWTs
- Missing key

Using a rejected key causes RLS `42501` errors on writes.

---

## Supabase setup

### Fresh database

Run `schema.sql` in the Supabase SQL Editor. It creates all tables, indexes, the storage bucket, seed rows, and RLS policies.

### Existing database

Run `migrate.sql` first, then `schema.sql`. Both are idempotent.

### Storage

`schema.sql` creates a public-read bucket named `attachments`. Uploads must go through `POST /api/attachments`; direct anonymous writes are not permitted.

### Onboarding

`schema.sql` seeds a `general` channel. Registration and login call `ensureGeneralMembership`, which adds the user to `#general` if needed.

---

## Database model

| Table | Purpose |
|---|---|
| `users` | App accounts with bcrypt hashes and profiles |
| `rooms` / `room_members` | Generic and DM rooms |
| `channels` / `channel_members` | Named public channels |
| `groups` / `group_members` | Private group chats and roles |
| `friends` | Mutual contacts |
| `messages` | Chat messages; `room_id` is channel name, group UUID, or DM pair |
| `reactions` | Emoji reactions per message/user |
| `message_reads` | Last-read timestamp per user per room |
| `password_reset_tokens` | Hashed, single-use reset tokens |

### Room ID conventions

| Room type | `messages.room_id` |
|---|---|
| Channel | Channel name, e.g. `general` |
| Group | Group UUID |
| Direct message | Two sorted user UUIDs joined by `_` |

---

## REST API

All protected routes require:

```http
Authorization: Bearer <token>
```

### Public

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/health` | Liveness and uptime |
| `POST` | `/api/auth/register` | Create account; adds user to `#general` |
| `POST` | `/api/auth/login` | Verify password; return JWT and user |
| `POST` | `/api/password/forgot-password` | Send reset email (rate limited) |
| `POST` | `/api/password/reset-password` | Redeem reset token and set new password |

### Users and contacts

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/users/search?username=` | Search usernames, excluding self |
| `PATCH` | `/api/users/me` | Update username/avatar; returns refreshed token |
| `GET` | `/api/friends/:userId` | List current user's contacts |
| `POST` | `/api/friends/add` | Add a contact by user ID |

### Channels and groups

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/channels` | Channels the authenticated user belongs to |
| `POST` | `/api/channels/create` | Create channel and join creator |
| `POST` | `/api/channels/leave` | Leave a channel |
| `GET` | `/api/channels/:channelId/members` | Members of a channel |
| `GET` | `/api/groups/:userId` | Groups the authenticated user belongs to |
| `POST` | `/api/groups/create` | Create group with selected members |
| `GET` | `/api/groups/:groupId/members` | Members of a group |
| `POST` | `/api/groups/promote` | Promote a group member |
| `DELETE` | `/api/groups/:groupId` | Delete a group (admin only) |

### Messages and attachments

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/messages/:roomId?before=&limit=` | Paginated ascending history; max `limit` 100 |
| `GET` | `/api/messages/search?q=&roomId=` | Search messages; omit `roomId` for all accessible rooms |
| `POST` | `/api/attachments` | Multipart upload; one `file` field, max 10 MB |

### Example login

```powershell
$body = @{
  email = 'you@example.com'
  password = 'your-password'
} | ConvertTo-Json

Invoke-RestMethod -Method Post `
  -Uri 'https://ping-backend-f4fe.onrender.com/api/auth/login' `
  -ContentType 'application/json' `
  -Body $body
```

### Example paginated history

```powershell
$headers = @{ Authorization = "Bearer $token" }
Invoke-RestMethod `
  -Uri 'https://ping-backend-f4fe.onrender.com/api/messages/general?limit=50' `
  -Headers $headers
```

---

## Socket.IO events

### Client → server

| Event | Payload | Description |
|---|---|---|
| `setup` | `{ ...user, token }` | Authenticate the socket |
| `join_room` | `roomId` | Join a channel/group room after membership check |
| `join_dm` | `{ otherUserId }` | Join or create a deterministic DM room |
| `leave_room` | `roomId` | Leave a room |
| `mark_read` | `{ roomId }` | Update last-read timestamp |
| `typing` | `{ roomId }` | Broadcast typing state |
| `stop_typing` | `{ roomId }` | Clear typing state |
| `send_message` | `{ roomId, content, attachment... }` | Persist and broadcast a message |
| `edit_message` | `{ messageId, content, roomId }` | Edit own message |
| `delete_message` | `{ messageId, roomId }` | Delete own message |
| `toggle_reaction` | `{ messageId, emoji, roomId }` | Toggle an emoji reaction |

### Server → client

| Event | Description |
|---|---|
| `setup_complete` | Socket authentication succeeded |
| `auth_error` | Socket authentication failed |
| `dm_ready` | DM room resolved/created |
| `room_error` | Join rejected |
| `online_users` | Current online user IDs |
| `receive_message` | New message in a joined room |
| `message_edited` | Message content changed |
| `message_deleted` | Message removed |
| `reaction_updated` | Reactions changed |
| `read_state` / `read_updated` | Read receipt updates |
| `user_typing` / `user_stop_typing` | Typing indicators |
| `message_error` | Mutation rejected |
| `channel_created` / `channel_left` | Channel membership changes |
| `friend_added` | Contact added |
| `group_created` / `group_updated` / `group_deleted` | Group changes |

---

## Security model

- Identity always comes from `req.user.id` or `socket.userId`.
- Client-supplied IDs are checked against the authenticated identity; mismatches return `403`.
- Socket room joins verify channel/group membership or mutual friendship.
- Supabase RLS is deny-by-default for anon/authenticated clients.
- The service-role key stays server-side and is never logged.
- Passwords are hashed with bcrypt; reset tokens are stored as SHA-256 hashes.
- CORS is restricted to configured origins.
- Rate limits protect auth, password reset, general API, and uploads.
- Uploads are sanitized, size-limited, MIME-checked, and path-prefixed by user ID.

---

## Deployment on Render

1. Create a **Web Service** from this repository.
2. Set the root directory to `backend`.
3. Build command:

   ```text
   npm ci
   ```

4. Start command:

   ```text
   npm start
   ```

5. Add all required [environment variables](#environment-variables).
6. Set `CLIENT_URL` to `https://ping-frontend-two.vercel.app`.
7. Set the health check path to `/health`.
8. Deploy.

After deployment, the logs should show:

```text
[INFO] Supabase server key check {"kind":"secret"}
```

If you see `publishable`, `jwt-anon`, or a missing-key warning, replace `SUPABASE_SERVICE_ROLE_KEY` in Render and deploy again.

---

## Health and diagnostics

```text
GET https://ping-backend-f4fe.onrender.com/health
```

```json
{
  "ok": true,
  "status": "healthy",
  "uptime": 354.2,
  "timestamp": "2026-12-21T00:00:00.000Z"
}
```

Useful log lines:

| Log | Meaning |
|---|---|
| `Supabase server key check {"kind":"secret"}` | Correct service key |
| `Supabase server key check {"kind":"publishable"}` | Wrong key; writes will fail |
| `SUPABASE_SERVICE_ROLE_KEY is not set` | Falling back to anon key |
| `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` | Missing `trust proxy`; already configured |

The server installs graceful shutdown handlers for `SIGTERM` and `SIGINT`.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `42501` on writes | Service key is anon/publishable | Use `sb_secret_...` in Render |
| `CORS origin not allowed` | Vercel URL missing from `CLIENT_URL` | Add it and redeploy |
| `401` on protected routes | Missing/expired token | Log in again and send `Bearer` token |
| Empty chat list | User has no room memberships | Confirm `#general` onboarding and key kind |
| Slow first request | Render free-tier cold start | Retry after ~1 minute |
| Upload rejected | File over 10 MB or unsupported MIME | Use allowed image/text/PDF/ZIP types |
| `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` | Reverse-proxy header handling | Keep `app.set('trust proxy', 1)` |

---

## Scripts

```powershell
npm start    # Start server
npm run dev  # Start with nodemon
npm run check # node --check server.js
```

---

## License

© PING contributors. All rights reserved.
