# Notes

## What I built

**aux**, a shared party queue. Whoever creates a party is its **host** and gets a share link (`/p/CODE`, plus a QR code). Guests open the link, type a name, and add songs. Architecture and the write-safety design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

Must-haves:

1. **Join from a phone, no accounts.** Open the share link, type a name. The server issues a random token per party kept in `localStorage`, so a refresh keeps your identity and your songs.
2. **Same now-playing and up-next for everyone, live.** One server-side source of truth (the player is a server timer), pushed over Server-Sent Events. Phones get the full snapshot on every change and draw the progress bar locally from `elapsed + serverNow`, so nothing polls.
3. **Fair.** Fairness is by **airtime**, not by turns: each guest's waiting songs are ordered by how many seconds of their music will have played when that song starts. Lowest goes first.
   - A newcomer's first song goes ahead of someone's 3rd.
   - A 7-minute song costs more turn than a 2-minute one, so you can't game turns with long tracks.
   - The song playing now already counts against its owner.
   - Skipped songs still cost what played (min 60s), so getting skipped isn't free.
   - Max **3 songs waiting** per person, and a **4s cooldown** between adds.
   - New songs are *inserted* at their fair spot in an explicit up-next list (not appended), so the list people see is the order that plays.
4. **Host can skip and remove**, plus pause/resume, "play next", and drag any song anywhere. The host is whoever created the party; their token is the only one with the host role.

**Reordering, Spotify-style.** Drag the ⠿ handle (pointer events, so it works with touch). The host can move anything anywhere; it gets a "host pick" tag and new requests don't jump ahead of host picks at the top. A guest can drag **their own** songs, but only among the spots their songs already hold, so reordering never lets someone jump the line. The move shows instantly and the server's next snapshot confirms it.

**End party.** The host's End party button (with a confirm) stops the music, clears the queue and makes the party read-only: every phone flips to a wrap-up (songs played, minutes of music, people, top DJs, last songs), later adds and joins get a clear "the host ended this party", and the share link says it's over. The data is kept, not deleted.

**People panel** for everyone: who's in the party, who's here right now, the host, whose song is playing, how many songs each person has waiting and how much airtime they've had. The host also gets block/unblock there.

**Concurrent writes (QueueService).** Every change goes through one service per party that runs each command start to finish with nothing interleaved (validate → mutate → version++ → persist → publish). Writes carry an `opId` so retries are idempotent, moves are "X after Y" rather than by index, state is persisted (op log + atomic snapshot) before the reply, and every snapshot is versioned so phones never step back to older state. Unit test: 30 simultaneous adds, each retried once → exactly 30 songs, 30 versions.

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
- **The laptop restarts** → each party is saved to `data/parties/CODE.json` (with an op log beside it) before any write is acknowledged, and reloaded on start; the current song resumes where the clock says it is.
- **30 phones hammering it** → updates are coalesced to at most ~5 pushes/sec per phone. `npm run simulate` runs 30 guests with live connections and a flooder against the real server:

  ```
  Flooder: 1/10 instant adds accepted; refusal: "Easy there, try again in 4s."
  Flooder refused: "You have 3 songs waiting. Add more once one plays."
  Others: 25/29 accepted; refused: 4 × "Someone already queued that song (or another version of it)."
  Queue length 28; Flooder's songs sit at positions 26, 27, 28
  ```

- **Getting people in** → Share opens a QR code and copy/share-sheet link with the laptop's LAN address (even when the host opened it on localhost).
- Each guest sees **when their song plays** ("in 4:12"), and their own songs are highlighted.

## How I tested it

- `npm test`: 9 unit tests on fairness, reordering permissions, stale moves, caps/dupes, clean mode, skip votes, and the service (30 simultaneous adds each retried → exactly 30 songs, 30 versions).
- `npm run e2e` (`LOOPS=n` to repeat): 44 checks per loop against the running server with every guest holding a live SSE stream, covering each requirement end to end: create/share/join, everyone on the same version and same up-next, fairness, cap, cooldown, dupes, permissions, guest and host reorder, host remove/skip, stale move refused, idempotent retry, 30 people adding at once, skip votes, tokens not crossing parties.
- `npm run simulate`: 30 guests + a flooder, watchable in the browser.
- Dogfooding as host and guests in separate browsers, including over the LAN address. Bugs that found:
  - **Joining over plain http failed** (`crypto.randomUUID is not a function`): phones open the party over `http://192.168.x.x`, which isn't a secure context. Fixed with a `getRandomValues` fallback; Copy link got a non-https fallback too.
  - Phones stopped updating after a server restart (EventSource gives up on a 502): own reconnect + watchdog.
  - A lone guest could never vote-skip (threshold was 2 with 1 person there): now capped at the number of people present.
  - Adding a song bounced you to Up next, which is annoying when adding several: you now stay on Add.
  - Fairness ignored the song currently playing, letting its owner's next song cut ahead.

## What I cut and why

- **Real accounts / anti-sybil.** Someone can clear storage and rejoin under a new name to get a fresh turn. For a house party, the host seeing the guest list and blocking someone is enough; device fingerprinting isn't worth it.
- **Websockets.** Everything a phone sends is a normal POST; only the server pushes, so SSE is simpler and works through the Vite proxy.
- **A database.** One process and one JSON file is right for one party. Multiple rooms or hosting it would mean Redis/Postgres and a pub/sub.
- **Reordering by votes (upvote to move up).** It fights fairness: popular friends would always win. Likes are just for feedback.
- **Host handoff / co-hosts.** If the host's phone dies, the host token is in that browser only. Next step would be a co-host role.
- **CRDTs / multi-writer sync.** One authoritative writer per party is simpler and correct at this scale; the client is optimistic only for drags.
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
- Host it: per-party actor (Durable Object or a Redis stream consumer) behind the same QueueService contract, Postgres for history.
- Smarter skip threshold based on people active recently rather than connected.
- Playwright tests for the phone flow, plus the existing unit tests and simulation in CI.

## Running it

```
npm install
npm run dev                 # open http://localhost:5173 and start a party
SPEED=20 npm run dev        # songs play 20x faster for a demo
npm test                    # fairness / limits unit tests
npm run simulate            # 30 simulated guests against a running server
```
