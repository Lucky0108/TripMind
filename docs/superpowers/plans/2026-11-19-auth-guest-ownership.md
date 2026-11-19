# Auth, Guest Mode, and Trip Ownership Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add email/password accounts with httpOnly sessions, per-user trip ownership, guest planning with localStorage snapshots + guest access tokens, claim-into-account, and TTL purge of unclaimed guest trips.

**Architecture:** SQLite `users`/`sessions` plus trip columns `user_id`, `guest_expires_at`, `guest_token_hash`. Express auth routes set a session cookie (`credentials: true` CORS). Trip HTTP + Socket.IO require owner session or matching guest token. Guests mirror trips into `localStorage` key `tripmind.guest.trips` and can `POST /api/trips/claim` after login.

**Tech Stack:** Express, better-sqlite3, bcryptjs, cookie-parser, React, localStorage, node:test

**Spec:** `docs/superpowers/specs/2026-11-19-trip-delete-auth-guest-design.md` (Slice 2)  
**Depends on:** `docs/superpowers/plans/2026-11-19-trip-delete.md` completed (delete route exists)

## Global Constraints

- Passwords: `bcryptjs` only (no plaintext)
- Session cookie: httpOnly, `SameSite=Lax`, name `tripmind_sid`
- Guest TTL: 7 days; purge on startup + when listing for a user
- Guest header: `X-Guest-Token`
- Errors: `401` missing credentials; `403` wrong owner/token; `409` duplicate email or delete-while-planning
- Default UX: guest (no forced login)
- Confirm delete copy unchanged from delete plan
- Add `SESSION_SECRET` to `.env.example` (used to HMAC guest tokens or as cookie signing salt — implement guest tokens as `randomUUID()` plaintext to client + `sha256` hash at rest; session ids as `randomUUID()`)

## File map

| File | Responsibility |
| --- | --- |
| `server/db.js` | Schema migrations, users/sessions/trip ownership helpers, purge |
| `server/auth.js` | Password hash/verify, session create/destroy, `requireUser` helpers |
| `server/access.js` | Resolve actor + authorize trip access |
| `server/tripHttp.js` | Extend delete + add claim; keep delete ownership-aware |
| `server/index.js` | Auth routes, cookie/cors credentials, protect trip routes, socket auth |
| `src/ui/guestStorage.js` | localStorage read/write/remove for guest trips |
| `src/ui/App.jsx` | Auth UI, guest banner, claim prompt, token headers, dual list sources |
| `src/style.css` | Auth form + guest banner styles |
| `tests/auth.test.js` | Auth + ownership + guest + claim + purge |
| `.env.example` / `README.md` | `SESSION_SECRET`, ownership breaking change |

---

### Task 1: Schema + user/session/trip ownership store APIs

**Files:**
- Modify: `server/db.js`
- Create: `tests/auth.test.js`

**Interfaces:**
- Produces:
  - `store.createUser({ email, passwordHash }) → { id, email, createdAt }`
  - `store.findUserByEmail(email) → user | null`
  - `store.findUserById(id) → user | null`
  - `store.createSession(userId, { days = 14 }) → { id, userId, expiresAt }`
  - `store.getSession(id) → { id, userId, expiresAt } | null`
  - `store.deleteSession(id) → void`
  - `store.createTrip({ request, preferences, userId? })` — if `userId`, owned; else guest fields set; returns trip **without** token hash; caller gets plaintext token separately
  - Better: `createTrip` returns `{ trip, guestAccessToken? }`
  - `store.listTripsForUser(userId)`
  - `store.claimTrips(userId, items: [{ id, guestAccessToken }]) → { claimed: string[], skipped: [...] }`
  - `store.purgeExpiredGuestTrips(now = new Date()) → number`
  - `store.hashGuestToken(token) → string` (sha256 hex)
  - Trip parse includes `userId`, `guestExpiresAt` (camelCase); never expose `guest_token_hash` / `password_hash` on trip JSON

- [ ] **Step 1: Write failing tests**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../server/db.js';

