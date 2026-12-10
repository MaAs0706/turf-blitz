import cors from 'cors';
import express from 'express';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { CENTER, GameEngine } from './gameEngine.js';
import { getWalkableSegmentsLatLng, initRoads, snapToWalkable } from './roadSnap.js';

const PORT = 3001;
const BOT_STEP_MS = 400;
const SNAPSHOT_INTERVAL_MS = 250;
const METERS_PER_DEGREE_LAT = 111_320;
const METERS_PER_DEGREE_LNG = METERS_PER_DEGREE_LAT * Math.cos((CENTER.lat * Math.PI) / 180);
const BOT_SPEED_METERS_PER_SECOND = 1.5;

const app = express();
app.use(cors());
app.use(express.json());
app.get('/', (_request, response) => response.json({ status: 'ok' }));

const httpServer = createServer(app);
const webSocketServer = new WebSocketServer({ server: httpServer });
const engine = new GameEngine();

const botConfigs = [
  { id: 'bot-nova', name: 'Nova', color: '#ef4444', east: -18, north: 0, routeSeed: 0 },
  { id: 'bot-pulse', name: 'Pulse', color: '#06b6d4', east: 18, north: 0, routeSeed: 1 },
  { id: 'bot-volt', name: 'Volt', color: '#f59e0b', east: 0, north: 18, routeSeed: 2 },
];
const botState = new Map();

function metersToCoordinates(east, north) {
  const lat = CENTER.lat + north / METERS_PER_DEGREE_LAT;
  return { lat, lng: CENTER.lng + east / METERS_PER_DEGREE_LNG };
}

function toLocalMeters(point) {
  return {
    x: (point.lng - CENTER.lng) * METERS_PER_DEGREE_LNG,
    y: (point.lat - CENTER.lat) * METERS_PER_DEGREE_LAT,
  };
}

function toCoordinates(point) {
  return metersToCoordinates(point.x, point.y);
}

function pointKey(point) {
  return `${point.lat.toFixed(7)},${point.lng.toFixed(7)}`;
}

function projectToSegment(point, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0
    ? 0
    : Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared));
  const x = a.x + t * dx;
  const y = a.y + t * dy;
  return { x, y, distance: Math.hypot(point.x - x, point.y - y) };
}

function buildBotRoute(config) {
  const segments = getWalkableSegmentsLatLng();
  if (segments.length === 0) return [];

  const target = toLocalMeters(metersToCoordinates(config.east, config.north));
  const edges = segments.map(({ a, b }) => ({
    a,
    b,
    aLocal: toLocalMeters(a),
    bLocal: toLocalMeters(b),
    aKey: pointKey(a),
    bKey: pointKey(b),
  }));

  const adjacency = new Map();
  edges.forEach((edge, index) => {
    for (const key of [edge.aKey, edge.bKey]) {
      if (!adjacency.has(key)) adjacency.set(key, []);
      adjacency.get(key).push(index);
    }
  });

  let startIndex = -1;
  let startProjection = null;
  for (let index = 0; index < edges.length; index += 1) {
    const edge = edges[index];
    const projection = projectToSegment(target, edge.aLocal, edge.bLocal);
    if (!startProjection || projection.distance < startProjection.distance) {
      startIndex = index;
      startProjection = projection;
    }
  }
  if (startIndex < 0 || !startProjection) return [];

  const firstEdge = edges[startIndex];
  const projectedLatLng = toCoordinates(startProjection);
  const nearerEndpoint = Math.hypot(
    startProjection.x - firstEdge.aLocal.x,
    startProjection.y - firstEdge.aLocal.y,
  ) <= Math.hypot(
    startProjection.x - firstEdge.bLocal.x,
    startProjection.y - firstEdge.bLocal.y,
  ) ? 'a' : 'b';
  let currentKey = nearerEndpoint === 'a' ? firstEdge.bKey : firstEdge.aKey;
  const route = [projectedLatLng, nearerEndpoint === 'a' ? firstEdge.a : firstEdge.b,
    nearerEndpoint === 'a' ? firstEdge.b : firstEdge.a];
  const visited = new Set([startIndex]);

  while (visited.size < 24) {
    const options = (adjacency.get(currentKey) ?? []).filter((index) => !visited.has(index));
    if (options.length === 0) break;
    options.sort((left, right) => {
      const leftEdge = edges[left];
      const rightEdge = edges[right];
      const leftOther = leftEdge.aKey === currentKey ? leftEdge.bLocal : leftEdge.aLocal;
      const rightOther = rightEdge.aKey === currentKey ? rightEdge.bLocal : rightEdge.aLocal;
      return Math.hypot(rightOther.x - toLocalMeters(route[route.length - 1]).x,
        rightOther.y - toLocalMeters(route[route.length - 1]).y) -
        Math.hypot(leftOther.x - toLocalMeters(route[route.length - 1]).x,
          leftOther.y - toLocalMeters(route[route.length - 1]).y);
    });
    const nextIndex = options[config.routeSeed % options.length];
    const edge = edges[nextIndex];
    const nextIsA = edge.aKey === currentKey;
    route.push(nextIsA ? edge.b : edge.a);
    currentKey = nextIsA ? edge.bKey : edge.aKey;
    visited.add(nextIndex);
  }

  const outAndBack = [...route, ...route.slice(0, -1).reverse()];
  // Keep the projected point at the start and finish, preserving continuity.
  outAndBack[outAndBack.length - 1] = outAndBack[0];
  return outAndBack.map(toLocalMeters);
}

