const KEY = 'tripmind.guest.trips';

export function loadGuestTrips() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export function upsertGuestTrip(entry) {
  const all = loadGuestTrips().filter((item) => item.trip?.id !== entry.trip.id);
  all.unshift(entry);
  localStorage.setItem(KEY, JSON.stringify(all));
}

export function removeGuestTrip(id) {
  localStorage.setItem(
    KEY,
    JSON.stringify(loadGuestTrips().filter((item) => item.trip?.id !== id)),
  );
}

export function clearGuestTrips(ids) {
  if (!ids) return localStorage.removeItem(KEY);
  const ban = new Set(ids);
  localStorage.setItem(
    KEY,
    JSON.stringify(loadGuestTrips().filter((item) => !ban.has(item.trip?.id))),
  );
}
