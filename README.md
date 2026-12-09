# aux: a shared party queue

Start a party and you're the host; share the link or QR code. Guests join with a name (no accounts) and add songs from `data/catalog.json`. Everyone sees the same now-playing, up-next and people list live. The queue is fair by airtime, reorders by drag (host: anything; guests: their own songs), and the host can skip, remove, pause, block, and turn on clean mode. See [NOTES.md](NOTES.md) for what I built, cut, and why, and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the system and the QueueService.

## Run

Node 22+.

    npm install
    npm run dev               # API on :4000, web on :5173
    SPEED=20 npm run dev      # songs play 20x faster, for demos

Open http://localhost:5173, start a party, then hit **Share** for the link and QR code.

    npm test                  # unit tests: fairness, reordering, limits, the service
    npm run e2e               # 44 end-to-end requirement checks against the running server (LOOPS=n)
    npm run simulate          # 30 live guests + a flooder in a new party
    CODE=AB12CD npm run simulate   # ...or fill the party you have open
    npm run typecheck

## Layout

- `server/catalog.ts`: catalog loading, accent-insensitive search, version collapsing, filler/long-track flags
- `server/party.ts`: one party's rules: fair insertion, moves, player timer, votes, host actions
- `server/queue-service.ts`: the single writer: serialized commands, opId idempotency, versions, persistence, fan-out
- `server/index.ts`: Hono API and the SSE stream
- `web/src/App.tsx`: the phone UI and host panel
- `scripts/simulate.ts`: load and fairness simulation