function tmpStore() {
  const file = path.join(os.tmpdir(), `tripmind-auth-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
  return { file, store: createStore(file), cleanup: () => fs.unlinkSync(file) };
}

test('createUser and findUserByEmail', () => {
  const { store, cleanup } = tmpStore();
  const user = store.createUser({ email: 'a@example.com', passwordHash: 'hash' });
  assert.equal(user.email, 'a@example.com');
  assert.equal(store.findUserByEmail('a@example.com').id, user.id);
  cleanup();
});

test('guest createTrip sets TTL and returns guestAccessToken; owned create does not', () => {
  const { store, cleanup } = tmpStore();
  const guest = store.createTrip({ request: 'Quiet two days in Porto with coffee walks.', preferences: {} });
  assert.ok(guest.guestAccessToken);
  assert.ok(guest.trip.guestExpiresAt);
  assert.equal(guest.trip.userId, null);
  assert.equal(guest.trip.guestTokenHash, undefined);
  const user = store.createUser({ email: 'b@example.com', passwordHash: 'h' });
  const owned = store.createTrip({ request: 'Quiet two days in Lisbon with pastries.', preferences: {}, userId: user.id });
  assert.equal(owned.guestAccessToken, undefined);
  assert.equal(owned.trip.userId, user.id);
  assert.equal(owned.trip.guestExpiresAt, null);
  cleanup();
});

test('purgeExpiredGuestTrips deletes only expired unowned trips', () => {
  const { store, cleanup } = tmpStore();
  const { trip } = store.createTrip({ request: 'Long enough request for a guest trip plan.', preferences: {} });
  store.db.prepare('UPDATE trips SET guest_expires_at=? WHERE id=?').run('2000-01-01T00:00:00.000Z', trip.id);
  assert.equal(store.purgeExpiredGuestTrips(), 1);
  assert.equal(store.getTrip(trip.id), null);
  cleanup();
});
```

- [ ] **Step 2: Run tests — expect FAIL**

Run: `node --test tests/auth.test.js`

- [ ] **Step 3: Implement schema + methods in `server/db.js`**

After existing `CREATE TABLE` exec, add migrations:

```js
database.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`);

const tripCols = database.prepare(`PRAGMA table_info(trips)`).all().map((c) => c.name);
if (!tripCols.includes('user_id')) {
  database.exec(`ALTER TABLE trips ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE SET NULL`);
}
if (!tripCols.includes('guest_expires_at')) {
  database.exec(`ALTER TABLE trips ADD COLUMN guest_expires_at TEXT`);
}
if (!tripCols.includes('guest_token_hash')) {
  database.exec(`ALTER TABLE trips ADD COLUMN guest_token_hash TEXT`);
}
// One-time: existing rows without owner get a TTL if guest_expires_at IS NULL AND user_id IS NULL
database.prepare(`
  UPDATE trips
  SET guest_expires_at = COALESCE(guest_expires_at, datetime('now', '+7 days'))
  WHERE user_id IS NULL AND guest_token_hash IS NULL
`).run();
```

Update `parse` to map:

```js
userId: row.user_id ?? null,
guestExpiresAt: row.guest_expires_at ?? null,
```

and strip `user_id`, `guest_expires_at`, `guest_token_hash` from the spread (or delete after).

Implement createTrip return shape `{ trip, guestAccessToken }`. Update **all** existing callers in `server/index.js` and tests that used `createTrip` returning a trip directly.

Helper:

```js
import { createHash, randomUUID } from 'node:crypto';

function hashGuestToken(token) {
  return createHash('sha256').update(token).digest('hex');
}
```

Guest create:

```js
const guestAccessToken = randomUUID();
const guestExpiresAt = new Date(Date.now() + 7 * 864e5).toISOString();
// INSERT including user_id NULL, guest_expires_at, guest_token_hash = hashGuestToken(guestAccessToken)
```

Owned create: `user_id` set, guest columns null.

- [ ] **Step 4: Fix call sites broken by `{ trip, guestAccessToken }` return**

In `server/index.js` POST `/api/trips`:

```js
const created = store.createTrip({ ...parsed.data, userId: req.user?.id || null });
res.status(201).json({
  trip: created.trip,
  ...(created.guestAccessToken ? { guestAccessToken: created.guestAccessToken } : {}),
});
```

(req.user wired in Task 3; for now pass `userId: null` until auth middleware exists — or accept optional and default null.)

Update any tests calling `createTrip` to use `.trip`.

- [ ] **Step 5: Run tests — expect PASS for Task 1 cases**

Run: `node --test tests/auth.test.js tests/gaps.test.js tests/delete.test.js tests/agent.test.js`

- [ ] **Step 6: Commit**

```bash
git add server/db.js server/index.js tests/auth.test.js tests/gaps.test.js tests/delete.test.js
git commit -m "feat: add users, sessions, and guest ownership columns"
```

---

### Task 2: Auth helpers + HTTP auth routes

**Files:**
- Create: `server/auth.js`
- Modify: `server/index.js`
- Modify: `package.json` (add `bcryptjs`, `cookie-parser`)
- Modify: `tests/auth.test.js`
- Modify: `.env.example`

**Interfaces:**
- `hashPassword(password) → Promise<string>`
- `verifyPassword(password, hash) → Promise<boolean>`
- `attachAuth(app, store)` registers routes + `req.user` middleware
- Cookie: `tripmind_sid=<sessionId>; HttpOnly; Path=/; SameSite=Lax` (+ `Secure` when `NODE_ENV=production`)
- Routes:
  - `POST /api/auth/register` body `{ email, password }` min password 8
  - `POST /api/auth/login`
  - `POST /api/auth/logout`
  - `GET /api/auth/me` → `{ user: { id, email } | null }`

- [ ] **Step 1: Install deps**

```bash
npm install bcryptjs cookie-parser
```

- [ ] **Step 2: Write failing auth HTTP tests**

```js
import express from 'express';
import cookieParser from 'cookie-parser';
import { attachAuth } from '../server/auth.js';

async function withAuthApp(store) {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  attachAuth(app, store);
  const server = app.listen(0);
  const port = server.address().port;
  return {
    server,
    port,
    async api(path, { method = 'GET', body, cookie } = {}) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(cookie ? { cookie } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const setCookie = res.headers.getSetCookie?.() || [];
      const data = res.status === 204 ? null : await res.json().catch(() => ({}));
      return { status: res.status, data, setCookie };
    },
  };
}

test('register + me + logout round trip', async () => {
  const { store, cleanup } = tmpStore();
  const { server, api } = await withAuthApp(store);
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: { email: 'c@example.com', password: 'password123' },
  });
  assert.equal(reg.status, 201);
  const cookie = reg.setCookie[0].split(';')[0];
  const me = await api('/api/auth/me', { cookie });
  assert.equal(me.data.user.email, 'c@example.com');
  const bad = await api('/api/auth/login', {
    method: 'POST',
    body: { email: 'c@example.com', password: 'wrong-password' },
  });
  assert.equal(bad.status, 401);
  await api('/api/auth/logout', { method: 'POST', cookie });
  const me2 = await api('/api/auth/me', { cookie });
  assert.equal(me2.data.user, null);
  server.close();
  cleanup();
});

