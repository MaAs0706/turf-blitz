import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CircleMarker, MapContainer, Polygon, Polyline, TileLayer, Tooltip, useMap } from 'react-leaflet';
import 'leaflet/dist/leaflet.css';
import './App.css';

const HOME = { lat: 10.0479, lng: 76.3347 };
const PLAYER_COLOR = '#22c55e';
const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const BLITZ_DURATION_SECONDS = 180;

function createPlayerId() {
  return globalThis.crypto?.randomUUID?.() ?? `player-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function getSessionPlayerId() {
  const storageKey = 'turf-blitz-player-id';
  try {
    const savedId = window.sessionStorage.getItem(storageKey);
    if (savedId) return savedId;
    const playerId = createPlayerId();
    window.sessionStorage.setItem(storageKey, playerId);
    return playerId;
  } catch {
    return createPlayerId();
  }
}

function trailCenters(coords = []) {
  return coords.map((boundary) => {
    if (!hasValidLatLngPositions(boundary)) return null;
    const total = boundary.reduce(
      (sum, point) => [sum[0] + point[0], sum[1] + point[1]],
      [0, 0],
    );
    return [total[0] / boundary.length, total[1] / boundary.length];
  });
}

function hasValidLatLngPositions(positions) {
  return Array.isArray(positions) && positions.length > 0 && positions.every(
    (position) => Array.isArray(position) &&
      position.length >= 2 &&
      Number.isFinite(position[0]) &&
      Number.isFinite(position[1]),
  );
}

function RecenterMap({ center }) {
  const map = useMap();

  useEffect(() => {
    if (center) map.flyTo([center.lat, center.lng], 17, { animate: true, duration: 1.2 });
  }, [center, map]);

  return null;
}

function App() {
  const playerIdRef = useRef(null);
  if (playerIdRef.current === null) playerIdRef.current = getSessionPlayerId();
  const hasJoinedRef = useRef(false);
  const positionRef = useRef(HOME);
  const socketRef = useRef(null);
  const watchIdRef = useRef(null);
  const wakeLockRef = useRef(null);
  const liveGpsRef = useRef(false);
  const toastTimerRef = useRef(null);
  const rebasePendingRef = useRef(false);
  const anchorMovePendingRef = useRef(false);
  const gpsFirstFixRef = useRef(false);

  const [serverUrl, setServerUrl] = useState(`ws://${window.location.hostname}:3001`);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [socketState, setSocketState] = useState('connecting');
  const [snapshot, setSnapshot] = useState({ players: [], claimedHexes: {}, activeTrails: {} });
  const [mapCenter, setMapCenter] = useState(HOME);
  const [toast, setToast] = useState(null);
  const [liveGps, setLiveGps] = useState(false);
  const [gpsMessage, setGpsMessage] = useState('Keyboard controls ready');
  const [timerDeadline, setTimerDeadline] = useState(() => Date.now() + BLITZ_DURATION_SECONDS * 1000);
  const [timeLeft, setTimeLeft] = useState(BLITZ_DURATION_SECONDS);

  const send = useCallback((message) => {
    const socket = socketRef.current;
    if (socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  }, []);

  const sendJoin = useCallback(() => {
    return send({
      type: 'JOIN',
      id: playerIdRef.current,
      name: 'You',
      color: PLAYER_COLOR,
      lat: positionRef.current.lat,
      lng: positionRef.current.lng,
    });
  }, [send]);

  const sendAnchorMove = useCallback((lat, lng) => {
    const sent = send({
      type: 'MOVE',
      id: playerIdRef.current,
      lat,
      lng,
      resetAnchor: true,
    });
    anchorMovePendingRef.current = !sent;
  }, [send]);

  const rebaseAt = useCallback((lat, lng) => {
    const nextPosition = { lat, lng };
    positionRef.current = nextPosition;
    setMapCenter(nextPosition);
    const message = { type: 'REBASE', id: playerIdRef.current, lat, lng };
    if (socketRef.current?.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify(message));
      rebasePendingRef.current = false;
    } else {
      rebasePendingRef.current = true;
    }
  }, []);

  const showToast = useCallback((event) => {
    setToast(event);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 4600);
  }, []);

  useEffect(() => {
    if (!serverUrl.trim()) return undefined;
    let socket;
    let disposed = false;
    try {
      socket = new WebSocket(serverUrl.trim());
    } catch {
      setSocketState('error');
      return undefined;
    }

    const previousSocket = socketRef.current;
    if (previousSocket && previousSocket !== socket && previousSocket.readyState < WebSocket.CLOSING) {
      previousSocket.close(1000, 'Reconnecting');
    }
    socketRef.current = socket;
    setSocketState('connecting');

    socket.onopen = () => {
      if (disposed) return;
      setSocketState('connected');
      if (!hasJoinedRef.current && sendJoin()) hasJoinedRef.current = true;
      if (rebasePendingRef.current) {
        socket.send(JSON.stringify({
          type: 'REBASE',
          id: playerIdRef.current,
          lat: positionRef.current.lat,
          lng: positionRef.current.lng,
        }));
        rebasePendingRef.current = false;
      }
      if (anchorMovePendingRef.current) {
        socket.send(JSON.stringify({
          type: 'MOVE',
          id: playerIdRef.current,
          lat: positionRef.current.lat,
          lng: positionRef.current.lng,
          resetAnchor: true,
        }));
        anchorMovePendingRef.current = false;
      }
    };
    socket.onclose = () => {
      if (!disposed) setSocketState('disconnected');
    };
    socket.onerror = () => {
      if (!disposed) setSocketState('error');
    };
    socket.onmessage = (messageEvent) => {
      if (disposed) return;
      try {
        const payload = JSON.parse(messageEvent.data);
        if (payload && Array.isArray(payload.players) && payload.claimedHexes) {
          setSnapshot(payload);
          const self = payload.players.find((player) => player.id === playerIdRef.current);
          if (self) {
            positionRef.current = { lat: self.lat, lng: self.lng };
            if (self.speedWarning) {
              setToast({ type: 'SPEED_LIMIT', playerId: playerIdRef.current });
            }
          }
        } else if (['TRAIL_CUT', 'CAPTURED', 'SPEED_LIMIT'].includes(payload?.type)) {
          showToast(payload);
        }
      } catch {
        // Ignore malformed server messages and keep the connection alive.
      }
    };

    return () => {
      disposed = true;
      if (socketRef.current === socket) socketRef.current = null;
      socket.onopen = null;
      socket.close(1000, 'Client cleanup');
    };
  }, [serverUrl, send, sendJoin, showToast]);

  useEffect(() => () => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
  }, []);

  useEffect(() => {
    const updateTimer = () => {
      setTimeLeft(Math.max(0, Math.ceil((timerDeadline - Date.now()) / 1000)));
    };
    updateTimer();
    const intervalId = window.setInterval(updateTimer, 250);
    return () => window.clearInterval(intervalId);
  }, [timerDeadline]);

  const moveByKeyboard = useCallback((latDelta, lngDelta) => {
    const nextPosition = {
      lat: positionRef.current.lat + latDelta,
      lng: positionRef.current.lng + lngDelta,
    };
    positionRef.current = nextPosition;
    send({ type: 'MOVE', id: playerIdRef.current, ...nextPosition });
  }, [send]);

  useEffect(() => {
    function onKeyDown(event) {
      if (liveGpsRef.current || event.repeat || /INPUT|TEXTAREA|SELECT/.test(event.target?.tagName ?? '')) return;
      const step = 0.00012;
      const directions = {
        w: [step, 0], ArrowUp: [step, 0],
        s: [-step, 0], ArrowDown: [-step, 0],
        a: [0, -step], ArrowLeft: [0, -step],
        d: [0, step], ArrowRight: [0, step],
      };
      const direction = directions[event.key.length === 1 ? event.key.toLowerCase() : event.key];
      if (!direction) return;
      event.preventDefault();
      moveByKeyboard(direction[0], direction[1]);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [moveByKeyboard]);

  const stopLiveGps = useCallback(async () => {
    if (watchIdRef.current !== null) {
      navigator.geolocation?.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    if (wakeLockRef.current) {
      try { await wakeLockRef.current.release(); } catch { /* already released */ }
      wakeLockRef.current = null;
    }
    liveGpsRef.current = false;
    gpsFirstFixRef.current = false;
    setLiveGps(false);
    setGpsMessage('Keyboard controls ready');
  }, []);

  const startLiveGps = useCallback(async () => {
    if (!navigator.geolocation) {
      setGpsMessage('GPS is unavailable in this browser');
      return;
    }
    liveGpsRef.current = true;
    gpsFirstFixRef.current = true;
    setLiveGps(true);
    setGpsMessage('Waiting for GPS signal…');
    try {
      if (navigator.wakeLock?.request) wakeLockRef.current = await navigator.wakeLock.request('screen');
    } catch {
      // Location tracking can still continue if the device refuses a wake lock.
    }
    watchIdRef.current = navigator.geolocation.watchPosition(
      ({ coords }) => {
        if (gpsFirstFixRef.current) {
          gpsFirstFixRef.current = false;
          rebaseAt(coords.latitude, coords.longitude);
          sendAnchorMove(coords.latitude, coords.longitude);
        } else {
          positionRef.current = { lat: coords.latitude, lng: coords.longitude };
          send({ type: 'MOVE', id: playerIdRef.current, lat: coords.latitude, lng: coords.longitude });
        }
        setGpsMessage('Live GPS tracking');
      },
      (error) => setGpsMessage(error.message || 'Unable to read GPS location'),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 12000 },
    );
  }, [rebaseAt, send, sendAnchorMove]);

  const centerOnMe = useCallback(() => {
    if (!navigator.geolocation) {
      setGpsMessage('GPS is unavailable in this browser');
      return;
    }
    setGpsMessage('Finding your location…');
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        rebaseAt(coords.latitude, coords.longitude);
        setGpsMessage(liveGpsRef.current ? 'Live GPS tracking' : 'Centered on your GPS location');
      },
      (error) => setGpsMessage(error.message || 'Unable to read GPS location'),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 12000 },
    );
  }, [rebaseAt]);

  useEffect(() => () => {
    if (watchIdRef.current !== null) navigator.geolocation?.clearWatch(watchIdRef.current);
    if (wakeLockRef.current) wakeLockRef.current.release().catch(() => {});
  }, []);

  const players = snapshot.players ?? [];
  const scores = useMemo(() => {
    const totals = new Map();
    for (const ownership of Object.values(snapshot.claimedHexes ?? {})) {
      totals.set(ownership.ownerId, (totals.get(ownership.ownerId) ?? 0) + 1);
    }
    return [...players]
      .map((player) => ({ ...player, capturedCount: totals.get(player.id) ?? 0 }))
      .sort((a, b) => b.capturedCount - a.capturedCount || a.name.localeCompare(b.name));
  }, [players, snapshot.claimedHexes]);

  const me = players.find((player) => player.id === playerIdRef.current);
  const onReset = () => {
    send({ type: 'RESET' });
    hasJoinedRef.current = false;
    if (sendJoin()) hasJoinedRef.current = true;
    setTimerDeadline(Date.now() + BLITZ_DURATION_SECONDS * 1000);
    setToast({ type: 'RESET' });
  };

  const resetTimer = () => {
    setTimerDeadline(Date.now() + BLITZ_DURATION_SECONDS * 1000);
  };

  const timerText = `${String(Math.floor(timeLeft / 60)).padStart(2, '0')}:${String(timeLeft % 60).padStart(2, '0')}`;
  const toastType = toast?.type?.toLowerCase().replace('_', '-');
  const toastHeadline = toast?.type === 'CAPTURED'
    ? `+${toast.count} HEX CAPTURED!`
    : toast?.type === 'TRAIL_CUT'
      ? `TRAIL CUT! ${toast.cutBy} severed ${toast.victim}'s trail`
      : toast?.type === 'RESET'
        ? 'MATCH RESET'
        : 'SPEED LIMIT EXCEEDED — TRAIL SEVERED';
  const toastDetail = toast?.type === 'CAPTURED'
    ? 'Territory secured'
    : toast?.type === 'TRAIL_CUT'
      ? 'An opponent’s trail has been severed'
      : toast?.type === 'RESET'
        ? 'Fresh match is underway'
        : 'Move at walking speed to protect your trail';

  return (
    <main className="game-shell">
      <MapContainer className="game-map dark-map-tiles" center={[HOME.lat, HOME.lng]} zoom={17} minZoom={13} maxZoom={21} zoomControl={false}>
        <RecenterMap center={mapCenter} />
        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
          url={TILE_URL}
          maxNativeZoom={19}
          maxZoom={21}
        />

        {Object.entries(snapshot.claimedHexes ?? {}).map(([hex, owner]) => {
          const positions = owner.coords;
          if (!hasValidLatLngPositions(positions) || positions.length < 3) return null;
          return (
            <Polygon
              key={`claimed-${hex}`}
              positions={positions}
              pathOptions={{ color: owner.color, fillColor: owner.color, fillOpacity: 0.48, weight: 1.5 }}
            />
          );
        })}

        {Object.entries(snapshot.activeTrails ?? {}).map(([id, trail]) => {
          const positions = trailCenters(trail.coords);
          if (!hasValidLatLngPositions(positions)) return null;
          return (
            <Polyline
              key={`trail-${id}`}
              positions={positions}
              pathOptions={{
                color: trail.color,
                opacity: 0.95,
                weight: 4.5,
                dashArray: '6, 8',
                className: 'trail-glow',
              }}
            />
          );
        })}

        {players.map((player) => (
          <CircleMarker
            key={`player-${player.id}`}
            center={[player.lat, player.lng]}
            radius={player.id === playerIdRef.current ? 9 : 7}
            pathOptions={{
              color: '#f8fafc',
              weight: 2,
              fillColor: player.color,
              fillOpacity: 1,
              className: player.id === playerIdRef.current ? 'self-marker' : '',
            }}
          >
            <Tooltip direction="top" offset={[0, -8]} permanent className="player-tooltip">
              <span><i style={{ backgroundColor: player.color }} />{player.name}</span>
            </Tooltip>
          </CircleMarker>
        ))}
      </MapContainer>

      <header className="topbar">
        <div className="brand-lockup">
          <div className="brand-mark" aria-hidden="true"><span /><span /><span /></div>
          <div>
            <div className="brand-name">TURF <b>BLITZ</b></div>
            <div className="brand-subtitle">KOCHI · LIVE TERRITORY</div>
          </div>
        </div>
        <div className="topbar-center">
          <div className={`timer-pill ${timeLeft === 0 ? 'timer-ended' : ''}`}>
            <span className="timer-label">BLITZ TIMER</span>
            <strong>{timerText}</strong>
            <button type="button" onClick={resetTimer} aria-label="Reset Blitz timer" title="Reset timer">
              <span className="timer-reset-full">Reset</span><span className="timer-reset-short">↻</span>
            </button>
          </div>
          <div className={`connection-pill ${socketState}`}>
            <span className="connection-dot" />{socketState === 'connected' ? 'LIVE' : socketState.toUpperCase()}
          </div>
        </div>
        <button className="icon-button settings-button" aria-label="Open developer settings" onClick={() => setDrawerOpen(true)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8.25a3.75 3.75 0 1 0 0 7.5 3.75 3.75 0 0 0 0-7.5Z" /><path d="m19.4 13.5 1.1.85-1.1 1.9-1.32-.43a7.7 7.7 0 0 1-1.48.86l-.24 1.37h-2.2l-.25-1.37a7.7 7.7 0 0 1-1.48-.86l-1.31.43-1.1-1.9 1.1-.85a7.1 7.1 0 0 1 0-1.7l-1.1-.85 1.1-1.9 1.31.43a7.7 7.7 0 0 1 1.48-.86l.25-1.37h2.2l.24 1.37a7.7 7.7 0 0 1 1.48.86l1.32-.43 1.1 1.9-1.1.85a7.1 7.1 0 0 1 0 1.7Z" transform="translate(-1.6 0)" /></svg>
        </button>
      </header>

      <section className="scoreboard glass-panel" aria-label="Player scoreboard">
        <div className="panel-heading"><span>LEADERBOARD</span><span className="live-label">LIVE</span></div>
        {scores.length === 0 ? (
          <div className="empty-score">Waiting for players<span className="loading-dash" /></div>
        ) : scores.map((player, index) => (
          <div className={`score-row ${player.id === playerIdRef.current ? 'score-self' : ''}`} key={player.id}>
            <span className="score-rank">{String(index + 1).padStart(2, '0')}</span>
            <i className="score-dot" style={{ backgroundColor: player.color, boxShadow: `0 0 10px ${player.color}88` }} />
            <span className="score-name">{player.name}{player.id === playerIdRef.current && <em>YOU</em>}</span>
            <span className="score-count">{player.capturedCount}<small> HEX</small></span>
          </div>
        ))}
        <div className="scoreboard-foot"><span>{players.length} active</span><span>RES 11</span></div>
      </section>

      {toast && (
        <div className={`event-toast event-${toastType} ${toast.type === 'SPEED_LIMIT' ? 'toast-danger' : ''}`} role="status">
          <span className="toast-icon">{toast.type === 'CAPTURED' ? '✦' : toast.type === 'RESET' ? '↻' : '!'}</span>
          <div>
            <strong>{toastHeadline}</strong>
            <small>{toastDetail}</small>
          </div>
        </div>
      )}

      <button className="center-on-me glass-panel" onClick={centerOnMe}><span>◎</span>Center on Me</button>
      <div className="map-coordinates"><span className="target-icon">◎</span> TINKERSPACE KOCHI <span>10.0479° N · 76.3347° E</span></div>

      <footer className="control-dock glass-panel">
        <div className="dock-status">
          <span className={`gps-indicator ${liveGps ? 'gps-on' : ''}`} />
          <span>{gpsMessage}</span>
          {me?.speedWarning && <b className="speed-chip">SPEED WARNING</b>}
        </div>
        <div className="dock-actions">
          <button className={`action-button gps-button ${liveGps ? 'active' : ''}`} onClick={liveGps ? stopLiveGps : startLiveGps}>
            <span className="button-icon gps-icon">⌖</span><span>{liveGps ? 'Stop Live GPS' : 'Use Live GPS'}</span>
            <span className="toggle-track"><i /></span>
          </button>
          <button className="action-button scooter-button" onClick={() => send({ type: 'SCOOTER_TEST', id: playerIdRef.current })}>
            <span className="button-icon">↯</span><span>Scooter Anti-Cheat Test</span>
          </button>
          <button className="action-button reset-button" onClick={onReset}>
            <span className="button-icon">↻</span><span>Reset Match</span>
          </button>
        </div>
        <div className="keyboard-hint"><span className="demo-mode-badge"><i />DEMO MODE</span><span className="keycap">W</span><span className="keycap">A</span><span className="keycap">S</span><span className="keycap">D</span><span>or arrows</span></div>
      </footer>

      {drawerOpen && (
        <div className="drawer-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setDrawerOpen(false); }}>
          <aside className="dev-drawer" aria-label="Developer settings">
            <div className="drawer-heading"><div><span className="eyebrow">MATCH CONFIG</span><h2>Developer drawer</h2></div><button className="icon-button" onClick={() => setDrawerOpen(false)} aria-label="Close settings">×</button></div>
            <label htmlFor="server-url">WebSocket server URL</label>
            <input id="server-url" value={serverUrl} onChange={(event) => setServerUrl(event.target.value)} spellCheck="false" placeholder="ws://localhost:3001" />
            <p className="drawer-help">Changing the URL reconnects the client and joins your player at the current location.</p>
            <div className="drawer-meta"><span>PLAYER ID</span><code>{playerIdRef.current}</code></div>
            <div className="drawer-meta"><span>CONNECTION</span><b className={`drawer-connection ${socketState}`}>{socketState}</b></div>
            <button className="drawer-done" onClick={() => setDrawerOpen(false)}>Done</button>
          </aside>
        </div>
      )}
    </main>
  );
}

export default App;
