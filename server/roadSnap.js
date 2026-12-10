const HOME = { lat: 10.0479, lng: 76.3347 };
const METERS_PER_DEGREE_LAT = 111_320;
const METERS_PER_DEGREE_LNG = METERS_PER_DEGREE_LAT * Math.cos((HOME.lat * Math.PI) / 180);
const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
const OVERPASS_QUERY = 'way["highway"~"footway|pedestrian|path|residential|living_street|unclassified|tertiary|secondary|service"](around:700,10.0479,76.3347);out geom;';

let walkableSegments = [];

function toLocalMeters(lat, lng) {
  return {
    x: (lng - HOME.lng) * METERS_PER_DEGREE_LNG,
    y: (lat - HOME.lat) * METERS_PER_DEGREE_LAT,
  };
}

function toLatLng(x, y) {
  return {
    lat: HOME.lat + y / METERS_PER_DEGREE_LAT,
    lng: HOME.lng + x / METERS_PER_DEGREE_LNG,
  };
}

function projectPoint(point, segment) {
  const dx = segment.bx - segment.ax;
  const dy = segment.by - segment.ay;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0
    ? 0
    : Math.max(0, Math.min(1, ((point.x - segment.ax) * dx + (point.y - segment.ay) * dy) / lengthSquared));
  const x = segment.ax + t * dx;
  const y = segment.ay + t * dy;
  const deltaX = point.x - x;
  const deltaY = point.y - y;
  return { x, y, distance: Math.hypot(deltaX, deltaY) };
}

export async function initRoads() {
  try {
    const response = await fetch(OVERPASS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: `data=${encodeURIComponent(OVERPASS_QUERY)}`,
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Overpass returned HTTP ${response.status}`);

    const payload = await response.json();
    const nextSegments = [];
    for (const way of payload.elements ?? []) {
      const geometry = way.geometry;
      if (!Array.isArray(geometry) || geometry.length < 2) continue;

      for (let index = 1; index < geometry.length; index += 1) {
        const a = geometry[index - 1];
        const b = geometry[index];
        if (![a?.lat, a?.lon, b?.lat, b?.lon].every(Number.isFinite)) continue;
        const localA = toLocalMeters(a.lat, a.lon);
        const localB = toLocalMeters(b.lat, b.lon);
        if (Math.hypot(localB.x - localA.x, localB.y - localA.y) === 0) continue;
        nextSegments.push({ ax: localA.x, ay: localA.y, bx: localB.x, by: localB.y });
      }
    }

    walkableSegments = nextSegments;
    return walkableSegments.length;
  } catch (error) {
    console.warn(`Walkable street data unavailable: ${error?.message ?? error}`);
    return walkableSegments.length;
  }
}

export function snapToWalkable(lat, lng, maxSnapMeters = 28) {
  if (walkableSegments.length === 0 || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return { lat, lng, snapped: false };
  }

  const point = toLocalMeters(lat, lng);
  let closest = null;
  for (const segment of walkableSegments) {
    const projected = projectPoint(point, segment);
    if (!closest || projected.distance < closest.distance) {
      closest = { ...projected };
    }
  }

  if (!closest || (closest.distance > maxSnapMeters && closest.distance > 60)) {
    return { lat, lng, snapped: false };
  }
  return { ...toLatLng(closest.x, closest.y), snapped: true };
}

export function getWalkableSegmentsLatLng() {
  return walkableSegments.map((segment) => ({
    a: toLatLng(segment.ax, segment.ay),
    b: toLatLng(segment.bx, segment.by),
  }));
}
