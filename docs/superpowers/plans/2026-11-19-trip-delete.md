# Trip Delete Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add confirmed trip deletion from the sidebar and trip detail view, blocked while a trip is planning.

**Architecture:** Extend the SQLite store with `deleteTrip`, expose `DELETE /api/trips/:id` (404 / 409 / 204), and wire trash controls in `App.jsx` that confirm, call the API, refresh the list, and return home if the active trip was removed. Cascades already exist on related tables.

**Tech Stack:** Express, better-sqlite3, React, node:test

**Spec:** `docs/superpowers/specs/2026-11-19-trip-delete-auth-guest-design.md` (Slice 1 only)

## Global Constraints

- Confirmation copy: `Delete this trip? This cannot be undone.`
- Delete unavailable when `status === 'planning'` (API returns `409`)
- Success status: `204` with empty body
- No soft-delete, undo toast, or planning-run abort
- Do not implement auth/guest in this plan (see companion plan)

## File map

| File | Responsibility |
| --- | --- |
| `server/db.js` | `deleteTrip(id)` |
| `server/index.js` | `DELETE /api/trips/:id` |
| `tests/gaps.test.js` | Store + HTTP-ish delete behavior tests (store-level + route via lightweight harness or store-only if route needs app export) |
| `src/ui/App.jsx` | Sidebar + detail delete handlers |
| `src/style.css` | Trash button styles matching existing trip-link chrome |

---

### Task 1: Store `deleteTrip` + cascade tests

**Files:**
- Modify: `server/db.js`
- Modify: `tests/gaps.test.js`

**Interfaces:**
- Consumes: existing `createStore(file)`, cascade FKs
- Produces: `store.deleteTrip(id) → boolean` (`true` if a row was deleted, `false` if missing)

- [ ] **Step 1: Write the failing tests**

Append to `tests/gaps.test.js`:

```js
test('deleteTrip removes the trip and cascaded rows', () => {
  const file = path.join(os.tmpdir(), `tripmind-del-${Date.now()}.db`);
  const store = createStore(file);
  const trip = store.createTrip({ request: 'Quiet weekend by the lake for two people.', preferences: { destination: 'Como' } });
  const runId = store.startRun(trip.id);
  store.addEvent(runId, trip.id, 1, 'stage', { stage: 'queued' });
  store.saveVersion(trip.id, { title: 'Como', days: [] }, { total: 10 });
  assert.equal(store.deleteTrip(trip.id), true);
  assert.equal(store.getTrip(trip.id), null);
  assert.equal(store.messages(trip.id).length, 0);
  assert.equal(store.events(trip.id).length, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE trip_id=?').get(trip.id).n, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM itinerary_versions WHERE trip_id=?').get(trip.id).n, 0);
  fs.unlinkSync(file);
});

test('deleteTrip returns false for unknown ids', () => {
  const file = path.join(os.tmpdir(), `tripmind-del-miss-${Date.now()}.db`);
  const store = createStore(file);
  assert.equal(store.deleteTrip('missing-id'), false);
  fs.unlinkSync(file);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test tests/gaps.test.js`

Expected: FAIL — `store.deleteTrip is not a function` (or equivalent)

- [ ] **Step 3: Implement `deleteTrip`**

In `server/db.js`, add to the `store` object (after `listTrips` is fine):

```js
deleteTrip(id) {
  const result = database.prepare('DELETE FROM trips WHERE id=?').run(id);
  return result.changes > 0;
},
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test tests/gaps.test.js`

Expected: PASS (all gaps tests including the new ones)

- [ ] **Step 5: Commit**

```bash
git add server/db.js tests/gaps.test.js
git commit -m "feat: add store.deleteTrip with cascade coverage"
```

---

### Task 2: `DELETE /api/trips/:id` route

**Files:**
- Modify: `server/index.js`
- Modify: `tests/gaps.test.js` (or create `tests/delete.test.js` if exporting the app is awkward — prefer testing via store status checks duplicated in a small HTTP test)

**Interfaces:**
- Consumes: `store.getTrip`, `store.deleteTrip`
- Produces: HTTP `DELETE /api/trips/:id` → 404 | 409 | 204

Because `server/index.js` currently listens on import, keep route logic thin and test the decision function OR start a temporary server in the test.

**Preferred approach:** extract a tiny helper in `server/index.js` (or inline) and add an HTTP test that imports `createStore` + spins Express only for delete — simplest path for this codebase:

- [ ] **Step 1: Write failing HTTP test in `tests/delete.test.js`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createStore } from '../server/db.js';

function mountDelete(app, store) {
  app.delete('/api/trips/:id', (req, res) => {
    const trip = store.getTrip(req.params.id);
    if (!trip) return res.status(404).json({ error: 'Trip not found' });
    if (trip.status === 'planning') return res.status(409).json({ error: 'Cannot delete a trip while planning is in progress.' });
    store.deleteTrip(trip.id);
    return res.status(204).end();
  });
}

test('DELETE /api/trips/:id returns 204 and removes the trip', async () => {
  const file = path.join(os.tmpdir(), `tripmind-http-del-${Date.now()}.db`);
  const store = createStore(file);
  const trip = store.createTrip({ request: 'Two quiet nights in Kyoto for cherry season.', preferences: {} });
  const app = express();
  mountDelete(app, store);
  const server = app.listen(0);
  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}/api/trips/${trip.id}`, { method: 'DELETE' });
  assert.equal(res.status, 204);
  assert.equal(store.getTrip(trip.id), null);
  server.close();
  fs.unlinkSync(file);
});

test('DELETE /api/trips/:id returns 409 while planning', async () => {
  const file = path.join(os.tmpdir(), `tripmind-http-plan-${Date.now()}.db`);
  const store = createStore(file);
  const trip = store.createTrip({ request: 'Coastal drive along the Algarve for a week.', preferences: {} });
  store.updateTrip(trip.id, { ...trip, status: 'planning' });
  const app = express();
  mountDelete(app, store);
  const server = app.listen(0);
  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}/api/trips/${trip.id}`, { method: 'DELETE' });
  assert.equal(res.status, 409);
  assert.ok(store.getTrip(trip.id));
  server.close();
  fs.unlinkSync(file);
});

test('DELETE /api/trips/:id returns 404 when missing', async () => {
  const file = path.join(os.tmpdir(), `tripmind-http-404-${Date.now()}.db`);
  const store = createStore(file);
  const app = express();
  mountDelete(app, store);
  const server = app.listen(0);
  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}/api/trips/nope`, { method: 'DELETE' });
  assert.equal(res.status, 404);
  server.close();
  fs.unlinkSync(file);
});
```

Note: After the real route exists in `server/index.js`, either keep `mountDelete` as a shared export from a tiny `server/routes/tripsDelete.js`, or duplicate the same handler body in `index.js` and leave the test’s local `mountDelete` as a contract mirror. **Do not leave two divergent implementations** — extract:

Create `server/tripHttp.js`:

```js
export function registerTripDeleteRoute(app, store) {
  app.delete('/api/trips/:id', (req, res) => {
    const trip = store.getTrip(req.params.id);
    if (!trip) return res.status(404).json({ error: 'Trip not found' });
    if (trip.status === 'planning') {
      return res.status(409).json({ error: 'Cannot delete a trip while planning is in progress.' });
    }
    store.deleteTrip(trip.id);
    return res.status(204).end();
  });
}
```

Tests import `registerTripDeleteRoute`; `server/index.js` calls it.

- [ ] **Step 2: Run test to verify fail**

Run: `node --test tests/delete.test.js`

Expected: FAIL — cannot find `registerTripDeleteRoute` / module missing (adjust Step 1 imports to the extract path once you create the file in Step 3; initially write the test importing `../server/tripHttp.js`)

- [ ] **Step 3: Implement route module + wire in `server/index.js`**

Create `server/tripHttp.js` with `registerTripDeleteRoute` as above.

In `server/index.js`, after the existing trip GET routes:

```js
import { registerTripDeleteRoute } from './tripHttp.js';
// ...
registerTripDeleteRoute(app, store);
```

Update `tests/delete.test.js` to import `registerTripDeleteRoute` instead of a local `mountDelete`.

- [ ] **Step 4: Run tests**

Run: `node --test tests/delete.test.js tests/gaps.test.js`

Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add server/tripHttp.js server/index.js tests/delete.test.js
git commit -m "feat: add DELETE /api/trips/:id with planning guard"
```

---

### Task 3: UI delete (sidebar + detail)

**Files:**
- Modify: `src/ui/App.jsx`
- Modify: `src/style.css`

**Interfaces:**
- Consumes: `DELETE /api/trips/:id`, existing `loadTrips`, `active`, `setView`
- Produces: `deleteTrip(trip)` UI action with confirm

- [ ] **Step 1: Add `deleteTrip` handler in `App`**

Near `openTrip`:

```js
async function deleteTrip(trip) {
  if (!trip?.id || trip.status === 'planning') return;
  if (!window.confirm('Delete this trip? This cannot be undone.')) return;
  setError('');
  try {
    const response = await fetch(`${API}/trips/${trip.id}`, { method: 'DELETE' });
    if (response.status === 409) throw new Error('Cannot delete a trip while planning is in progress.');
    if (!response.ok && response.status !== 204) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || 'Could not delete this trip.');
    }
    if (activeIdRef.current === trip.id) {
      socket.emit('leave-trip', trip.id);
      setActive(null);
      setEvents([]);
      setView('home');
      setBusy(false);
    }
    await loadTrips();
  } catch (err) {
    setError(err.message);
  }
}
```

Note: existing `json()` helper always parses JSON; `204` has no body — use raw `fetch` as above.

- [ ] **Step 2: Sidebar trash control**

Replace the trip-list map so each row is a flex container with open + delete:

```jsx
<div className="trip-list">
  {trips.map((trip) => (
    <div key={trip.id} className={`trip-link-row ${active?.id === trip.id ? 'active' : ''}`}>
      <button className={`trip-link ${active?.id === trip.id ? 'active' : ''}`} onClick={() => openTrip(trip)}>
        <span className={`trip-status ${trip.status}`} />
        <span className="trip-link-name">{trip.title || 'Untitled journey'}</span>
        <ArrowUpRight size={13} />
      </button>
      <button
        type="button"
        className="trip-delete"
        disabled={trip.status === 'planning'}
        aria-label={`Delete ${trip.title || 'trip'}`}
        onClick={(event) => {
          event.stopPropagation();
          deleteTrip(trip);
        }}
      >
        <Trash2 size={13} />
      </button>
    </div>
  ))}
