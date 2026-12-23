// Gift Draw server: Express (static files + a few REST routes) and Socket.IO (real-time state).
// All draw state lives in this one process and is saved to DATA_DIR/state.json after every change.
// Node runs one event handler at a time, so each claim is checked and applied in a single
// synchronous step: two people can never claim the same gift or the same turn.

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const PHOTO_DIR = path.join(DATA_DIR, 'photos');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || '';

if (!ADMIN_PASSCODE) {
  console.warn('WARNING: ADMIN_PASSCODE is not set. The organizer page will refuse every login until you set it.');
}
fs.mkdirSync(PHOTO_DIR, { recursive: true });

// ---------- State ----------

function newId(prefix) {
  return prefix + '_' + crypto.randomBytes(6).toString('hex');
}

function emptyDraw() {
  return {
    status: 'idle',        // idle | running | paused | finished
    current: null,         // { participantId, turnId, startedAt, deadline, remainingMs }
    queue: [],             // participant ids given their turn back; they go before the normal order
    claims: {},            // giftId -> { participantId, at, by: 'self' | 'organizer' }
    skipped: {},           // participantId -> { at, reason }
    log: [],               // { at, type, text }
    startedAt: null,
    finishedAt: null,
  };
}

function defaultState() {
  return {
    version: 1,
    settings: {
      title: 'Arcasa Christmas Gift Draw',
      startAt: null,         // ISO string
      autoStart: false,
      turnSeconds: 300,
      showNames: false,      // false: the public page shows serial numbers instead of names
      lateClaims: true,      // someone who missed their turn can pick any time afterwards
    },
    participants: [],        // { id, serial, name, position }
    gifts: [],               // { id, name, description, photo, order }
    draw: emptyDraw(),
    savedAt: null,
  };
}

let state = loadState();

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    const s = Object.assign(defaultState(), raw);
    s.settings = Object.assign(defaultState().settings, raw.settings || {});
    s.draw = Object.assign(emptyDraw(), raw.draw || {});
    // A restart in the middle of a turn: pause, keeping the time that was left when we last saved.
    if (s.draw.status === 'running' && s.draw.current) {
      const left = Math.max(0, s.draw.current.deadline - (s.savedAt || Date.now()));
      s.draw.status = 'paused';
      s.draw.current.remainingMs = Math.min(left, s.settings.turnSeconds * 1000);
      s.draw.current.deadline = null;
      s.draw.log.push({ at: Date.now(), type: 'system', text: 'Server restarted. The draw is paused; the organizer can resume it.' });
    }
    console.log(`Loaded state from ${STATE_FILE}`);
    return s;
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('Could not read state file, starting fresh:', e.message);
    return defaultState();
  }
}

function saveState() {
  state.savedAt = Date.now();
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, STATE_FILE);
}

// ---------- Helpers ----------

const normSerial = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9*★]/g, '');
const byPosition = (a, b) => a.position - b.position;
const participant = (id) => state.participants.find((p) => p.id === id);
const gift = (id) => state.gifts.find((g) => g.id === id);
const giftOf = (pid) => Object.keys(state.draw.claims).find((gid) => state.draw.claims[gid].participantId === pid) || null;
const unclaimedGifts = () => state.gifts.filter((g) => !state.draw.claims[g.id]);
// What the public sees for a person: their serial, or their name if names are switched on.
const label = (p) => (p ? (state.settings.showNames ? p.name : p.serial) : '?');
const normName = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');
const firstWord = (v) => normName(v).split(' ')[0];
// People say who they are by typing their name: their full name, or just their first name
// when no one else shares it. Returns { p } or { error }.
function findByName(input) {
  const typed = normName(input);
  if (!typed) return { error: 'Type your name.' };
  const exact = state.participants.filter((x) => normName(x.name) === typed);
  if (exact.length === 1) return { p: exact[0] };
  const byFirst = state.participants.filter((x) => firstWord(x.name) === firstWord(typed));
  if (byFirst.length === 1 && !typed.includes(' ')) return { p: byFirst[0] };
  if (byFirst.length > 1) return { error: 'More than one person has that first name. Type your full name.' };
  return { error: "That name isn't on the list. Check the spelling or ask the organizer." };
}
const turnMs = () => Math.max(10, Number(state.settings.turnSeconds) || 300) * 1000;

