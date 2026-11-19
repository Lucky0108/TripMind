import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';

const authSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(8).max(200),
});

export async function hashPassword(password) {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password, hash) {
  return bcrypt.compare(password, hash);
}

function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: process.env.NODE_ENV === 'production',
  };
}

export function attachAuth(app, store) {
  const authLimiter = rateLimit({
    windowMs: 60_000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
  });

  app.use((req, _res, next) => {
    req.user = null;
    const sid = req.cookies?.tripmind_sid;
    if (!sid) return next();

    const session = store.getSession(sid);
    if (!session || Date.parse(session.expiresAt) <= Date.now()) {
      if (session) store.deleteSession(sid);
      return next();
    }

    req.user = store.findUserById(session.userId);
    req.sessionId = sid;
    return next();
  });

  app.post('/api/auth/register', authLimiter, async (req, res, next) => {
    try {
      const parsed = authSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'Invalid email or password' });

      const email = parsed.data.email.toLowerCase();
      if (store.findUserByEmail(email)) {
        return res.status(409).json({ error: 'An account with that email already exists.' });
      }

      const passwordHash = await hashPassword(parsed.data.password);
      const user = store.createUser({ email, passwordHash });
      if (req.sessionId) store.deleteSession(req.sessionId);
      const session = store.createSession(user.id);
      res.cookie('tripmind_sid', session.id, {
        ...sessionCookieOptions(),
        expires: new Date(session.expiresAt),
      });
      return res.status(201).json({ user: { id: user.id, email: user.email } });
    } catch (err) {
      if (err?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        return res.status(409).json({ error: 'An account with that email already exists.' });
      }
      return next(err);
    }
  });

  app.post('/api/auth/login', authLimiter, async (req, res, next) => {
    try {
      const parsed = authSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'Invalid email or password' });

      const user = store.findUserByEmail(parsed.data.email.toLowerCase());
      if (!user || !(await verifyPassword(parsed.data.password, user.passwordHash))) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      if (req.sessionId) store.deleteSession(req.sessionId);
      const session = store.createSession(user.id);
      res.cookie('tripmind_sid', session.id, {
        ...sessionCookieOptions(),
        expires: new Date(session.expiresAt),
      });
      return res.json({ user: { id: user.id, email: user.email } });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    if (req.sessionId) store.deleteSession(req.sessionId);
    res.clearCookie('tripmind_sid', sessionCookieOptions());
    return res.json({ ok: true });
  });

  app.get('/api/auth/me', (req, res) => {
    res.json({ user: req.user ? { id: req.user.id, email: req.user.email } : null });
  });
}
