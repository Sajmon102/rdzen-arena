'use strict';

// RDZEŃ: shared authoritative arena. Node.js built-ins only; no npm install.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const os = require('node:os');
const zlib = require('node:zlib');

const PORT = Number(process.env.PORT || 8787);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error('PORT musi być liczbą od 1 do 65535.');
  process.exit(1);
}
let html, Engine;
try {
  html = fs.readFileSync(path.join(__dirname, 'rdzen-arena.html'), 'utf8');
  const match = html.match(/<script\b(?=[^>]*\bid=["']arena-engine["'])[^>]*>([\s\S]*?)<\/script>/i);
  if (!match) throw new Error('Brak wspólnego silnika arena-engine w pliku HTML.');
  const context = vm.createContext({ console, Math, Date, performance });
  vm.runInContext(match[1], context, { filename: 'arena-engine.js', timeout: 5000 });
  Engine = context.ArenaEngine;
  for (const method of ['createWorld', 'join', 'remove', 'input', 'step', 'upgrade', 'chooseClass', 'respawn', 'snapshot', 'sandboxStats', 'sandboxWalls', 'sandboxMove', 'endSpectator', 'restoreWalls', 'setGameMode']) {
    if (typeof Engine?.[method] !== 'function') throw new Error('Brak funkcji silnika: ' + method);
  }
} catch (error) {
  console.error('Nie można uruchomić areny: ' + error.message);
  console.error('Umieść server.cjs oraz rdzen-arena.html w tym samym folderze.');
  process.exit(1);
}

const ROTATION_MS = 15 * 60 * 1000;
const rotationEpoch = Date.now();
function rotationAt(now=Date.now()) {
  const elapsed = Math.max(0, now - rotationEpoch);
  const index = Math.floor(elapsed / ROTATION_MS);
  const mode = Engine.gameModes[index % Engine.gameModes.length];
  return { index, mode, remaining: (ROTATION_MS - elapsed % ROTATION_MS) / 1000 };
}
const rooms = new Map();
const sessions = new Map();
const sessionsById = new Map();
const joinLimits = new Map();
const idleInput = Object.freeze({ x: 0, y: 0, angle: 0, fire: false, boost: false, dash: false, aimDistance: 430, repel: false });
const MAX_ROOMS = 20;
const MAX_PLAYERS = 12;
const RECONNECT_MS = 10000;
const BODY_LIMIT = 65536;

function json(res, status, data) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function cors(req, res) {
  const origin = req.headers.origin;
  let allowed = '*';
  if (origin === 'null') allowed = 'null';
  else if (origin) {
    try {
      const parsed = new URL(origin);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin) return false;
      allowed = origin;
    } catch { return false; }
  }
  res.setHeader('Access-Control-Allow-Origin', allowed);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return true;
}

async function readJSON(req) {
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw Object.assign(new Error('Wymagany Content-Type: application/json.'), { status: 415 });
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw Object.assign(new Error('Wiadomość jest za duża.'), { status: 413 });
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Nieprawidłowy JSON.'), { status: 400 }); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Object.assign(new Error('Wymagany obiekt JSON.'), { status: 400 });
  return data;
}

function getSession(req) {
  const token = String(req.headers.authorization || '').match(/^Bearer ([a-f0-9]{48})$/)?.[1];
  return token ? sessions.get(token) : null;
}

function allowSession(session, kind, now) {
  const rate = kind === 'input' ? 60 : 8;
  const bucket = session.limits[kind];
  bucket.available = Math.min(rate * 2, bucket.available + (now - bucket.time) * rate / 1000);
  bucket.time = now;
  if (bucket.available < 1) return false;
  bucket.available -= 1;
  return true;
}

function endSession(session) {
  if (!sessions.delete(session.token)) return;
  sessionsById.delete(session.id);
  session.room.members.delete(session.id);
  Engine.remove(session.room.world, session.id);
  if (session.sandboxBaseline && session.room.members.size) {
    Engine.restoreWalls(session.room.world, session.sandboxBaseline);
  }
  const stream = session.stream;
  session.stream = null;
  if (stream) stream.output.end();
  if (!session.room.members.size) rooms.delete(session.room.name);
}

function validateInput(data) {
  const finite = value => typeof value === 'number' && Number.isFinite(value);
  if (!finite(data.x) || !finite(data.y) || !finite(data.angle)) return null;
  const clamp = value => Math.max(-1, Math.min(1, value));
  return {
    x: clamp(data.x), y: clamp(data.y), angle: data.angle % (Math.PI * 2),
    fire: data.fire === true, boost: data.boost === true, dash: data.dash === true,
    aimDistance: finite(data.aimDistance) ? Math.min(1600, Math.max(0, data.aimDistance)) : 430,
    repel: data.repel === true,
  };
}

const server = http.createServer(async (req, res) => {
  if (!cors(req, res)) return json(res, 403, { error: 'Nieprawidłowe źródło żądania.' });
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  let url;
  try { url = new URL(req.url, 'http://arena.local'); }
  catch { return json(res, 400, { error: 'Nieprawidłowy adres.' }); }
  const now = performance.now();
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/rdzen-arena.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(html);
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      return json(res, 200, { ok: true, name: 'RDZEŃ', version: '7.0', tanks: Engine.classes.length, protocol: 1, patch: true, players: sessions.size, rooms: rooms.size, gameMode: rotationAt().mode });
    }
    if (req.method === 'POST' && url.pathname === '/join') {
      const address = req.socket.remoteAddress || 'unknown';
      let limit = joinLimits.get(address);
      if (!limit || now - limit.start > 60000) { limit = { start: now, count: 0 }; joinLimits.set(address, limit); }
      if (++limit.count > 30) return json(res, 429, { error: 'Za dużo prób dołączenia. Poczekaj minutę.' });
      const data = await readJSON(req);
      let roomName = typeof data.room === 'string' && data.room.trim() ? data.room.trim().toUpperCase() : '';
      const named = roomName !== '';
      if (!named) {
        // Never send automatic matchmaking into a player-created room.
        const available = [...rooms.values()].filter(room => !room.named && room.members.size < MAX_PLAYERS)
          .sort((a, b) => b.members.size - a.members.size)[0];
        if (available) roomName = available.name;
        else {
          roomName = 'ARENA';
          for (let n = 2; rooms.has(roomName); n++) roomName = 'ARENA' + n;
        }
      }
      if (!/^[A-Z0-9]{3,12}$/.test(roomName)) return json(res, 400, { error: 'Kod pokoju musi mieć od 3 do 12 liter A–Z lub cyfr.' });
      const rawName = typeof data.name === 'string' ? data.name : '';
      const name = Array.from(rawName.replace(/[\u0000-\u001f\u007f]/g, '').trim()).slice(0, 18).join('') || 'Pilot';
      let room = rooms.get(roomName);
      const canEdit = named && !room;
      if (!room) {
        if (rooms.size >= MAX_ROOMS) return json(res, 503, { error: 'Serwer ma już maksymalną liczbę pokoi.' });
        const rotation = rotationAt();
        room = {
          name: roomName, named, rotationIndex: rotation.index, members: new Set(), previousShapes: null,
          world: Engine.createWorld({ bots: 6, difficulty: 'normal', gameMode: rotation.mode, seed: crypto.randomInt(1, 2147483647) }),
        };
        room.world.rotationRemaining = rotation.remaining;
        rooms.set(roomName, room);
      }
      if (room.members.size >= MAX_PLAYERS) return json(res, 409, { error: 'Ten pokój jest pełny (12 graczy).' });
      const id = crypto.randomUUID();
      const token = crypto.randomBytes(24).toString('hex');
      Engine.join(room.world, { id, name });
      const session = {
        id, token, room, canEdit, stream: null, deadline: performance.now() + RECONNECT_MS,
        lastInput: now, inputIdle: false, sandboxBaseline: null,
        limits: { input: { time: now, available: 120 }, action: { time: now, available: 16 } },
      };
      room.members.add(id);
      sessions.set(token, session);
      sessionsById.set(id, session);
      return json(res, 200, { id, token, room: roomName, canEdit });
    }
    if (req.method === 'GET' && url.pathname === '/events') {
      const token = url.searchParams.get('token');
      const session = /^[a-f0-9]{48}$/.test(token || '') ? sessions.get(token) : null;
      if (!session) return json(res, 401, { error: 'Sesja wygasła. Dołącz ponownie.' });
      return openStream(req, res, session, url.searchParams.get('patch') === '1');
    }
    if (req.method === 'POST' && (url.pathname === '/input' || url.pathname === '/action')) {
      const session = getSession(req);
      if (!session) return json(res, 401, { error: 'Sesja wygasła. Dołącz ponownie.' });
      const kind = url.pathname === '/input' ? 'input' : 'action';
      if (!allowSession(session, kind, now)) return json(res, 429, { error: 'Za dużo wiadomości. Zwolnij.' });
      const data = await readJSON(req);
      if (sessions.get(session.token) !== session) return json(res, 401, { error: 'Sesja wygasła.' });
      if (kind === 'action' && typeof data.type === 'string' && data.type.startsWith('sandbox') && !session.canEdit) {
        return json(res, 403, { ok: false, error: 'Edytor online jest dostępny tylko dla twórcy pokoju z kodem.' });
      }
      if (kind === 'input') {
        const input = validateInput(data);
        if (!input) return json(res, 400, { error: 'Nieprawidłowe sterowanie.' });
        Engine.input(session.room.world, session.id, input);
        session.lastInput = performance.now();
        session.inputIdle = false;
      } else if (data.type === 'upgrade' && typeof data.stat === 'string' && data.stat.length < 40) {
        if (data.target !== undefined && (!Number.isInteger(data.target) || data.target < 1 || data.target > Engine.config.statCap)) return json(res, 400, { error: 'Nieprawidłowy poziom ulepszenia.' });
        const upgraded = Engine.upgrade(session.room.world, session.id, data.stat, data.target);
        return json(res, 200, { ok: upgraded });
      } else if (data.type === 'class' && typeof data.classId === 'string' && data.classId.length < 40) {
        return json(res, 200, { ok: Engine.chooseClass(session.room.world, session.id, data.classId) });
      } else if (data.type === 'respawn') {
        return json(res, 200, { ok: Engine.respawn(session.room.world, session.id) });
      } else if (data.type === 'sandboxSpectator' && typeof data.enabled === 'boolean') {
        const player = session.room.world.players.find(item => item.id === session.id);
        if (!player) return json(res, 404, { error: 'Nie znaleziono czołgu.' });
        if (data.enabled) {
          player._spectator = true;
          Engine.input(session.room.world, session.id, idleInput);
          player._reload = 0;
        } else Engine.endSpectator(session.room.world, session.id);
        return json(res, 200, { ok: true });
      } else if (data.type === 'sandboxMove') {
        const ok = Engine.sandboxMove(session.room.world, session.id, data.x, data.y);
        return json(res, ok ? 200 : 409, { ok });
      } else if (data.type === 'sandboxStats') {
        const ok = Engine.sandboxStats(session.room.world, session.id, data.reset === true ? null : data.values);
        return json(res, 200, { ok });
      } else if (data.type === 'sandboxWalls') {
        const world = session.room.world;
        if (!world.players.some(p => p.id === session.id && p._spectator)) {
          return json(res, 409, { ok: false, error: 'Włącz edytor mapy.' });
        }
        if (!Array.isArray(data.walls) || data.walls.length > 250) return json(res, 400, { error: 'Mapa może mieć do 250 ścian.' });
        const original = session.sandboxBaseline || world.walls.map(w => ({ ...w }));
        const ok = Engine.sandboxWalls(world, data.walls);
        if (ok) session.sandboxBaseline = original;
        return json(res, 200, { ok, walls: ok ? world.walls : undefined });
      } else if (data.type === 'leave') {
        endSession(session);
      } else return json(res, 400, { error: 'Nieznana akcja.' });
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: 'Nie znaleziono.' });
  } catch (error) {
    if (!error.status) console.error('Błąd żądania:', error.message);
    json(res, error.status || 500, { error: error.status ? error.message : 'Błąd serwera. Spróbuj ponownie.' });
  }
});

