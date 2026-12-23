// Public event page: everyone sees the same state; the person on the clock can claim a gift.

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const displayMode = params.has('display'); // big-screen view: ?display=1
if (displayMode) document.body.classList.add('display-mode');

const store = {
  get() { try { return JSON.parse(localStorage.getItem('giftDrawMe') || 'null'); } catch { return null; } },
  set(v) { try { localStorage.setItem('giftDrawMe', JSON.stringify(v)); } catch { /* private mode */ } },
  clear() { try { localStorage.removeItem('giftDrawMe'); } catch { /* ignore */ } },
};

let state = null;
let me = displayMode ? null : store.get();
let pendingGiftId = null;
let claiming = false;

const socket = io({ transports: ['websocket', 'polling'] });

socket.on('connect', () => {
  $('conn').classList.add('on');
  Clock.sync(socket);
});
socket.on('disconnect', () => $('conn').classList.remove('on'));
setInterval(() => socket.connected && Clock.sync(socket, 3), 30000);

socket.on('state', (s) => {
  state = s;
  // Forget a saved identity that no longer exists (for example after the organizer re-imported the list).
  if (me && !s.participants.some((p) => p.id === me.participantId)) { me = null; store.clear(); }
  render();
});

// ---------- Identify ----------

$('identifyForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const serial = $('serialInput').value.trim();
  if (!serial) return;
  socket.timeout(8000).emit('identify', { serial }, (err, res) => {
    if (err) return toast('No response from the server. Try again.', 'error');
    if (!res.ok) return toast(res.error, 'error');
    me = { participantId: res.participantId, name: res.name, serial };
    store.set(me);
    $('serialInput').value = '';
    toast(`Welcome, ${res.name}!`, 'ok');
    render();
  });
});

$('forgetMe').addEventListener('click', () => { me = null; store.clear(); render(); });

// ---------- Claiming ----------

function openModal(giftId) {
  const g = state.gifts.find((x) => x.id === giftId);
  if (!g) return;
  pendingGiftId = giftId;
  $('modalTitle').textContent = g.name;
  $('modalDesc').textContent = g.description || '';
  $('modalImg').src = g.photo || '';
  $('modalImg').classList.toggle('hidden', !g.photo);
  $('modal').classList.remove('hidden');
  $('modalConfirm').focus();
}

function closeModal() {
  pendingGiftId = null;
  $('modal').classList.add('hidden');
}

