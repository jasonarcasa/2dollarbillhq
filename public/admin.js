// Organizer page: setup, live controls, backup.

const $ = (id) => document.getElementById(id);
const ss = {
  get: () => { try { return sessionStorage.getItem('giftDrawPass') || ''; } catch { return ''; } },
  set: (v) => { try { sessionStorage.setItem('giftDrawPass', v); } catch { /* ignore */ } },
  clear: () => { try { sessionStorage.removeItem('giftDrawPass'); } catch { /* ignore */ } },
};

let passcode = ''; // the passcode is only sent once at sign-in; after that a cookie keeps you signed in
let socket = null;
let state = null;
let dirtyPeople = false;
let dirtyGifts = false;
let settingsDirty = false;

// ---------- Sign-in ----------

async function tryLogin(code) {
  const r = await fetch('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ passcode: code }) });
  return r.ok;
}

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = $('passcode').value;
  if (await tryLogin(code)) {
    $('passcode').value = '';
    connect();
  } else {
    toast('Wrong passcode.', 'error');
  }
});

$('signOut').addEventListener('click', async () => { ss.clear(); await fetch('/api/admin/logout', { method: 'POST' }); location.reload(); });

function connect() {
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  socket = io({ transports: ['websocket', 'polling'] });
  socket.on('connect', () => { $('conn').classList.add('on'); Clock.sync(socket); });
  socket.on('disconnect', () => $('conn').classList.remove('on'));
  socket.on('adminState', (s) => { state = s; render(); });
  setInterval(() => socket.connected && Clock.sync(socket, 3), 30000);
}

ss.clear(); // older versions kept the passcode in this tab; no longer needed
fetch('/api/admin/session').then((r) => r.json()).then((res) => { if (res.ok) connect(); }).catch(() => {});

function act(action, data = {}) {
  return new Promise((resolve) => {
    socket.timeout(10000).emit('admin', { action, data }, (err, res) => {
      if (err) { toast('No response from the server.', 'error'); return resolve(false); }
      if (!res.ok) { toast(res.error, 'error'); return resolve(false); }
      resolve(true);
    });
  });
}

// ---------- Tabs ----------

$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('[data-panel]').forEach((p) => p.classList.toggle('hidden', p.dataset.panel !== b.dataset.tab));
});

// ---------- Live controls ----------

document.querySelectorAll('[data-act]').forEach((b) => {
  b.addEventListener('click', async () => {
    if (b.dataset.confirm && !confirm(b.dataset.confirm)) return;
    const data = b.dataset.seconds ? { seconds: Number(b.dataset.seconds) } : {};
    if (await act(b.dataset.act, data)) toast('Done.', 'ok');
  });
});

$('pickForBtn').addEventListener('click', async () => {
  const giftId = $('pickForSelect').value;
  if (!giftId) return toast('Choose a gift first.', 'error');
  if (await act('pickFor', { giftId })) toast('Gift claimed.', 'ok');
});

$('copyLink').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(location.origin + '/'); toast('Link copied.', 'ok'); }
  catch { toast('Copy failed. Select the link and copy it.', 'error'); }
});

$('liveOrder').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-pid]');
  if (!b) return;
  const pid = b.dataset.pid;
  const name = state.participants.find((p) => p.id === pid)?.name;
  if (b.dataset.do === 'queue') await act('queueNext', { participantId: pid });
  if (b.dataset.do === 'dequeue') await act('dequeue', { participantId: pid });
  if (b.dataset.do === 'now' && confirm(`Hand the clock to ${name} now?`)) await act('startTurnFor', { participantId: pid });
  if (b.dataset.do === 'assign') {
    const giftId = b.parentElement.querySelector('select').value;
    if (!giftId) return toast('Choose a gift first.', 'error');
    await act('assignGift', { giftId, participantId: pid });
  }
});

$('liveGifts').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-release]');
  if (!b) return;
  if (confirm('Put this gift back in the pool? Its owner will be marked as skipped (you can give them their turn back).')) {
    await act('releaseGift', { giftId: b.dataset.release });
  }
});

// ---------- Participants ----------

