import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

test('createUser and user lookups return public user fields', () => {
  const { store, cleanup } = tmpStore();
  try {
    const user = store.createUser({ email: 'a@example.com', passwordHash: 'secret-hash' });
    assert.equal(user.email, 'a@example.com');
    assert.ok(user.id);
    assert.ok(user.createdAt);
    assert.equal(user.passwordHash, undefined);
    assert.deepEqual(store.findUserByEmail('a@example.com'), { ...user, passwordHash: 'secret-hash' });
    assert.deepEqual(store.findUserById(user.id), { ...user, passwordHash: 'secret-hash' });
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