$('modalCancel').addEventListener('click', closeModal);
$('modal').addEventListener('click', (e) => { if (e.target === $('modal')) closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

$('modalConfirm').addEventListener('click', () => {
  if (!pendingGiftId || claiming || !state.current) return;
  claiming = true;
  $('modalConfirm').disabled = true;
  const payload = { giftId: pendingGiftId, turnId: state.current.turnId, serial: me && me.serial, participantId: me && me.participantId };
  socket.timeout(8000).emit('claim', payload, (err, res) => {
    claiming = false;
    $('modalConfirm').disabled = false;
    closeModal();
    if (err) return toast('No response from the server. Check the gift list before trying again.', 'error');
    if (!res.ok) return toast(res.error, 'error');
    toast(`You claimed "${res.giftName}"!`, 'ok');
  });
});

function isMyTurn() {
  return !!(state && me && state.status === 'running' && state.current && state.current.participantId === me.participantId);
}

// ---------- Rendering ----------

function render() {
  if (!state) return;
  const s = state;
  const byId = Object.fromEntries(s.participants.map((p) => [p.id, p]));
  const giftsById = Object.fromEntries(s.gifts.map((g) => [g.id, g]));

  document.title = s.settings.title;
  $('title').textContent = s.settings.title;

  const pill = $('statusPill');
  pill.className = `pill pill-${s.status}`;
  pill.textContent = { idle: 'Not started', running: 'Live', paused: 'Paused', finished: 'Finished' }[s.status];

  $('prestart').classList.toggle('hidden', s.status !== 'idle');
  $('onclock').classList.toggle('hidden', !(s.status === 'running' || s.status === 'paused') || !s.current);
  $('finished').classList.toggle('hidden', s.status !== 'finished');

  if (s.settings.startAt) {
    $('startAtText').textContent = 'Scheduled for ' + new Date(s.settings.startAt).toLocaleString([], { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  } else {
    $('startAtText').textContent = 'Waiting for the organizer to start.';
  }

  if (s.current) {
    const p = byId[s.current.participantId];
    $('onclockName').textContent = p ? p.name : '—';
    $('onclockLabel').textContent = s.status === 'paused' ? 'Paused. On the clock' : `On the clock · Pick #${p ? p.position : ''}`;
  }
  const next = s.upNext.filter((id) => !s.current || id !== s.current.participantId).map((id) => byId[id] && byId[id].name).filter(Boolean);
  $('upNext').textContent = next.length ? `Up next: ${next.join(', ')}` : '';

  // Who am I
  $('whoami').classList.toggle('hidden', displayMode);
  $('identifyForm').classList.toggle('hidden', !!me);
  $('identified').classList.toggle('hidden', !me);
  if (me) {
    const mine = byId[me.participantId];
    $('meName').textContent = mine ? mine.name : me.name;
    $('meStatus').textContent = mine ? `pick #${mine.position}. ${statusText(mine, giftsById)}.` : '';
  }
  const myTurn = isMyTurn();
  $('yourTurn').classList.toggle('hidden', !myTurn);
  document.body.classList.toggle('my-turn', myTurn);
  if (!myTurn && pendingGiftId) closeModal();

  // Gifts
  const left = s.gifts.filter((g) => !g.claimedBy).length;
  $('giftCount').textContent = `${left} of ${s.gifts.length} left`;
  $('gifts').innerHTML = s.gifts.map((g) => {
    const owner = g.claimedBy ? byId[g.claimedBy] : null;
    const pickable = myTurn && !g.claimedBy;
    return `
      <article class="gift ${g.claimedBy ? 'claimed' : ''} ${pickable ? 'pickable' : ''}" data-id="${esc(g.id)}" ${pickable ? 'tabindex="0" role="button"' : ''}>
        <div class="gift-photo">${g.photo ? `<img src="${esc(g.photo)}" alt="${esc(g.name)}" loading="lazy">` : '<div class="no-photo">🎁</div>'}
          ${owner ? `<div class="claimed-badge">Claimed by ${esc(owner.name)}</div>` : ''}
        </div>
        <div class="gift-body">
          <h3>${esc(g.name)}</h3>
          ${g.description ? `<p>${esc(g.description)}</p>` : ''}
        </div>
      </article>`;
  }).join('') || '<p class="muted">The organizer hasn\'t added gifts yet.</p>';

  // Draw order
  $('order').innerHTML = s.participants.map((p) => `
    <li class="order-item st-${p.status} ${me && me.participantId === p.id ? 'is-me' : ''}">
      <span class="pos">${p.position}</span>
      <span class="who">${esc(p.name)}${p.serial ? ` <span class="serial">${esc(p.serial)}</span>` : ''}${me && me.participantId === p.id ? ' <span class="you">you</span>' : ''}</span>
      <span class="chip chip-${p.status}">${esc(statusText(p, giftsById))}</span>
    </li>`).join('') || '<li class="muted">No participants yet.</li>';

  // Activity
  $('log').innerHTML = [...s.log].reverse().slice(0, 40).map((l) =>
    `<li class="log-${l.type}"><time>${fmtTime(l.at)}</time> ${esc(l.text)}</li>`).join('') || '<li class="muted">Nothing yet.</li>';

  tick();
}

$('gifts').addEventListener('click', (e) => {
  const card = e.target.closest('.gift.pickable');
  if (card) openModal(card.dataset.id);
});
$('gifts').addEventListener('keydown', (e) => {
  const card = e.target.closest('.gift.pickable');
  if (card && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openModal(card.dataset.id); }
});

// Clocks update several times a second from the server-synced clock.
function tick() {
  if (!state) return;
  if (state.status === 'idle') {
    const t = state.settings.startAt ? Date.parse(state.settings.startAt) - Clock.now() : null;
    $('startCountdown').textContent = t == null ? 'Soon' : t > 0 ? fmtLong(t) : 'Any moment now';
  }
  if (state.current) {
    const ms = remainingMs(state);
    const total = state.settings.turnSeconds * 1000;
    $('turnClock').textContent = fmtClock(ms);
    $('turnClock').classList.toggle('urgent', ms <= 30000 && state.status === 'running');
    $('turnBar').style.width = `${Math.min(100, (ms / total) * 100)}%`;
  }
}
setInterval(tick, 250);