function log(type, text) {
  state.draw.log.push({ at: Date.now(), type, text });
  if (state.draw.log.length > 500) state.draw.log.splice(0, state.draw.log.length - 500);
}

function participantStatus(p) {
  const d = state.draw;
  if (giftOf(p.id)) return 'picked';
  if (d.current && d.current.participantId === p.id) return 'on_clock';
  if (d.queue.includes(p.id)) return 'queued';
  if (d.skipped[p.id]) return 'skipped';
  return 'waiting';
}

// The next person: anyone given their turn back first, then the lowest draw position still waiting.
function nextParticipantId() {
  const d = state.draw;
  while (d.queue.length) {
    const pid = d.queue.shift();
    if (participant(pid) && !giftOf(pid)) return pid;
  }
  const next = [...state.participants].sort(byPosition).find((p) => participantStatus(p) === 'waiting');
  return next ? next.id : null;
}

function upcoming(n) {
  const d = state.draw;
  const ids = d.queue.filter((pid) => participant(pid) && !giftOf(pid));
  for (const p of [...state.participants].sort(byPosition)) {
    if (ids.length >= n) break;
    if (participantStatus(p) === 'waiting') ids.push(p.id);
  }
  return ids.slice(0, n);
}

function beginTurn(pid, { paused = false } = {}) {
  const d = state.draw;
  const now = Date.now();
  d.queue = d.queue.filter((id) => id !== pid);
  delete d.skipped[pid];
  d.current = {
    participantId: pid,
    turnId: crypto.randomBytes(8).toString('hex'),
    startedAt: now,
    deadline: paused ? null : now + turnMs(),
    remainingMs: paused ? turnMs() : null,
  };
  log('turn', `${label(participant(pid))} is on the clock.`);
}

function finishDraw(reason) {
  const d = state.draw;
  d.current = null;
  d.status = 'finished';
  d.finishedAt = Date.now();
  log('system', reason);
}

// Move to the next turn. Keeps the draw paused if it was paused.
function advance() {
  const d = state.draw;
  const wasPaused = d.status === 'paused';
  d.current = null;
  if (unclaimedGifts().length === 0) return finishDraw('All gifts have been claimed. The draw is complete.');
  const pid = nextParticipantId();
  if (!pid) return finishDraw('Everyone has had their turn. The draw is complete.');
  beginTurn(pid, { paused: wasPaused });
}

function claimGift(giftId, pid, by) {
  state.draw.claims[giftId] = { participantId: pid, at: Date.now(), by };
  const who = label(participant(pid));
  const what = gift(giftId).name;
  const text = { organizer: `${who} was given "${what}" by the organizer.`, late: `${who} missed their turn earlier and picked "${what}".` }[by] || `${who} picked "${what}".`;
  log('claim', text);
}

// ---------- Views sent to clients ----------

function participantsView(forAdmin) {
  const d = state.draw;
  return [...state.participants].sort(byPosition).map((p) => ({
    id: p.id,
    name: forAdmin ? p.name : label(p),
    position: p.position,
    serial: forAdmin ? p.serial : null,
    status: participantStatus(p),
    giftId: giftOf(p.id),
    skipReason: d.skipped[p.id] ? d.skipped[p.id].reason : null,
  }));
}

