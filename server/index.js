import cors from 'cors';
import express from 'express';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { CENTER, GameEngine } from './gameEngine.js';

const PORT = 3001;
const SNAPSHOT_INTERVAL_MS = 250;
const BOT_STEP_MS = 400;
const BOT_SPEED_MPS = 1.35;
const METERS_PER_DEGREE_LAT = 111_320;
const METERS_PER_DEGREE_LNG = METERS_PER_DEGREE_LAT * Math.cos((CENTER.lat * Math.PI) / 180);

const app = express();
app.use(cors());
app.use(express.json());
app.get('/health', (_request, response) => response.json({ ok: true }));

const httpServer = createServer(app);
const webSocketServer = new WebSocketServer({ server: httpServer });
const engine = new GameEngine();
const connectedClients = new Map();

const botConfigs = [
  { id: 'bot-volt', name: 'Volt', color: '#f59e0b', east: -18, north: -8, rx: 26, ry: 18, phase: 0 },
  { id: 'bot-pulse', name: 'Pulse', color: '#06b6d4', east: 20, north: -4, rx: 40, ry: 25, phase: 2.1 },
  { id: 'bot-nova', name: 'Nova', color: '#f43f5e', east: 0, north: 12, rx: 54, ry: 32, phase: 4.2 },
];
const bots = new Map();

function toLatLng(east, north) {
  return {
    lat: CENTER.lat + north / METERS_PER_DEGREE_LAT,
    lng: CENTER.lng + east / METERS_PER_DEGREE_LNG,
  };
}

function makeLoop(config) {
  return Array.from({ length: 32 }, (_, index) => {
    const angle = (index / 32) * Math.PI * 2 + config.phase;
    return toLatLng(
      config.east + Math.cos(angle) * config.rx,
      config.north + Math.sin(angle) * config.ry,
    );
  });
}

function spawnBots() {
  bots.clear();
  for (const config of botConfigs) {
    const route = makeLoop(config);
    const start = route[0];
    engine.addPlayer(config.id, config.name, config.color, start.lat, start.lng, true);
    bots.set(config.id, { route, segment: 0, progress: 0, lat: start.lat, lng: start.lng });
  }
}

function broadcast(payload) {
  const message = JSON.stringify(payload);
  for (const socket of webSocketServer.clients) {
    if (socket.readyState === 1) socket.send(message);
  }
}

function broadcastGameEvent(event) {
  if (event) broadcast({ type: 'GAME_EVENT', event });
}

function rememberPosition(socket, id) {
  const client = connectedClients.get(socket);
  const player = engine.players.get(id);
  if (client && player) {
    client.lat = player.lat;
    client.lng = player.lng;
  }
}

function handleMessage(socket, data) {
  let message;
  try {
    message = JSON.parse(data.toString());
  } catch {
    return;
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) return;

  switch (message.type) {
    case 'JOIN': {
      const { id, name, color, lat, lng } = message;
      if (id == null || typeof name !== 'string' || typeof color !== 'string') return;
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
      const previous = connectedClients.get(socket);
      if (previous && previous.id !== id) engine.players.delete(previous.id);
      const player = engine.addPlayer(id, name, color, lat, lng, false);
      if (player) connectedClients.set(socket, { id, name, color, lat: player.lat, lng: player.lng });
      break;
    }
    case 'MOVE': {
      const { id, lat, lng } = message;
      if (id == null || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
      const client = connectedClients.get(socket);
      if (!client || client.id !== id) return;
      broadcastGameEvent(engine.handleLocation(id, lat, lng, Date.now(), {
        resetAnchor: message.resetAnchor === true,
      }));
      rememberPosition(socket, id);
      break;
    }
    case 'SCOOTER_TEST': {
      const client = connectedClients.get(socket);
      if (!client || message.id == null || client.id !== message.id) return;
      broadcastGameEvent(engine.simulateScooterJump(message.id));
      rememberPosition(socket, message.id);
      break;
    }
    case 'RESET': {
      engine.reset();
      spawnBots();
      const uniqueHumans = new Map();
      for (const [clientSocket, client] of connectedClients) {
        if (clientSocket.readyState === 1) uniqueHumans.set(client.id, client);
      }
      for (const [id, client] of uniqueHumans) {
        const player = engine.addPlayer(id, client.name, client.color, client.lat, client.lng, false);
        if (player) {
          client.lat = player.lat;
          client.lng = player.lng;
        }
      }
      broadcastGameEvent({ type: 'RESET', message: 'Match reset — fresh Strata grid active' });
      break;
    }
    default:
      break;
  }
}

webSocketServer.on('connection', (socket) => {
  socket.on('message', (data) => {
    try {
      handleMessage(socket, data);
    } catch (error) {
      console.error('[Strata] Rejected WebSocket message:', error);
    }
  });
  socket.on('close', () => connectedClients.delete(socket));
});

spawnBots();

setInterval(() => {
  for (const [id, bot] of bots) {
    let remaining = BOT_SPEED_MPS * BOT_STEP_MS / 1000;
    while (remaining > 0) {
      const start = bot.route[bot.segment];
      const nextIndex = (bot.segment + 1) % bot.route.length;
      const end = bot.route[nextIndex];
      const segmentMeters = Math.hypot(
        (end.lat - start.lat) * METERS_PER_DEGREE_LAT,
        (end.lng - start.lng) * METERS_PER_DEGREE_LNG,
      );
      const left = segmentMeters * (1 - bot.progress);
      if (remaining >= left) {
        remaining -= left;
        bot.segment = nextIndex;
        bot.progress = 0;
      } else {
        bot.progress += remaining / segmentMeters;
        remaining = 0;
      }
    }

    const start = bot.route[bot.segment];
    const end = bot.route[(bot.segment + 1) % bot.route.length];
    bot.lat = start.lat + (end.lat - start.lat) * bot.progress;
    bot.lng = start.lng + (end.lng - start.lng) * bot.progress;
    broadcastGameEvent(engine.handleLocation(id, bot.lat, bot.lng, Date.now()));
  }
}, BOT_STEP_MS);

setInterval(() => broadcast({ type: 'SNAPSHOT', ...engine.getSnapshot() }), SNAPSHOT_INTERVAL_MS);

httpServer.listen(PORT, () => {
  console.log(`[Strata] Server listening on port ${PORT}`);
});