</div>
```

Add `Trash2` to the lucide-react import.

- [ ] **Step 3: Pass delete into `TripView` and render detail button**

Update the `TripView` call:

```jsx
<TripView
  trip={active}
  events={events}
  busy={busy}
  tab={tab}
  setTab={setTab}
  change={change}
  setChange={setChange}
  replan={() => planTrip(true)}
  error={error}
  health={health}
  onBack={() => { setView('home'); setActive(null); setBusy(false); }}
  onDelete={() => deleteTrip(active)}
/>
```

In `TripView` top-actions (when not planning):

```jsx
<div className="top-actions">
  <span className={`status-pill ${trip?.status}`}>...</span>
  <button
    type="button"
    className="text-btn danger"
    disabled={trip?.status === 'planning' || busy}
    onClick={onDelete}
  >
    Delete trip
  </button>
  <div className="avatar small">L</div>
</div>
```

- [ ] **Step 4: CSS**

Add to `src/style.css` near `.trip-link`:

```css
.trip-link-row {
  display: flex;
  align-items: center;
  gap: 2px;
}
.trip-link-row .trip-link { flex: 1; min-width: 0; }
.trip-delete {
  border: 0;
  background: transparent;
  color: #8a8680;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  cursor: pointer;
  flex: none;
}
.trip-delete:hover:not(:disabled) { background: #efe8e4; color: #8b3a2a; }
.trip-delete:disabled { opacity: 0.35; cursor: not-allowed; }
.text-btn.danger {
  border: 0;
  background: transparent;
  color: #8b3a2a;
  font: inherit;
  font-size: 12px;
  letter-spacing: 0.04em;
  cursor: pointer;
  padding: 6px 8px;
}
.text-btn.danger:disabled { opacity: 0.4; cursor: not-allowed; }
```

- [ ] **Step 5: Manual smoke**

Run: `npm run dev`  
Create or open a non-planning trip → delete from sidebar (confirm) → trip disappears.  
Open a trip → Delete trip in header → lands on home.  
While status is planning, trash is disabled.

- [ ] **Step 6: Run automated tests + commit**

Run: `node --test tests/delete.test.js tests/gaps.test.js`

```bash
git add src/ui/App.jsx src/style.css
git commit -m "feat: add confirmed trip delete in sidebar and detail"
```

---

## Plan self-review

| Spec requirement | Task |
| --- | --- |
| `store.deleteTrip` + cascade | Task 1 |
| `DELETE` 404/409/204 | Task 2 |
| Sidebar + detail + confirm | Task 3 |
| Block while planning | Tasks 2–3 |
| Leave socket / clear active | Task 3 |

No auth/guest work in this plan.
