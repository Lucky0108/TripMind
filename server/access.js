export function authorizeTrip(store, trip, { user = null, guestToken = null } = {}) {
  if (!trip) return '404';
  if (trip.userId) {
    if (!user) return '401';
    return user.id === trip.userId ? 'allow' : '403';
  }
  if (guestToken == null || guestToken === '') return '401';
  if (typeof guestToken !== 'string') return '403';
  if (trip.guestExpiresAt && Date.parse(trip.guestExpiresAt) <= Date.now()) return '403';
  const row = store.db.prepare('SELECT guest_token_hash AS hash FROM trips WHERE id=?').get(trip.id);
  if (!row?.hash || row.hash !== store.hashGuestToken(guestToken)) return '403';
  return 'allow';
}

export function guestTokenFromReq(req) {
  return req.get('x-guest-token') || req.body?.guestAccessToken || null;
}
