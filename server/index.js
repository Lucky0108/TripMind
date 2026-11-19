import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { createServer } from 'node:http';
import { Server as SocketServer } from 'socket.io';
import rateLimit from 'express-rate-limit';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { store, normalizePreferences } from './db.js';
import { createTravelRegistry } from './tools/index.js';
import { createModelClient } from './agent/modelClient.js';
import { runAgent } from './agent/orchestrator.js';
import { evaluatePlan } from './tools/itineraryTools.js';
import { resolveTripBudget } from './tools/budgetTools.js';
import { registerTripDeleteRoute } from './tripHttp.js';
import { attachAuth } from './auth.js';

store.purgeExpiredGuestTrips();
const recovered = store.recoverAbandonedPlans('Planning interrupted before completion. Start the plan again.');
if (recovered) console.log(`Recovered ${recovered} abandoned planning trip(s).`);

const app = express();
const server = createServer(app);
const clientOrigin = process.env.CLIENT_ORIGIN || 'http://localhost:5173';
const io = new SocketServer(server, { cors: { origin: clientOrigin, credentials: true } });

io.on('connection', (socket) => {
  socket.on('join-trip', (id, ack) => {
    if (id) socket.join(`trip:${id}`);
    if (typeof ack === 'function') ack({ ok: true, tripId: id });
  });
  socket.on('leave-trip', (id, ack) => {
    if (id) socket.leave(`trip:${id}`);
    if (typeof ack === 'function') ack({ ok: true, tripId: id });
  });
});

app.use(cors({ origin: clientOrigin, credentials: true }));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
app.use('/api', rateLimit({ windowMs: 60000, limit: 30, standardHeaders: true, legacyHeaders: false }));
attachAuth(app, store);

app.get('/api/health', (_, res) => res.json({
  ok: true,
  aiConfigured: Boolean(process.env.OPENAI_API_KEY),
  searchConfigured: Boolean(process.env.TAVILY_API_KEY),
}));

app.get('/api/trips', (_, res) => res.json({ trips: store.listTrips() }));

app.get('/api/trips/:id', (req, res) => {
  const trip = store.getTrip(req.params.id);
  if (!trip) return res.status(404).json({ error: 'Trip not found' });
  res.json({ trip, messages: store.messages(trip.id), events: store.events(trip.id) });
});

registerTripDeleteRoute(app, store);

const tripSchema = z.object({
  request: z.string().min(8).max(5000),
  preferences: z.object({
    startingCity: z.string().optional(),
    destination: z.string().optional(),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    durationDays: z.number().int().min(1).max(60).optional(),
    travellers: z.number().int().min(1).max(20).default(1),
    budget: z.number().positive().optional(),
    currency: z.string().length(3).default('USD'),
    interests: z.array(z.string()).default([]),
    transport: z.string().optional(),
    accommodation: z.string().optional(),
    pace: z.enum(['relaxed', 'balanced', 'packed']).default('balanced'),
  }).default({}),
});

app.post('/api/trips', async (req, res) => {
  const parsed = tripSchema.safeParse({
    ...req.body,
    preferences: normalizePreferences(req.body?.preferences || {}),
  });
  if (!parsed.success) return res.status(400).json({ error: 'Invalid trip request', details: parsed.error.issues });
  const created = store.createTrip({ ...parsed.data, userId: null });
  res.status(201).json({
    trip: created.trip,
    ...(created.guestAccessToken ? { guestAccessToken: created.guestAccessToken } : {}),
  });
});

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]);
}

