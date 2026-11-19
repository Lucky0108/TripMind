import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import Database from 'better-sqlite3';
import express from 'express';
import cookieParser from 'cookie-parser';
import { Server as SocketServer } from 'socket.io';
import { io as socketClient } from 'socket.io-client';
import { attachAuth, hashPassword, verifyPassword } from '../server/auth.js';
import { authorizeTrip } from '../server/access.js';
import { createStore } from '../server/db.js';
import { registerTripAccessRoutes, registerTripSocketHandlers } from '../server/tripHttp.js';

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tripmind-auth-'));
  const file = path.join(dir, 'test.db');
  const store = createStore(file);
  return {
    store,
    cleanup() {
      store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function withAuthApp(store) {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  attachAuth(app, store);
  const server = app.listen(0);
  const port = server.address().port;
  return {
    server,
    async api(requestPath, { method = 'GET', body, cookie } = {}) {
      const res = await fetch(`http://127.0.0.1:${port}${requestPath}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(cookie ? { cookie } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const setCookie = res.headers.getSetCookie?.() || [res.headers.get('set-cookie')].filter(Boolean);
      const data = res.status === 204 ? null : await res.json().catch(() => ({}));
      return { status: res.status, data, setCookie };
    },
  };
}

async function withFullApp(store) {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  attachAuth(app, store);
  app.post('/api/trips', (req, res) => {
    const created = store.createTrip({
      request: req.body.request,
      preferences: req.body.preferences || {},
      userId: req.user?.id || null,
    });
    res.status(201).json(created);
  });
  registerTripAccessRoutes(app, store);
  const server = app.listen(0);
  const port = server.address().port;
  return {
    server,
    async api(requestPath, { method = 'GET', body, cookie, guestToken } = {}) {
      const res = await fetch(`http://127.0.0.1:${port}${requestPath}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(cookie ? { cookie } : {}),
          ...(guestToken ? { 'x-guest-token': guestToken } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const setCookie = res.headers.getSetCookie?.() || [res.headers.get('set-cookie')].filter(Boolean);
      const data = res.status === 204 ? null : await res.json().catch(() => ({}));
      return { status: res.status, data, setCookie };
    },
  };
}

test('password helpers hash and verify passwords', async () => {
  const hash = await hashPassword('password123');
  assert.notEqual(hash, 'password123');
  assert.equal(await verifyPassword('password123', hash), true);
  assert.equal(await verifyPassword('wrong-password', hash), false);
});

test('register, me, invalid login, and logout round trip', async () => {
  const { store, cleanup } = tmpStore();
  const { server, api } = await withAuthApp(store);
  try {
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: { email: 'C@Example.com', password: 'password123' },
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.data.user.email, 'c@example.com');
    assert.match(reg.setCookie[0], /^tripmind_sid=[^;]+;.*HttpOnly.*SameSite=Lax/i);
    const cookie = reg.setCookie[0].split(';')[0];

    const me = await api('/api/auth/me', { cookie });
    assert.equal(me.data.user.email, 'c@example.com');
    assert.equal(me.data.user.passwordHash, undefined);

    const bad = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'c@example.com', password: 'wrong-password' },
    });
    assert.equal(bad.status, 401);

    const logout = await api('/api/auth/logout', { method: 'POST', cookie });
    assert.equal(logout.status, 200);
    const meAfterLogout = await api('/api/auth/me', { cookie });
    assert.equal(meAfterLogout.data.user, null);
  } finally {
    server.close();
    cleanup();
  }
});

test('duplicate email returns 409', async () => {
  const { store, cleanup } = tmpStore();
  const { server, api } = await withAuthApp(store);
  try {
    await api('/api/auth/register', {
      method: 'POST',
      body: { email: 'd@example.com', password: 'password123' },
    });
    const again = await api('/api/auth/register', {
      method: 'POST',
      body: { email: 'D@example.com', password: 'password123' },
    });
    assert.equal(again.status, 409);
  } finally {
    server.close();
    cleanup();
  }
});