async function importList(mode) {
  const text = $('importText').value;
  if (mode === 'replace' && state.participants.length && !confirm('Replace the whole participant list?')) return;
  if (await act('importParticipants', { text, mode })) { $('importText').value = ''; toast('Imported.', 'ok'); }
}
$('importReplace').addEventListener('click', () => importList('replace'));
$('importAppend').addEventListener('click', () => importList('append'));

$('addPerson').addEventListener('click', async () => {
  const ok = await act('upsertParticipant', { position: Number($('newPos').value), serial: $('newSerial').value, name: $('newName').value });
  if (ok) { $('newSerial').value = ''; $('newName').value = ''; $('newPos').value = ''; }
});

$('peopleRows').addEventListener('change', async (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (!tr) return;
  const q = (k) => tr.querySelector(`[data-k="${k}"]`).value;
  await act('upsertParticipant', { id: tr.dataset.id, position: Number(q('position')), serial: q('serial'), name: q('name') });
});

$('peopleRows').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-del]');
  if (b && confirm('Remove this participant?')) await act('deleteParticipant', { id: b.dataset.del });
});

$('peopleRows').addEventListener('focusout', () => setTimeout(() => { if (dirtyPeople && !$('peopleRows').contains(document.activeElement)) render(); }, 0));

// ---------- Gifts ----------

// Shrink photos in the browser before upload: max 1200 px on the long side, JPEG.
function resizeImage(file, max = 1200) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * scale);
      c.height = Math.round(img.naturalHeight * scale);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read that image.')); };
    img.src = url;
  });
}

