import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluatePlan } from '../server/tools/itineraryTools.js';
import { createTravelRegistry } from '../server/tools/index.js';
import { normalizePreferences, createStore } from '../server/db.js';

test('evaluatePlan ignores free-text interests and only enforces objective constraints', () => {
  const plan = {
    currency: 'INR',
    days: [{
      date: '2026-11-20',
      location: 'Udaipur',
      morning: { title: 'Lake walk', description: 'A quiet walk with food stalls nearby', durationHours: 2, estimatedCost: 0 },
    }],
  };
  const result = evaluatePlan(plan, { interests: 'Scuba, Opera', durationDays: 1 });
  assert.equal(result.passed, true);
  assert.equal(result.issues.length, 0);
  assert.deepEqual(result.guidance?.interests, ['Scuba', 'Opera']);
});

test('create_itinerary OpenAI schema marks day slots as optional activity objects', () => {
  const registry = createTravelRegistry();
  const days = registry.definitions().find((entry) => entry.function.name === 'create_itinerary').function.parameters.properties.days;
  assert.equal(days.items.properties.morning.type, 'object');
  assert.ok(days.items.properties.morning.properties.title);
  assert.ok(!days.items.required.includes('morning'));
  assert.ok(!days.items.required.includes('afternoon'));
  assert.ok(!days.items.required.includes('evening'));
  assert.ok(!days.items.required.includes('notes'));
});

test('create_itinerary accepts null or empty day slots instead of rejecting open periods', async () => {
  const registry = createTravelRegistry();
  const plan = {
    title: 'Goa week',
    summary: 'Slow beach days.',
    currency: 'INR',
    days: [
      {
        date: '2027-01-01',
        location: 'Goa',
        morning: { title: 'Beach walk', description: 'Quiet morning by the water.', durationHours: 2, estimatedCost: 0 },
        afternoon: null,
        evening: {},
      },
      {
        date: '2027-01-02',
        location: 'Goa',
        morning: { title: '', description: '', durationHours: undefined },
        afternoon: { title: 'Cafe lunch', description: 'Local seafood.', durationHours: 2, estimatedCost: 800 },
        evening: null,
        notes: null,
      },
    ],
  };
  const created = await registry.execute('create_itinerary', plan);
  assert.equal(created.status, 'draft_for_evaluation');
  assert.equal(created.itinerary.days[0].afternoon, undefined);
  assert.equal(created.itinerary.days[0].evening, undefined);
  assert.equal(created.itinerary.days[1].morning, undefined);
  const evaluated = await registry.execute('evaluate_itinerary', { itinerary: created.itinerary });
  assert.equal(evaluated.passed, true);
});

test('create_itinerary keeps planning when a source URL is imperfect', async () => {
  const registry = createTravelRegistry();
  const plan = {
    title: 'Porto weekend',
    summary: 'Coffee and river light.',
    currency: 'EUR',
    days: [{
      date: '2027-05-01',
      location: 'Porto',
      morning: {
        title: 'Ribeira stroll',
        description: 'Walk the riverfront.',
        durationHours: 2,
        estimatedCost: 0,
        sources: [{ title: 'Local tip', url: 'not-a-url' }, { title: 'Visit Porto', url: 'https://www.visitporto.travel' }],
      },
    }],
  };
  const result = await registry.execute('create_itinerary', plan);
  assert.equal(result.status, 'draft_for_evaluation');
  assert.equal(result.itinerary.days[0].morning.sources.length, 1);
  assert.equal(result.itinerary.days[0].morning.sources[0].url, 'https://www.visitporto.travel');
});

test('normalizePreferences cleans empty strings and string interests', () => {
  const prefs = normalizePreferences({
    startingCity: ' Lisbon ',
    destination: '',
    transport: '  ',
    interests: 'coffee, river walks',
    travellers: 2,
    currency: 'eur',
    pace: 'relaxed',
  });
  assert.equal(prefs.startingCity, 'Lisbon');
  assert.equal(prefs.destination, undefined);
  assert.equal(prefs.transport, undefined);
  assert.deepEqual(prefs.interests, ['coffee', 'river walks']);
  assert.equal(prefs.currency, 'EUR');
});

test('revise_itinerary accepts a plan without explicit feedback array', async () => {
  const registry = createTravelRegistry();
  const plan = {
    title: 'Porto day',
    summary: 'Coffee and river light.',
    currency: 'EUR',
    days: [{ date: '2027-05-01', location: 'Porto', morning: { title: 'River walk', description: 'Quiet waterfront.', durationHours: 2, estimatedCost: 0, sources: [] } }],
  };
  const result = await registry.execute('revise_itinerary', { itinerary: plan, changes: 'Leave the evening open for a relaxed pace.' });
  assert.equal(result.feedback.length, 1);
  assert.match(result.feedback[0], /evening|relaxed|Revise/i);
});

test('store recovers abandoned planning trips and unfinished runs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tripmind-'));
  const store = createStore(path.join(dir, 'test.db'));
  const { trip } = store.createTrip({
    request: 'A quiet weekend away with good food and slow mornings together.',
    preferences: normalizePreferences({ destination: 'Porto', travellers: 2, interests: ['coffee'], currency: 'EUR' }),
  });
  const runId = store.startRun(trip.id);
  store.updateTrip(trip.id, { ...trip, status: 'planning' });
  const recovered = store.recoverAbandonedPlans('Planning interrupted before completion.');
  assert.equal(recovered, 1);
  assert.equal(store.getTrip(trip.id).status, 'failed');
  const run = store.getRun(runId);
  assert.equal(run.state, 'failed');
  assert.match(run.error, /interrupted/i);
});

test('deleteTrip removes the trip and cascaded rows', () => {
  const file = path.join(os.tmpdir(), `tripmind-del-${Date.now()}.db`);
  const store = createStore(file);
  const { trip } = store.createTrip({ request: 'Quiet weekend by the lake for two people.', preferences: { destination: 'Como' } });
  const runId = store.startRun(trip.id);
  store.addEvent(runId, trip.id, 1, 'stage', { stage: 'queued' });
  store.saveVersion(trip.id, { title: 'Como', days: [] }, { total: 10 });
  assert.equal(store.deleteTrip(trip.id), true);
  assert.equal(store.getTrip(trip.id), null);
  assert.equal(store.messages(trip.id).length, 0);
  assert.equal(store.events(trip.id).length, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE trip_id=?').get(trip.id).n, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM itinerary_versions WHERE trip_id=?').get(trip.id).n, 0);
  store.db.close();
  fs.unlinkSync(file);
});

test('deleteTrip returns false for unknown ids', () => {
  const file = path.join(os.tmpdir(), `tripmind-del-miss-${Date.now()}.db`);
  const store = createStore(file);
  assert.equal(store.deleteTrip('missing-id'), false);
  store.db.close();
  fs.unlinkSync(file);
});