test('duplicate email returns 409', async () => {
  const { store, cleanup } = tmpStore();
  const { server, api } = await withAuthApp(store);
  await api('/api/auth/register', { method: 'POST', body: { email: 'd@example.com', password: 'password123' } });
  const again = await api('/api/auth/register', { method: 'POST', body: { email: 'd@example.com', password: 'password123' } });
  assert.equal(again.status, 409);
  server.close();
  cleanup();
});
```

- [ ] **Step 3: Implement `server/auth.js`**

```js
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';

const authSchema = z.object({
  email: z.string().email().max(320),
  password: z.string().min(8).max(200),
});

export async function hashPassword(password) {
  return bcrypt.hash(password, 10);
}
export async function verifyPassword(password, hash) {
  return bcrypt.compare(password, hash);
}

function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: process.env.NODE_ENV === 'production',
  };
}

export function attachAuth(app, store) {
  const authLimiter = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: true, legacyHeaders: false });

  app.use(async (req, _res, next) => {
    req.user = null;
    const sid = req.cookies?.tripmind_sid;
    if (!sid) return next();
    const session = store.getSession(sid);
    if (!session || new Date(session.expiresAt) < new Date()) {
      if (session) store.deleteSession(sid);
      return next();
    }
    req.user = store.findUserById(session.userId);
    req.sessionId = sid;
    next();
  });

  app.post('/api/auth/register', authLimiter, async (req, res) => {
    const parsed = authSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid email or password' });
    if (store.findUserByEmail(parsed.data.email.toLowerCase())) {
      return res.status(409).json({ error: 'An account with that email already exists.' });
    }
    const passwordHash = await hashPassword(parsed.data.password);
    const user = store.createUser({ email: parsed.data.email.toLowerCase(), passwordHash });
    const session = store.createSession(user.id);
    res.cookie('tripmind_sid', session.id, { ...sessionCookieOptions(), expires: new Date(session.expiresAt) });
    res.status(201).json({ user: { id: user.id, email: user.email } });
  });

  app.post('/api/auth/login', authLimiter, async (req, res) => {
    const parsed = authSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid email or password' });
    const user = store.findUserByEmail(parsed.data.email.toLowerCase());
    if (!user || !(await verifyPassword(parsed.data.password, user.passwordHash))) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    const session = store.createSession(user.id);
    res.cookie('tripmind_sid', session.id, { ...sessionCookieOptions(), expires: new Date(session.expiresAt) });
    res.json({ user: { id: user.id, email: user.email } });
  });

  app.post('/api/auth/logout', (req, res) => {
    if (req.sessionId) store.deleteSession(req.sessionId);
    res.clearCookie('tripmind_sid', sessionCookieOptions());
    res.json({ ok: true });
  });

  app.get('/api/auth/me', (req, res) => {
    res.json({ user: req.user ? { id: req.user.id, email: req.user.email } : null });
  });
}
```

Wire in `server/index.js`:

```js
import cookieParser from 'cookie-parser';
import { attachAuth } from './auth.js';