server.requestTimeout = 15000;
server.headersTimeout = 10000;
server.keepAliveTimeout = 5000;
server.maxHeadersCount = 40;
// EventSource reconnects on its own. A new stream always starts from a full
// snapshot at a simulation boundary, then shares room-wide deltas with peers.
function openStream(req, res, session, patch) {
  const gzip = /(?:^|,)\s*gzip\s*(?:,|$)/i.test(req.headers['accept-encoding'] || '');
  const previous = session.stream;
  const output = gzip ? zlib.createGzip({ level: 2, flush: zlib.constants.Z_SYNC_FLUSH }) : res;
  const stream = { res, output, patch, mapRevision: null, blockedAt: null };
  session.stream = stream;
  session.deadline = Infinity;
  if (previous) previous.res.destroy();
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    Vary: 'Origin, Accept-Encoding',
    'X-Accel-Buffering': 'no',
    ...(gzip ? { 'Content-Encoding': 'gzip' } : {}),
  });
  req.socket.setNoDelay(true);
  if (gzip) {
    output.on('error', () => res.destroy());
    output.pipe(res);
  }
  res.on('close', () => {
    if (gzip) output.destroy();
    if (session.stream !== stream) return;
    session.stream = null;
    session.deadline = performance.now() + RECONNECT_MS;
    Engine.input(session.room.world, session.id, idleInput);
    session.inputIdle = true;
  });
  output.write('retry: 1000\n\n');
}

