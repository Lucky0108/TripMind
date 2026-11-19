import { z } from 'zod';
import { authorizeTrip, guestTokenFromReq } from './access.js';

function denyTripAccess(res, decision) {
  if (decision === '401') return res.status(401).json({ error: 'Authentication required' });
  if (decision === '403') return res.status(403).json({ error: 'Not allowed to access this trip' });
  return null;
}

export function registerTripDeleteRoute(app, store) {
  app.delete('/api/trips/:id', (req, res) => {
    const trip = store.getTrip(req.params.id);
    if (!trip) return res.status(404).json({ error: 'Trip not found' });
    const decision = authorizeTrip(store, trip, {
      user: req.user,
      guestToken: guestTokenFromReq(req),
    });
    if (decision !== 'allow') return denyTripAccess(res, decision);
    if (trip.status === 'planning') {
      return res.status(409).json({ error: 'Cannot delete a trip while planning is in progress.' });
    }
    store.deleteTrip(trip.id);
    return res.status(204).end();
  });
}

export function registerTripAccessRoutes(app, store) {
  app.get('/api/trips', (req, res) => {
    store.purgeExpiredGuestTrips();
    if (!req.user) return res.json({ trips: [] });
    return res.json({ trips: store.listTripsForUser(req.user.id) });
  });

  app.post('/api/trips/claim', (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    const items = z.array(z.object({
      id: z.string().uuid(),
      guestAccessToken: z.string().min(1),
    })).safeParse(req.body?.trips);
    if (!items.success) return res.status(400).json({ error: 'Invalid claim payload' });
    return res.json(store.claimTrips(req.user.id, items.data));
  });

  app.get('/api/trips/:id', (req, res) => {
    const trip = store.getTrip(req.params.id);
    if (!trip) return res.status(404).json({ error: 'Trip not found' });
    const decision = authorizeTrip(store, trip, {
      user: req.user,
      guestToken: guestTokenFromReq(req),
    });
    if (decision !== 'allow') return denyTripAccess(res, decision);
    return res.json({ trip, messages: store.messages(trip.id), events: store.events(trip.id) });
  });

  app.get('/api/trips/:id/events', (req, res) => {
    const trip = store.getTrip(req.params.id);
    if (!trip) return res.status(404).json({ error: 'Trip not found' });
    const decision = authorizeTrip(store, trip, {
      user: req.user,
      guestToken: guestTokenFromReq(req),
    });
    if (decision !== 'allow') return denyTripAccess(res, decision);
    return res.json({ events: store.events(trip.id) });
  });

  registerTripDeleteRoute(app, store);
}

export function registerTripSocketHandlers(io, store) {
  io.use((socket, next) => {
    const cookie = socket.request.headers.cookie || '';
    const encodedSid = cookie.split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith('tripmind_sid='))
      ?.slice('tripmind_sid='.length);
    let sid = null;
    try {
      sid = encodedSid ? decodeURIComponent(encodedSid) : null;
    } catch {
      sid = null;
    }
    const session = sid ? store.getSession(sid) : null;
    if (session && Date.parse(session.expiresAt) > Date.now()) {
      socket.data.user = store.findUserById(session.userId);
    } else if (session) {
      store.deleteSession(sid);
    }
    next();
  });

  io.on('connection', (socket) => {
    socket.on('join-trip', (payload, ack) => {
      const tripId = typeof payload === 'string'
        ? payload
        : (typeof payload?.tripId === 'string' ? payload.tripId : null);
      const guestToken = typeof payload === 'object' && payload ? payload.guestAccessToken : null;
      const trip = tripId ? store.getTrip(tripId) : null;
      const decision = authorizeTrip(store, trip, {
        user: socket.data.user || null,
        guestToken,
      });
      if (decision !== 'allow') {
        if (typeof ack === 'function') ack({ ok: false, error: decision });
        return;
      }
      socket.join(`trip:${tripId}`);
      if (typeof ack === 'function') ack({ ok: true, tripId });
    });

    socket.on('leave-trip', (payload, ack) => {
      const tripId = typeof payload === 'string'
        ? payload
        : (typeof payload?.tripId === 'string' ? payload.tripId : null);
      if (tripId) socket.leave(`trip:${tripId}`);
      if (typeof ack === 'function') ack({ ok: true, tripId });
    });
  });
}
