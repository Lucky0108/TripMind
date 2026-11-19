import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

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

const parse = (row) => {
  if (!row) return row;
  const {
    user_id: userId = null,
    guest_expires_at: guestExpiresAt = null,
    guest_token_hash: _guestTokenHash,
    ...trip
  } = row;
  return {
    ...trip,
    preferences: JSON.parse(row.preferences),
    itinerary: row.itinerary ? JSON.parse(row.itinerary) : null,
    budget: row.budget ? JSON.parse(row.budget) : null,
    userId,
    guestExpiresAt,
  };
};

const parseUser = (row, { includePasswordHash = true } = {}) => row && ({
  id: row.id,
  email: row.email,
  createdAt: row.created_at,
  ...(includePasswordHash ? { passwordHash: row.password_hash } : {}),
});

const parseSession = (row) => row && ({
  id: row.id,
  userId: row.user_id,
  expiresAt: row.expires_at,
});

function hashGuestToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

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
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
`);

  const tripCols = database.prepare('PRAGMA table_info(trips)').all().map((column) => column.name);
  if (!tripCols.includes('user_id')) {
    database.exec('ALTER TABLE trips ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE SET NULL');
  }
  if (!tripCols.includes('guest_expires_at')) {
    database.exec('ALTER TABLE trips ADD COLUMN guest_expires_at TEXT');
  }
  if (!tripCols.includes('guest_token_hash')) {
    database.exec('ALTER TABLE trips ADD COLUMN guest_token_hash TEXT');
  }
  const legacyGuestExpiry = new Date(Date.now() + 7 * 864e5).toISOString();
  database.prepare(`
    UPDATE trips
    SET guest_expires_at = ?
    WHERE user_id IS NULL AND guest_expires_at IS NULL
  `).run(legacyGuestExpiry);

  const store = {
    db: database,
    hashGuestToken,
    createUser({ email, passwordHash }) {
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      database.prepare('INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)')
        .run(id, email, passwordHash, createdAt);
      return parseUser(
        database.prepare('SELECT * FROM users WHERE id=?').get(id),
        { includePasswordHash: false },
      );
    },
    findUserByEmail(email) {
      return parseUser(database.prepare('SELECT * FROM users WHERE email=?').get(email)) || null;
    },
    findUserById(id) {
      return parseUser(
        database.prepare('SELECT * FROM users WHERE id=?').get(id),
        { includePasswordHash: false },
      ) || null;
    },
    createSession(userId, { days = 14 } = {}) {
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      const expiresAt = new Date(Date.now() + days * 864e5).toISOString();
      database.prepare('INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
        .run(id, userId, expiresAt, createdAt);
      return store.getSession(id);
    },
    getSession(id) {
      return parseSession(database.prepare('SELECT * FROM sessions WHERE id=?').get(id)) || null;
    },
    deleteSession(id) {
      database.prepare('DELETE FROM sessions WHERE id=?').run(id);
    },
    createTrip({ request, preferences, userId = null }) {
      const id = randomUUID();
      const now = new Date().toISOString();
      const prefs = normalizePreferences(preferences || {});
      const title = prefs.destination || request.slice(0, 64);
      const guestAccessToken = userId ? undefined : randomUUID();
      const guestExpiresAt = userId ? null : new Date(Date.now() + 7 * 864e5).toISOString();
      const guestTokenHash = guestAccessToken ? hashGuestToken(guestAccessToken) : null;
      database.prepare(`
        INSERT INTO trips (
          id, title, request, preferences, itinerary, budget, status, created_at, updated_at,
          user_id, guest_expires_at, guest_token_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        title,
        request,
        JSON.stringify(prefs),
        null,
        null,
        'draft',
        now,
        now,
        userId,
        guestExpiresAt,
        guestTokenHash,
      );
      database.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run(randomUUID(), id, 'user', request, now);
      return { trip: store.getTrip(id), ...(guestAccessToken ? { guestAccessToken } : {}) };
    },
    getTrip(id) {
      return parse(database.prepare('SELECT * FROM trips WHERE id=?').get(id)) || null;
    },
    listTrips() {
      return database.prepare('SELECT * FROM trips ORDER BY updated_at DESC').all().map(parse);
    },
    listTripsForUser(userId) {
      return database.prepare('SELECT * FROM trips WHERE user_id=? ORDER BY updated_at DESC').all(userId).map(parse);
    },
    claimTrips(userId, items) {
      const claim = database.transaction(() => {
        const claimed = [];
        const skipped = [];
        for (const item of items) {
          const row = database.prepare('SELECT user_id, guest_expires_at, guest_token_hash FROM trips WHERE id=?')
            .get(item.id);
          const expired = row?.guest_expires_at && Date.parse(row.guest_expires_at) <= Date.now();
          const canValidateToken = (
            typeof item?.guestAccessToken === 'string'
            && item.guestAccessToken.length > 0
            && row?.guest_token_hash
          );
          const validToken = canValidateToken
            && row.guest_token_hash === hashGuestToken(item.guestAccessToken);
          if (!row || row.user_id || expired || !validToken) {
            skipped.push({ id: item.id });
            continue;
          }
          database.prepare(`
            UPDATE trips
            SET user_id=?, guest_expires_at=NULL, guest_token_hash=NULL, updated_at=?
            WHERE id=?
          `).run(userId, new Date().toISOString(), item.id);
          claimed.push(item.id);
        }
        return { claimed, skipped };
      });
      return claim();
    },
    purgeExpiredGuestTrips(now = new Date()) {
      const result = database.prepare(`
        DELETE FROM trips
        WHERE user_id IS NULL AND guest_expires_at IS NOT NULL AND guest_expires_at <= ?
      `).run(now.toISOString());
      return result.changes;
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
