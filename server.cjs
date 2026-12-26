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
  for (const method of ['createWorld', 'join', 'remove', 'input', 'step', 'upgrade', 'chooseClass', 'chooseModule', 'respawn', 'snapshot', 'sandboxStats', 'sandboxWalls', 'sandboxMove', 'endSpectator', 'restoreWalls', 'setGameMode']) {
    if (typeof Engine?.[method] !== 'function') throw new Error('Brak funkcji silnika: ' + method);
  }
} catch (error) {
  console.error('Nie można uruchomić areny: ' + error.message);
  console.error('Umieść server.cjs oraz rdzen-arena.html w tym samym folderze.');
  process.exit(1);
}

const ROTATION_MS = 15 * 60 * 1000;
const CLASSICS = ['ffa','maze','grow'];
const RELEASE = '12.0';
const WORKSHOP_PASSWORD = 'milo';
const rotationEpoch = Date.now();
function rotationAt(now=Date.now()) {
  const elapsed = Math.max(0, now - rotationEpoch);
  const index = Math.floor(elapsed / ROTATION_MS);
  const mode = CLASSICS[index % CLASSICS.length];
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

// Named rooms and public queues have separate namespaces. "ARENA" is also
// a valid private code, even when a public match has the same display name.
function chooseRoom(code, queue) {
  if (code) return { key: 'named:' + code, name: code };
  const available = [...rooms.values()]
    .filter(r => !r.named && r.queue === queue && r.members.size < MAX_PLAYERS)
    .sort((a,b) => b.members.size - a.members.size);
  const ready = available.find(r =>
    queue !== 'royale' || r.world.round?.status !== 'playing' ||
      r.world.round.duration - r.world.round.remaining < 15 - 1e-8
  );
  if (ready || (rooms.size >= MAX_ROOMS && available.length)) {
    const { key, name } = ready || available[0];
    return { key, name };
  }
  let name = 'ARENA';
  for (let n = 2; rooms.has('public:' + name); n++) name = 'ARENA' + n;
  return { key: 'public:' + name, name };
}
function makeRoom(slot, named, queue) {
  const rotation = rotationAt();
  const rotating = queue === 'auto';
  const gameMode = rotating ? rotation.mode : queue;
  const bots = ['siege','winter'].includes(gameMode) ? 4 : gameMode === 'ball' ? 5 : gameMode === 'royale' ? 11 : CLASSICS.includes(gameMode) ? 6 : 8;
  const world = Engine.createWorld({ bots, difficulty: 'normal', gameMode, seed: crypto.randomInt(1, 2147483647) });
  world.rotationRemaining = rotating ? rotation.remaining : null;
  return { ...slot, named, queue, rotating, rotationIndex: rotation.index,
    members: new Set(), previousShapes: null, world };
}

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
  if (session.room.editor?.id === session.id) session.room.editor = null;
  sessionsById.delete(session.id);
  session.room.members.delete(session.id);
  Engine.remove(session.room.world, session.id);
  if (session.sandboxBaseline && session.sandboxRound === session.room.world.round?.number && session.room.members.size) {
    Engine.restoreWalls(session.room.world, session.sandboxBaseline);
  }
  const stream = session.stream;
  session.stream = null;
  if (stream && !stream.output.destroyed) stream.output.end();
  if (!session.room.members.size) rooms.delete(session.room.key);
}

function stopInput(session) {
  const player = session.room.world.players.find(p => p.id === session.id);
  if (player) Engine.input(session.room.world, session.id, { ...idleInput, angle: player.angle });
  session.inputIdle = true;
}