async function uploadPhoto(giftId, file) {
  try {
    const dataUrl = await resizeImage(file);
    const r = await fetch(`/api/admin/gifts/${encodeURIComponent(giftId)}/photo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dataUrl }),
    });
    const res = await r.json();
    if (!res.ok) throw new Error(res.error);
    toast('Photo saved.', 'ok');
  } catch (e) {
    toast(e.message || 'Upload failed.', 'error');
  }
}

$('giftForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('giftName').value;
  const file = $('giftPhoto').files[0];
  const before = new Set(state.gifts.map((g) => g.id));
  if (!(await act('upsertGift', { name, description: $('giftDesc').value }))) return;
  $('giftForm').reset();
  if (file) {
    // The new gift arrives in the next state update; find it and attach the photo.
    const wait = (n) => {
      const g = state.gifts.find((x) => !before.has(x.id));
      if (g) return uploadPhoto(g.id, file);
      if (n > 0) setTimeout(() => wait(n - 1), 100);
    };
    wait(30);
  }
  toast('Gift added.', 'ok');
});

$('giftEditors').addEventListener('click', async (e) => {
  const card = e.target.closest('[data-gid]');
  if (!card) return;
  const id = card.dataset.gid;
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.do === 'save') {
    const ok = await act('upsertGift', { id, name: card.querySelector('[data-k=name]').value, description: card.querySelector('[data-k=desc]').value });
    if (ok) { toast('Saved.', 'ok'); dirtyGifts = true; render(); }
  }
  if (b.dataset.do === 'delete' && confirm('Delete this gift?')) await act('deleteGift', { id });
  if (b.dataset.do === 'up') await act('moveGift', { id, dir: -1 });
  if (b.dataset.do === 'down') await act('moveGift', { id, dir: 1 });
});

$('giftEditors').addEventListener('change', (e) => {
  if (e.target.matches('input[type=file]')) {
    const id = e.target.closest('[data-gid]').dataset.gid;
    if (e.target.files[0]) uploadPhoto(id, e.target.files[0]);
  }
});

$('giftEditors').addEventListener('focusout', () => setTimeout(() => { if (dirtyGifts && !$('giftEditors').contains(document.activeElement)) render(); }, 0));

// ---------- Settings & backup ----------

function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

['input', 'change'].forEach((ev) => $('settingsForm').addEventListener(ev, () => { settingsDirty = true; }));

$('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const start = $('setStart').value;
  const ok = await act('saveSettings', {
    title: $('setTitle').value,
    startAt: start ? new Date(start).toISOString() : null,
    autoStart: $('setAuto').checked,
    turnSeconds: Number($('setTurn').value),
    lateClaims: $('setLate').checked,
    showNames: $('setShow').checked,
  });
  if (ok) { settingsDirty = false; toast('Settings saved.', 'ok'); render(); }
});

async function download(path, fallbackName) {
  const r = await fetch(path);
  if (!r.ok) return toast('Download failed.', 'error');
  const blob = await r.blob();
  const cd = r.headers.get('Content-Disposition') || '';
  const name = (/filename="([^"]+)"/.exec(cd) || [])[1] || fallbackName;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
$('dlBackup').addEventListener('click', () => download('/api/admin/backup', 'gift-draw-backup.json'));
$('dlResults').addEventListener('click', () => download('/api/admin/results.csv', 'gift-draw-results.csv'));

$('restoreFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file || !confirm('Restore this backup? It replaces everything currently on the server.')) return;
  try {
    const body = await file.text();
    JSON.parse(body);
    const r = await fetch('/api/admin/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    const res = await r.json();
    if (!res.ok) throw new Error(res.error);
    toast('Backup restored.', 'ok');
  } catch (err) {
    toast(err.message || 'Restore failed.', 'error');
  }
});

// ---------- Rendering ----------

function render() {
  if (!state) return;
  const s = state;
  const byId = Object.fromEntries(s.participants.map((p) => [p.id, p]));
  const giftsById = Object.fromEntries(s.gifts.map((g) => [g.id, g]));
  const unclaimed = s.gifts.filter((g) => !g.claimedBy);
  const giftOptions = '<option value="">Choose a gift…</option>' + unclaimed.map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('');

  $('adminTitle').textContent = '· ' + s.settings.title;
  const pill = $('statusPill');
  pill.className = `pill pill-${s.status}`;
  pill.textContent = { idle: 'Not started', running: 'Live', paused: 'Paused', finished: 'Finished' }[s.status];

  // Header card
  $('publicUrl').textContent = location.origin + '/';
  $('openDisplay').href = '/?display=1';
  if (s.current) {
    const p = byId[s.current.participantId];
    $('liveLabel').textContent = s.status === 'paused' ? 'Paused. On the clock' : 'On the clock';
    $('liveName').textContent = `${p.name} (#${p.position})`;
  } else {
    $('liveLabel').textContent = 'Status';
    $('liveName').textContent = { idle: 'Not started', finished: 'Draw complete', running: '—', paused: 'Paused' }[s.status];
    $('liveClock').textContent = '–';
  }
  const next = s.upNext.filter((id) => !s.current || id !== s.current.participantId).map((id) => byId[id]?.name).filter(Boolean);
  $('liveNext').textContent = next.length ? `Up next: ${next.join(', ')}` : '';

  const show = (act, on) => document.querySelector(`[data-act="${act}"]`).classList.toggle('hidden', !on);
  show('start', s.status === 'idle');
  show('pause', s.status === 'running');
  show('resume', s.status === 'paused');
  ['skip', 'addTime', 'restartTimer'].forEach((a) => show(a, !!s.current));
  $('pickForSelect').innerHTML = giftOptions;
  $('pickForSelect').disabled = !s.current;
  $('pickForBtn').disabled = !s.current;

  // Live order table
  const drawOn = s.status !== 'idle';
  $('liveOrder').innerHTML = s.participants.map((p) => {
    const canPick = drawOn && p.status !== 'picked' && p.status !== 'on_clock' && unclaimed.length;
    const actions = [];
    if (canPick && p.status !== 'queued') actions.push(`<button class="btn btn-sm" data-do="queue" data-pid="${p.id}">${p.status === 'skipped' ? 'Give turn back' : 'Move to next'}</button>`);
    if (p.status === 'queued') actions.push(`<button class="btn btn-sm" data-do="dequeue" data-pid="${p.id}">Cancel turn back</button>`);
    if (canPick) actions.push(`<button class="btn btn-sm" data-do="now" data-pid="${p.id}">Start turn now</button>`);
    if (drawOn && p.status !== 'picked' && unclaimed.length) actions.push(`<span class="assign"><select class="sel-sm">${giftOptions}</select><button class="btn btn-sm" data-do="assign" data-pid="${p.id}">Assign</button></span>`);
    return `<tr class="st-${p.status}">
      <td>${p.position}</td><td>${esc(p.name)}</td><td class="mono">${esc(p.serial)}</td>
      <td><span class="chip chip-${p.status}">${esc(statusText(p, giftsById))}</span></td>
      <td class="actions">${actions.join(' ')}</td></tr>`;
  }).join('') || '<tr><td colspan="5" class="muted">Add participants on the Participants tab.</td></tr>';

  $('liveGifts').innerHTML = s.gifts.map((g) => `<tr>
      <td>${esc(g.name)}</td>
      <td>${g.claimedBy ? esc(byId[g.claimedBy]?.name) : '<span class="muted">Unclaimed</span>'}</td>
      <td class="actions">${g.claimedBy ? `<button class="btn btn-sm" data-release="${g.id}">Put back</button>` : ''}</td></tr>`).join('') ||
    '<tr><td colspan="3" class="muted">Add gifts on the Gifts tab.</td></tr>';

  $('liveLog').innerHTML = [...s.log].reverse().slice(0, 60).map((l) => `<li class="log-${l.type}"><time>${fmtTime(l.at)}</time> ${esc(l.text)}</li>`).join('') || '<li class="muted">Nothing yet.</li>';

  // Participants editor (skip while the organizer is typing in it)
  $('peopleCount').textContent = `(${s.participants.length})`;
  if ($('peopleRows').contains(document.activeElement)) {
    dirtyPeople = true;
  } else {
    dirtyPeople = false;
    const locked = s.status !== 'idle';
    $('peopleRows').innerHTML = s.participants.map((p) => `<tr data-id="${p.id}">
        <td><input data-k="position" type="number" min="1" value="${p.position}" ${locked ? 'disabled' : ''}></td>
        <td><input data-k="serial" value="${esc(p.serial)}" ${locked ? 'disabled' : ''}></td>
        <td><input data-k="name" value="${esc(p.name)}"></td>
        <td>${locked ? '' : `<button class="btn btn-sm btn-danger" data-del="${p.id}">Remove</button>`}</td></tr>`).join('');
    const maxPos = s.participants.reduce((m, p) => Math.max(m, p.position), 0);
    if (!$('newPos').value) $('newPos').value = maxPos + 1;
  }

  // Gift editors
  if ($('giftEditors').contains(document.activeElement)) {
    dirtyGifts = true;
  } else {
    dirtyGifts = false;
    const locked = s.status !== 'idle';
    $('giftEditors').innerHTML = s.gifts.map((g, i) => `
      <article class="gift admin-gift" data-gid="${g.id}">
        <div class="gift-photo">${g.photo ? `<img src="${esc(g.photo)}" alt="">` : '<div class="no-photo">No photo</div>'}</div>
        <div class="gift-body stack">
          <input data-k="name" value="${esc(g.name)}" maxlength="100">
          <textarea data-k="desc" rows="2" maxlength="600">${esc(g.description)}</textarea>
          <label class="small">Replace photo <input type="file" accept="image/*"></label>
          <div class="row wrap-row">
            <button class="btn btn-sm btn-primary" data-do="save">Save</button>
            <button class="btn btn-sm" data-do="up" ${i === 0 ? 'disabled' : ''}>↑</button>
            <button class="btn btn-sm" data-do="down" ${i === s.gifts.length - 1 ? 'disabled' : ''}>↓</button>
            ${locked ? '' : '<button class="btn btn-sm btn-danger" data-do="delete">Delete</button>'}
          </div>
          ${g.claimedBy ? `<p class="small muted">Claimed by ${esc(byId[g.claimedBy]?.name)}</p>` : ''}
        </div>
      </article>`).join('') || '<p class="muted">No gifts yet.</p>';
  }

  // Settings form: fill only when not being edited
  if (!settingsDirty && !$('settingsForm').contains(document.activeElement)) {
    $('setTitle').value = s.settings.title;
    $('setStart').value = toLocalInput(s.settings.startAt);
    $('setAuto').checked = s.settings.autoStart;
    $('setTurn').value = s.settings.turnSeconds;
    $('setLate').checked = s.settings.lateClaims;
    $('setShow').checked = s.settings.showNames;
  }

  tick();
}

function tick() {
  if (!state || !state.current) return;
  const ms = remainingMs(state);
  $('liveClock').textContent = fmtClock(ms);
  $('liveClock').classList.toggle('urgent', ms <= 30000 && state.status === 'running');
}
setInterval(tick, 250);
