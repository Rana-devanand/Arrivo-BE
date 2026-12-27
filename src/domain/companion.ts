import { decodePolyline, haversine, type LatLng } from '../lib/polyline.js';
import type { Journey, LocationPoint } from '../types.js';

export interface Companion {
  version: number;
  enabled?: boolean;
  night?: boolean;
  battery?: number | null;
  batteryAt?: number;
  since?: number;
  pending?: 'route' | 'stop' | 'night' | 'family' | null;
  asked?: number;
  alerted?: boolean;
  requested?: number;
  replied?: number;
  detour?: boolean;
}

export const minute = 60000;
function offRoute(p: LatLng, route: LatLng[], threshold: number) {
  const scale = Math.cos((p.lat * Math.PI) / 180);
  for (let i = 1; i < route.length; i++) {
    const a = route[i - 1]!,
      b = route[i]!;
    const x = (a.lng - p.lng) * scale,
      y = a.lat - p.lat;
    const dx = (b.lng - a.lng) * scale,
      dy = b.lat - a.lat;
    const t = Math.max(0, Math.min(1, -(x * dx + y * dy) / (dx * dx + dy * dy || 1)));
    if (Math.hypot(x + t * dx, y + t * dy) * 111195 < threshold) return false;
  }
  return route.length >= 3;
}

// Newest first. A gap in reporting is handled by the existing stale-location check.
export function concern(j: Journey, s: Companion, points: LocationPoint[], now: number): Companion['pending'] {
  if (!s.enabled || j.sharingPaused || s.pending) return null;
  const age = (p: LocationPoint) => now - Date.parse(p.recordedAt);
  const fixes = points.filter(
    (p) =>
      age(p) >= 0 && Date.parse(p.recordedAt) >= (s.since ?? 0) && p.accuracy != null && p.accuracy >= 0 && p.accuracy <= 80,
  );
  const last = fixes[0];
  if (!last || age(last) > 3 * minute) return null;
  if (
    j.destinationLat != null &&
    j.destinationLng != null &&
    haversine(last, { lat: j.destinationLat, lng: j.destinationLng }) < 250
  )
    return null;
  const recent: LocationPoint[] = [];
  for (const point of fixes) {
    if (recent.length && age(point) - age(recent[recent.length - 1]!) > 4 * minute) break;
    recent.push(point);
  }
  const span = age(recent[recent.length - 1]!) - age(last);
  if (!s.detour && j.routePolyline && span >= 2 * minute && recent.length >= 3) {
    const route = decodePolyline(j.routePolyline);
    const sample = recent.find((p) => age(p) - age(last) >= 2 * minute)!;
    const index = recent.indexOf(sample);
    if (index >= 2 && [last, recent[Math.floor(index / 2)]!, sample].every((p) => offRoute(p, route, s.night ? 1000 : 2000)))
      return 'route';
  }
  const duration = (s.night ? 10 : 15) * minute;
  if (
    span >= duration &&
    recent
      .filter((p) => age(p) - age(last) <= duration + minute)
      .every((p) => haversine(last, p) < 100 && (p.speed ?? 0) < 2)
  )
    return 'stop';
  if (s.night && now - (s.since ?? Date.parse(j.startedAt)) >= 30 * minute) return 'night';
  return null;
}
