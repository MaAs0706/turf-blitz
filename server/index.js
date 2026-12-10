import cors from 'cors';
import express from 'express';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { CENTER, GameEngine } from './gameEngine.js';

const PORT = 3001;
const BOT_STEP_MS = 400;
const SNAPSHOT_INTERVAL_MS = 250;
const METERS_PER_DEGREE_LAT = 111_320;

const app = express();
app.use(cors());
app.use(express.json());
app.get('/', (_request, response) => response.json({ status: 'ok' }));

const httpServer = createServer(app);
const webSocketServer = new WebSocketServer({ server: httpServer });
const engine = new GameEngine();

const botConfigs = [
  { id: 'bot-nova', name: 'Nova', color: '#ef4444', east: -18, north: 0 },
  { id: 'bot-pulse', name: 'Pulse', color: '#06b6d4', east: 18, north: 0 },
  { id: 'bot-volt', name: 'Volt', color: '#f59e0b', east: 0, north: 18 },
];
const botState = new Map();

function metersToCoordinates(east, north) {
  const lat = CENTER.lat + north / METERS_PER_DEGREE_LAT;
  const metersPerDegreeLng =
    METERS_PER_DEGREE_LAT * Math.cos((CENTER.lat * Math.PI) / 180);
  return { lat, lng: CENTER.lng + east / metersPerDegreeLng };
}

function spawnBots() {
  botState.clear();
  for (const config of botConfigs) {
    const { lat, lng } = metersToCoordinates(config.east + 10, config.north);
    engine.addPlayer(config.id, config.name, config.color, lat, lng, true);
    botState.set(config.id, { ...config, step: 0 });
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
    case 'MOVE': {
      const { id, lat, lng } = message;
      if (id == null || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
      broadcastGameEvent(engine.handleLocation(id, lat, lng));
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
  socket.on('message', handleMessage);
});

spawnBots();

setInterval(() => {
  for (const bot of botState.values()) {
    bot.step = (bot.step + 1) % 64;
    const angle = (bot.step / 64) * Math.PI * 2;
    // A 10-meter circle advances by under one meter per tick, keeping bot
    // movement within the walking speed limit.
    const east = bot.east + Math.cos(angle) * 10;
    const north = bot.north + Math.sin(angle) * 10;
    const { lat, lng } = metersToCoordinates(east, north);
    broadcastGameEvent(engine.handleLocation(bot.id, lat, lng));
  }
}, BOT_STEP_MS);

setInterval(() => broadcast(engine.getSnapshot()), SNAPSHOT_INTERVAL_MS);

httpServer.listen(PORT, () => {
  console.log(`Turf Blitz server listening on port ${PORT}`);
});
