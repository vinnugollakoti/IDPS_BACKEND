import { BUS_TRIP_STALE_MS, isBusTripStale } from "./busTripFreshness";

type FleetBus = {
  id: number; busNumber: string | null; routeName: string | null; route: string[];
  driverName: string; phone: string; driverUserId: number | null;
  driverUser: { name: string; driver: { phone: string } | null } | null;
  trips: { driverUserId: number; period: string; lastPingAt: Date; latitude: number; longitude: number }[];
};

export function fleetEntry(bus: FleetBus, locate: number | null, now: number) {
  const trip = bus.trips[0];
  const assigned = trip && bus.driverUserId === trip.driverUserId;
  const live = assigned && !isBusTripStale(trip.lastPingAt, now)
    && Math.abs(trip.latitude) <= 90 && Math.abs(trip.longitude) <= 180;
  const name = bus.driverUser?.name || bus.driverName;
  return {
    id: bus.id, number: bus.busNumber || String(bus.id), routeName: bus.routeName, stops: bus.route,
    driver: name && name !== "Unassigned"
      ? { name, phone: bus.driverUser?.driver?.phone || bus.phone || null } : null,
    status: live ? "LIVE" : assigned ? "STALE" : "IDLE",
    period: assigned ? trip.period : null,
    ageMs: assigned ? Math.max(0, now - trip.lastPingAt.getTime()) : null,
    validForMs: live ? Math.min(BUS_TRIP_STALE_MS, trip.lastPingAt.getTime() + BUS_TRIP_STALE_MS - now) : 0,
    location: live && bus.id === locate ? { latitude: trip.latitude, longitude: trip.longitude } : null,
  };
}
