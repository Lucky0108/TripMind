# Trip delete, accounts, and guest mode

**Date:** 2026-11-19  
**Status:** Approved for implementation planning  
**Stack:** React/Vite, Express, SQLite, Socket.IO (unchanged)

## Goal

1. Let users delete a selected trip (sidebar + detail), with confirmation, and never while planning.
2. Add email/password accounts so each person only sees their own trips.
3. Support guest use: plan without logging in, keep a local copy, optionally claim trips into an account; unclaimed server guest trips expire after a TTL.

## Non-goals

- OAuth / magic links / email verification
- Soft-delete / archive / undo toast
- Aborting an in-flight planning run (delete is blocked while `status === 'planning'`)
- Multi-device sync for guest localStorage
- Changing the agent/tool planning loop itself

## Ship order

Two slices in one initiative:

1. **Delete trip** under the current global trip model (API + UI + tests).
2. **Auth + ownership + guest/claim/TTL**, then tighten delete and list/get/plan to owner-or-guest-token checks.

---

## Slice 1 — Delete trip

### Behavior

- Delete available in the **sidebar trip list** and on the **trip detail** view.
- Confirmation: `window.confirm('Delete this trip? This cannot be undone.')`.
- Disabled / unavailable when `status === 'planning'`.
- After delete: remove from list; if that trip was active, return to home and clear active state; leave the Socket.IO trip room.

### API / store

- `store.deleteTrip(id)` → `DELETE FROM trips WHERE id=?`.
- Related rows already use `ON DELETE CASCADE` (messages, runs, agent_events, itinerary_versions).
- `DELETE /api/trips/:id`
  - `404` if missing
  - `409` if `status === 'planning'`
  - `204` on success

### UI

- Sidebar: trash control on each eligible row; click must not open the trip (`stopPropagation`).
- Detail: “Delete trip” in top actions; hidden or disabled while planning.

### Tests

- Delete removes trip and cascaded rows.
- Delete while planning returns `409` and leaves data intact.

---

## Slice 2 — Accounts, ownership, guest

### Approach

Cookie sessions + nullable `user_id` on trips (no external auth provider). Passwords hashed with `bcryptjs`. Session id in an **httpOnly** `SameSite=Lax` cookie.

### Data model

**New tables**

- `users`: `id`, `email` (unique), `password_hash`, `created_at`
- `sessions`: `id`, `user_id`, `expires_at`, `created_at`

**Trip columns**

- `user_id` — nullable FK to `users`
- `guest_expires_at` — set when `user_id` is null (default: now + 7 days)
- `guest_token_hash` — hash of a random guest access token issued at create time for unowned trips

Logged-in creates always set `user_id` and leave guest fields null. Guest creates set `user_id` null, TTL, and token hash.

### Auth API

- `POST /api/auth/register` — email + password → create user, create session, set cookie
- `POST /api/auth/login` — email + password → session cookie
- `POST /api/auth/logout` — clear session
- `GET /api/auth/me` — current user or `{ user: null }`

Tighter rate limits on register/login. Existing IP rate limits remain on plan routes.

### Trip access rules

| Actor | List | Get / plan / events / socket join | Delete |
| --- | --- | --- | --- |
| Logged-in owner | Own trips only | Own trips | Own trips; `409` if planning |
| Guest (token) | Client localStorage ids only (server has no guest list endpoint of all guests) | Unowned trip + valid guest token + not expired | Same; also remove local snapshot |
| Other / missing token | Empty / forbidden | `401` if no credentials; `403` if wrong owner/token | same |

Guest access token is returned once on create (and kept in localStorage with the snapshot). It is sent on subsequent guest requests (e.g. `X-Guest-Token` header). UUID alone is not sufficient.

### Guest local storage

- Key: `tripmind.guest.trips` — map/array of full trip snapshots plus `guestAccessToken` per id.
- On each successful create/load/update while guest, upsert the snapshot.
- Sidebar for guests reads this list; opening prefers local data and refreshes from the server when the guest row is still within TTL.
- Banner: trips stay on this device until saved to an account.

### Claim flow

- After login/register, if localStorage has guest trips, prompt once: **Save guest trips to my account** (skippable).
- `POST /api/trips/claim` with `{ trips: [{ id, guestAccessToken }, ...] }`
  - For each: must be unowned, not expired, token match → set `user_id`, clear guest TTL/token fields
  - Client clears claimed ids from localStorage
- Skip leaves guest snapshots local-only; claim remains available until server TTL expires.

### Guest server lifecycle

- Unowned rows remain until claimed or `guest_expires_at` passes.
- Purge expired unclaimed trips on startup and on a light periodic/on-list sweep (cascade delete).
- If localStorage still has an expired trip: show local-only view; no server replan until claimed/recreated.

### UI (auth)

- Default mode: **guest** (no forced login).
- Header/sidebar: Log in / Sign up; when authenticated, show email + Log out.
- Logged-in sidebar: API-backed own trips only.
- Delete controls remain in sidebar + detail, with the same confirmation and planning guard, now ownership-aware.

### Migration of existing trips

- Existing rows: `user_id = null`.
- Set `guest_expires_at = now + 7 days`.
- Do not invent guest tokens for old rows the client never received — they become unlistable via the public list (list is no longer global). They expire via TTL unless an operator claims them manually. Document this breaking change in README briefly.

### Socket.IO

- `join-trip` must enforce the same owner-or-valid-guest-token rules as HTTP get. Reject unauthorized joins.

### Security summary

- bcryptjs password hashes; httpOnly session cookies
- Guest token hashed at rest; plaintext only in create response + client storage
- Claim requires matching tokens for still-unowned, non-expired trips
- Rate-limit auth endpoints
- No cross-user list/get/delete

### Tests (slice 2)

- Register / login / logout / me; bad password rejected
- User A cannot list/get/delete User B’s trip
- Guest create returns token; without token → denied; with token → ok
- Claim transfers ownership and clears TTL; second claim fails
- Delete while planning → `409`; successful delete cascades
- Expired guest purge removes server row

---

## Error contract (shared)

| Case | Status |
| --- | --- |
| Trip missing | `404` |
| Not authenticated (no session / no guest token) | `401` |
| Authenticated but wrong owner / bad guest token | `403` |
| Planning in progress (delete) | `409` |
| Validation (auth/claim body) | `400` |
| Duplicate email on register | `409` |

---

## Open implementation notes

- Use `bcryptjs` for password hashing; no heavy auth framework.
- Keep UI confirmation as `window.confirm` — no new modal system in this initiative.
- Update `.env.example` / README for session secret if one is introduced (`SESSION_SECRET`).
