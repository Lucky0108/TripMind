import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const file = process.env.DATABASE_PATH || './data/tripmind.db';
fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
export const db = new Database(file);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS trips (id TEXT PRIMARY KEY, title TEXT NOT NULL, request TEXT NOT NULL, preferences TEXT NOT NULL, itinerary TEXT, budget TEXT, status TEXT NOT NULL DEFAULT 'draft', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE, state TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, error TEXT);
CREATE TABLE IF NOT EXISTS agent_events (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE, sequence INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS itinerary_versions (id TEXT PRIMARY KEY, trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE, version INTEGER NOT NULL, itinerary TEXT NOT NULL, budget TEXT, created_at TEXT NOT NULL, UNIQUE(trip_id, version));
`);
const parse = (r) => r && ({ ...r, preferences: JSON.parse(r.preferences), itinerary: r.itinerary ? JSON.parse(r.itinerary) : null, budget: r.budget ? JSON.parse(r.budget) : null });
export const store = {
 createTrip({ request, preferences }) { const id=randomUUID(), now=new Date().toISOString(), title=preferences.destination || request.slice(0,64); db.prepare('INSERT INTO trips VALUES (?,?,?,?,?,?,?,?,?)').run(id,title,request,JSON.stringify(preferences),null,null,'draft',now,now); db.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run(randomUUID(),id,'user',request,now); return this.getTrip(id); },
 getTrip(id) { return parse(db.prepare('SELECT * FROM trips WHERE id=?').get(id)); },
 listTrips() { return db.prepare('SELECT * FROM trips ORDER BY updated_at DESC').all().map(parse); },
 updateTrip(id, fields) { const now=new Date().toISOString(); db.prepare('UPDATE trips SET preferences=?, itinerary=?, budget=?, status=?, updated_at=? WHERE id=?').run(JSON.stringify(fields.preferences), fields.itinerary?JSON.stringify(fields.itinerary):null,fields.budget?JSON.stringify(fields.budget):null,fields.status,now,id); return this.getTrip(id); },
 addMessage(id,role,content) { db.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run(randomUUID(),id,role,content,new Date().toISOString()); },
 messages(id) { return db.prepare('SELECT role,content,created_at FROM messages WHERE trip_id=? ORDER BY created_at').all(id); },
 startRun(id) { const runId=randomUUID(); db.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?)').run(runId,id,'queued',new Date().toISOString(),null,null); return runId; },
 setRun(id,state,error=null) { db.prepare('UPDATE runs SET state=?, finished_at=?, error=? WHERE id=?').run(state,['completed','failed'].includes(state)?new Date().toISOString():null,error,id); },
 addEvent(runId,tripId,sequence,type,payload) { const e={id:randomUUID(),runId,tripId,sequence,type,payload,createdAt:new Date().toISOString()}; db.prepare('INSERT INTO agent_events VALUES (?,?,?,?,?,?,?)').run(e.id,runId,tripId,sequence,type,JSON.stringify(payload),e.createdAt); return e; },
 events(id) { return db.prepare('SELECT * FROM agent_events WHERE trip_id=? ORDER BY sequence').all(id).map(e=>({...e,payload:JSON.parse(e.payload)})); },
 saveVersion(id,itinerary,budget) { const v=db.prepare('SELECT COALESCE(MAX(version),0)+1 n FROM itinerary_versions WHERE trip_id=?').get(id).n; db.prepare('INSERT INTO itinerary_versions VALUES (?,?,?,?,?,?)').run(randomUUID(),id,v,JSON.stringify(itinerary),budget?JSON.stringify(budget):null,new Date().toISOString()); }
};
