import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CircleMarker,
  MapContainer,
  Polygon,
  Polyline,
  TileLayer,
  Tooltip,
  useMap,
} from 'react-leaflet';
import 'leaflet/dist/leaflet.css';
import './App.css';

const HOME = { lat: 10.0479, lng: 76.3347 };
const YOU_COLOR = '#FC4C02';
const TIMER_SECONDS = 180;
const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const EMPTY_PLAYERS = [];
let fallbackPlayerId = null;

function createPlayerId() {
  return globalThis.crypto?.randomUUID?.() ?? `player-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function getPlayerId() {
  const key = 'strata_player_id';
  try {
    const existing = window.sessionStorage.getItem(key);
    if (existing) return existing;
    const created = createPlayerId();
    window.sessionStorage.setItem(key, created);
    return created;
  } catch {
    fallbackPlayerId ??= createPlayerId();
    return fallbackPlayerId;
  }
}

const PLAYER_ID = getPlayerId();

function validPosition(position) {
  return Array.isArray(position) && position.length >= 2 &&
    Number.isFinite(position[0]) && Number.isFinite(position[1]);
}

function validPositions(positions, minimum = 1) {
  return Array.isArray(positions) && positions.length >= minimum && positions.every(validPosition);
}

function sameTerritoryOwners(previous, next) {
  const previousKeys = Object.keys(previous ?? {});
  const nextKeys = Object.keys(next ?? {});
  if (previousKeys.length !== nextKeys.length) return false;
  return nextKeys.every((hex) => previous[hex]?.ownerId === next[hex]?.ownerId &&
    previous[hex]?.color === next[hex]?.color);
}

function boundariesToCenters(boundaries) {
  if (!Array.isArray(boundaries)) return [];
  return boundaries.flatMap((boundary) => {
    if (!validPositions(boundary, 3)) return [];
    const lat = boundary.reduce((sum, point) => sum + point[0], 0) / boundary.length;
    const lng = boundary.reduce((sum, point) => sum + point[1], 0) / boundary.length;
    return Number.isFinite(lat) && Number.isFinite(lng) ? [[lat, lng]] : [];
  });
}

function mergeCellBoundaries(boundaries) {
  const edgeMap = new Map();
  const vertexKey = ([lat, lng]) => `${lat.toFixed(7)},${lng.toFixed(7)}`;

  for (const boundary of boundaries) {
    if (!validPositions(boundary, 3)) continue;
    for (let index = 0; index < boundary.length; index += 1) {
      const a = boundary[index];
      const b = boundary[(index + 1) % boundary.length];
      const aKey = vertexKey(a);
      const bKey = vertexKey(b);
      if (aKey === bKey) continue;
      const key = `${aKey}>${bKey}`;
      const reverseKey = `${bKey}>${aKey}`;
      if (edgeMap.has(reverseKey)) edgeMap.delete(reverseKey);
      else edgeMap.set(key, { key, a, b, aKey, bKey });
    }
  }

  const outgoing = new Map();
  for (const edge of edgeMap.values()) {
    if (!outgoing.has(edge.aKey)) outgoing.set(edge.aKey, []);
    outgoing.get(edge.aKey).push(edge.key);
  }

  const unused = new Set(edgeMap.keys());
  const rings = [];
  while (unused.size > 0) {
    const first = edgeMap.get(unused.values().next().value);
    const ring = [first.a];
    let edge = first;
    let closed = false;
    let guard = edgeMap.size + 1;
    while (edge && guard-- > 0) {
      unused.delete(edge.key);
      ring.push(edge.b);
      if (edge.bKey === first.aKey) {
        closed = true;
        break;
      }
      const nextKey = (outgoing.get(edge.bKey) ?? []).find((candidate) => unused.has(candidate));
      edge = nextKey ? edgeMap.get(nextKey) : null;
    }
    if (closed && validPositions(ring, 4)) rings.push(ring);
  }
  return rings;
}

function RecenterMap({ center }) {
  const map = useMap();
  useEffect(() => {
    if (center && Number.isFinite(center.lat) && Number.isFinite(center.lng)) {
      map.flyTo([center.lat, center.lng], 17, { animate: true, duration: 1.1 });
    }
  }, [center, map]);
  return null;
}

function App() {
  const socketRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const reconnectAttemptRef = useRef(0);
  const watchIdRef = useRef(null);
  const wakeLockRef = useRef(null);
  const firstGpsFixRef = useRef(false);
  const liveGpsRef = useRef(false);
  const positionRef = useRef(HOME);
  const toastTimerRef = useRef(null);
  const timerSecondsRef = useRef(TIMER_SECONDS);

  const [serverUrl, setServerUrl] = useState(() => {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${window.location.hostname}:3001`;
  });
  const [socketState, setSocketState] = useState('connecting');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [snapshot, setSnapshot] = useState({ players: [], claimedHexes: {}, activeTrails: {}, lastEvent: null });
  const [mapCenter, setMapCenter] = useState(HOME);
  const [toast, setToast] = useState(null);
  const [liveGps, setLiveGps] = useState(false);
  const [gpsStatus, setGpsStatus] = useState('GPS off');
  const [gpsAccuracy, setGpsAccuracy] = useState(null);
  const [timerSeconds, setTimerSeconds] = useState(TIMER_SECONDS);
  const [timerRunning, setTimerRunning] = useState(true);

  const send = useCallback((message, socket = socketRef.current) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  }, []);

  const showToast = useCallback((event) => {
    setToast(event);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 4200);
  }, []);

  const sendJoin = useCallback((socket) => send({
    type: 'JOIN',
    id: PLAYER_ID,
    name: 'You',
    color: YOU_COLOR,
    lat: positionRef.current.lat,
    lng: positionRef.current.lng,
  }, socket), [send]);

  useEffect(() => {
    if (!serverUrl.trim()) return undefined;
    let disposed = false;
    let currentSocket = null;

    const connect = () => {
      if (disposed) return;
      setSocketState(reconnectAttemptRef.current === 0 ? 'connecting' : 'reconnecting');
      try {
        currentSocket = new WebSocket(serverUrl.trim());
      } catch {
        scheduleReconnect();
        return;
      }
      socketRef.current = currentSocket;

      currentSocket.onopen = () => {
        if (disposed) return;
        reconnectAttemptRef.current = 0;
        setSocketState('connected');
        sendJoin(currentSocket);
      };
      currentSocket.onmessage = (messageEvent) => {
        if (disposed) return;
        try {
          const payload = JSON.parse(messageEvent.data);
          if (payload?.type === 'SNAPSHOT' && Array.isArray(payload.players)) {
            setSnapshot((previous) => ({
              players: payload.players,
              claimedHexes: sameTerritoryOwners(previous.claimedHexes, payload.claimedHexes)
                ? previous.claimedHexes
                : (payload.claimedHexes ?? {}),
              activeTrails: payload.activeTrails ?? {},
              lastEvent: payload.lastEvent ?? null,
            }));
            const self = payload.players.find((player) => player.id === PLAYER_ID);
            if (self && Number.isFinite(self.lat) && Number.isFinite(self.lng)) {
              positionRef.current = { lat: self.lat, lng: self.lng };
            }
          } else if (payload?.type === 'GAME_EVENT' && payload.event) {
            showToast(payload.event);
          }
        } catch {
          // Ignore malformed packets and leave the live connection intact.
        }
      };
      currentSocket.onerror = () => {
        if (!disposed) setSocketState('error');
      };
      currentSocket.onclose = () => {
        if (socketRef.current === currentSocket) socketRef.current = null;
        if (disposed) return;
        setSocketState('disconnected');
        scheduleReconnect();
      };
    };

    const scheduleReconnect = () => {
      if (disposed || reconnectTimerRef.current !== null) return;
      const delay = Math.min(8000, 600 * (2 ** Math.min(reconnectAttemptRef.current, 4)));
      reconnectAttemptRef.current += 1;
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        connect();
      }, delay);
    };

    connect();
    return () => {
      disposed = true;
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (socketRef.current === currentSocket) socketRef.current = null;
      if (currentSocket && currentSocket.readyState < WebSocket.CLOSING) currentSocket.close(1000, 'Client reconnect');
    };
  }, [serverUrl, sendJoin, showToast]);

  useEffect(() => () => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
  }, []);

  useEffect(() => {
    if (!timerRunning) return undefined;
    const interval = window.setInterval(() => {
      const remaining = Math.max(0, timerSecondsRef.current - 1);
      timerSecondsRef.current = remaining;
      setTimerSeconds(remaining);
      if (remaining === 0) setTimerRunning(false);
    }, 1000);
    return () => window.clearInterval(interval);
  }, [timerRunning]);

  const stopLiveGps = useCallback(async () => {
    if (watchIdRef.current !== null) {
      navigator.geolocation?.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    if (wakeLockRef.current) {
      try { await wakeLockRef.current.release(); } catch { /* the lock may already be released */ }
      wakeLockRef.current = null;
    }
    liveGpsRef.current = false;
    firstGpsFixRef.current = false;
    setLiveGps(false);
    setGpsStatus('GPS off');
  }, []);

  const startLiveGps = useCallback(async () => {
    if (!navigator.geolocation) {
      setGpsStatus('GPS is not available in this browser');
      return;
    }
    if (watchIdRef.current !== null) return;
    liveGpsRef.current = true;
    firstGpsFixRef.current = true;
    setLiveGps(true);
    setGpsStatus('Waiting for GPS signal');
    try {
      if (navigator.wakeLock?.request) {
        const lock = await navigator.wakeLock.request('screen');
        if (!liveGpsRef.current) {
          await lock.release().catch(() => {});
          return;
        }
        wakeLockRef.current = lock;
      }
    } catch {
      // Location tracking remains available without a screen wake lock.
    }
    if (!liveGpsRef.current) return;
    watchIdRef.current = navigator.geolocation.watchPosition(({ coords }) => {
      if (!liveGpsRef.current) return;
      const next = { lat: coords.latitude, lng: coords.longitude };
      if (!Number.isFinite(next.lat) || !Number.isFinite(next.lng)) return;
      const firstFix = firstGpsFixRef.current;
      positionRef.current = next;
      if (firstFix) setMapCenter(next);
      setGpsAccuracy(Number.isFinite(coords.accuracy) ? coords.accuracy : null);
      if (firstFix) {
        firstGpsFixRef.current = false;
        send({ type: 'MOVE', id: PLAYER_ID, ...next, resetAnchor: true });
      } else {
        send({ type: 'MOVE', id: PLAYER_ID, ...next });
      }
      setGpsStatus('Live GPS tracking');
    }, (error) => {
      setGpsStatus(error.message || 'Unable to read GPS location');
    }, { enableHighAccuracy: true, maximumAge: 0, timeout: 15_000 });
  }, [send]);

  useEffect(() => () => {
    if (watchIdRef.current !== null) navigator.geolocation?.clearWatch(watchIdRef.current);
    if (wakeLockRef.current) wakeLockRef.current.release().catch(() => {});
  }, []);

  const players = Array.isArray(snapshot.players) ? snapshot.players : EMPTY_PLAYERS;
  const scores = useMemo(() => players
    .filter((player) => player && player.id != null && typeof player.name === 'string')
    .map((player) => ({
      ...player,
      score: Number.isFinite(player.score) ? player.score : (player.claimedHexes?.length ?? 0),
      trailOpen: Array.isArray(player.activeTrail) && player.activeTrail.length > 0,
    }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)), [players]);
  const territoryAreas = useMemo(() => {
    const owners = new Map();
    for (const ownership of Object.values(snapshot.claimedHexes ?? {})) {
      if (!ownership?.ownerId || !validPositions(ownership.boundary, 3)) continue;
      if (!owners.has(ownership.ownerId)) {
        owners.set(ownership.ownerId, { ownerId: ownership.ownerId, color: ownership.color, boundaries: [] });
      }
      owners.get(ownership.ownerId).boundaries.push(ownership.boundary);
    }
    return [...owners.values()].flatMap((owner) => mergeCellBoundaries(owner.boundaries).map((positions, index) => ({
      key: `${owner.ownerId}-${index}`,
      ownerId: owner.ownerId,
      color: owner.color,
      positions,
    })));
  }, [snapshot.claimedHexes]);
  const me = players.find((player) => player.id === PLAYER_ID && Number.isFinite(player.lat) && Number.isFinite(player.lng));
  const displaySocketState = serverUrl.trim() ? socketState : 'disconnected';

  const centerOnMe = useCallback(() => {
    if (me) {
      const center = { lat: me.lat, lng: me.lng };
      setMapCenter(center);
      return;
    }
    setMapCenter(positionRef.current);
  }, [me]);

  const resetMatch = () => {
    send({ type: 'RESET' });
    timerSecondsRef.current = TIMER_SECONDS;
    setTimerSeconds(TIMER_SECONDS);
    setTimerRunning(true);
  };

  const toggleTimer = () => {
    if (timerRunning) {
      setTimerRunning(false);
    } else if (timerSeconds > 0) {
      setTimerRunning(true);
    }
  };

  const resetTimer = () => {
    timerSecondsRef.current = TIMER_SECONDS;
    setTimerSeconds(TIMER_SECONDS);
    setTimerRunning(true);
  };

  const timerText = `${String(Math.floor(timerSeconds / 60)).padStart(2, '0')}:${String(timerSeconds % 60).padStart(2, '0')}`;
  const toastType = toast?.type?.toLowerCase().replaceAll('_', '-');
  const toastTitle = toast?.type === 'CAPTURED'
    ? `+${toast.count} HEX LOCKED IN`
    : toast?.type === 'TRAIL_CUT'
      ? 'TRAIL SEVERED'
      : toast?.type === 'RESET'
        ? 'MATCH RESET'
        : 'VEHICLE SPEED DETECTED — TRAIL CLEARED';
  const toastMessage = toast?.message ?? (toast?.type === 'CAPTURED'
    ? 'Territory secured.'
    : toast?.type === 'RESET'
      ? 'Players and bots are ready.'
      : toast?.type === 'SPEED_LIMIT'
        ? `${toast.speedKmh ?? 0} km/h detected. Return to walking pace.`
        : toast?.type === 'TRAIL_CUT'
          ? `${toast.attackerName ?? toast.cutBy ?? 'A rival'} severed ${toast.victimName ?? toast.victim ?? 'your trail'}.`
          : 'An opponent crossed an exposed trail.');
  const territoryScore = me?.score ?? 0;
  const speedKmh = Math.round((me?.speedMs ?? 0) * 3.6);
  const exposedTrailLength = me?.activeTrail?.length ?? 0;

  return (
    <main className="game-shell strata-dark">
      <MapContainer
        className="game-map dark-map-tiles"
        center={[HOME.lat, HOME.lng]}
        zoom={17}
        minZoom={13}
        maxZoom={21}
        zoomControl={false}
      >
        <RecenterMap center={mapCenter} />
        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
          url={TILE_URL}
          maxNativeZoom={19}
          maxZoom={21}
        />
        {territoryAreas.map((area) => {
          if (!validPositions(area.positions, 4)) return null;
          return (
            <Polygon
              key={`territory-${area.key}`}
              positions={area.positions}
              pathOptions={{
                color: area.color,
                fillColor: area.color,
                fillOpacity: 0.32,
                weight: 1.5,
              }}
            />
          );
        })}
        {Object.entries(snapshot.activeTrails ?? {}).map(([id, trail]) => {
          const centers = boundariesToCenters(trail?.coords);
          if (!validPositions(centers, 2)) return null;
          const isYou = id === PLAYER_ID;
          return (
            <Fragment key={`trail-${id}`}>
              {isYou && (
                <Polyline
                  positions={centers}
                  pathOptions={{ color: '#ffffff', opacity: 0.85, weight: 8, lineCap: 'round', lineJoin: 'round' }}
                />
              )}
              <Polyline
                positions={centers}
                pathOptions={{
                  color: isYou ? YOU_COLOR : trail.color,
                  opacity: isYou ? 0.95 : 0.82,
                  weight: isYou ? 5 : 3.5,
                  lineCap: 'round',
                  lineJoin: 'round',
                  className: isYou ? 'trail-glow' : '',
                }}
              />
            </Fragment>
          );
        })}
        {players.filter((player) => Number.isFinite(player?.lat) && Number.isFinite(player?.lng)).map((player) => {
          const isYou = player.id === PLAYER_ID;
          return (
            <CircleMarker
              key={`player-${player.id}`}
              center={[player.lat, player.lng]}
              radius={isYou ? 9 : 7}
              pathOptions={{
                color: '#ffffff',
                weight: isYou ? 3 : 2,
                fillColor: player.color,
                fillOpacity: 1,
                className: isYou ? 'self-marker' : 'rival-marker',
              }}
            >
              <Tooltip direction="top" offset={[0, -8]} permanent={isYou} className="player-tooltip">
                <span><i style={{ backgroundColor: player.color }} />{player.name}</span>
              </Tooltip>
            </CircleMarker>
          );
        })}
      </MapContainer>

      <header className="topbar">
        <div className="topbar-actions">
          <button className="recenter-button" onClick={centerOnMe}><span>◎</span>Recenter</button>
          <button className="icon-button settings-button" aria-label="Open developer settings" onClick={() => setDrawerOpen(true)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8.25a3.75 3.75 0 1 0 0 7.5 3.75 3.75 0 0 0 0-7.5Z" /><path d="m19.4 13.5 1.1.85-1.1 1.9-1.32-.43a7.7 7.7 0 0 1-1.48.86l-.24 1.37h-2.2l-.25-1.37a7.7 7.7 0 0 1-1.48-.86l-1.31.43-1.1-1.9 1.1-.85a7.1 7.1 0 0 1 0-1.7l-1.1-.85 1.1-1.9 1.31.43a7.7 7.7 0 0 1 1.48-.86l.25-1.37h2.2l.24 1.37a7.7 7.7 0 0 1 1.48.86l1.32-.43 1.1 1.9-1.1.85a7.1 7.1 0 0 1 0 1.7Z" transform="translate(-1.6 0)" /></svg>
          </button>
        </div>
      </header>

      <section className="scoreboard" aria-label="Segment leaderboard">
        <div className="scoreboard-brand">
          <div className="brand-mark" aria-hidden="true"><span /><span /><span /></div>
          <div className="brand-copy">
            <div className="brand-name">STRATA</div>
            <div className="brand-subtitle">LIVE TERRITORY RUN · KOCHI</div>
          </div>
          <span className={`segment-live ${displaySocketState}`}><i />{displaySocketState === 'connected' ? 'LIVE SEGMENT' : displaySocketState.toUpperCase()}</span>
        </div>
        <div className="panel-heading"><span>SEGMENT LEADERBOARD</span><span>H3 · RES 11</span></div>
        {scores.length === 0 ? (
          <div className="empty-score">Waiting for players <span className="loading-dash" /></div>
        ) : scores.map((player, index) => (
          <div className={`score-row ${player.id === PLAYER_ID ? 'score-self' : ''}`} key={player.id}>
            <span className={`score-rank ${index === 0 ? 'rank-first' : ''}`}>{index === 0 ? '♛' : ''}{index + 1}</span>
            <i className="score-bar" style={{ backgroundColor: player.id === PLAYER_ID ? YOU_COLOR : player.color }} />
            <span className="score-name">
              {player.name}
              {player.id === PLAYER_ID && <em>YOU</em>}
              {player.trailOpen && <small className="trail-badge"><i />TRAIL</small>}
            </span>
            <span className="score-count">{player.score}<small> HEX</small></span>
          </div>
        ))}
        <div className="scoreboard-foot"><span>{players.length} players</span><span>RES 11</span></div>
      </section>

      {toast && (
        <div className={`event-toast event-${toastType} ${toast.type === 'SPEED_LIMIT' ? 'toast-danger' : ''}`} role="status" aria-live="polite">
          <span className="toast-icon">{toast.type === 'CAPTURED' ? '✦' : toast.type === 'RESET' ? '↻' : '!'}</span>
          <div><strong>{toastTitle}</strong><small>{toastMessage}</small></div>
          <button className="toast-close" onClick={() => setToast(null)} aria-label="Dismiss alert">×</button>
        </div>
      )}

      <div className="map-coordinates"><span className="target-icon">◎</span>TINKERSPACE KOCHI <span>10.0479° N · 76.3347° E</span></div>

      <footer className="control-dock">
        <div className="telemetry-strip">
          <div className="metric metric-time">
            <span className="metric-label">TIME</span>
            <div className="metric-value time-value">
              <strong>{timerText}</strong>
              <span className="timer-controls">
                <button type="button" onClick={toggleTimer} aria-label={timerRunning ? 'Pause timer' : 'Play timer'}>{timerRunning ? 'Ⅱ' : '▶'}</button>
                <button type="button" onClick={resetTimer} aria-label="Reset timer">↻</button>
              </span>
            </div>
          </div>
          <div className="metric">
            <span className="metric-label">TERRITORY</span>
            <strong className="metric-value territory-value">{territoryScore}<small> HEX</small></strong>
          </div>
          <div className={`metric ${me?.speedWarning ? 'metric-warning' : ''}`}>
            <span className="metric-label">LIVE PACE / SPEED</span>
            <strong className="metric-value">{speedKmh}<small> km/h</small></strong>
          </div>
          <div className="metric">
            <span className="metric-label">TRAIL</span>
            <strong className="metric-value">{exposedTrailLength}<small> HEX</small></strong>
          </div>
        </div>
        <div className="dock-status">
          <span className={`gps-indicator ${liveGps ? 'gps-on' : ''}`} />
          <span>{liveGps ? gpsStatus : 'GPS OFF'}</span>
          {gpsAccuracy !== null && liveGps && <span className="gps-accuracy">±{Math.round(gpsAccuracy)}m</span>}
          {me?.speedWarning && <b className="speed-chip">SPEED WARNING</b>}
        </div>
        <div className="dock-actions">
          <button className={`action-button gps-button ${liveGps ? 'active' : ''}`} onClick={liveGps ? stopLiveGps : startLiveGps}>
            <span className="button-icon gps-icon">●</span><span>{liveGps ? 'Stop GPS' : 'Start Live GPS'}</span>
          </button>
          <button className="action-button scooter-button" onClick={() => send({ type: 'SCOOTER_TEST', id: PLAYER_ID })}>
            <span className="button-icon">↯</span><span>Scooter Check</span>
          </button>
          <button className="action-button reset-button" onClick={resetMatch}>
            <span className="button-icon">↻</span><span>Reset</span>
          </button>
        </div>
      </footer>

      {drawerOpen && (
        <div className="drawer-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setDrawerOpen(false); }}>
          <aside className="dev-drawer" aria-label="Developer settings">
            <div className="drawer-heading"><div><span className="eyebrow">MATCH CONFIG</span><h2>Developer drawer</h2></div><button className="icon-button" onClick={() => setDrawerOpen(false)} aria-label="Close settings">×</button></div>
            <label htmlFor="server-url">WebSocket server URL</label>
            <input id="server-url" value={serverUrl} onChange={(event) => setServerUrl(event.target.value)} spellCheck="false" placeholder="ws://localhost:3001" />
            <p className="drawer-help">Changing the URL reconnects and rejoins your player using the same tab ID.</p>
            <div className="drawer-meta"><span>PLAYER ID</span><code>{PLAYER_ID}</code></div>
            <div className="drawer-meta"><span>CONNECTION</span><b className={`drawer-connection ${displaySocketState}`}>{displaySocketState}</b></div>
            <button className="drawer-done" onClick={() => setDrawerOpen(false)}>Done</button>
          </aside>
        </div>
      )}
    </main>
  );
}

export default App;
