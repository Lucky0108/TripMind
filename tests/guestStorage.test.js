import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearGuestTrips,
  loadGuestTrips,
  removeGuestTrip,
  upsertGuestTrip,
} from '../src/ui/guestStorage.js';

function withStorage(run) {
  const values = new Map();
  global.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
  try {
    run(values);
  } finally {
    delete global.localStorage;
  }
}

test('guest storage loads safely and upserts newest trips first', () => {
  withStorage((values) => {
    assert.deepEqual(loadGuestTrips(), []);
    values.set('tripmind.guest.trips', '{broken');
    assert.deepEqual(loadGuestTrips(), []);

    upsertGuestTrip({ trip: { id: 'first', title: 'First' }, guestAccessToken: 'one' });
    upsertGuestTrip({ trip: { id: 'second', title: 'Second' }, guestAccessToken: 'two' });
    upsertGuestTrip({ trip: { id: 'first', title: 'Updated' }, guestAccessToken: 'one' });

    assert.deepEqual(loadGuestTrips().map(({ trip }) => trip), [
      { id: 'first', title: 'Updated' },
      { id: 'second', title: 'Second' },
    ]);
  });
});

test('guest storage removes individual and selected trips', () => {
  withStorage((values) => {
    for (const id of ['one', 'two', 'three']) {
      upsertGuestTrip({ trip: { id }, guestAccessToken: id });
    }

    removeGuestTrip('two');
    assert.deepEqual(loadGuestTrips().map(({ trip }) => trip.id), ['three', 'one']);

    clearGuestTrips(['one']);
    assert.deepEqual(loadGuestTrips().map(({ trip }) => trip.id), ['three']);

    clearGuestTrips();
    assert.equal(values.has('tripmind.guest.trips'), false);
    assert.deepEqual(loadGuestTrips(), []);
  });
});

test('guest storage filters entries without a trip id and guest token', () => {
  withStorage((values) => {
    values.set('tripmind.guest.trips', JSON.stringify([
      null,
      {},
      { trip: null, guestAccessToken: 'token' },
      { trip: { id: 123 }, guestAccessToken: 'token' },
      { trip: { id: 'missing-token' } },
      { trip: { id: 'valid' }, guestAccessToken: 'token' },
    ]));

    assert.deepEqual(loadGuestTrips(), [
      { trip: { id: 'valid' }, guestAccessToken: 'token' },
    ]);
  });
});

test('guest storage write failures return false instead of throwing', () => {
  global.localStorage = {
    getItem: () => '[]',
    setItem: () => {
      const error = new Error('Storage quota exceeded');
      error.name = 'QuotaExceededError';
      throw error;
    },
    removeItem: () => {},
  };

  try {
    assert.equal(
      upsertGuestTrip({ trip: { id: 'trip' }, guestAccessToken: 'token' }),
      false,
    );
    assert.equal(removeGuestTrip('trip'), false);
  } finally {
    delete global.localStorage;
  }
});
