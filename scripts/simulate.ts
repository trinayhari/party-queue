/**
 * Simulates a party of 30 against a running server: everyone joins, opens a live
 * connection, and queues songs; one guest tries to flood the queue.
 *
 *   npm run simulate            (server must be running: npm run dev)
 */
const ROOT = process.env.API ?? 'http://localhost:4000/api';
const N = Number(process.env.GUESTS ?? 30);
// Start a fresh party (or use CODE=XXXXXX to fill one you have open in the browser).
const CODE =
  process.env.CODE ??
  ((await (await fetch(`${ROOT}/parties`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ partyName: 'Simulated party', name: 'Sim host' }) })).json()) as { code: string }).code;
const API = `${ROOT}/p/${CODE}`;
console.log(`Party ${CODE}: open http://localhost:5173/p/${CODE} to watch`);

const post = async (path: string, body: object, token = '') => {
  const r = await fetch(API + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-guest-token': token },
    body: JSON.stringify({ ...body, opId: crypto.randomUUID() }),
  });
  return { ok: r.ok, data: await r.json() };
};

type S = { id: number; filler: boolean; tooLong: boolean; explicit: boolean };
const playable: S[] = [];
// The search endpoint caps at 50; pull a wider pool by searching each genre.
for (const g of ['pop', 'rock', 'hip-hop', 'electronic', 'latin', 'indie', 'country', 'chill', 'r&b', 'throwback']) {
  const r = (await (await fetch(`${API}/songs?q=${encodeURIComponent(g)}`)).json()) as { songs: S[] };
  playable.push(...r.songs.filter((s) => !s.filler && !s.tooLong));
}
const pool = [...new Map(playable.map((s) => [s.id, s])).values()].sort(() => Math.random() - 0.5);

const guests = await Promise.all(
  Array.from({ length: N }, async (_, i) => (await post('/join', { name: i === 0 ? 'Flooder' : `Guest ${i}` })).data as { token: string; name: string }),
);

// Everyone holds a live connection, like 30 phones would.
const ctrl = new AbortController();
let pushes = 0;
for (const g of guests) {
  fetch(`${API}/events?t=${g.token}`, { signal: ctrl.signal })
    .then(async (r) => {
      const reader = r.body!.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        pushes += (new TextDecoder().decode(value).match(/event: state/g) ?? []).length;
      }
    })
    .catch(() => {});
}

// The flooder fires 10 adds at once.
const flood = await Promise.all(pool.slice(0, 10).map((s) => post('/queue', { songId: s.id }, guests[0].token)));
console.log(`Flooder: ${flood.filter((r) => r.ok).length}/10 instant adds accepted; refusal: "${flood.find((r) => !r.ok)?.data.error}"`);
// ...then keeps adding as fast as the cooldown allows, before anyone else.
for (const s of pool.slice(20, 26)) {
  await new Promise((r) => setTimeout(r, 4100));
  const r = await post('/queue', { songId: s.id }, guests[0].token);
  if (!r.ok) {
    console.log(`Flooder refused: "${r.data.error}"`);
    break;
  }
}

// Everyone else adds one song at the same moment, and some try the same song.
let k = 10;
const adds = await Promise.all(guests.slice(1).map((g, i) => post('/queue', { songId: pool[i % 7 === 0 ? 30 : 30 + ++k].id }, g.token)));
console.log(`Others: ${adds.filter((r) => r.ok).length}/${N - 1} accepted; refused: ${JSON.stringify(adds.filter((r) => !r.ok).map((r) => r.data.error))}`);

await new Promise((r) => setTimeout(r, 1000));
const state = await new Promise<{ upNext: { by: string }[] }>((resolve) => {
  fetch(`${API}/events`).then(async (r) => {
    const text = new TextDecoder().decode((await r.body!.getReader().read()).value);
    resolve(JSON.parse(text.split('data: ')[1].split('\n')[0]));
  });
});
const flooderPositions = state.upNext.map((x, i) => (x.by === 'Flooder' ? i + 1 : 0)).filter(Boolean);
console.log(`Queue length ${state.upNext.length}; Flooder's songs sit at positions ${flooderPositions.join(', ')} (added first, but everyone else's first song goes ahead of their 2nd)`);
console.log(`Live pushes received across ${N} phones in ~1s: ${pushes}`);
ctrl.abort();
process.exit(0);