function publicView() {
  const d = state.draw;
  const s = state.settings;
  const hideOrder = d.status === 'idle'; // the draw order is revealed when the draw goes live
  return {
    serverNow: Date.now(),
    settings: { title: s.title, startAt: s.startAt, turnSeconds: s.turnSeconds, showNames: s.showNames, lateClaims: s.lateClaims },
    participantCount: state.participants.length,
    status: d.status,
    current: d.current && {
      participantId: d.current.participantId,
      turnId: d.current.turnId,
      startedAt: d.current.startedAt,
      deadline: d.current.deadline,
      remainingMs: d.current.remainingMs,
    },
    upNext: hideOrder ? [] : upcoming(3),
    participants: hideOrder ? [] : participantsView(false),
    gifts: [...state.gifts].sort((a, b) => a.order - b.order).map((g) => ({
      id: g.id,
      name: g.name,
      description: g.description,
      photo: g.photo,
      claimedBy: d.claims[g.id] ? d.claims[g.id].participantId : null,
      claimedAt: d.claims[g.id] ? d.claims[g.id].at : null,
    })),
    log: d.log.slice(-60),
  };
}

function adminView() {
  const v = publicView();
  v.settings = { ...state.settings };
  v.participants = participantsView(true);
  v.upNext = upcoming(3);
  v.queue = [...state.draw.queue];
  return v;
}

// ---------- HTTP ----------

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '25mb' }));
app.use('/photos', express.static(PHOTO_DIR, { maxAge: '1h' }));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/healthz', (req, res) => res.json({ ok: true, now: Date.now() }));

function passcodeOk(given) {
  if (!ADMIN_PASSCODE || typeof given !== 'string') return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PASSCODE).digest();
  return crypto.timingSafeEqual(a, b);
}

// Organizer sign-in sessions: after the passcode is accepted, the browser gets an HttpOnly cookie
// so the organizer stays signed in across tabs without the page keeping the passcode.
const SESSION_COOKIE = 'gd_admin';
const SESSION_MS = 24 * 60 * 60 * 1000;
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
function cookieToken(cookieHeader) {
  const m = new RegExp('(?:^|;\\s*)' + SESSION_COOKIE + '=([a-f0-9]{64})').exec(cookieHeader || '');
  return m ? m[1] : null;
}
function sessionOk(cookieHeader) {
  const t = cookieToken(cookieHeader);
  if (!t) return false;
  const sessions = state.adminSessions || {};
  const exp = sessions[hashToken(t)];
  return !!exp && exp > Date.now();
}
const isAdminRequest = (req) => passcodeOk(req.get('x-admin-passcode')) || sessionOk(req.get('cookie'));

function requireAdmin(req, res, next) {
  if (isAdminRequest(req)) return next();
  res.status(401).json({ ok: false, error: 'Not signed in as organizer.' });
}