// Most polygons rotate in place at 0.16 rad/s, which the client can advance
// locally. Damage, knockback, hostiles and new spawns receive complete records.
function shapeChanges(room, shapes) {
  const before = room.previousShapes;
  const current = new Map();
  const shapePatch = [], removedShapes = [];
  for (const shape of shapes) {
    current.set(shape.id, shape);
    const prev = before?.get(shape.id);
    if (!prev || shape.hostile || shape.type !== prev.type || shape.x !== prev.x ||
        shape.y !== prev.y || shape.hp !== prev.hp || shape.lastHit !== prev.lastHit) {
      shapePatch.push(shape);
    }
  }
  if (before) for (const id of before.keys()) if (!current.has(id)) removedShapes.push(id);
  room.previousShapes = current;
  return { shapePatch, removedShapes };
}

function eventFrame(state) {
  const data = JSON.stringify(state, (key, value) => {
    if (typeof value !== 'number') return value;
    if (key === 'x' || key === 'y' || key === 'vx' || key === 'vy') return Math.round(value * 10) / 10;
    if (key === 'angle' || key === 'heading' || key === 'time' || key === 'life') return Math.round(value * 1000) / 1000;
    return value;
  });
  return 'event: state\ndata: ' + data + '\n\n';
}

function publish(room, now) {
  const targets = [];
  for (const id of room.members) {
    const stream = sessionsById.get(id)?.stream;
    if (!stream || stream.res.destroyed || stream.output.destroyed) continue;
    if (stream.res.writableNeedDrain || stream.output.writableNeedDrain) {
      // Skip congested frames instead of accumulating seconds of input lag.
      stream.mapRevision = null;
      stream.blockedAt ??= now;
      if (now - stream.blockedAt > 4000) stream.res.destroy();
      continue;
    }
    stream.blockedAt = null;
    targets.push(stream);
  }
  if (!targets.length) return;
  const { walls, shapes, ...common } = Engine.snapshot(room.world);
  const changes = shapeChanges(room, shapes);
  let full, legacy, compact;
  for (const stream of targets) {
    let frame;
    if (stream.mapRevision !== common.mapRevision) {
      frame = full ??= eventFrame({ ...common, walls, shapes });
      stream.mapRevision = common.mapRevision;
    } else if (stream.patch) {
      frame = compact ??= eventFrame({ ...common, ...changes });
    } else {
      frame = legacy ??= eventFrame({ ...common, shapes });
    }
    stream.output.write(frame);
  }
}

