import { config } from './config.js';
import { redis } from './redis.js';

export interface Point {
  lat: number;
  lng: number;
}

const GEO_KEY = 'riders:geo';
const SEEN_KEY = 'riders:seen';

/** One ping = two O(log n) Redis writes. Postgres is never touched. */
export async function saveLocation(riderId: string, at: Point): Promise<void> {
  await redis.multi().geoadd(GEO_KEY, at.lng, at.lat, riderId).zadd(SEEN_KEY, Date.now(), riderId).exec();
}

const onlineSince = () => Date.now() - config.riderOfflineSeconds * 1000;

export async function riderLocation(riderId: string): Promise<Point | null> {
  const [pos] = await redis.geopos(GEO_KEY, riderId);
  return pos ? { lng: Number(pos[0]), lat: Number(pos[1]) } : null;
}

/** Online riders within the radius, nearest first. */
export async function nearbyRiders(from: Point, radiusKm: number): Promise<{ id: string; km: number }[]> {
  const hits = (await redis.geosearch(
    GEO_KEY, 'FROMLONLAT', from.lng, from.lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', 300, 'WITHDIST',
  )) as [string, string][];
  if (!hits.length) return [];
  const seen = await redis.zmscore(SEEN_KEY, ...hits.map(([id]) => id));
  const since = onlineSince();
  // Freshness is checked here too, so a silent rider is never offered between sweeps.
  return hits
    .filter((_, i) => Number(seen[i] ?? 0) >= since)
    .map(([id, km]) => ({ id, km: Number(km) }));
}

export async function removeOfflineRiders(): Promise<number> {
  const stale = await redis.zrangebyscore(SEEN_KEY, '-inf', `(${onlineSince()}`);
  if (stale.length) await redis.multi().zrem(GEO_KEY, ...stale).zrem(SEEN_KEY, ...stale).exec();
  return stale.length;
}

export function distanceKm(a: Point, b: Point): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}