test('login returns a session cookie and authenticates me', async () => {
  const { store, cleanup } = tmpStore();
  const { server, api } = await withAuthApp(store);
  try {
    await api('/api/auth/register', {
      method: 'POST',
      body: { email: 'login@example.com', password: 'password123' },
    });
    const login = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'LOGIN@EXAMPLE.COM', password: 'password123' },
    });

    assert.equal(login.status, 200);
    assert.equal(login.data.user.email, 'login@example.com');
    assert.equal(login.data.user.passwordHash, undefined);
    assert.match(login.setCookie[0], /^tripmind_sid=[^;]+;.*HttpOnly.*SameSite=Lax/i);

    const cookie = login.setCookie[0].split(';')[0];
    const me = await api('/api/auth/me', { cookie });
    assert.deepEqual(me.data, { user: login.data.user });
  } finally {
    server.close();
    cleanup();
  }
});

test('me returns null without a session cookie', async () => {
  const { store, cleanup } = tmpStore();
  const { server, api } = await withAuthApp(store);
  try {
    const me = await api('/api/auth/me');
    assert.equal(me.status, 200);
    assert.deepEqual(me.data, { user: null });
  } finally {
    server.close();
    cleanup();
  }
});

test('expired session returns null and is deleted', async () => {
  const { store, cleanup } = tmpStore();
  const user = store.createUser({ email: 'expired@example.com', passwordHash: 'hash' });
  const session = store.createSession(user.id);
  store.db.prepare('UPDATE sessions SET expires_at=? WHERE id=?')
    .run('2000-01-01T00:00:00.000Z', session.id);
  const { server, api } = await withAuthApp(store);
  try {
    const me = await api('/api/auth/me', { cookie: `tripmind_sid=${session.id}` });
    assert.deepEqual(me.data, { user: null });
    assert.equal(store.getSession(session.id), null);
  } finally {
    server.close();
    cleanup();
  }
});

test('concurrent duplicate registration returns one 201 and one 409', async () => {
  const { store, cleanup } = tmpStore();
  const { server, api } = await withAuthApp(store);
  try {
    const register = () => api('/api/auth/register', {
      method: 'POST',
      body: { email: 'race@example.com', password: 'password123' },
    });
    const responses = await Promise.all([register(), register()]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [201, 409]);
  } finally {
    server.close();
    cleanup();
  }
});

test('login trims email and replaces the existing session', async () => {
  const { store, cleanup } = tmpStore();
  const { server, api } = await withAuthApp(store);
  try {
    const registered = await api('/api/auth/register', {
      method: 'POST',
      body: { email: ' trimmed@example.com ', password: 'password123' },
    });
    assert.equal(registered.status, 201);
    const oldCookie = registered.setCookie[0].split(';')[0];
    const oldSessionId = oldCookie.split('=')[1];

    const login = await api('/api/auth/login', {
      method: 'POST',
      cookie: oldCookie,
      body: { email: ' TRIMMED@EXAMPLE.COM ', password: 'password123' },
    });
    assert.equal(login.status, 200);
    assert.equal(store.getSession(oldSessionId), null);
  } finally {
    server.close();
    cleanup();
  }
});

test('register rejects invalid email and short password', async () => {
  const { store, cleanup } = tmpStore();
  const { server, api } = await withAuthApp(store);
  try {
    const invalidEmail = await api('/api/auth/register', {
      method: 'POST',
      body: { email: 'not-an-email', password: 'password123' },
    });
    assert.equal(invalidEmail.status, 400);
    const shortPassword = await api('/api/auth/register', {
      method: 'POST',
      body: { email: 'valid@example.com', password: 'short' },
    });
    assert.equal(shortPassword.status, 400);
  } finally {
    server.close();
    cleanup();
  }
});

test('createUser and findUserById return public fields while email lookup includes password hash', () => {
  const { store, cleanup } = tmpStore();
  try {
    const user = store.createUser({ email: 'a@example.com', passwordHash: 'secret-hash' });
    assert.equal(user.email, 'a@example.com');
    assert.ok(user.id);
    assert.ok(user.createdAt);
    assert.equal(user.passwordHash, undefined);
    assert.deepEqual(store.findUserByEmail('a@example.com'), { ...user, passwordHash: 'secret-hash' });
    assert.deepEqual(store.findUserById(user.id), user);
    assert.equal(store.findUserByEmail('missing@example.com'), null);
    assert.equal(store.findUserById('missing'), null);
  } finally {
    cleanup();
  }
});