function updateRotation(room, rotation) {
  if (rotation.index !== room.rotationIndex) {
    Engine.setGameMode(room.world, rotation.mode);
    room.rotationIndex = rotation.index;
    room.previousShapes = null;
    for (const id of room.members) sessionsById.get(id).sandboxBaseline = null;
  }
  room.world.rotationRemaining = rotation.remaining;
}

// Use the same fixed simulation step as local play. Each third step emits one
// network update. A suspended process catches up at most six steps per tick.
const STEP_MS = 1000 / 60;
let lastStep = performance.now(), lastCleanup = lastStep, accumulator = 0, frameNo = 0;
function tick() {
  const now = performance.now();
  accumulator += Math.max(0, Math.min(STEP_MS * 6, now - lastStep));
  lastStep = now;
  const steps = Math.floor(accumulator / STEP_MS);
  if (!steps) return;
  accumulator -= steps * STEP_MS;
  const broadcast = frameNo + steps >= 3;
  frameNo = (frameNo + steps) % 3;
  for (const session of sessions.values()) {
    if (!session.stream && now >= session.deadline) { endSession(session); continue; }
    if (!session.inputIdle && now - session.lastInput > 400) {
      Engine.input(session.room.world, session.id, idleInput);
      session.inputIdle = true;
    }
  }
  const rotation = rotationAt();
  for (const room of rooms.values()) {
    updateRotation(room, rotation);
    for (let i = 0; i < steps; i++) Engine.step(room.world, STEP_MS / 1000);
    if (broadcast) publish(room, now);
  }
  if (now - lastCleanup >= 10000) {
    lastCleanup = now;
    for (const [address, limit] of joinLimits) if (now - limit.start > 60000) joinLimits.delete(address);
  }
}

