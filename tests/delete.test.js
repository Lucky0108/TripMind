import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createStore } from '../server/db.js';
import { registerTripDeleteRoute } from '../server/tripHttp.js';

test('DELETE /api/trips/:id returns 204 and removes the trip', async () => {
  const file = path.join(os.tmpdir(), `tripmind-http-del-${Date.now()}.db`);
  const store = createStore(file);
  const { trip, guestAccessToken } = store.createTrip({ request: 'Two quiet nights in Kyoto for cherry season.', preferences: {} });
  const app = express();
  registerTripDeleteRoute(app, store);
  const server = app.listen(0);
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/trips/${trip.id}`, {
      method: 'DELETE',
      headers: { 'x-guest-token': guestAccessToken },
    });
    assert.equal(res.status, 204);
    assert.equal(store.getTrip(trip.id), null);
  } finally {
    server.close();
    store.db.close();
    fs.unlinkSync(file);
  }
});

test('DELETE /api/trips/:id returns 409 while planning', async () => {
  const file = path.join(os.tmpdir(), `tripmind-http-plan-${Date.now()}.db`);
  const store = createStore(file);
  const { trip, guestAccessToken } = store.createTrip({ request: 'Coastal drive along the Algarve for a week.', preferences: {} });
  store.updateTrip(trip.id, { ...trip, status: 'planning' });
  const app = express();
  registerTripDeleteRoute(app, store);
  const server = app.listen(0);
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/trips/${trip.id}`, {
      method: 'DELETE',
      headers: { 'x-guest-token': guestAccessToken },
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.error, 'Cannot delete a trip while planning is in progress.');
    assert.ok(store.getTrip(trip.id));
  } finally {
    server.close();
    store.db.close();
    fs.unlinkSync(file);
  }
});

test('DELETE /api/trips/:id returns 404 when missing', async () => {
  const file = path.join(os.tmpdir(), `tripmind-http-404-${Date.now()}.db`);
  const store = createStore(file);
  const app = express();
  registerTripDeleteRoute(app, store);
  const server = app.listen(0);
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/trips/nope`, { method: 'DELETE' });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, 'Trip not found');
  } finally {
    server.close();
    store.db.close();
    fs.unlinkSync(file);
  }
});