// The private workshop has its own camera. The pilot stays at their original
// coordinates so moving the camera cannot teleport a flag or claim a zone.
function focusWorkshop(session) {
  const { room, id } = session;
  if (!session.canEdit || !session.editorOpen) return false;
  const pilot = room.world.players.find(p => p.id === id);
  if (!pilot || pilot.dead || pilot.waiting) return false;
  room.editor ??= { id, camera: null };
  stopInput(session);
  return true;
}
function panWorkshop(camera, x, y, distance) {
  const length = Math.max(1, Math.hypot(x,y));
  camera.x = Math.min(Engine.config.width, Math.max(0, camera.x + x / length * distance));
  camera.y = Math.min(Engine.config.height, Math.max(0, camera.y + y / length * distance));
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
      return json(res, 200, { ok: true, name: 'RDZEŃ', version: RELEASE, tanks: Engine.classes.length,
        modules: Engine.modules.length, bosses: Engine.bosses?.length || 1,
        protocol: 1, patch: true, players: sessions.size, rooms: rooms.size, gameMode: rotationAt().mode,
        gameModes: Engine.gameModes, rotation: CLASSICS,
          publicCounts: Object.fromEntries([...Engine.gameModes,'auto'].map(mode=>[mode,[...rooms.values()].reduce((n,r)=>n+(!r.named&&r.queue===mode?r.members.size:0),0)])) });
    }
    if (req.method === 'POST' && url.pathname === '/join') {
      const address = req.socket.remoteAddress || 'unknown';
      let limit = joinLimits.get(address);
      if (!limit || now - limit.start > 60000) { limit = { start: now, count: 0 }; joinLimits.set(address, limit); }
      if (++limit.count > 30) return json(res, 429, { error: 'Za dużo prób dołączenia. Poczekaj minutę.' });
      const data = await readJSON(req);
      let code = typeof data.room === 'string' ? data.room.trim().toUpperCase() : '';
      const workshop = data.workshopPassword !== undefined;
      if (workshop) {
        if (data.workshopPassword !== WORKSHOP_PASSWORD) return json(res, 403, { error: 'Nieprawidłowe hasło do warsztatu.' });
        if (!code) {
          do { code = 'W' + crypto.randomBytes(3).toString('hex').toUpperCase(); }
          while (rooms.has('named:' + code));
        }
      }
      const named = !!code;
      if ((data.room !== undefined && typeof data.room !== 'string') || (named && !/^[A-Z0-9]{3,12}$/.test(code))) {
        return json(res, 400, { error: 'Kod pokoju musi mieć od 3 do 12 liter A–Z lub cyfr.' });
      }
      const queue = data.gameMode === undefined ? 'auto' : data.gameMode;
      if (queue !== 'auto' && !Engine.gameModes.includes(queue)) {
        return json(res, 400, { error: 'Wybierz prawidłowy tryb gry.' });
      }
      const slot = chooseRoom(code, queue);
      const rawName = typeof data.name === 'string' ? data.name : '';
      const name = Array.from(rawName.replace(/[\u0000-\u001f\u007f]/g, '').trim()).slice(0, 18).join('') || 'Pilot';
      let room = rooms.get(slot.key);
      if (room && workshop) return json(res, 409, { error: 'Kod jest zajęty. Wpisz inny lub wyczyść pole, by wylosować kod.' });
      const host = named && !room;
      if (!room) {
        if (rooms.size >= MAX_ROOMS) return json(res, 503, { error: 'Serwer ma już maksymalną liczbę pokoi.' });
        room = makeRoom(slot, named, queue);
      }
      const canEdit = host;
      if (room.members.size >= MAX_PLAYERS) return json(res, 409, { error: 'Ten pokój jest pełny (12 graczy).' });
      const id = crypto.randomUUID();
      const token = crypto.randomBytes(24).toString('hex');
      Engine.join(room.world, { id, name });
      rooms.set(slot.key, room);
      const session = {
        id, token, room, canEdit, stream: null, deadline: performance.now() + RECONNECT_MS,
        lastInput: now, inputIdle: false, sandboxBaseline: null, editorOpen: workshop,
        limits: { input: { time: now, available: 120 }, action: { time: now, available: 16 } },
      };
      room.members.add(id);
      sessions.set(token, session);
      sessionsById.set(id, session);
      if (workshop) focusWorkshop(session);
      return json(res, 200, { id, token, version: RELEASE, room: room.name, named, host, canEdit,
        gameMode: room.world.gameMode, rotating: room.rotating, editorOpen: session.editorOpen });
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
      const world = session.room.world;
      const roundAtStart = world.round?.number, revisionAtStart = world.mapRevision;
      const data = await readJSON(req);
      if (sessions.get(session.token) !== session) return json(res, 401, { error: 'Sesja wygasła.' });
      if (kind === 'action' && data.type === 'leave') {
        // Leaving always works, including right after a burst of stat purchases.
        endSession(session);
        return json(res, 200, { ok: true });
      }
      if (!allowSession(session, kind, performance.now())) return json(res, 429, { error: 'Za dużo wiadomości. Zwolnij.' });
      if (roundAtStart !== world.round?.number ||
          (data.roundNumber != null && data.roundNumber !== world.round?.number) ||
          (world.round && world.round.status !== 'playing')) {
        return json(res, 200, { ok: false, roundNumber: world.round?.number });
      }
      if (kind === 'action' && typeof data.type === 'string' && data.type.startsWith('sandbox')) {
        if (!session.canEdit) {
          return json(res, 403, { ok: false, error: 'Tylko gospodarz może edytować pokój z kodem.' });
        }
        if (data.type === 'sandboxUnlock') {
          if (data.password !== WORKSHOP_PASSWORD) return json(res, 200, { ok: false });
          session.editorOpen = true;
          return json(res, 200, { ok: focusWorkshop(session) });
        }
        if (!session.editorOpen) return json(res, 403, { ok: false, error: 'Wpisz hasło do warsztatu.' });
        if (data.type === 'sandboxFocus') return json(res, 200, { ok: focusWorkshop(session) });
        if (data.type === 'sandboxSpectator' && data.enabled === false) {
          session.room.editor = null;
          stopInput(session);
          return json(res, 200, { ok: true });
        }
        if (session.room.editor?.id !== session.id) return json(res, 409, { ok: false, error: 'Otwórz warsztat.' });
        if (revisionAtStart !== world.mapRevision || (data.mapRevision != null && data.mapRevision !== world.mapRevision)) {
          return json(res, 409, { ok: false, error: 'Mapa uległa zmianie. Spróbuj ponownie.' });
        }
      }
      if (kind === 'input') {
        const input = validateInput(data);
        if (!input) return json(res, 400, { error: 'Nieprawidłowe sterowanie.' });
        // A slower, older input request must not overwrite more recent controls.
        if (now < session.lastInput) return json(res, 200, { ok: false });
        Engine.input(world, session.id, input);
        session.lastInput = performance.now();
        session.inputIdle = false;
      } else if (data.type === 'distribute') {
        return json(res, 200, { ok: Engine.distribute(world, session.id, data.classId) });
      } else if (data.type === 'fastLevel') {
        return json(res, 200, { ok: Engine.fastLevel(world, session.id) });
      } else if (data.type === 'upgrade' && typeof data.stat === 'string' && data.stat.length < 40) {
        const pilot = world.players.find(p => p.id === session.id);
        const cap = pilot && Engine.statCap(pilot, data.stat);
        if (!cap || data.target !== undefined && (!Number.isInteger(data.target) || data.target < 1 || data.target > cap)) return json(res, 400, { error: 'Nieprawidłowy poziom ulepszenia.' });
        const upgraded = Engine.upgrade(session.room.world, session.id, data.stat, data.target);
        return json(res, 200, { ok: upgraded });
      } else if (data.type === 'class' && typeof data.classId === 'string' && data.classId.length < 40) {
        return json(res, 200, { ok: Engine.chooseClass(session.room.world, session.id, data.classId) });
      } else if (data.type === 'module' && typeof data.id === 'string' && data.id.length < 40) {
        return json(res, 200, { ok: Engine.chooseModule(world, session.id, data.id) });
      } else if (data.type === 'respawn') {
        return json(res, 200, { ok: Engine.respawn(session.room.world, session.id) });
      } else if (data.type === 'sandboxSpectator' && typeof data.enabled === 'boolean') {
        const player = world.players.find(item => item.id === session.id);
        if (!player) return json(res, 404, { error: 'Nie znaleziono czołgu.' });
        session.room.editor.camera = { x: player.x, y: player.y };
        stopInput(session);
        return json(res, 200, { ok: true });
      } else if (data.type === 'sandboxMove') {
        const camera = session.room.editor.camera;
        const ok = !!camera && Number.isFinite(data.x) && Number.isFinite(data.y);
        if (ok) panWorkshop(camera, data.x, data.y, 240);
        return json(res, ok ? 200 : 409, { ok });
      } else if (data.type === 'sandboxStats') {
        const valid = data.reset === true || (data.values && typeof data.values === 'object');
        const ok = valid && Engine.sandboxStats(world, session.id, data.reset === true ? null : data.values, true);
        return json(res, 200, { ok });
      } else if (data.type === 'sandboxWalls') {
        if (!session.room.editor.camera) {
          return json(res, 409, { ok: false, error: 'Włącz edytor mapy.' });
        }
        if (!Array.isArray(data.walls) || data.walls.length > 250 ||
            data.walls.some(b => !b || !['x','y','w','h'].every(k => Number.isFinite(b[k])))) {
          return json(res, 400, { error: 'Podaj do 250 ścian z prawidłowymi współrzędnymi.' });
        }
        const original = session.sandboxBaseline || world.walls.map(w => ({ ...w }));
        const ok = Engine.sandboxWalls(world, data.walls, true);
        if (ok) {
          session.sandboxBaseline = original;
          session.sandboxRound = world.round?.number;
        }
        return json(res, 200, { ok, mapRevision: world.mapRevision, walls: ok ? world.walls : undefined });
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
  const stream = { res, output, patch, mapRevision: null, roundNumber: null, blockedAt: null };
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
    session.lastInput = performance.now();
    stopInput(session);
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
  if (room.editor) common.workshop = room.editor;
  const changes = shapeChanges(room, shapes);
  let full, legacy, compact;
  for (const stream of targets) {
    let frame;
    if (stream.mapRevision !== common.mapRevision || stream.roundNumber !== common.round?.number) {
      frame = full ??= eventFrame({ ...common, walls, shapes });
      stream.mapRevision = common.mapRevision;
      stream.roundNumber = common.round?.number;
    } else if (stream.patch) {
      frame = compact ??= eventFrame({ ...common, ...changes });
    } else {
      frame = legacy ??= eventFrame({ ...common, shapes });
    }
    stream.output.write(frame);
  }
}

function updateRotation(room, rotation) {
  if (!room.rotating) return;
  if (rotation.index !== room.rotationIndex) {
    Engine.setGameMode(room.world, rotation.mode);
    room.rotationIndex = rotation.index;
    room.previousShapes = null;
    for (const id of room.members) {
      const session = sessionsById.get(id);
      session.sandboxBaseline = null;
      stopInput(session);
    }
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
      stopInput(session);
    }
  }
  const rotation = rotationAt();
  for (const room of rooms.values()) {
    if (room.editor) {
      const { id, camera } = room.editor;
      const input = room.world.players.find(p => p.id === id)?._input;
      if (camera && input) panWorkshop(camera, input.x, input.y, steps * 950 / 60);
    } else {
      updateRotation(room, rotation);
      const round = room.world.round?.number;
      for (let i = 0; i < steps; i++) Engine.step(room.world, STEP_MS / 1000);
      if (round !== room.world.round?.number) {
        for (const id of room.members) sessionsById.get(id).sandboxBaseline = null;
      }
    }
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
  const input = validateInput({ x: 1, y: 0, angle: .4, aimDistance: 830, repel: true, fire: true });
  assert.equal(input.aimDistance, 830);
  assert.equal(input.repel, true);
  const loadout = Engine.createWorld({ seed: 33, bots: 0 });
  const pilot = Engine.join(loadout, { id: 'pilot' });
  assert.equal(Engine.chooseModule(loadout, pilot.id, 'hull'), false);
  pilot.level = 60;
  for (const id of ['hull', 'dash', 'pierce', 'phase']) assert.equal(Engine.chooseModule(loadout, pilot.id, id), true);
  assert.equal(Engine.chooseModule(loadout, pilot.id, 'loader'), false);
  Engine.input(loadout, pilot.id, { x: 1, dash: true });
  Engine.step(loadout, 1 / 60);
  const upgraded = Engine.snapshot(loadout).players[0];
  assert.equal(upgraded.modules.length, 4);
  assert.equal(upgraded.dashCooldown, 3.5);
  assert.ok(upgraded.phaseTime > 0);
  const trial = Engine.createWorld({ seed: 84, bots: 0, gameMode: 'siege' });
  const a = Engine.join(trial, { id: 'saw' });
  const b = Engine.join(trial, { id: 'ally' });
  assert.equal(a.team, b.team);
  assert.equal(a.points, 42);
  assert.ok(Engine.upgrade(trial, a.id, 'reload', 9));
  assert.ok(Engine.chooseClass(trial, a.id, 'smasher'));
  assert.ok(Engine.chooseClass(trial, a.id, 'spike'));
  assert.equal(a.points, 42);
  assert.equal(Engine.upgrade(trial, a.id, 'reload'), false);
  assert.equal(Engine.chooseModule(trial, a.id, 'loader'), false);
  assert.ok(Engine.distribute(trial, a.id, a.classId));
  assert.equal(a.stats.health, 12);
  assert.equal(a.stats.body, 12);
  assert.equal(a.points, 0);
  assert.equal(trial.round.waves, 10);
  // Test cross-branch evolutions, gate scoring and a dash without neutral collisions.
  {
    const E = Engine;
    const all=new Set(E.classes.map(c=>c.id));
    assert.equal(all.size,260);
    assert.equal(E.modules.length,24);
    assert.equal(E.bosses.length,12);
    for(const c of E.classes){
      for(const path of [c.parent,...(c.alternates||[])].filter(Boolean)){
        assert(all.has(path),c.id+' has an unknown parent');
        assert(E.eligibleClass({classId:path,level:E.classLevel(c,'assault')},c,'assault'));
        if(c.armsOnly)assert(!E.eligibleClass({classId:path,level:99},c,'ffa'));
      }
      if(c.level===60){
        const ends=E.classes.filter(t=>E.eligibleClass({classId:c.id,level:50},t,'winter'));
        assert(ends.length>=2&&ends.every(t=>t.level===50));
        assert(!ends.some(t=>E.eligibleClass({classId:c.id,level:49},t,'winter')));
      }
    }
    const testMap=E.createWorld({gameMode:'ffa',bots:0});
    const trial=E.join(testMap,{id:'tester'});
    trial.level=60;
    assert(!E.chooseClass(testMap,trial.id,'tesla'));
    assert(!E.chooseModule(testMap,trial.id,'hardcase'));
    for(const def of E.bosses){
      assert(E.selectBoss(testMap,def.id));
      const s=testMap.shapes.find(q=>q.type==='guardian');
      const attacks=[1,2].map(phase=>E.bossPattern({...s,phase,spokes:phase===1?10:14}));
      assert(attacks[0].length&&attacks[1].length>=attacks[0].length);
      assert.notDeepEqual(attacks[0],attacks[1]);
      for(const a of attacks.flat())assert([a.x,a.y,a.angle,a.speed,a.radius,a.wait,a.len,a.damage].every(Number.isFinite));
    }
    for (const mode of ['mother','assault','hunt','winter','maze2']){
     const w=E.createWorld({gameMode:mode,bots:0}),p=E.join(w,{id:'tester'});
     for(const tank of ['twin','tripleShot','penta'])assert(E.chooseClass(w,p.id,tank));
     assert.equal(p.level,45);
     assert(E.chooseClass(w,p.id,'etude'));
     assert(!E.chooseClass(w,p.id,'fugue'));
     assert(E.chooseModule(w,p.id,'pulseCell'));
     assert(!E.chooseModule(w,p.id,'hardcase'));
     assert(!E.chooseModule(w,p.id,'ramPlate'));
     p.level=50;
     assert(E.chooseClass(w,p.id,'fugue'));
     assert(E.chooseModule(w,p.id,'ramPlate'));
     assert.equal(E.snapshot(w).players.find(q=>q.id===p.id).classId,'fugue');
     assert.equal(E.statBudget(55,mode),mode==='maze2'?42:52);
     for(const c of E.classes.filter(c=>c.level===45)){
        const next=E.classes.filter(t=>E.eligibleClass({classId:c.id,level:45},t,mode));
        assert(next.length>=2&&next.every(c=>c.level===60));
     }
    }
    const room=E.createWorld({gameMode:'nexus',bots:0}),pilot=E.join(room,{id:'hero'}),r=room.round;
    const start=pilot.radius;
    for(let i=1;i<=8;i++){
     const gate=r.portals[r.gate];Object.assign(pilot,{x:gate.x,y:gate.y});
     E.step(room,1/60);
     assert.equal(pilot.roundScore,i);
     if(i===4)assert(pilot.radius>start&&pilot.level>=60);
    }
    assert.equal(r.winnerId,pilot.id);
    const d=E.createWorld({gameMode:'dread',bots:0}),a=E.join(d,{id:'one'}),b=E.join(d,{id:'two'}),c=E.join(d,{id:'three'});
    for(const [i,p] of [a,b,c].entries())Object.assign(p,{x:3000+i*100,y:2200,shield:0,shieldHp:0});
    d.shapes=[];E.input(d,a.id,{y:1,dash:true,angle:0});E.step(d,1/60);assert.ok(b.hp<b.maxHp);assert.equal(c.hp,c.maxHp);
  }
  const rotating = { world: Engine.createWorld({ seed: 705, bots: 2 }), members: new Set(), rotationIndex: 0, rotating: true };
  for (let i = 0; i <= CLASSICS.length; ++i) {
    updateRotation(rotating, rotationAt(rotationEpoch + i * ROTATION_MS));
    assert.equal(rotating.world.gameMode, CLASSICS[i % CLASSICS.length]);
    assert.equal(rotating.world.rotationRemaining, ROTATION_MS / 1000);
  }
  for (const gameMode of Engine.gameModes) {
    const world = Engine.createWorld({ seed: 701, bots: 4, gameMode });
    const room = { world, members: new Set(), rotating: false };
    Engine.join(world, { id: 'one', name: 'Test' });
    Engine.join(world, { id: 'two', name: 'Test 2' });
    Engine.input(world, 'one', input);
    updateRotation(room, rotationAt(rotationEpoch + ROTATION_MS));
    assert.equal(world.gameMode, gameMode);
    let snapshot = Engine.snapshot(world);
    if (!CLASSICS.includes(gameMode)) {
      assert.equal(snapshot.round?.status, 'playing');
      assert.ok(Number.isFinite(snapshot.round.remaining));
    }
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
      if (snapshot.round?.core) assert.ok(snapshot.round.core.hp > 0);
    else if (gameMode === 'ball') assert.ok(snapshot.round.ball.radius > 0);
    else assert.ok(snapshot.shapes.length);
      if (world.round) {
        const editor = Engine.createWorld({ gameMode, seed: 8, bots: 0 });
        const me = Engine.join(editor, {id:'host'});
        assert.ok(!Engine.sandboxStats(editor, me.id, {hp:1234}));
        assert.ok(Engine.sandboxStats(editor, me.id, {hp:1234}, true));
        assert.equal(me.maxHp, 1234);
        assert.ok(Engine.sandboxWalls(editor, editor.walls, true), gameMode + ' workshop');
        if (editor.round.core || editor.round.pitch) assert.ok(!Engine.sandboxWalls(editor, [], true));
      }
    assert.ok(eventFrame(snapshot).startsWith('event: state\n'));
    if (world.round) {
      // Check the actual per-client packet sequence across a round boundary.
      // The first state of the next round has to contain the entire new map.
      let packet;
      const output = { write: frame => { packet = JSON.parse(frame.slice('event: state\ndata: '.length)); } };
      sessionsById.set('one', { stream: { output, res: {}, patch: true } });
      room.members.add('one');
      publish(room, 0);
      assert.ok(packet.shapes && packet.walls);
      const n = packet.round.number;
      world.round.remaining = 0.001;
      Engine.step(world, 1 / 60);
      publish(room, 1);
      assert.equal(packet.round.status, 'ended');
      assert.ok(packet.round.restartIn > 0 && packet.shapePatch);
      world.round.restartIn = 0.001;
      Engine.step(world, 1 / 60);
      publish(room, 2);
      assert.ok(packet.shapes && packet.walls);
      assert.equal(packet.round.number, n + 1);
      assert.equal(packet.round.status, 'playing');
      assert.ok(packet.players.some(p => p.id === 'one' && !p.dead));
      sessionsById.delete('one');
    }
  }
  console.log('RDZEŃ — zaliczono testy trybów (' + Engine.gameModes.length + '), drzewka, Arms Race, bossów, statystyk Piły, modułów, rotacji i synchronizacji.');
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
  console.log('\nRDZEŃ ' + RELEASE + ' — serwer gry działa.');
  console.log(`Na tym komputerze: http://localhost:${PORT}`);
  let localInterfaces = {};
  try { localInterfaces = os.networkInterfaces(); } catch { /* Some hosts do not expose LAN addresses. */ }
  for (const interfaces of Object.values(localInterfaces)) {
    for (const network of interfaces || []) {
      if (network.family === 'IPv4' && !network.internal) console.log(`W tej samej sieci: http://${network.address}:${PORT}`);
    }
  }
  console.log('Wybierzcie Online. Ten sam kod łączy graczy na arenie wybranej przez twórcę pokoju.');
  console.log('Bez kodu traficie na publiczną arenę wybranego trybu.');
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