test('session lifecycle stores camelCase public fields', () => {
  const { store, cleanup } = tmpStore();
  try {
    const user = store.createUser({ email: 'session@example.com', passwordHash: 'hash' });
    const session = store.createSession(user.id, { days: 2 });
    assert.equal(session.userId, user.id);
    assert.ok(session.id);
    assert.ok(Date.parse(session.expiresAt) > Date.now());
    assert.deepEqual(store.getSession(session.id), session);
    store.deleteSession(session.id);
    assert.equal(store.getSession(session.id), null);
  } finally {
    cleanup();
  }
});

test('guest createTrip sets TTL and returns token while owned create does not', () => {
  const { store, cleanup } = tmpStore();
  try {
    const guest = store.createTrip({ request: 'Quiet two days in Porto with coffee walks.', preferences: {} });
    assert.ok(guest.guestAccessToken);
    assert.ok(guest.trip.guestExpiresAt);
    assert.equal(guest.trip.userId, null);
    assert.equal(guest.trip.guestTokenHash, undefined);
    assert.equal(guest.trip.guest_token_hash, undefined);

    const user = store.createUser({ email: 'b@example.com', passwordHash: 'h' });
    const owned = store.createTrip({
      request: 'Quiet two days in Lisbon with pastries.',
      preferences: {},
      userId: user.id,
    });
    assert.equal(owned.guestAccessToken, undefined);
    assert.equal(owned.trip.userId, user.id);
    assert.equal(owned.trip.guestExpiresAt, null);
  } finally {
    cleanup();
  }
});

test('listTripsForUser returns only trips owned by that user', () => {
  const { store, cleanup } = tmpStore();
  try {
    const first = store.createUser({ email: 'first@example.com', passwordHash: 'h' });
    const second = store.createUser({ email: 'second@example.com', passwordHash: 'h' });
    const owned = store.createTrip({
      request: 'A long enough owned trip request for the first account.',
      preferences: {},
      userId: first.id,
    }).trip;
    store.createTrip({
      request: 'A different owned trip request for the second account.',
      preferences: {},
      userId: second.id,
    });
    store.createTrip({ request: 'A long enough unowned guest trip request.', preferences: {} });
    assert.deepEqual(store.listTripsForUser(first.id).map((trip) => trip.id), [owned.id]);
  } finally {
    cleanup();
  }
});

test('claimTrips claims only valid unexpired guest trips', () => {
  const { store, cleanup } = tmpStore();
  try {
    const user = store.createUser({ email: 'claim@example.com', passwordHash: 'h' });
    const valid = store.createTrip({ request: 'A valid guest trip ready to be claimed.', preferences: {} });
    const invalid = store.createTrip({ request: 'A guest trip presented with the wrong token.', preferences: {} });
    const expired = store.createTrip({ request: 'An expired guest trip that cannot be claimed.', preferences: {} });
    store.db.prepare('UPDATE trips SET guest_expires_at=? WHERE id=?')
      .run('2000-01-01T00:00:00.000Z', expired.trip.id);

    const result = store.claimTrips(user.id, [
      { id: valid.trip.id, guestAccessToken: valid.guestAccessToken },
      { id: invalid.trip.id, guestAccessToken: 'wrong' },
      { id: expired.trip.id, guestAccessToken: expired.guestAccessToken },
      { id: 'missing', guestAccessToken: 'missing' },
    ]);

    assert.deepEqual(result.claimed, [valid.trip.id]);
    assert.equal(result.skipped.length, 3);
    assert.equal(store.getTrip(valid.trip.id).userId, user.id);
    assert.equal(store.getTrip(valid.trip.id).guestExpiresAt, null);
    assert.equal(store.db.prepare('SELECT guest_token_hash FROM trips WHERE id=?').get(valid.trip.id).guest_token_hash, null);
  } finally {
    cleanup();
  }
});