app.use(cors({ origin: clientOrigin, credentials: true }));
app.use(cookieParser());
attachAuth(app, store);
store.purgeExpiredGuestTrips();
```

Add to `.env.example`:

```
SESSION_SECRET=change-me
```

(Document that session ids are random UUIDs; `SESSION_SECRET` reserved for future signed cookies — or omit if unused. Prefer documenting guest TTL and credentials CORS in README instead if secret unused. **If unused, do not add a dead env var** — skip `SESSION_SECRET` unless you sign cookies.)

- [ ] **Step 4: Run auth tests — PASS**

Run: `node --test tests/auth.test.js`

- [ ] **Step 5: Commit**

```bash
git add package.json package-lock.json server/auth.js server/index.js tests/auth.test.js .env.example README.md
git commit -m "feat: add email/password auth with session cookies"
```

---

### Task 3: Trip access control + claim + ownership-aware delete/list/get/plan

**Files:**
- Create: `server/access.js`
- Modify: `server/tripHttp.js`
- Modify: `server/index.js`
- Modify: `tests/auth.test.js`

**Interfaces:**
- `authorizeTrip(store, trip, { user, guestToken }) → 'allow' | '401' | '403' | '404'`
  - missing trip → treat as 404 at route
  - owned trip: allow only if `user?.id === trip.userId`
  - guest trip: allow if token hashes match AND not expired; else 401 if no token, 403 if bad token/expired
- `registerTripDeleteRoute` checks authorize then planning then delete
- `GET /api/trips` → if `req.user` then `listTripsForUser`; else `[]` (guests use localStorage)
- `POST /api/trips/claim`
- Plan/get/events require authorize

- [ ] **Step 1: Failing tests for ownership**

```js
test('user A cannot get or delete user B trip', async () => {
  // register A and B on full mini-app with trip routes + auth
  // create trip as A, try get/delete as B → 403
});