// Smoke test the exact engine bundled beside the server without opening ports.
function selfTest() {
  const assert = require('node:assert/strict');
  const world = Engine.createWorld({ seed: 701, bots: 3, gameMode: 'ffa' });
  const room = { world, members: new Set(), rotationIndex: 0 };
  Engine.join(world, { id: 'one', name: 'Test' });
  Engine.join(world, { id: 'two', name: 'Test 2' });
  const input = validateInput({ x: 1, y: 0, angle: .4, aimDistance: 830, repel: true, fire: true });
  assert.equal(input.aimDistance, 830);
  assert.equal(input.repel, true);
  Engine.input(world, 'one', input);
  for (let i = 0; i < Engine.gameModes.length; ++i) {
    updateRotation(room, rotationAt(rotationEpoch + i * ROTATION_MS));
    assert.equal(world.gameMode, Engine.gameModes[i]);
    let snapshot = Engine.snapshot(world);
    const local = new Map(snapshot.shapes.map(s => [s.id, s]));
    shapeChanges(room, snapshot.shapes);
    for (let n = 0; n < 20; n++) {
      for (let step = 0; step < 3; step++) Engine.step(world, 1 / 60);
      snapshot = Engine.snapshot(world);
      const { shapePatch, removedShapes } = shapeChanges(room, snapshot.shapes);
      for (const id of removedShapes) local.delete(id);
      for (const s of shapePatch) local.set(s.id, s);
      assert.equal(local.size, snapshot.shapes.length);
      for (const s of snapshot.shapes) {
        const replica = local.get(s.id);
        assert.equal(replica.hp, s.hp);
        assert.equal(replica.x, s.x);
        assert.equal(replica.y, s.y);
      }
    }
    assert.ok(snapshot.players.every(p => [p.x, p.y, p.hp].every(Number.isFinite)));
    assert.ok(snapshot.players.some(p => p.id === 'two'));
    assert.ok(snapshot.shapes.length);
    assert.ok(eventFrame(snapshot).startsWith('event: state\n'));
  }
  console.log('RDZEŃ — test silnika, rotacji map i synchronizacji zakończony pomyślnie.');
}
if (process.argv.includes('--test')) {
  selfTest();
  process.exit(0);
}
const timer = setInterval(tick, 1000 / 60);

server.on('error', error => {
  console.error(error.code === 'EADDRINUSE' ? `Port ${PORT} jest zajęty. Zamknij drugi serwer lub ustaw zmienną PORT.` : error.message);
  clearInterval(timer);
  process.exitCode = 1;
});
server.listen(PORT, '0.0.0.0', () => {
  console.log('\nRDZEŃ 7.0 — serwer gry działa.');
  console.log(`Na tym komputerze: http://localhost:${PORT}`);
  let localInterfaces = {};
  try { localInterfaces = os.networkInterfaces(); } catch { /* Some hosts do not expose LAN addresses. */ }
  for (const interfaces of Object.values(localInterfaces)) {
    for (const network of interfaces || []) {
      if (network.family === 'IPv4' && !network.internal) console.log(`W tej samej sieci: http://${network.address}:${PORT}`);
    }
  }
  console.log('Wybierzcie Online. Wpiszcie ten sam kod pokoju lub zostawcie puste pole, aby grać na wspólnej arenie.');
  console.log('Aby zatrzymać serwer, naciśnij Ctrl+C.\n');
});

function shutdown() {
  clearInterval(timer);
  for (const session of [...sessions.values()]) endSession(session);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
