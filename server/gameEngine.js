import {
  cellToBoundary,
  cellToLatLng,
  greatCircleDistance,
  gridDisk,
  gridDistance,
  gridRing,
  latLngToCell,
} from 'h3-js';

export const RES = 11;
export const CENTER = Object.freeze({ lat: 10.0479, lng: 76.3347 });
export const MAX_ARENA_METERS = 1200;
const SPEED_LIMIT_MPS = 9;
const JITTER_METERS = 2.5;
const METERS_PER_DEGREE_LAT = 111_320;
const METERS_PER_DEGREE_LNG = METERS_PER_DEGREE_LAT * Math.cos((CENTER.lat * Math.PI) / 180);

function inArena(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) &&
    greatCircleDistance([CENTER.lat, CENTER.lng], [lat, lng], 'm') <= MAX_ARENA_METERS;
}

function makeBoundary(hex) {
  const [centerLat, centerLng] = cellToLatLng(hex);
  if (!Number.isFinite(centerLat) || !Number.isFinite(centerLng)) return [];
  return cellToBoundary(hex).filter(([lat, lng]) => Number.isFinite(lat) && Number.isFinite(lng));
}

function findEnclosedHexes(claimedHexes, centerHex, trailHexes) {
  let maximumTrailDistance = 0;
  for (const trailHex of trailHexes) {
    try {
      maximumTrailDistance = Math.max(maximumTrailDistance, gridDistance(centerHex, trailHex));
    } catch {
      // All game cells share a resolution; keep the bounded fill resilient to an invalid pair.
    }
  }
  const radius = Math.max(1, maximumTrailDistance + 1);
  const bounded = gridDisk(centerHex, radius);
  const boundedSet = new Set(bounded);
  const reachable = new Set();
  const queue = [];

  for (const hex of gridRing(centerHex, radius)) {
    if (!claimedHexes.has(hex) && !reachable.has(hex)) {
      reachable.add(hex);
      queue.push(hex);
    }
  }

  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const hex = queue[cursor];
    for (const neighbor of gridDisk(hex, 1)) {
      if (boundedSet.has(neighbor) && !claimedHexes.has(neighbor) && !reachable.has(neighbor)) {
        reachable.add(neighbor);
        queue.push(neighbor);
      }
    }
  }

  return new Set(bounded.filter((hex) => !claimedHexes.has(hex) && !reachable.has(hex)));
}

export class GameEngine {
  constructor() {
    this.players = new Map();
    this.lastEvent = null;
  }

  addPlayer(id, name, color, lat, lng, isBot = false) {
    if (id == null || typeof name !== 'string' || typeof color !== 'string' || !inArena(lat, lng)) {
      return null;
    }

    const hex = latLngToCell(lat, lng, RES);
    const claimedHexes = new Set(gridDisk(hex, 1));
    for (const rival of this.players.values()) {
      if (rival.id === id) continue;
      for (const startingHex of claimedHexes) rival.claimedHexes.delete(startingHex);
      rival.score = rival.claimedHexes.size;
    }

    const player = {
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
      score: claimedHexes.size,
      isBot: Boolean(isBot),
    };
    this.players.set(id, player);
    return player;
  }