test('guest token required for guest trip get; claim transfers ownership', async () => {
  // create guest trip via POST
  // GET without token → 401
  // GET with X-Guest-Token → 200
  // login, POST /api/trips/claim, then list contains trip; guest fields cleared
  // second claim → skipped / 200 with skipped ids
});
```

Implement a `withFullApp(store)` helper that mounts auth + trip routes like production.

- [ ] **Step 2: Implement `server/access.js`**

```js
export function authorizeTrip(store, trip, { user = null, guestToken = null } = {}) {
  if (!trip) return '404';
  if (trip.userId) {
    if (!user) return '401';
    if (user.id !== trip.userId) return '403';
    return 'allow';
  }
  if (!guestToken) return '401';
  if (trip.guestExpiresAt && new Date(trip.guestExpiresAt) < new Date()) return '403';
  const row = store.db.prepare('SELECT guest_token_hash AS hash FROM trips WHERE id=?').get(trip.id);
  if (!row?.hash || row.hash !== store.hashGuestToken(guestToken)) return '403';
  return 'allow';
}

export function guestTokenFromReq(req) {
  return req.get('x-guest-token') || req.body?.guestAccessToken || null;
}
```

- [ ] **Step 3: Protect routes in `server/index.js` / `tripHttp.js`**

Pattern for get:

```js
app.get('/api/trips/:id', (req, res) => {
  const trip = store.getTrip(req.params.id);
  if (!trip) return res.status(404).json({ error: 'Trip not found' });
  const decision = authorizeTrip(store, trip, { user: req.user, guestToken: guestTokenFromReq(req) });
  if (decision === '401') return res.status(401).json({ error: 'Authentication required' });
  if (decision === '403') return res.status(403).json({ error: 'Not allowed to access this trip' });
  res.json({ trip, messages: store.messages(trip.id), events: store.events(trip.id) });
});
```

Same for plan, events, delete.

List:

```js
app.get('/api/trips', (req, res) => {
  store.purgeExpiredGuestTrips();
  if (!req.user) return res.json({ trips: [] });
  res.json({ trips: store.listTripsForUser(req.user.id) });
});
```

Claim:

```js
app.post('/api/trips/claim', (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  const items = z.array(z.object({ id: z.string().uuid(), guestAccessToken: z.string().min(1) })).safeParse(req.body?.trips);
  if (!items.success) return res.status(400).json({ error: 'Invalid claim payload' });
  const result = store.claimTrips(req.user.id, items.data);
  res.json(result);
});
```

`claimTrips` implementation: for each item, load trip; skip if missing/owned/expired/bad hash; else UPDATE set user_id, clear guest fields.

- [ ] **Step 4: Socket join auth**

```js
io.on('connection', (socket) => {
  socket.on('join-trip', (payload, ack) => {
    const id = typeof payload === 'string' ? payload : payload?.tripId;
    const guestToken = typeof payload === 'object' ? payload?.guestAccessToken : null;
    const trip = id ? store.getTrip(id) : null;
    const decision = trip
      ? authorizeTrip(store, trip, { user: socket.data.user || null, guestToken })
      : '404';
    // Optional: authenticate socket via cookie on handshake — parse cookie header with cookie-parser logic
    if (decision !== 'allow') {
      if (typeof ack === 'function') ack({ ok: false, error: decision });
      return;
    }
    socket.join(`trip:${id}`);
    if (typeof ack === 'function') ack({ ok: true, tripId: id });
  });
});
```

On handshake, parse `tripmind_sid` from `socket.request.headers.cookie` and set `socket.data.user`.

Update client `joinTrip` to emit `{ tripId, guestAccessToken }` when guest.

- [ ] **Step 5: Tests PASS + commit**

```bash
git add server/access.js server/tripHttp.js server/index.js server/db.js tests/auth.test.js src/ui/App.jsx
git commit -m "feat: enforce trip ownership and guest token access"
```

(Client join change can land in Task 4 if cleaner — if so, omit App.jsx here.)

---

### Task 4: Frontend guest storage, auth UI, claim prompt

**Files:**
- Create: `src/ui/guestStorage.js`
- Modify: `src/ui/App.jsx`
- Modify: `src/style.css`
- Modify: `README.md`

**Interfaces:**
- `loadGuestTrips() → Array<{ trip, guestAccessToken, messages?, events? }>`
- `upsertGuestTrip({ trip, guestAccessToken, messages, events })`
- `removeGuestTrip(id)`
- `clearGuestTrips(ids?)`

- [ ] **Step 1: Implement `guestStorage.js`**

```js
const KEY = 'tripmind.guest.trips';