test('claimTrips skips malformed tokens and already-owned trips without aborting the batch', () => {
  const { store, cleanup } = tmpStore();
  try {
    const claimant = store.createUser({ email: 'claimant@example.com', passwordHash: 'h' });
    const owner = store.createUser({ email: 'existing-owner@example.com', passwordHash: 'h' });
    const missingToken = store.createTrip({ request: 'A guest trip submitted without its access token.', preferences: {} });
    const nonStringToken = store.createTrip({ request: 'A guest trip submitted with a numeric access token.', preferences: {} });
    const valid = store.createTrip({ request: 'A valid guest trip after malformed batch entries.', preferences: {} });
    const owned = store.createTrip({
      request: 'An already-owned trip cannot be claimed by another account.',
      preferences: {},
      userId: owner.id,
    });

    const result = store.claimTrips(claimant.id, [
      { id: missingToken.trip.id },
      { id: nonStringToken.trip.id, guestAccessToken: 42 },
      { id: owned.trip.id, guestAccessToken: 'irrelevant' },
      { id: valid.trip.id, guestAccessToken: valid.guestAccessToken },
    ]);

    assert.deepEqual(result, {
      claimed: [valid.trip.id],
      skipped: [
        { id: missingToken.trip.id },
        { id: nonStringToken.trip.id },
        { id: owned.trip.id },
      ],
    });
    assert.equal(store.getTrip(valid.trip.id).userId, claimant.id);
    assert.equal(store.getTrip(owned.trip.id).userId, owner.id);
  } finally {
    cleanup();
  }
});