function routeLength(route) {
  let total = 0;
  for (let index = 1; index < route.length; index += 1) {
    total += Math.hypot(route[index].x - route[index - 1].x, route[index].y - route[index - 1].y);
  }
  return total;
}

function positionOnRoute(bot, distance) {
  if (!bot.route || bot.route.length < 2 || bot.routeLength <= 0) return null;
  let remaining = distance % bot.routeLength;
  for (let index = 1; index < bot.route.length; index += 1) {
    const a = bot.route[index - 1];
    const b = bot.route[index];
    const segmentLength = Math.hypot(b.x - a.x, b.y - a.y);
    if (remaining <= segmentLength || index === bot.route.length - 1) {
      const fraction = segmentLength === 0 ? 0 : Math.min(1, remaining / segmentLength);
      return toCoordinates({
        x: a.x + (b.x - a.x) * fraction,
        y: a.y + (b.y - a.y) * fraction,
      });
    }
    remaining -= segmentLength;
  }
  return null;
}

function spawnBots() {
  botState.clear();
  for (const config of botConfigs) {
    const route = buildBotRoute(config);
    const target = metersToCoordinates(config.east, config.north);
    const routeStart = route.length > 0
      ? toCoordinates(route[0])
      : snapToWalkable(target.lat, target.lng, 60);
    const { lat, lng } = routeStart;
    engine.addPlayer(config.id, config.name, config.color, lat, lng, true);
    botState.set(config.id, {
      ...config,
      route,
      routeLength: routeLength(route),
      distance: 0,
    });
  }
}

function broadcast(payload) {
  const message = JSON.stringify(payload);
  for (const client of webSocketServer.clients) {
    if (client.readyState === 1) client.send(message);
  }
}

function broadcastGameEvent(event) {
  if (event && ['TRAIL_CUT', 'CAPTURED', 'SPEED_LIMIT'].includes(event.type)) {
    broadcast(event);
  }
}

function handleMessage(data) {
  let message;
  try {
    message = JSON.parse(data.toString());
  } catch {
    return;
  }

  if (!message || typeof message !== 'object') return;
  switch (message.type) {
    case 'JOIN': {
      const { id, name, color, lat, lng } = message;
      if (id == null || typeof name !== 'string' || typeof color !== 'string') return;
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
      engine.addPlayer(id, name, color, lat, lng);
      break;
    }
    case 'REBASE': {
      const { id, lat, lng } = message;
      if (id == null || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
      engine.rebasePlayer(id, lat, lng);
      break;
    }
    case 'MOVE': {
      const { id, lat, lng } = message;
      if (id == null || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
      broadcastGameEvent(engine.handleLocation(
        id,
        lat,
        lng,
        Date.now(),
        { resetAnchor: message.resetAnchor === true },
      ));
      break;
    }
    case 'SCOOTER_TEST': {
      if (message.id == null) return;
      const event = engine.simulateScooterJump(message.id);
      if (event?.type === 'SPEED_LIMIT') broadcast(event);
      break;
    }
    case 'RESET':
      engine.reset();
      spawnBots();
      break;
    default:
      break;
  }
}

webSocketServer.on('connection', (socket) => {
  socket.on('message', (data) => {
    try {
      handleMessage(data);
    } catch (error) {
      console.error('Rejected WebSocket message:', error);
    }
  });
});

spawnBots();

void initRoads().then((segmentCount) => {
  console.log(`Loaded ${segmentCount} walkable street/path segments`);
  if (segmentCount > 0) spawnBots();
});

setInterval(() => {
  for (const bot of botState.values()) {
    if (!bot.routeLength) continue;
    bot.distance = (bot.distance + BOT_SPEED_METERS_PER_SECOND * BOT_STEP_MS / 1000) % bot.routeLength;
    const location = positionOnRoute(bot, bot.distance);
    if (!location) continue;
    broadcastGameEvent(engine.handleLocation(bot.id, location.lat, location.lng, Date.now()));
  }
}, BOT_STEP_MS);

setInterval(() => broadcast(engine.getSnapshot()), SNAPSHOT_INTERVAL_MS);

httpServer.listen(PORT, () => {
  console.log(`Turf Blitz server listening on port ${PORT}`);
});