  handleLocation(id, rawLat, rawLng, timestamp = Date.now(), opts = {}) {
    const player = this.players.get(id);
    if (!player || !inArena(rawLat, rawLng) || !Number.isFinite(timestamp)) return null;

    const { resetAnchor = false, forceSpeedMps = null } = opts ?? {};
    const gapMs = timestamp - player.lastTimestamp;
    if (resetAnchor || !player.lastTimestamp || gapMs > 3500) {
      player.lat = rawLat;
      player.lng = rawLng;
      player.lastTimestamp = timestamp;
      player.speedWarning = false;
      player.speedMs = 0;
      return null;
    }

    const stepMeters = greatCircleDistance([player.lat, player.lng], [rawLat, rawLng], 'm');
    const dtSeconds = Math.max(gapMs / 1000, 0.05);
    player.speedMs = Number.isFinite(forceSpeedMps) ? forceSpeedMps : stepMeters / dtSeconds;

    if (player.speedMs > SPEED_LIMIT_MPS) {
      player.speedWarning = true;
      player.activeTrail = [];
      player.lat = rawLat;
      player.lng = rawLng;
      player.lastTimestamp = timestamp;
      const event = {
        type: 'SPEED_LIMIT',
        playerId: id,
        playerName: player.name,
        speedKmh: Math.round(player.speedMs * 3.6),
        message: `${player.name} exceeded the walking speed limit. Trail severed.`,
      };
      this.lastEvent = event;
      return event;
    }

    player.speedWarning = false;
    if (stepMeters < JITTER_METERS) return null;

    player.lat = rawLat;
    player.lng = rawLng;
    player.lastTimestamp = timestamp;
    const hex = latLngToCell(rawLat, rawLng, RES);

    let firstVictim = null;
    for (const rival of this.players.values()) {
      if (rival.id === id || !rival.activeTrail.includes(hex)) continue;
      rival.activeTrail = [];
      firstVictim ??= rival;
    }
    if (firstVictim) {
      const event = {
        type: 'TRAIL_CUT',
        attackerId: id,
        attackerName: player.name,
        victimId: firstVictim.id,
        victimName: firstVictim.name,
        message: `${player.name} cut ${firstVictim.name}'s trail.`,
      };
      this.lastEvent = event;
      return event;
    }

    if (player.claimedHexes.has(hex) && player.activeTrail.length > 0) {
      const capturedHexes = new Set(player.activeTrail);
      for (const trailHex of capturedHexes) player.claimedHexes.add(trailHex);
      for (const enclosedHex of findEnclosedHexes(player.claimedHexes, hex, capturedHexes)) {
        player.claimedHexes.add(enclosedHex);
        capturedHexes.add(enclosedHex);
      }

      for (const rival of this.players.values()) {
        if (rival.id === id) continue;
        for (const capturedHex of capturedHexes) rival.claimedHexes.delete(capturedHex);
        rival.activeTrail = rival.activeTrail.filter((trailHex) => !capturedHexes.has(trailHex));
        rival.score = rival.claimedHexes.size;
      }

      player.activeTrail = [];
      player.score = player.claimedHexes.size;
      const event = {
        type: 'CAPTURED',
        playerId: id,
        playerName: player.name,
        count: capturedHexes.size,
        message: `${player.name} captured ${capturedHexes.size} hex${capturedHexes.size === 1 ? '' : 'es'}.`,
      };
      this.lastEvent = event;
      return event;
    }

    if (!player.claimedHexes.has(hex) && !player.activeTrail.includes(hex)) {
      player.activeTrail.push(hex);
    }
    return null;
  }

  simulateScooterJump(id) {
    const player = this.players.get(id);
    if (!player) return null;
    const startTimestamp = Date.now();
    const offsetNorth = (player.lat - CENTER.lat) * METERS_PER_DEGREE_LAT;
    const offsetEast = (player.lng - CENTER.lng) * METERS_PER_DEGREE_LNG;
    const distanceFromCenter = Math.hypot(offsetNorth, offsetEast);
    const north = distanceFromCenter < 1 ? 35 : -(offsetNorth / distanceFromCenter) * 35;
    const east = distanceFromCenter < 1 ? 0 : -(offsetEast / distanceFromCenter) * 35;
    player.lastTimestamp = startTimestamp;
    return this.handleLocation(
      id,
      player.lat + north / METERS_PER_DEGREE_LAT,
      player.lng + east / METERS_PER_DEGREE_LNG,
      startTimestamp + 1000,
      { forceSpeedMps: 35 },
    );
  }

  getSnapshot() {
    const snapshotPlayers = [...new Map(
      [...this.players.values()].map((player) => [player.id, player]),
    ).values()]
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    const claimedHexes = {};
    const activeTrails = {};

    for (const player of snapshotPlayers) {
      for (const hex of player.claimedHexes) {
        claimedHexes[hex] = {
          ownerId: player.id,
          ownerName: player.name,
          color: player.color,
          boundary: makeBoundary(hex),
        };
      }
      if (player.activeTrail.length > 0) {
        activeTrails[player.id] = {
          color: player.color,
          hexes: [...player.activeTrail],
          coords: player.activeTrail.map(makeBoundary),
        };
      }
    }

    return {
      players: snapshotPlayers.map((player) => ({
        id: player.id,
        name: player.name,
        color: player.color,
        lat: player.lat,
        lng: player.lng,
        lastTimestamp: player.lastTimestamp,
        speedMs: player.speedMs,
        speedWarning: player.speedWarning,
        claimedHexes: [...player.claimedHexes],
        activeTrail: [...player.activeTrail],
        score: player.score,
        isBot: player.isBot,
      })),
      claimedHexes,
      activeTrails,
      lastEvent: this.lastEvent,
    };
  }

  reset() {
    this.players.clear();
    this.lastEvent = null;
  }
}