test('legacy nine-column trips migration backfills stable ISO guest expiry only for unowned trips', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tripmind-legacy-auth-'));
  const file = path.join(dir, 'legacy.db');
  const legacyDb = new Database(file);
  legacyDb.exec(`
    CREATE TABLE trips (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      request TEXT NOT NULL,
      preferences TEXT NOT NULL,
      itinerary TEXT,
      budget TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  legacyDb.prepare('INSERT INTO trips VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'legacy-unowned',
    'Legacy trip',
    'A legacy guest trip needing an ownership migration.',
    '{}',
    null,
    null,
    'draft',
    '2026-11-01T00:00:00.000Z',
    '2026-11-01T00:00:00.000Z',
  );
  legacyDb.prepare('INSERT INTO trips VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'legacy-owned-later',
    'Second legacy trip',
    'A legacy trip that will become owned before reopening.',
    '{}',
    null,
    null,
    'draft',
    '2026-11-01T00:00:00.000Z',
    '2026-11-01T00:00:00.000Z',
  );
  legacyDb.close();

  let store;
  try {
    const earliestExpiry = Date.now() + 7 * 864e5;
    store = createStore(file);
    const columns = store.db.prepare('PRAGMA table_info(trips)').all().map((column) => column.name);
    assert.ok(columns.includes('user_id'));
    assert.ok(columns.includes('guest_expires_at'));
    assert.ok(columns.includes('guest_token_hash'));

    const originalExpiry = store.db.prepare('SELECT guest_expires_at FROM trips WHERE id=?')
      .get('legacy-unowned').guest_expires_at;
    assert.match(originalExpiry, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.ok(Date.parse(originalExpiry) >= earliestExpiry);
    assert.ok(Date.parse(originalExpiry) <= Date.now() + 7 * 864e5);

    const owner = store.createUser({ email: 'legacy-owner@example.com', passwordHash: 'h' });
    store.db.prepare('UPDATE trips SET user_id=?, guest_expires_at=NULL WHERE id=?')
      .run(owner.id, 'legacy-owned-later');
    store.db.close();

    store = createStore(file);
    assert.equal(
      store.db.prepare('SELECT guest_expires_at FROM trips WHERE id=?').get('legacy-unowned').guest_expires_at,
      originalExpiry,
    );
    assert.equal(
      store.db.prepare('SELECT guest_expires_at FROM trips WHERE id=?').get('legacy-owned-later').guest_expires_at,
      null,
    );
  } finally {
    store?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('purgeExpiredGuestTrips deletes only expired unowned trips', () => {
  const { store, cleanup } = tmpStore();
  try {
    const expired = store.createTrip({ request: 'Long enough request for a guest trip plan.', preferences: {} }).trip;
    const current = store.createTrip({ request: 'Another current guest trip that should remain.', preferences: {} }).trip;
    const user = store.createUser({ email: 'owner@example.com', passwordHash: 'h' });
    const owned = store.createTrip({
      request: 'An owned trip must remain regardless of guest expiry data.',
      preferences: {},
      userId: user.id,
    }).trip;
    store.db.prepare('UPDATE trips SET guest_expires_at=? WHERE id IN (?,?)')
      .run('2000-01-01T00:00:00.000Z', expired.id, owned.id);

    assert.equal(store.purgeExpiredGuestTrips(new Date('2020-01-01T00:00:00.000Z')), 1);
    assert.equal(store.getTrip(expired.id), null);
    assert.ok(store.getTrip(current.id));
    assert.ok(store.getTrip(owned.id));
  } finally {
    cleanup();
  }
});

test('hashGuestToken is stable sha256 hex', () => {
  const { store, cleanup } = tmpStore();
  try {
    assert.equal(
      store.hashGuestToken('token'),
      '3c469e9d6c5875d37a43f353d4f88e61fcf812c66eee3457465a40b0da4153e0',
    );
  } finally {
    cleanup();
  }
});

test('authorizeTrip rejects a non-string guest token without hashing it', () => {
  const { store, cleanup } = tmpStore();
  try {
    const guest = store.createTrip({
      request: 'A guest trip protected against malformed token input.',
      preferences: {},
    });
    assert.equal(authorizeTrip(store, guest.trip, { guestToken: 42 }), '403');
  } finally {
    cleanup();
  }
});

test('user A cannot get or delete user B trip', async () => {
  const { store, cleanup } = tmpStore();
  const { server, api } = await withFullApp(store);
  try {
    const register = async (email) => {
      const response = await api('/api/auth/register', {
        method: 'POST',
        body: { email, password: 'password123' },
      });
      return response.setCookie[0].split(';')[0];
    };
    const cookieA = await register('owner-a@example.com');
    const cookieB = await register('owner-b@example.com');
    const created = await api('/api/trips', {
      method: 'POST',
      cookie: cookieA,
      body: { request: 'A private account-owned trip to Kyoto.', preferences: {} },
    });

    assert.equal((await api(`/api/trips/${created.data.trip.id}`, { cookie: cookieB })).status, 403);
    assert.equal((await api(`/api/trips/${created.data.trip.id}`, {
      method: 'DELETE',
      cookie: cookieB,
    })).status, 403);
    assert.ok(store.getTrip(created.data.trip.id));
  } finally {
    server.close();
    cleanup();
  }
});

test('guest token is required and claiming transfers trip ownership', async () => {
  const { store, cleanup } = tmpStore();
  const { server, api } = await withFullApp(store);
  try {
    const created = await api('/api/trips', {
      method: 'POST',
      body: { request: 'A guest trip to Porto ready to claim.', preferences: {} },
    });
    const { trip, guestAccessToken } = created.data;

    assert.equal((await api(`/api/trips/${trip.id}`)).status, 401);
    assert.equal((await api(`/api/trips/${trip.id}`, { guestToken: 'wrong' })).status, 403);
    assert.equal((await api(`/api/trips/${trip.id}`, { guestToken: guestAccessToken })).status, 200);

    const registered = await api('/api/auth/register', {
      method: 'POST',
      body: { email: 'claim-route@example.com', password: 'password123' },
    });
    const cookie = registered.setCookie[0].split(';')[0];
    const claimed = await api('/api/trips/claim', {
      method: 'POST',
      cookie,
      body: { trips: [{ id: trip.id, guestAccessToken }] },
    });
    assert.equal(claimed.status, 200);
    assert.deepEqual(claimed.data, { claimed: [trip.id], skipped: [] });

    const listed = await api('/api/trips', { cookie });
    assert.deepEqual(listed.data.trips.map((item) => item.id), [trip.id]);
    assert.equal(store.getTrip(trip.id).guestExpiresAt, null);
    assert.equal(
      store.db.prepare('SELECT guest_token_hash FROM trips WHERE id=?').get(trip.id).guest_token_hash,
      null,
    );

    const secondClaim = await api('/api/trips/claim', {
      method: 'POST',
      cookie,
      body: { trips: [{ id: trip.id, guestAccessToken }] },
    });
    assert.deepEqual(secondClaim.data, { claimed: [], skipped: [{ id: trip.id }] });
  } finally {
    server.close();
    cleanup();
  }
});

test('anonymous trip list is empty and claim requires login', async () => {
  const { store, cleanup } = tmpStore();
  const { server, api } = await withFullApp(store);
  try {
    store.createTrip({ request: 'A guest trip hidden from the server-side list.', preferences: {} });
    const expired = store.createTrip({
      request: 'An expired guest trip purged when the trip list is requested.',
      preferences: {},
    });
    store.db.prepare('UPDATE trips SET guest_expires_at=? WHERE id=?')
      .run('2000-01-01T00:00:00.000Z', expired.trip.id);
    assert.deepEqual((await api('/api/trips')).data, { trips: [] });
    assert.equal(store.getTrip(expired.trip.id), null);
    assert.equal((await api('/api/trips/claim', {
      method: 'POST',
      body: { trips: [] },
    })).status, 401);
  } finally {
    server.close();
    cleanup();
  }
});

test('expired guest access is forbidden', async () => {
  const { store, cleanup } = tmpStore();
  const { server, api } = await withFullApp(store);
  try {
    const guest = store.createTrip({
      request: 'An expired guest trip cannot be accessed with its former token.',
      preferences: {},
    });
    store.db.prepare('UPDATE trips SET guest_expires_at=? WHERE id=?')
      .run('2000-01-01T00:00:00.000Z', guest.trip.id);

    assert.equal((await api(`/api/trips/${guest.trip.id}`, {
      guestToken: guest.guestAccessToken,
    })).status, 403);
  } finally {
    server.close();
    cleanup();
  }
});

test('socket handlers reject malformed identifiers and tokens without throwing', async () => {
  const { store, cleanup } = tmpStore();
  let middleware;
  let connect;
  const handlers = new Map();
  const io = {
    use(handler) { middleware = handler; },
    on(event, handler) {
      if (event === 'connection') connect = handler;
    },
  };
  registerTripSocketHandlers(io, store);
  const socket = {
    request: { headers: { cookie: 'tripmind_sid=%' } },
    data: {},
    on(event, handler) { handlers.set(event, handler); },
    join() {},
    leave() {},
  };
  const guest = store.createTrip({
    request: 'A guest socket trip protected against malformed payloads.',
    preferences: {},
  });
  const emit = (event, payload) => new Promise((resolve) => handlers.get(event)(payload, resolve));
  try {
    assert.doesNotThrow(() => middleware(socket, () => {}));
    connect(socket);
    assert.deepEqual(await emit('join-trip', { tripId: {} }), { ok: false, error: '404' });
    assert.deepEqual(await emit('join-trip', {
      tripId: guest.trip.id,
      guestAccessToken: 42,
    }), { ok: false, error: '403' });
    assert.deepEqual(await emit('leave-trip', { tripId: {} }), { ok: true, tripId: null });
  } finally {
    cleanup();
  }
});

test('socket join requires the owner session or guest token', async () => {
  const { store, cleanup } = tmpStore();
  const httpServer = createServer();
  const io = new SocketServer(httpServer);
  registerTripSocketHandlers(io, store);
  await new Promise((resolve) => httpServer.listen(0, resolve));
  const owner = store.createUser({ email: 'socket-owner@example.com', passwordHash: 'h' });
  const stranger = store.createUser({ email: 'socket-stranger@example.com', passwordHash: 'h' });
  const owned = store.createTrip({
    request: 'A private owned socket trip with live planning events.',
    preferences: {},
    userId: owner.id,
  }).trip;
  const guest = store.createTrip({
    request: 'A guest socket trip protected by its access token.',
    preferences: {},
  });
  const strangerSession = store.createSession(stranger.id);
  const port = httpServer.address().port;
  const strangerSocket = socketClient(`http://127.0.0.1:${port}`, {
    extraHeaders: { cookie: `tripmind_sid=${strangerSession.id}` },
  });
  const guestSocket = socketClient(`http://127.0.0.1:${port}`);
  const join = (socket, payload) => new Promise((resolve) => socket.emit('join-trip', payload, resolve));
  try {
    assert.deepEqual(await join(strangerSocket, owned.id), { ok: false, error: '403' });
    assert.deepEqual(await join(guestSocket, guest.trip.id), { ok: false, error: '401' });
    assert.deepEqual(await join(guestSocket, {
      tripId: guest.trip.id,
      guestAccessToken: guest.guestAccessToken,
    }), { ok: true, tripId: guest.trip.id });
  } finally {
    strangerSocket.close();
    guestSocket.close();
    await new Promise((resolve) => io.close(resolve));
    cleanup();
  }
});
