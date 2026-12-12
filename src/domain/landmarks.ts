import { haversine } from '../lib/polyline.js';
import type { Landmark } from '../lib/wiki.js';
import type { PlaceAlertRecord, TravelMode } from '../types.js';

/** "Famous" means an article in at least this many Wikipedia languages. Keeps it to places people have heard of. */
export const MIN_FAME = 25;
/** At most this many "passing near" notifications on one journey, and at least this long between two. */
export const MAX_PLACE_ALERTS = 8;
export const PLACE_ALERT_GAP_MS = 30 * 60_000;
/** A position older than this is not "where they are now". */
export const PLACE_FRESH_MS = 10 * 60_000;

/** How close counts as passing: walking sees less than driving. */
export function passingRadiusM(mode: TravelMode): number {
  if (mode === 'walk') return 400;
  if (mode === 'bike') return 800;
  return 1500;
}

/** The search is made around the middle of a ~1 km square (so the answer can be kept for everybody who passes). */
export const CELL_DECIMALS = 2;
export const CELL_SEARCH_RADIUS_M = 2500;

export function cellOf(lat: number, lng: number): { lat: number; lng: number; key: string } {
  const f = 10 ** CELL_DECIMALS;
  const cl = Math.round(lat * f) / f;
  const cg = Math.round(lng * f) / f;
  return { lat: cl, lng: cg, key: `landmarks:${cl.toFixed(CELL_DECIMALS)}:${cg.toFixed(CELL_DECIMALS)}` };
}

export const placeKeyOf = (l: Pick<Landmark, 'qid' | 'title'>): string => l.qid ?? l.title;

/** Whether a journey may be told about another place now (cap and spacing). */
export function mayAlert(done: PlaceAlertRecord[], nowMs: number): boolean {
  if (done.length >= MAX_PLACE_ALERTS) return false;
  const last = done.map((d) => Date.parse(d.sentAt)).reduce((a, b) => Math.max(a, b), 0);
  return nowMs - last >= PLACE_ALERT_GAP_MS;
}

/** The most famous place within reach that has a picture and some text and was not told about yet. */
export function pickLandmark(
  list: Landmark[],
  at: { lat: number; lng: number },
  radiusM: number,
  alreadyTold: Set<string>,
): Landmark | null {
  const near = list
    .filter((l) => l.fame >= MIN_FAME && !!l.image && l.summary.length >= 40 && !alreadyTold.has(placeKeyOf(l)))
    .map((l) => ({ l, m: haversine(at, { lat: l.lat, lng: l.lng }) }))
    .filter((x) => x.m <= radiusM)
    .sort((a, b) => b.l.fame - a.l.fame || a.m - b.m);
  return near[0]?.l ?? null;
}

const TITLES = [
  (t: string) => `You are passing near ${t}`,
  (t: string) => `Curious? ${t} is close by`,
  (t: string) => `Look out: ${t} is nearby`,
  (t: string) => `Did you know about ${t}?`,
];

/** The notification text: a curious title and a short fact. No coordinates, no distance. */
export function curiosityText(l: Landmark, seed: number): { title: string; body: string } {
  const title = TITLES[Math.abs(seed) % TITLES.length]!(l.title);
  const first = l.summary.split(/(?<=[.!?])\s/)[0] ?? l.summary;
  const hook = first.length >= 40 ? first : l.summary;
  const body = hook.length > 180 ? `${hook.slice(0, 177).trimEnd()}…` : hook;
  return { title, body };
}

/** A small number from text, to vary the title without randomness (so the same place always reads the same). */
export function seedOf(text: string): number {
  let h = 0;
  for (const c of text) h = (h * 31 + c.charCodeAt(0)) | 0;
  return h;
}