export function loadGuestTrips() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export function upsertGuestTrip(entry) {
  const all = loadGuestTrips().filter((item) => item.trip?.id !== entry.trip.id);
  all.unshift(entry);
  localStorage.setItem(KEY, JSON.stringify(all));
}

export function removeGuestTrip(id) {
  localStorage.setItem(KEY, JSON.stringify(loadGuestTrips().filter((item) => item.trip?.id !== id)));
}

export function clearGuestTrips(ids) {
  if (!ids) return localStorage.removeItem(KEY);
  const ban = new Set(ids);
  localStorage.setItem(KEY, JSON.stringify(loadGuestTrips().filter((item) => !ban.has(item.trip?.id))));
}
```

- [ ] **Step 2: Auth state + fetch credentials**

Update `json` helper:

```js
async function json(url, options = {}) {
  const response = await fetch(url, {
    credentials: 'include',
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  // ...
}
```

On mount: `GET /api/auth/me` → `setUser`.

`loadTrips`:
- if user: API list
- else: map `loadGuestTrips()` to trip list entries

On guest create/plan refresh: `upsertGuestTrip` with token from create response / stored token.

Pass `X-Guest-Token` on get/plan/delete/join when guest.

- [ ] **Step 3: Auth UI**

Sidebar bottom / topbar:
- If `user`: show email + Log out button
- Else: Log in / Sign up toggles a small panel (email, password, submit) — keep styling consistent with existing editorial UI (no purple dashboard cards)

Guest banner under side-label when `!user`:

`Trips stay on this device until you save them to an account.`

After login/register, if `loadGuestTrips().length`:

```js
if (window.confirm('Save guest trips to my account?')) {
  const trips = loadGuestTrips().map((item) => ({ id: item.trip.id, guestAccessToken: item.guestAccessToken }));
  const result = await json(`${API}/trips/claim`, { method: 'POST', body: JSON.stringify({ trips }) });
  clearGuestTrips(result.claimed);
  await loadTrips();
}
```

- [ ] **Step 4: Delete path for guests**

`deleteTrip`: still confirm; call API with guest header when needed; always `removeGuestTrip(id)` on success or if server 404 (already purged).

- [ ] **Step 5: README**

Note: trips are per-account; guest trips use localStorage + 7-day server TTL; claiming moves ownership; public global trip list removed.

- [ ] **Step 6: Manual smoke + automated tests**

Run: `node --test`  
Manual: guest plan → appears in sidebar after reload → register → claim → appears in account list → logout → guest list empty of claimed trips → login as other user → cannot open first user’s trip id.

- [ ] **Step 7: Commit**

```bash
git add src/ui/guestStorage.js src/ui/App.jsx src/style.css README.md
git commit -m "feat: add guest localStorage sync, auth UI, and trip claim"
```

---

## Plan self-review

| Spec item | Task |
| --- | --- |
| users/sessions + bcryptjs + cookie | Task 2 |
| trip user_id / guest TTL / token hash | Task 1 |
| auth routes + me | Task 2 |
| list own only; guest list local | Tasks 3–4 |
| X-Guest-Token access | Task 3 |
| claim | Tasks 3–4 |
| purge TTL | Tasks 1, 3 |
| socket auth | Task 3 |
| migration existing trips | Task 1 |
| delete ownership-aware | Task 3 |
| README breaking change | Task 4 |

**Placeholder scan:** none intentional.  
**Type consistency:** `createTrip` → `{ trip, guestAccessToken? }` everywhere; cookie name `tripmind_sid`; header `X-Guest-Token`; storage key `tripmind.guest.trips`.