app.post('/api/admin/login', (req, res) => {
  if (!passcodeOk(req.body && req.body.passcode)) return res.status(401).json({ ok: false, error: 'Wrong organizer passcode.' });
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  state.adminSessions = Object.fromEntries(Object.entries(state.adminSessions || {}).filter(([, exp]) => exp > now));
  state.adminSessions[hashToken(token)] = now + SESSION_MS;
  saveState();
  const secure = req.secure || req.get('x-forwarded-proto') === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`);
  res.json({ ok: true });
});

app.get('/api/admin/session', (req, res) => res.json({ ok: sessionOk(req.get('cookie')) }));

app.post('/api/admin/logout', (req, res) => {
  const t = cookieToken(req.get('cookie'));
  if (t && state.adminSessions) { delete state.adminSessions[hashToken(t)]; saveState(); }
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  res.json({ ok: true });
});

const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

function writePhoto(giftId, dataUrl) {
  const m = /^data:(image\/[a-z]+);base64,(.+)$/.exec(dataUrl || '');
  if (!m || !IMAGE_TYPES[m[1]]) throw new Error('Unsupported image. Use JPEG, PNG, WebP or GIF.');
  const name = `${giftId}-${Date.now()}.${IMAGE_TYPES[m[1]]}`;
  fs.writeFileSync(path.join(PHOTO_DIR, name), Buffer.from(m[2], 'base64'));
  return '/photos/' + name;
}

function removePhoto(url) {
  if (!url || !url.startsWith('/photos/')) return;
  const file = path.join(PHOTO_DIR, path.basename(url));
  fs.rm(file, { force: true }, () => {});
}

app.post('/api/admin/gifts/:id/photo', requireAdmin, (req, res) => {
  const g = gift(req.params.id);
  if (!g) return res.status(404).json({ ok: false, error: 'Gift not found.' });
  try {
    const url = writePhoto(g.id, req.body && req.body.dataUrl);
    removePhoto(g.photo);
    g.photo = url;
    commit();
    res.json({ ok: true, photo: url });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Full backup, photos included, so a restore on a fresh server brings everything back.
app.get('/api/admin/backup', requireAdmin, (req, res) => {
  const backup = JSON.parse(JSON.stringify(state));
  delete backup.adminSessions;
  backup.photoData = {};
  for (const g of backup.gifts) {
    if (!g.photo) continue;
    try {
      const file = path.join(PHOTO_DIR, path.basename(g.photo));
      const ext = path.extname(file).slice(1);
      const mime = Object.keys(IMAGE_TYPES).find((k) => IMAGE_TYPES[k] === ext) || 'image/jpeg';
      backup.photoData[g.id] = `data:${mime};base64,` + fs.readFileSync(file).toString('base64');
    } catch { /* photo missing on disk: skip */ }
  }
  res.setHeader('Content-Disposition', `attachment; filename="gift-draw-backup-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json"`);
  res.json(backup);
});

app.post('/api/admin/restore', requireAdmin, (req, res) => {
  const b = req.body;
  if (!b || !Array.isArray(b.participants) || !Array.isArray(b.gifts) || !b.draw) {
    return res.status(400).json({ ok: false, error: 'That file is not a gift-draw backup.' });
  }
  const photoData = b.photoData || {};
  delete b.photoData;
  const restored = Object.assign(defaultState(), b);
  restored.settings = Object.assign(defaultState().settings, b.settings || {});
  restored.draw = Object.assign(emptyDraw(), b.draw);
  for (const g of restored.gifts) {
    if (photoData[g.id]) {
      try { g.photo = writePhoto(g.id, photoData[g.id]); } catch { g.photo = null; }
    }
  }
  if (restored.draw.status === 'running' && restored.draw.current) {
    restored.draw.status = 'paused';
    restored.draw.current.remainingMs = turnMs();
    restored.draw.current.deadline = null;
  }
  restored.adminSessions = state.adminSessions;
  state = restored;
  log('system', 'Restored from a backup. The draw is paused if it was running.');
  commit();
  res.json({ ok: true });
});

app.get('/api/admin/results.csv', requireAdmin, (req, res) => {
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['Draw position', 'Name', 'Serial', 'Gift', 'Claimed at', 'How', 'Status'].map(q).join(',')];
  for (const p of [...state.participants].sort(byPosition)) {
    const gid = giftOf(p.id);
    const c = gid ? state.draw.claims[gid] : null;
    rows.push([p.position, p.name, p.serial, gid ? gift(gid).name : '', c ? new Date(c.at).toISOString() : '',
      c ? c.by : '', participantStatus(p)].map(q).join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="gift-draw-results.csv"');
  res.send(rows.join('\n'));
});

// ---------- Socket.IO ----------

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e6 });

function broadcast() {
  io.to('public').emit('state', publicView());
  io.to('admin').emit('adminState', adminView());
}

function commit() {
  saveState();
  broadcast();
}

// Admin actions. Each returns nothing on success or throws an Error with a message for the organizer.
const adminActions = {
  saveSettings(input) {
    const s = state.settings;
    if (typeof input.title === 'string') s.title = input.title.trim().slice(0, 120) || s.title;
    if ('startAt' in input) s.startAt = input.startAt ? new Date(input.startAt).toISOString() : null;
    if ('autoStart' in input) s.autoStart = !!input.autoStart;
    if ('showNames' in input) s.showNames = !!input.showNames;
    if ('lateClaims' in input) s.lateClaims = !!input.lateClaims;
    if ('turnSeconds' in input) {
      const t = Math.round(Number(input.turnSeconds));
      if (!(t >= 10 && t <= 3600)) throw new Error('Turn length must be between 10 and 3600 seconds.');
      s.turnSeconds = t;
    }
  },

  importParticipants({ text, mode }) {
    requireIdle('import participants');
    const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const rows = [];
    for (const line of lines) {
      const parts = line.split(/\t|,|;/).map((x) => x.trim()).filter((x) => x !== '');
      if (!parts.length) continue;
      if (/^(position|pos|#|serial)$/i.test(parts[0])) continue; // header row
      let position = null;
      if (/^\d+$/.test(parts[0]) && parts.length >= 2) position = Number(parts.shift());
      const serial = normSerial(parts.shift());
      const name = parts.join(', ').trim();
      if (!serial) throw new Error(`No serial number on this line: "${line}"`);
      rows.push({ position, serial, name });
    }
    if (!rows.length) throw new Error('Nothing to import.');
    const base = mode === 'append' ? [...state.participants] : [];
    let nextPos = base.reduce((m, p) => Math.max(m, p.position), 0) + 1;
    for (const r of rows) {
      base.push({ id: newId('p'), serial: r.serial, name: r.name || r.serial, position: r.position ?? nextPos });
      nextPos = Math.max(nextPos, (r.position ?? nextPos)) + 1;
    }
    validateParticipants(base);
    if (mode !== 'append') state.draw = emptyDraw();
    state.participants = base;
  },

  upsertParticipant(input) {
    const serial = normSerial(input.serial);
    const name = String(input.name || '').trim().slice(0, 80);
    const position = Number(input.position);
    if (!serial) throw new Error('Serial number is required.');
    const list = state.participants.map((p) => ({ ...p }));
    let p = input.id ? list.find((x) => x.id === input.id) : null;
    if (input.id && !p) throw new Error('Participant not found.');
    if (!p) {
      requireIdle('add participants');
      p = { id: newId('p') };
      list.push(p);
    } else if (state.draw.status !== 'idle' && (p.serial !== serial || p.position !== position)) {
      throw new Error('During the draw you can only change names. Reset the draw to change serials or positions.');
    }
    Object.assign(p, { serial, name: name || serial, position });
    validateParticipants(list);
    state.participants = list;
  },

  deleteParticipant({ id }) {
    requireIdle('remove participants');
    state.participants = state.participants.filter((p) => p.id !== id);
  },

  upsertGift(input) {
    const name = String(input.name || '').trim().slice(0, 100);
    const description = String(input.description || '').trim().slice(0, 600);
    if (!name) throw new Error('Gift name is required.');
    if (input.id) {
      const g = gift(input.id);
      if (!g) throw new Error('Gift not found.');
      Object.assign(g, { name, description });
    } else {
      requireIdle('add gifts');
      const order = state.gifts.reduce((m, g) => Math.max(m, g.order), 0) + 1;
      state.gifts.push({ id: newId('g'), name, description, photo: null, order });
    }
  },

  deleteGift({ id }) {
    requireIdle('remove gifts');
    const g = gift(id);
    if (g) removePhoto(g.photo);
    state.gifts = state.gifts.filter((x) => x.id !== id);
  },

  moveGift({ id, dir }) {
    const list = [...state.gifts].sort((a, b) => a.order - b.order);
    const i = list.findIndex((g) => g.id === id);
    const j = i + (dir < 0 ? -1 : 1);
    if (i < 0 || j < 0 || j >= list.length) return;
    [list[i].order, list[j].order] = [list[j].order, list[i].order];
  },

  start() {
    const d = state.draw;
    if (d.status === 'paused') return adminActions.resume();
    if (d.status === 'running') throw new Error('The draw is already running.');
    if (d.status === 'finished') throw new Error('The draw is finished. Reset it to run it again.');
    if (!state.participants.length) throw new Error('Add participants first.');
    if (!state.gifts.length) throw new Error('Add gifts first.');
    state.draw = emptyDraw();
    state.draw.status = 'running';
    state.draw.startedAt = Date.now();
    log('system', 'The draw has started.');
    advance();
  },

  pause() {
    const d = state.draw;
    if (d.status !== 'running') throw new Error('The draw is not running.');
    d.status = 'paused';
    if (d.current) {
      d.current.remainingMs = Math.max(0, d.current.deadline - Date.now());
      d.current.deadline = null;
    }
    log('system', 'The organizer paused the draw.');
  },

  resume() {
    const d = state.draw;
    if (d.status !== 'paused') throw new Error('The draw is not paused.');
    d.status = 'running';
    if (d.current) {
      d.current.deadline = Date.now() + Math.max(1000, d.current.remainingMs || turnMs());
      d.current.remainingMs = null;
    } else {
      advance();
    }
    log('system', 'The draw resumed.');
  },

  reset() {
    state.draw = emptyDraw();
    log('system', 'The organizer reset the draw. All picks were cleared.');
  },

  skip() {
    const d = state.draw;
    if (!d.current) throw new Error('Nobody is on the clock.');
    const pid = d.current.participantId;
    d.skipped[pid] = { at: Date.now(), reason: 'organizer' };
    log('skip', `The organizer skipped ${label(participant(pid))}.`);
    advance();
  },

  addTime({ seconds }) {
    const d = state.draw;
    if (!d.current) throw new Error('Nobody is on the clock.');
    const ms = Math.round(Number(seconds) || 60) * 1000;
    if (d.status === 'paused') d.current.remainingMs = Math.max(1000, d.current.remainingMs + ms);
    else d.current.deadline = Math.max(Date.now() + 1000, d.current.deadline + ms);
    log('system', `The organizer ${ms >= 0 ? 'added' : 'removed'} ${Math.abs(ms / 1000)} seconds for ${label(participant(d.current.participantId))}.`);
  },

  restartTimer() {
    const d = state.draw;
    if (!d.current) throw new Error('Nobody is on the clock.');
    if (d.status === 'paused') d.current.remainingMs = turnMs();
    else d.current.deadline = Date.now() + turnMs();
    log('system', `The organizer restarted the clock for ${label(participant(d.current.participantId))}.`);
  },

  // Pick a gift for whoever is on the clock (for someone without a phone, for example).
  pickFor({ giftId }) {
    const d = state.draw;
    if (!d.current) throw new Error('Nobody is on the clock.');
    if (!gift(giftId)) throw new Error('Gift not found.');
    if (d.claims[giftId]) throw new Error('That gift is already claimed.');
    claimGift(giftId, d.current.participantId, 'organizer');
    advance();
  },

  // Give any unclaimed gift to any participant who has none (corrections).
  assignGift({ giftId, participantId }) {
    const d = state.draw;
    if (d.status === 'idle') throw new Error('Start the draw first.');
    if (!gift(giftId) || !participant(participantId)) throw new Error('Gift or participant not found.');
    if (d.claims[giftId]) throw new Error('That gift is already claimed. Release it first.');
    if (giftOf(participantId)) throw new Error('That person already has a gift. Release it first.');
    claimGift(giftId, participantId, 'organizer');
    d.queue = d.queue.filter((id) => id !== participantId);
    delete d.skipped[participantId];
    if (d.current && d.current.participantId === participantId) advance();
    else if (d.status === 'finished' && unclaimedGifts().length === 0) d.finishedAt = Date.now();
  },

  // Put a claimed gift back in the pool. Its former owner is marked as skipped
  // so they don't jump the line; give them their turn back if they should pick again.
  releaseGift({ giftId }) {
    const d = state.draw;
    const c = d.claims[giftId];
    if (!c) throw new Error('That gift is not claimed.');
    delete d.claims[giftId];
    d.skipped[c.participantId] = { at: Date.now(), reason: 'released' };
    log('system', `The organizer put "${gift(giftId).name}" back. ${label(participant(c.participantId))} can be given their turn back.`);
  },

  // Let someone pick after the current turn (a timeout override).
  queueNext({ participantId }) {
    const d = state.draw;
    const p = participant(participantId);
    if (!p) throw new Error('Participant not found.');
    if (giftOf(participantId)) throw new Error(`${p.name} already has a gift.`);
    if (d.current && d.current.participantId === participantId) throw new Error(`${p.name} is already on the clock.`);
    if (d.status === 'idle') throw new Error('Start the draw first.');
    d.queue = d.queue.filter((id) => id !== participantId);
    d.queue.push(participantId);
    log('system', `The organizer gave ${label(p)} their turn back. They pick next.`);
    if (d.status === 'finished') {
      if (unclaimedGifts().length === 0) throw new Error('There are no gifts left to pick.');
      d.status = 'running';
      d.finishedAt = null;
      advance();
    }
  },

  dequeue({ participantId }) {
    state.draw.queue = state.draw.queue.filter((id) => id !== participantId);
  },

  // Hand the clock to someone right now. The person who was on the clock keeps their turn and goes next.
  startTurnFor({ participantId }) {
    const d = state.draw;
    const p = participant(participantId);
    if (!p) throw new Error('Participant not found.');
    if (d.status === 'idle') throw new Error('Start the draw first.');
    if (giftOf(participantId)) throw new Error(`${p.name} already has a gift.`);
    if (unclaimedGifts().length === 0) throw new Error('There are no gifts left to pick.');
    if (d.current && d.current.participantId === participantId) throw new Error(`${p.name} is already on the clock.`);
    if (d.current) d.queue.unshift(d.current.participantId);
    if (d.status === 'finished') { d.status = 'running'; d.finishedAt = null; }
    log('system', `The organizer handed the turn to ${label(p)}.`);
    beginTurn(participantId, { paused: d.status === 'paused' });
  },
};

function requireIdle(what) {
  if (state.draw.status !== 'idle') throw new Error(`You can only ${what} before the draw starts. Reset the draw first.`);
}

function validateParticipants(list) {
  const serials = new Set();
  const positions = new Set();
  for (const p of list) {
    if (!Number.isInteger(p.position) || p.position < 1) throw new Error(`Draw position for ${p.name || p.serial} must be a whole number of 1 or more.`);
    if (serials.has(p.serial)) throw new Error(`Serial ${p.serial} is listed twice.`);
    if (positions.has(p.position)) throw new Error(`Draw position ${p.position} is used twice.`);
    serials.add(p.serial);
    positions.add(p.position);
  }
}

io.on('connection', (socket) => {
  const isAdmin = passcodeOk(socket.handshake.auth && socket.handshake.auth.passcode) || sessionOk(socket.handshake.headers.cookie);
  socket.join('public');
  if (isAdmin) socket.join('admin');
  socket.emit('state', publicView());
  if (isAdmin) socket.emit('adminState', adminView());

  // Clock sync: the client measures the offset between its clock and the server's.
  socket.on('time', (cb) => typeof cb === 'function' && cb(Date.now()));

  // Simple per-connection limit on serial guesses.
  const attempts = { count: 0, windowStart: Date.now() };
  function tooManyAttempts() {
    if (Date.now() - attempts.windowStart > 60_000) { attempts.count = 0; attempts.windowStart = Date.now(); }
    attempts.count += 1;
    return attempts.count > 8;
  }

  socket.on('identify', (data, cb) => {
    if (typeof cb !== 'function') return;
    if (tooManyAttempts()) return cb({ ok: false, error: 'Too many tries. Wait a minute and try again.' });
    const { p, error } = findByName(data && data.name);
    if (!p) return cb({ ok: false, error });
    attempts.count = Math.max(0, attempts.count - 1);
    cb({ ok: true, participantId: p.id, name: p.name, label: label(p) });
  });

  // The claim. Everything from the checks to the save runs synchronously, so it is atomic.
  socket.on('claim', (data, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const d = state.draw;
    const { giftId, turnId } = data || {};
    const { p, error } = findByName(data && data.name);
    if (!p) {
      if (tooManyAttempts()) return reply({ ok: false, error: 'Too many tries. Ask the organizer for help.' });
      return reply({ ok: false, error });
    }
    const g = gift(giftId);
    if (!g) return reply({ ok: false, error: 'Gift not found.' });
    if (giftOf(p.id)) return reply({ ok: false, error: 'You already have a gift.' });
    if (d.status === 'idle') return reply({ ok: false, error: "The draw hasn't started yet." });
    if (d.status === 'paused') return reply({ ok: false, error: 'The draw is paused.' });

    const onClock = d.current && d.current.participantId === p.id;
    const status = participantStatus(p);
    if (onClock) {
      if (d.status !== 'running') return reply({ ok: false, error: 'The draw is not running.' });
      if (d.current.turnId !== turnId) return reply({ ok: false, error: 'This turn has ended.' });
      if (Date.now() >= d.current.deadline) return reply({ ok: false, error: 'Time is up for this turn.' });
      if (d.claims[giftId]) return reply({ ok: false, error: 'Someone already claimed that gift.' });
      claimGift(giftId, p.id, 'self');
      advance();
    } else if (state.settings.lateClaims && (status === 'skipped' || status === 'queued')) {
      // Missed their turn earlier: they can pick now without waiting, and the current turn carries on.
      if (d.claims[giftId]) return reply({ ok: false, error: 'Someone already claimed that gift.' });
      claimGift(giftId, p.id, 'late');
      d.queue = d.queue.filter((id) => id !== p.id);
      delete d.skipped[p.id];
      if (unclaimedGifts().length === 0 && d.current) advance(); // nothing left for whoever is on the clock
    } else if (status === 'waiting') {
      return reply({ ok: false, error: `It's not your turn yet. You're pick #${p.position}.` });
    } else {
      return reply({ ok: false, error: "You can't pick right now." });
    }
    commit();
    reply({ ok: true, giftName: g.name });
  });

  // Organizer actions all go through here.
  socket.on('admin', (msg, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    if (!isAdmin) return reply({ ok: false, error: 'Not signed in as organizer.' });
    const fn = msg && adminActions[msg.action];
    if (!fn) return reply({ ok: false, error: 'Unknown action.' });
    const snapshot = JSON.stringify(state);
    try {
      fn(msg.data || {});
      commit();
      reply({ ok: true });
    } catch (e) {
      state = JSON.parse(snapshot); // roll back a half-applied action
      reply({ ok: false, error: e.message });
    }
  });
});

// ---------- Server clock: timeouts and auto-start ----------

setInterval(() => {
  const d = state.draw;
  const now = Date.now();
  if (d.status === 'running' && d.current && d.current.deadline && now >= d.current.deadline) {
    const pid = d.current.participantId;
    d.skipped[pid] = { at: now, reason: 'timeout' };
    log('skip', `${label(participant(pid))} ran out of time and was skipped.`);
    advance();
    commit();
  } else if (d.status === 'idle' && state.settings.autoStart && state.settings.startAt &&
             now >= Date.parse(state.settings.startAt) && state.participants.length && state.gifts.length) {
    try { adminActions.start(); commit(); } catch (e) { console.error('Auto-start failed:', e.message); }
  }
}, 200);

server.listen(PORT, () => {
  console.log(`Gift draw running on http://localhost:${PORT}  (organizer page: /admin, data in ${DATA_DIR})`);
});
