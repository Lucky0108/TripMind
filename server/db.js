import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function normalizePreferences(input = {}) {
  const prefs = { ...input };
  for (const key of ['startingCity', 'destination', 'startDate', 'endDate', 'transport', 'accommodation']) {
    if (prefs[key] == null) continue;
    const value = String(prefs[key]).trim();
    if (!value) delete prefs[key];
    else prefs[key] = value;
  }
  if (typeof prefs.interests === 'string') {
    prefs.interests = prefs.interests.split(/[,;]/).map((part) => part.trim()).filter(Boolean);
  }
  if (!Array.isArray(prefs.interests)) prefs.interests = [];
  else prefs.interests = prefs.interests.map((item) => String(item).trim()).filter(Boolean);
  if (prefs.currency) prefs.currency = String(prefs.currency).trim().toUpperCase();
  if (prefs.travellers != null) prefs.travellers = Number(prefs.travellers);
  if (prefs.durationDays != null) prefs.durationDays = Number(prefs.durationDays);
  if (prefs.budget != null && prefs.budget !== '') {
    const budget = Number(prefs.budget);
    if (Number.isFinite(budget) && budget > 0) prefs.budget = budget;
    else delete prefs.budget;
  } else {
    delete prefs.budget;
  }
  return prefs;
}

function mapEvent(row) {
  return {
    id: row.id,
    runId: row.run_id,
    tripId: row.trip_id,
    sequence: row.sequence,
    type: row.type,
    payload: JSON.parse(row.payload),
    createdAt: row.created_at,
    created_at: row.created_at,
  };
}

const parse = (row) => row && ({
  ...row,
  preferences: JSON.parse(row.preferences),
  itinerary: row.itinerary ? JSON.parse(row.itinerary) : null,
  budget: row.budget ? JSON.parse(row.budget) : null,
});

export function createStore(file = process.env.DATABASE_PATH || './data/tripmind.db') {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const database = new Database(file);
  database.pragma('journal_mode = WAL');
  database.pragma('foreign_keys = ON');
  database.exec(`
CREATE TABLE IF NOT EXISTS trips (id TEXT PRIMARY KEY, title TEXT NOT NULL, request TEXT NOT NULL, preferences TEXT NOT NULL, itinerary TEXT, budget TEXT, status TEXT NOT NULL DEFAULT 'draft', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE, state TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, error TEXT);
CREATE TABLE IF NOT EXISTS agent_events (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE, sequence INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS itinerary_versions (id TEXT PRIMARY KEY, trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE, version INTEGER NOT NULL, itinerary TEXT NOT NULL, budget TEXT, created_at TEXT NOT NULL, UNIQUE(trip_id, version));
`);

  const store = {
    db: database,
    createTrip({ request, preferences }) {
      const id = randomUUID();
      const now = new Date().toISOString();
      const prefs = normalizePreferences(preferences || {});
      const title = prefs.destination || request.slice(0, 64);
      database.prepare('INSERT INTO trips VALUES (?,?,?,?,?,?,?,?,?)').run(id, title, request, JSON.stringify(prefs), null, null, 'draft', now, now);
      database.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run(randomUUID(), id, 'user', request, now);
      return store.getTrip(id);
    },
    getTrip(id) {
      return parse(database.prepare('SELECT * FROM trips WHERE id=?').get(id)) || null;
    },
    listTrips() {
      return database.prepare('SELECT * FROM trips ORDER BY updated_at DESC').all().map(parse);
    },
    deleteTrip(id) {
      const result = database.prepare('DELETE FROM trips WHERE id=?').run(id);
      return result.changes > 0;
    },
    updateTrip(id, fields) {
      const current = store.getTrip(id);
      if (!current) return null;
      const now = new Date().toISOString();
      const title = fields.title || current.title;
      const preferences = fields.preferences || current.preferences;
      database.prepare('UPDATE trips SET title=?, preferences=?, itinerary=?, budget=?, status=?, updated_at=? WHERE id=?').run(
        title,
        JSON.stringify(preferences),
        fields.itinerary ? JSON.stringify(fields.itinerary) : null,
        fields.budget ? JSON.stringify(fields.budget) : null,
        fields.status,
        now,
        id,
      );
      return store.getTrip(id);
    },
    addMessage(id, role, content) {
      database.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run(randomUUID(), id, role, content, new Date().toISOString());
    },
    messages(id) {
      return database.prepare('SELECT role,content,created_at FROM messages WHERE trip_id=? ORDER BY created_at').all(id);
    },
    startRun(id) {
      const runId = randomUUID();
      database.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?)').run(runId, id, 'queued', new Date().toISOString(), null, null);
      return runId;
    },
    getRun(id) {
      return database.prepare('SELECT * FROM runs WHERE id=?').get(id);
    },
    setRun(id, state, error = null) {
      database.prepare('UPDATE runs SET state=?, finished_at=?, error=? WHERE id=?').run(
        state,
        ['completed', 'failed'].includes(state) ? new Date().toISOString() : null,
        error,
        id,
      );
    },
    addEvent(runId, tripId, sequence, type, payload) {
      const createdAt = new Date().toISOString();
      const event = { id: randomUUID(), runId, tripId, sequence, type, payload, createdAt, created_at: createdAt };
      database.prepare('INSERT INTO agent_events VALUES (?,?,?,?,?,?,?)').run(event.id, runId, tripId, sequence, type, JSON.stringify(payload), createdAt);
      return event;
    },
    events(id) {
      return database.prepare('SELECT * FROM agent_events WHERE trip_id=? ORDER BY sequence').all(id).map(mapEvent);
    },
    saveVersion(id, itinerary, budget) {
      const version = database.prepare('SELECT COALESCE(MAX(version),0)+1 n FROM itinerary_versions WHERE trip_id=?').get(id).n;
      database.prepare('INSERT INTO itinerary_versions VALUES (?,?,?,?,?,?)').run(randomUUID(), id, version, JSON.stringify(itinerary), budget ? JSON.stringify(budget) : null, new Date().toISOString());
    },
    recoverAbandonedPlans(message = 'Planning interrupted before completion.') {
      const abandoned = database.prepare("SELECT * FROM trips WHERE status='planning'").all().map(parse);
      for (const trip of abandoned) {
        const openRuns = database.prepare('SELECT id FROM runs WHERE trip_id=? AND finished_at IS NULL').all(trip.id);
        for (const run of openRuns) store.setRun(run.id, 'failed', message);
        store.updateTrip(trip.id, { ...trip, status: 'failed' });
        store.addMessage(trip.id, 'assistant', `Planning failed: ${message}`);
      }
      return abandoned.length;
    },
  };
  return store;
}

export const store = createStore();
export const db = store.db;
