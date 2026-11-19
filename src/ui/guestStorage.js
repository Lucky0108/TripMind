const KEY = 'tripmind.guest.trips';

export function loadGuestTrips() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(raw)
      ? raw.filter((item) => (
        item
        && typeof item === 'object'
        && typeof item.trip?.id === 'string'
        && typeof item.guestAccessToken === 'string'
      ))
      : [];
  } catch {
    return [];
  }
}

export function upsertGuestTrip(entry) {
  const all = loadGuestTrips().filter((item) => item.trip?.id !== entry.trip.id);
  all.unshift(entry);
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
    return true;
  } catch {
    try {
      const compact = all.map(({ trip, guestAccessToken }) => ({ trip, guestAccessToken }));
      localStorage.setItem(KEY, JSON.stringify(compact));
      return true;
    } catch {
      return false;
    }
  }
}

export function removeGuestTrip(id) {
  try {
    localStorage.setItem(
      KEY,
      JSON.stringify(loadGuestTrips().filter((item) => item.trip?.id !== id)),
    );
    return true;
  } catch {
    return false;
  }
}

export function clearGuestTrips(ids) {
  try {
    if (!ids) {
      localStorage.removeItem(KEY);
      return true;
    }
    const ban = new Set(ids);
    localStorage.setItem(
      KEY,
      JSON.stringify(loadGuestTrips().filter((item) => !ban.has(item.trip?.id))),
    );
    return true;
  } catch {
    return false;
  }
}
