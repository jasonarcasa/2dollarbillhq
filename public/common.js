// Shared by the public page and the organizer page.

// Server clock: estimate the offset between this browser's clock and the server's
// from several round trips, keeping the sample with the shortest round trip.
const Clock = {
  offset: 0,
  bestRtt: Infinity,
  now() { return Date.now() + this.offset; },
  sync(socket, samples = 5) {
    let n = 0;
    const once = () => {
      const t0 = Date.now();
      socket.timeout(5000).emit('time', (err, serverNow) => {
        if (!err) {
          const t1 = Date.now();
          const rtt = t1 - t0;
          if (rtt <= this.bestRtt) {
            this.bestRtt = rtt;
            this.offset = serverNow - (t0 + t1) / 2;
          }
        }
        if (++n < samples) setTimeout(once, 150);
      });
    };
    this.bestRtt = Infinity;
    once();
  },
};

// Time left on the current turn, in ms, using the server's clock.
function remainingMs(state) {
  const c = state && state.current;
  if (!c) return 0;
  if (c.deadline == null) return c.remainingMs || 0;
  return Math.max(0, c.deadline - Clock.now());
}

function fmtClock(ms) {
  const total = Math.ceil(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function fmtLong(ms) {
  let s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400); s -= d * 86400;
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60); s -= m * 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (d || h) parts.push(`${h}h`);
  parts.push(`${m}m`, `${String(s).padStart(2, '0')}s`);
  return parts.join(' ');
}

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
}

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const STATUS_LABEL = {
  waiting: 'Waiting',
  on_clock: 'On the clock',
  picked: 'Picked',
  skipped: 'Skipped',
  queued: 'Turn given back',
};

const SKIP_LABEL = { timeout: 'Timed out', organizer: 'Skipped', released: 'Gift put back' };

function statusText(p, giftsById) {
  if (p.status === 'picked') return `Picked: ${giftsById[p.giftId] ? giftsById[p.giftId].name : 'a gift'}`;
  if (p.status === 'skipped') return SKIP_LABEL[p.skipReason] || 'Skipped';
  return STATUS_LABEL[p.status] || p.status;
}

function toast(msg, kind = 'info') {
  let box = document.getElementById('toasts');
  if (!box) {
    box = document.createElement('div');
    box.id = 'toasts';
    document.body.appendChild(box);
  }
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.classList.add('gone'), 3800);
  setTimeout(() => el.remove(), 4300);
}