app.post('/api/trips/:id/plan', async (req, res) => {
  const trip = store.getTrip(req.params.id);
  if (!trip) return res.status(404).json({ error: 'Trip not found' });
  if (!process.env.OPENAI_API_KEY) {
    return res.status(503).json({ error: 'AI planning is unavailable until OPENAI_API_KEY is configured on the server.' });
  }
  const input = z.object({ message: z.string().max(2000).optional() }).safeParse(req.body || {});
  if (!input.success) return res.status(400).json({ error: 'Invalid message' });

  const openRuns = store.db.prepare('SELECT id FROM runs WHERE trip_id=? AND finished_at IS NULL').all(trip.id);
  for (const run of openRuns) store.setRun(run.id, 'failed', 'Superseded by a new planning run.');

  const runId = store.startRun(trip.id);
  store.setRun(runId, 'running');
  let sequence = store.events(trip.id).length;
  let active = true;
  const emit = ({ type, payload, state }) => {
    if (!active) return;
    const event = store.addEvent(runId, trip.id, ++sequence, type, { ...payload, state });
    io.to(`trip:${trip.id}`).emit('agent:event', event);
  };

  store.updateTrip(trip.id, { ...trip, status: 'planning' });
  store.addMessage(trip.id, 'user', input.data.message || trip.request);
  res.status(202).json({ runId, status: 'planning' });

  (async () => {
    try {
      const reqMsg = input.data.message || `Create a thoughtful travel plan for this request: ${trip.request}`;
      const preferences = normalizePreferences(trip.preferences || {});
      const context = {
        ...preferences,
        existingItinerary: trip.itinerary,
        request: trip.request,
        userChange: input.data.message || null,
      };
      const history = [{
        role: 'user',
        content: `${reqMsg}\nTrip constraints: ${JSON.stringify(context)}\nWhen finished, respond with a concise summary followed by <itinerary>{valid JSON matching create_itinerary schema}</itinerary>. Use the create_itinerary tool before finalizing.`,
      }];
      const timeoutMs = Number(process.env.AGENT_TIMEOUT_MS) || 180000;
      const result = await withTimeout(
        runAgent({
          model: createModelClient(),
          registry: createTravelRegistry(),
          messages: history,
          context,
          onEvent: emit,
          maxIterations: Number(process.env.AGENT_MAX_ITERATIONS) || 10,
          maxToolCalls: Number(process.env.AGENT_MAX_TOOL_CALLS) || 18,
        }),
        timeoutMs,
        'Planning timed out before a complete itinerary was ready. Please try again.',
      );

      let itinerary = null;
      const match = result.message.match(/<itinerary>([\s\S]*?)<\/itinerary>/);
      if (match) {
        try { itinerary = JSON.parse(match[1]); } catch { /* ignore malformed final JSON */ }
      }
      if (!itinerary) {
        for (const observation of [...result.observations].reverse()) {
          if (observation.name === 'create_itinerary' && observation.result?.itinerary) {
            itinerary = observation.result.itinerary;
            break;
          }
        }
      }
      if (!itinerary) throw new Error('The agent completed without returning a valid structured itinerary. Please try again.');

      const evaluation = evaluatePlan(itinerary, preferences);
      const budget = resolveTripBudget({ itinerary, preferences, observations: result.observations });
      emit({ type: 'evaluation', payload: { result: evaluation, deterministicBudget: budget, revisionRecommended: !evaluation.passed } });
      store.updateTrip(trip.id, {
        ...trip,
        title: itinerary.title || trip.title,
        preferences,
        itinerary,
        budget,
        status: 'completed',
      });
      store.saveVersion(trip.id, itinerary, budget);
      store.addMessage(trip.id, 'assistant', result.message);
      store.setRun(runId, 'completed');
      emit({
        type: 'completion',
        payload: {
          status: 'completed',
          summary: result.message,
          toolCalls: result.state.toolCalls,
          iterations: result.state.iterations,
        },
      });
    } catch (error) {
      store.setRun(runId, 'failed', error.message);
      store.updateTrip(trip.id, { ...trip, status: 'failed' });
      store.addMessage(trip.id, 'assistant', `Planning failed: ${error.message}`);
      // runAgent already emits failure for execution errors; emit here for timeouts and finalization errors.
      if (!error.executionState) emit({ type: 'failure', payload: { message: error.message } });
    } finally {
      active = false;
    }
  })();
});

app.get('/api/trips/:id/events', (req, res) => {
  const trip = store.getTrip(req.params.id);
  if (!trip) return res.status(404).json({ error: 'Trip not found' });
  res.json({ events: store.events(trip.id) });
});

if (fs.existsSync('dist')) {
  app.use(express.static('dist'));
  app.get('*', (req, res, next) => (req.path.startsWith('/api/') ? next() : res.sendFile(path.resolve('dist/index.html'))));
}

const port = Number(process.env.PORT) || 3001;
server.listen(port, () => console.log(`TripMind server listening on ${port}`));
