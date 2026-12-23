# Gift Draw

A real-time, turn-based gift draw. Participants open one link, see the draw order and every gift with its photo, and take turns picking while a 5-minute clock (kept by the server) counts down for everyone. The organizer runs everything from a passcode-protected page.

## Stack

- **Node.js + Express** serves the pages, gift photos and a few organizer routes.
- **Socket.IO** pushes every change to every open browser at once, usually in well under a second.
- **A JSON file on disk** (`state.json`, plus a `photos/` folder) holds all data. With about 20 people and 20 gifts there is no need for a separate database, and keeping all state in one process is what makes claims atomic.
- **Plain HTML, CSS and JavaScript** on the front end, with no build step.

Dependencies: `express` and `socket.io`. Requires Node 18 or newer.

### Why this design meets the constraints

- **Atomic claims.** Node runs one event at a time. A claim is checked and applied in a single synchronous step: the draw must be running, the claim must name the current turn's ID, the deadline must not have passed, the serial must match the person on the clock, and the gift must be unclaimed. Only after all of that does it record the claim, advance the turn and save. A second claim for the same gift or the same turn arrives after the first has finished and is rejected. In testing, 8 simultaneous claims produced exactly 1 success.
- **Server clock.** The server stores each turn's deadline in its own clock and checks it every 200 ms. Timeouts happen on the server even if nobody has the page open. Browsers estimate how far their clock is from the server's (from several round trips, re-checked every 30 seconds) and only use that to *display* the countdown. A browser with a wrong clock still shows the right time.
- **No participant login.** Each person types their name (a first name is enough when it's unique) and the page remembers them on that phone. Names stay on the organizer page: the public page shows people by their bill's serial number, and the draw order appears only once the draw goes live.
- **Missed turns.** Someone whose turn timed out can pick from the remaining gifts as soon as they arrive, without interrupting whoever is on the clock. The organizer can switch this off in Settings.
- **Organizer passcode.** It's set as an environment variable on the server and checked on every organizer action.

## Files

```
server.js            server: state, rules, timer, Socket.IO, REST routes
package.json
public/index.html    event page for everyone (add ?display=1 for a big screen)
public/app.js
public/admin.html    organizer page (/admin)
public/admin.js
public/common.js     clock sync and shared helpers
public/style.css
```

## Data schema (`DATA_DIR/state.json`)

```jsonc
{
  "version": 1,
  "settings": {
    "title": "Arcasa Christmas Gift Draw",
    "startAt": "2026-12-23T23:00:00.000Z",  // scheduled start (UTC), or null
    "autoStart": false,                     // start automatically at startAt
    "turnSeconds": 300,
    "showNames": false,                     // false: the public page shows serials instead of names
    "lateClaims": true                      // a skipped person can pick any time afterwards
  },
  "participants": [ { "id": "p_…", "serial": "F25296744A", "name": "Jordan Lee", "position": 1 } ],
  "gifts":        [ { "id": "g_…", "name": "Coffee sampler", "description": "…", "photo": "/photos/g_…-1766….jpg", "order": 1 } ],
  "draw": {
    "status": "idle | running | paused | finished",
    "current": { "participantId": "p_…", "turnId": "…", "startedAt": 0, "deadline": 0, "remainingMs": null },
    "queue":   ["p_…"],                                   // turns given back; they go before the normal order
    "claims":  { "g_…": { "participantId": "p_…", "at": 0, "by": "self | organizer" } },
    "skipped": { "p_…": { "at": 0, "reason": "timeout | organizer | released" } },
    "log":     [ { "at": 0, "type": "turn | claim | skip | system", "text": "…" } ],
    "startedAt": 0, "finishedAt": 0
  },
  "savedAt": 0
}
```

Times are milliseconds since 1970 (server clock). Each person's status is worked out from these fields instead of being stored: **picked** if they own a claim, **on the clock** if they're `current`, **turn given back** if they're in `queue`, **skipped** if they're in `skipped`, and **waiting** otherwise. The next turn goes to the first person in `queue`, then to the lowest draw position still waiting.

The file is written atomically (to a temporary file, then renamed) after every change. If the server restarts during a turn, the draw comes back **paused** with that turn's remaining time, and the organizer clicks Resume.

## Run it on your computer

```bash
npm install
ADMIN_PASSCODE=pick-a-passcode npm start
# Windows PowerShell:  $env:ADMIN_PASSCODE="pick-a-passcode"; npm start
```

Open http://localhost:3000 for the event page and http://localhost:3000/admin for the organizer page.

Environment variables:

| Variable | Purpose | Default |
|---|---|---|
| `ADMIN_PASSCODE` | Organizer passcode (required) | none: organizer login is refused |
| `DATA_DIR` | Where `state.json` and `photos/` are kept | `./data` |
| `PORT` | Port to listen on | `3000` (hosts set this for you) |

## Deploy

The server must keep running for the whole event, and its data folder must survive restarts. Pick a host that gives you both.

### Recommended: Railway (about $5 for the month)

1. Put this folder in a GitHub repository. Add a `.gitignore` containing `node_modules` and `data`.
2. In Railway, choose **New Project → Deploy from GitHub repo** and pick the repository. Railway detects Node and runs `npm start`.
3. Open the service's **Variables** and add `ADMIN_PASSCODE` (your passcode) and `DATA_DIR` = `/data`.
4. Add a **Volume** to the service (right-click the service on the canvas, or use the command palette) with mount path `/data`.
5. Under **Settings → Networking**, click **Generate Domain**. That address is your event link, and `/admin` on it is the organizer page.

Railway's Hobby plan is $5 a month and includes a volume. Cancel it after the event if you don't need it again. Railway's Free plan puts idle services to sleep, so don't rely on it for the live event.

### Alternative: Render

1. Push to GitHub, then in Render choose **New → Web Service** and pick the repository.
2. Build command: `npm install`. Start command: `npm start`. Instance type: **Starter** (paid; this plan doesn't sleep).
3. Add environment variables `ADMIN_PASSCODE` and `DATA_DIR` = `/data`.
4. Under **Disks**, add a disk mounted at `/data` (1 GB is plenty).

**Render's Free plan:** the app works on it, but free services sleep after 15 minutes without traffic, take about a minute to wake, and lose every file (your setup and photos) whenever they sleep or restart. If you use it anyway, finish setup on the day, keep the organizer page open from setup through the end of the draw, and download a backup after setup so you can restore it if needed.

### Any other host

Any host that runs a long-lived Node process with WebSockets and a persistent folder will work: a small VPS, Fly.io with a volume, and so on. Run `npm install` and `npm start` there, and set the three environment variables.

## Organizer guide

### The day before

1. Open `https://your-app/admin` and sign in with your passcode.
2. **Settings & backup:** set the event title and the scheduled start time. The turn length defaults to 300 seconds (5 minutes). Leave "must enter their bill's serial to pick" on. Turn on "start automatically" only if you won't be there to click Start.
3. **Participants:** paste the draw order, one person per line, and click **Replace list**. Use `position, serial, name`, or `serial, name` in drawn order. You can paste straight from Google Sheets or Excel. Check the table afterwards and fix any name by editing it in place.
4. **Gifts:** add each gift with a name, a short description and a photo. Photos are shrunk in your browser before upload, so phone photos are fine. Use the arrows to set the display order.
5. Open the event link on your phone and type your name to check that it recognizes you. Then tap **Not you?** to clear it.
6. **Settings & backup → Download backup.** Keep the file.

### Before the start

- Share the event link (**Live control → Copy link**). Ask everyone to open it and enter the serial number from their $2 bill. Until the draw starts, the page counts down to the scheduled start.
- For a TV or projector, open **Big-screen view** (the event link with `?display=1`). It hides the serial-entry box and makes the clock larger.

### Running the draw

- Click **Start draw**. Pick #1 goes on the clock with a 5-minute countdown that everyone sees.
- The person on the clock sees "It's your turn!", taps a gift and confirms. The gift greys out with "Claimed by …" on every screen, and the next person goes on the clock.
- If the clock runs out, that person is skipped and the next person goes on the clock. When the skipped person shows up, they type their name and can pick right away from whatever is left.
- The draw ends when every gift is claimed or everyone has had a turn.

### Organizer controls (Live control tab)

| Control | What it does |
|---|---|
| Start draw / Pause / Resume | Pausing freezes the clock for everyone. Resume continues from the same second. |
| Skip turn | Skips the person on the clock now. |
| +1 min / Restart clock | Adds a minute, or resets the clock to the full turn length, for the person on the clock. |
| Claim for them | Picks a gift for the person on the clock, for example someone without a phone who tells you their choice. |
| Give turn back | Overrides a timeout. The skipped person picks right after the current turn. ("Move to next" does the same for someone still waiting.) |
| Start turn now | Hands the clock to that person immediately. Whoever was on the clock keeps their turn and goes next. |
| Assign | Gives a specific unclaimed gift to a specific person, for corrections. |
| Put back | Returns a claimed gift to the pool. Its former owner is marked skipped, so use "Give turn back" if they should pick again. |
| Reset draw | Clears every pick and skip. Participants and gifts stay. |

### Afterwards

- Everyone's page shows the final results: each gift with its owner.
- **Settings & backup → Download results (CSV)** gives you a spreadsheet of who got what, and **Download backup** keeps a full copy.

### If something goes wrong

- **Someone picked the wrong name or changed phones:** they tap **Not you?** and type their name again.
- **Someone can't get on the page:** use **Claim for them** while they're on the clock.
- **The server restarted:** the draw comes back paused with the same person on the clock and their remaining time. Click Resume.
- **You moved to a new server:** use **Restore from backup** on the new server's organizer page.
