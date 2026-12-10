import {
  cellToBoundary,
  cellToLatLng,
  greatCircleDistance,
  gridDisk,
  latLngToCell,
} from 'h3-js';
import { snapToWalkable } from './roadSnap.js';

export const RES = 11;
export const CENTER = { lat: 10.0479, lng: 76.3347 };
export const players = new Map();
const startingHexesByPlayer = new WeakMap();

const SPEED_LIMIT_MS = 9.0;
const JITTER_THRESHOLD_METERS = 2.5;
const MAX_CAPTURE_RADIUS = 12;
const MAX_ARENA_RADIUS_METERS = 900;
const METERS_PER_DEGREE_LAT = 111_320;
const METERS_PER_DEGREE_LNG = METERS_PER_DEGREE_LAT * Math.cos((CENTER.lat * Math.PI) / 180);

function toArenaMeters(lat, lng) {
  return {
    x: (lng - CENTER.lng) * METERS_PER_DEGREE_LNG,
    y: (lat - CENTER.lat) * METERS_PER_DEGREE_LAT,
  };
}

function fromArenaMeters(x, y) {
  return {
    lat: CENTER.lat + y / METERS_PER_DEGREE_LAT,
    lng: CENTER.lng + x / METERS_PER_DEGREE_LNG,
  };
}

function isWithinArena(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  const { x, y } = toArenaMeters(lat, lng);
  return Math.hypot(x, y) <= MAX_ARENA_RADIUS_METERS;
}

function clampToArena(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { ...CENTER };
  const { x, y } = toArenaMeters(lat, lng);
  const distance = Math.hypot(x, y);
  if (distance <= MAX_ARENA_RADIUS_METERS) return { lat, lng };
  const scale = MAX_ARENA_RADIUS_METERS / distance;
  return fromArenaMeters(x * scale, y * scale);
}

function snapInsideArena(lat, lng) {
  const bounded = clampToArena(lat, lng);
  const snapped = snapToWalkable(bounded.lat, bounded.lng);
  return isWithinArena(snapped.lat, snapped.lng) ? snapped : bounded;
}

function findEnclosedHexes(player) {
  if (player.claimedHexes.size === 0) return new Set();

  let latTotal = 0;
  let lngTotal = 0;
  for (const hex of player.claimedHexes) {
    const [lat, lng] = cellToLatLng(hex);
    latTotal += lat;
    lngTotal += lng;
  }

  const centerCell = latLngToCell(
    latTotal / player.claimedHexes.size,
    lngTotal / player.claimedHexes.size,
    RES,
  );
  const boundedHexes = gridDisk(centerCell, MAX_CAPTURE_RADIUS);
  const boundedSet = new Set(boundedHexes);
  const outsideReachable = new Set();
  const queue = [];

  // Any unclaimed hex on the edge of the bounded disk can reach the outside.
  for (const hex of boundedHexes) {
    if (player.claimedHexes.has(hex)) continue;
    const touchesOutside = gridDisk(hex, 1).some((neighbor) => !boundedSet.has(neighbor));
    if (touchesOutside) {
      outsideReachable.add(hex);
      queue.push(hex);
    }
  }

  for (let index = 0; index < queue.length; index += 1) {
    const hex = queue[index];
    for (const neighbor of gridDisk(hex, 1)) {
      if (
        boundedSet.has(neighbor) &&
        !player.claimedHexes.has(neighbor) &&
        !outsideReachable.has(neighbor)
      ) {
        outsideReachable.add(neighbor);
        queue.push(neighbor);
      }
    }
  }

  const enclosedHexes = new Set();
  for (const hex of boundedHexes) {
    if (!player.claimedHexes.has(hex) && !outsideReachable.has(hex)) {
      enclosedHexes.add(hex);
    }
  }
  return enclosedHexes;
}

export function addPlayer(id, name, color, lat, lng, isBot = false) {
  ({ lat, lng } = snapInsideArena(lat, lng));
  const cell = latLngToCell(lat, lng, RES);
  const claimedHexes = new Set(gridDisk(cell, 1));
  const playerData = {
    id,
    name,
    color,
    lat,
    lng,
    lastTimestamp: null,
    speedMs: 0,
    speedWarning: false,
    claimedHexes,
    activeTrail: [],
    score: 0,
    isBot,
  };
  const existingPlayer = players.get(id);
  const player = existingPlayer
    ? Object.assign(existingPlayer, playerData)
    : playerData;

  players.set(id, player);
  startingHexesByPlayer.set(player, new Set(claimedHexes));
  return player;
}

export function rebasePlayer(id, lat, lng) {
  const player = players.get(id);
  if (!player) return null;

  if (!(player.claimedHexes instanceof Set)) player.claimedHexes = new Set();
  if (!Array.isArray(player.activeTrail)) player.activeTrail = [];
  ({ lat, lng } = snapInsideArena(lat, lng));
  const cell = latLngToCell(lat, lng, RES);
  const oldStartingHexes = startingHexesByPlayer.get(player) ?? new Set();
  for (const hex of oldStartingHexes) player.claimedHexes.delete(hex);

  const newStartingHexes = new Set(gridDisk(cell, 1));
  for (const hex of newStartingHexes) player.claimedHexes.add(hex);
  startingHexesByPlayer.set(player, newStartingHexes);

  player.lat = lat;
  player.lng = lng;
  player.lastTimestamp = null;
  player.speedMs = 0;
  player.speedWarning = false;
  player.activeTrail = [];
  return player;
}

