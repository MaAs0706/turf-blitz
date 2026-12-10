import {
  cellToBoundary,
  greatCircleDistance,
  gridDisk,
  latLngToCell,
} from 'h3-js';

export const RES = 11;
export const CENTER = { lat: 10.0469, lng: 76.3182 };
export const players = new Map();

const SPEED_LIMIT_MS = 7.5;
const JITTER_THRESHOLD_METERS = 2.5;

export function addPlayer(id, name, color, lat, lng, isBot = false) {
  const cell = latLngToCell(lat, lng, RES);
  const player = {
    id,
    name,
    color,
    lat,
    lng,
    lastTimestamp: null,
    speedMs: 0,
    speedWarning: false,
    claimedHexes: new Set(gridDisk(cell, 1)),
    activeTrail: [],
    score: 0,
    isBot,
  };

  players.set(id, player);
  return player;
}

export function handleLocation(id, lat, lng, timestamp = Date.now()) {
  const player = players.get(id);
  if (!player) return null;

  let dist = 0;
  if (player.lastTimestamp !== null) {
    const dt = Math.max((timestamp - player.lastTimestamp) / 1000, 0.05);
    dist = greatCircleDistance(
      [player.lat, player.lng],
      [lat, lng],
      'm',
    );
    player.speedMs = dist / dt;

    if (player.speedMs > SPEED_LIMIT_MS) {
      player.speedWarning = true;
      player.activeTrail = [];
      player.lat = lat;
      player.lng = lng;
      player.lastTimestamp = timestamp;
      return { type: 'SPEED_LIMIT', playerId: id };
    }
  }

  player.speedWarning = false;
  if (player.lastTimestamp !== null && dist < JITTER_THRESHOLD_METERS) {
    return null;
  }

  player.lat = lat;
  player.lng = lng;
  player.lastTimestamp = timestamp;

  const hex = latLngToCell(lat, lng, RES);
  for (const rival of players.values()) {
    if (rival.id === id || !rival.activeTrail.includes(hex)) continue;
    rival.activeTrail = [];
    return { type: 'TRAIL_CUT', cutBy: player.name, victim: rival.name };
  }

  if (player.claimedHexes.has(hex) && player.activeTrail.length > 0) {
    const capturedHexes = new Set(player.activeTrail);
    for (const capturedHex of capturedHexes) {
      player.claimedHexes.add(capturedHex);
      for (const rival of players.values()) {
        if (rival.id !== id) rival.claimedHexes.delete(capturedHex);
      }
    }
    player.activeTrail = [];
    const count = capturedHexes.size;
    player.score += count;
    return { type: 'CAPTURED', playerId: id, count };
  }

  if (
    !player.claimedHexes.has(hex) &&
    player.activeTrail[player.activeTrail.length - 1] !== hex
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
  return handleLocation(id, latAfter60m, player.lng, startTimestamp + 1000);
}

export function getSnapshot() {
  const claimedHexes = {};
  const activeTrails = {};

  for (const player of players.values()) {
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
    players: [...players.values()].map((player) => ({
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
