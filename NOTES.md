# Notes

## What I built

**aux**, a shared party queue. The host runs it on a laptop on the party wifi, guests scan a QR code and join with just a name.

Must-haves:

1. **Join from a phone, no accounts.** Name only. The server issues a random guest token kept in `localStorage`, so a refresh keeps your identity and your songs.
2. **Same now-playing and up-next for everyone, live.** One server-side source of truth (the player is a server timer), pushed over Server-Sent Events. Phones get the full snapshot on every change and draw the progress bar locally from `elapsed + serverNow`, so nothing polls.
3. **Fair.** Fairness is by **airtime**, not by turns: each guest's waiting songs are ordered by how many seconds of their music will have played when that song starts. Lowest goes first.
   - A newcomer's first song goes ahead of someone's 3rd.
   - A 7-minute song costs more turn than a 2-minute one, so you can't game turns with long tracks.
   - The song playing now already counts against its owner.
   - Skipped songs still cost what played (min 60s), so getting skipped isn't free.
   - Max **3 songs waiting** per person, and a **4s cooldown** between adds.
4. **Host can skip and remove** (plus pause/resume and pin a song to play next). Host access is a token printed in the server log as a link; it's stored on the host's device and stripped from the URL.

## Making it work for a real party of 30

What I think actually goes wrong at a 30-person party, and what I did about it:

- **One person hogs it** → airtime fairness, 3-waiting cap, cooldown, and the host can **block** a guest (drops their queued songs and stops new ones).
- **Bad song, host is busy** → **vote to skip**: 40% of people currently connected (min 2). Plus ♥ likes so people can show love.
- **The catalog is messy** (I looked at it first): 44 songs come in several versions (radio edit, remaster, live, single), there are ten 10 to 23-minute "extended mixes", "full album mixes" and "8 hours condensed" tracks, and 22 to 55-second skits and intros.
  - Search collapses versions into one result (showing "3 versions") and prefers the studio version.
  - **The same song can't be queued twice in any version**, and nothing replays within an hour.
  - Tracks over 8 minutes and skits/interludes can't be queued (shown greyed out with the reason, not hidden).
  - Search ignores accents and curly apostrophes, so "cancion" finds "La Última Canción" and "mamas casserole" finds "Mama’s Casserole". Multi-word search matches across title, artist, album and genre.
- **Kids or parents around** → host **clean mode**: explicit songs are dropped from the queue and can't be added.
- **Dead air** when the queue runs dry → **autopilot** picks a song close to the recent energy level and genres (never a skit, live cut, or recent repeat). Autopilot songs never jump ahead of a real request.
- **Party wifi is flaky** → phones reconnect on their own. `EventSource` gives up permanently on a non-200 (e.g. a 502 while the server restarts), and I hit exactly that in testing, so the client reconnects itself, has a 25s watchdog on top of 10s server pings, and reconnects when the phone wakes from the lock screen.
- **The laptop restarts** → party state is saved to `data/party-state.json` and reloaded; the current song resumes where the clock says it is.
- **30 phones hammering it** → updates are coalesced to at most ~5 pushes/sec per phone. `npm run simulate` runs 30 guests with live connections and a flooder against the real server:

  ```
  Flooder: 1/10 instant adds accepted; refusal: "Easy there, try again in 4s."
  Flooder refused: "You have 3 songs waiting. Add more once one plays."
  Others: 25/29 accepted; refused: 4 × "Someone already queued that song (or another version of it)."
  Queue length 28; Flooder's songs sit at positions 26, 27, 28
  ```

- **Getting people in** → the host panel shows a QR code with the laptop's LAN address (even when the host opened it on localhost) and the guest list with who's online, airtime played, and songs waiting.
- Each guest sees **when their song plays** ("in 4:12"), and their own songs are highlighted.

## What I cut and why

- **Real accounts / anti-sybil.** Someone can clear storage and rejoin under a new name to get a fresh turn. For a house party, the host seeing the guest list and blocking someone is enough; device fingerprinting isn't worth it.
- **Websockets.** Everything a phone sends is a normal POST; only the server pushes, so SSE is simpler and works through the Vite proxy.
- **A database.** One process and one JSON file is right for one party. Multiple rooms or hosting it would mean Redis/Postgres and a pub/sub.
- **Reordering by votes (upvote to move up).** It fights fairness: popular friends would always win. Likes are just for feedback.
- **Multi-room / party codes.** One server = one party.
- **Real audio.** The brief says a timer is fine.

## Assumptions I made

- The host runs the server on a laptop on the same wifi as the guests.
- "Fair" means equal share of airtime over the night, not strict round-robin.
- People at the party can be trusted not to script the API; the limits are for enthusiasm, not attackers.
- 40% of connected phones is a reasonable skip bar; with few people it's at least 2 votes.

## If I had another day

- A full-screen **TV view** (now playing + up next + QR) for a screen on the wall.
- **Vibe controls** for the host (energy curve over the night) feeding autopilot and nudging order.
- Let guests **reorder their own** waiting songs.
- Rooms with party codes, hosted, with real persistence.
- Smarter skip threshold based on people active recently rather than connected.
- Playwright tests for the phone flow, plus the existing unit tests and simulation in CI.

## Running it

```
npm install
npm run dev                 # prints the host link
SPEED=20 npm run dev        # songs play 20x faster for a demo
npm test                    # fairness / limits unit tests
npm run simulate            # 30 simulated guests against a running server
```
