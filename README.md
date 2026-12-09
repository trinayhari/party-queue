# aux: a shared party queue

Guests scan a QR code, join with a name (no accounts), and add songs from `data/catalog.json`. Everyone sees the same now-playing and up-next live. The queue is fair by airtime, and the host can skip, remove, pin, pause, block, and turn on clean mode. See [NOTES.md](NOTES.md) for what I built, cut, and why.

## Run

Node 22+.

    npm install
    npm run dev               # API on :4000, web on :5173; prints the host link
    SPEED=20 npm run dev      # songs play 20x faster, for demos
    HOST_TOKEN=xyz npm run dev  # fixed host link: /?host=xyz

Open the printed **host link** on the laptop; guests scan the QR code in the host panel.

    npm test                  # fairness and limits
    npm run simulate          # 30 live guests + a flooder against the running server
    npm run typecheck

## Layout

- `server/catalog.ts`: catalog loading, accent-insensitive search, version collapsing, filler/long-track flags
- `server/party.ts`: party state, fair ordering, player timer, votes, host actions, persistence
- `server/index.ts`: Hono API and the SSE stream
- `web/src/App.tsx`: the phone UI and host panel
- `scripts/simulate.ts`: load and fairness simulation
