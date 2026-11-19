import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createStore } from '../server/db.js';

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