export function handleLocation(
  id,
  lat,
  lng,
  timestamp = Date.now(),
  { resetAnchor = false, skipRoadSnap = false } = {},
) {
  const player = players.get(id);
  if (!player) return null;
  if (!isWithinArena(lat, lng)) return null;

  if (!skipRoadSnap) {
    const snapped = snapToWalkable(lat, lng);
    if (!isWithinArena(snapped.lat, snapped.lng)) return null;
    lat = snapped.lat;
    lng = snapped.lng;
  }

  if (!(player.claimedHexes instanceof Set)) player.claimedHexes = new Set();
  if (!Array.isArray(player.activeTrail)) player.activeTrail = [];

  if (
    resetAnchor ||
    !player.lastTimestamp ||
    timestamp - player.lastTimestamp > 3000
  ) {
    player.lat = lat;
    player.lng = lng;
    player.lastTimestamp = timestamp;
    player.speedMs = 0;
    player.speedWarning = false;
    return null;
  }

  const dt = Math.max((timestamp - player.lastTimestamp) / 1000, 0.2);
  const dist = greatCircleDistance([player.lat, player.lng], [lat, lng], 'm');
  player.speedMs = dist / dt;

  if (player.speedMs > SPEED_LIMIT_MS) {
    player.speedWarning = true;
    player.activeTrail = [];
    player.lat = lat;
    player.lng = lng;
    player.lastTimestamp = timestamp;
    return { type: 'SPEED_LIMIT', playerId: id };
  }

  player.speedWarning = false;
  if (dist < JITTER_THRESHOLD_METERS) return null;

  player.lat = lat;
  player.lng = lng;
  player.lastTimestamp = timestamp;

  const hex = latLngToCell(lat, lng, RES);
  if (typeof hex !== 'string' || hex.length === 0) return null;
  let cutRival = null;
  for (const rival of players.values()) {
    if (
      rival.id === id ||
      !Array.isArray(rival.activeTrail) ||
      !rival.activeTrail.includes(hex)
    ) continue;
    rival.activeTrail = [];
    cutRival ??= rival;
  }
  if (cutRival) {
    return { type: 'TRAIL_CUT', cutBy: player.name, victim: cutRival.name };
  }

  if (player.claimedHexes.has(hex) && player.activeTrail.length > 0) {
    const capturedHexes = new Set();
    for (const trailHex of player.activeTrail) {
      if (!player.claimedHexes.has(trailHex)) {
        player.claimedHexes.add(trailHex);
        capturedHexes.add(trailHex);
      }
    }

    for (const enclosedHex of findEnclosedHexes(player)) {
      player.claimedHexes.add(enclosedHex);
      capturedHexes.add(enclosedHex);
    }

    for (const rival of players.values()) {
      if (rival.id === id) continue;
      if (!(rival.claimedHexes instanceof Set)) rival.claimedHexes = new Set();
      for (const capturedHex of capturedHexes) {
        rival.claimedHexes.delete(capturedHex);
      }
    }

    player.activeTrail = [];
    const count = capturedHexes.size;
    player.score += count;
    return { type: 'CAPTURED', playerId: id, count };
  }

  if (
    !player.claimedHexes.has(hex) &&
    !player.activeTrail.includes(hex)
  ) {
    player.activeTrail.push(hex);
  }

  return null;
}

export function simulateScooterJump(id) {
  const player = players.get(id);
  if (!player) return null;

  const startTimestamp = player.lastTimestamp ?? Date.now();
  player.lastTimestamp = startTimestamp;
  const latAfter60m = player.lat + 60 / 111_320;
  return handleLocation(
    id,
    latAfter60m,
    player.lng,
    startTimestamp + 1000,
    { skipRoadSnap: true },
  );
}

export function getSnapshot() {
  const claimedHexes = {};
  const activeTrails = {};
  const snapshotPlayers = [...new Map(
    [...players.values()].map((player) => [player.id, player]),
  ).values()];

  for (const player of snapshotPlayers) {
    for (const hex of player.claimedHexes) {
      claimedHexes[hex] = {
        ownerId: player.id,
        color: player.color,
        coords: cellToBoundary(hex),
      };
    }

    if (player.activeTrail.length > 0) {
      activeTrails[player.id] = {
        color: player.color,
        hexes: [...player.activeTrail],
        coords: player.activeTrail.map((hex) => cellToBoundary(hex)),
      };
    }
  }

  return {
    players: snapshotPlayers.map((player) => ({
      ...player,
      claimedHexes: [...player.claimedHexes],
      activeTrail: [...player.activeTrail],
    })),
    claimedHexes,
    activeTrails,
  };
}

// A small instance API for server code; the exported functions remain useful
// for callers that prefer the module-level engine.
export class GameEngine {
  get players() {
    return players;
  }

  addPlayer(...args) {
    return addPlayer(...args);
  }

  rebasePlayer(...args) {
    return rebasePlayer(...args);
  }

  handleLocation(...args) {
    return handleLocation(...args);
  }

  simulateScooterJump(...args) {
    return simulateScooterJump(...args);
  }

  getSnapshot() {
    return getSnapshot();
  }

  reset() {
    players.clear();
  }
}
