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
