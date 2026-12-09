/**
 * End-to-end check of every requirement against a running server (npm run dev).
 * Each guest holds a real SSE connection like a phone. Run it in a loop:
 *
 *   npm run e2e               # once
 *   LOOPS=5 npm run e2e       # five fresh parties in a row
 */
import assert from 'node:assert/strict';

const ROOT = process.env.API ?? 'http://localhost:4000/api';
const LOOPS = Number(process.env.LOOPS ?? 1);

type Snap = {
  version: number;
  host: boolean;
  nowPlaying: { id: string; song: { id: number } } | null;
  upNext: { id: string; song: { id: number; title: string }; by: string; mine: boolean }[];
  people: { name: string; role: string; online: boolean; waiting: number }[];
  me: { name: string; role: string } | null;
};

const call = async (method: string, path: string, token = '', body: object = {}) => {
  const r = await fetch(ROOT + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-guest-token': token },
    body: method === 'GET' ? undefined : JSON.stringify({ opId: crypto.randomUUID(), ...body }),
  });
  return { status: r.status, data: (await r.json().catch(() => ({}))) as any };
};

/** A phone: holds the live stream and keeps the latest snapshot. */
function phone(code: string, token: string) {
  const ctrl = new AbortController();
  const p = { state: null as Snap | null, close: () => ctrl.abort() };
  fetch(`${ROOT}/p/${code}/events?t=${token}`, { signal: ctrl.signal })
    .then(async (r) => {
      const reader = r.body!.getReader();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const msg = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = msg.split('\n').find((l) => l.startsWith('data: '));
          if (msg.includes('event: state') && data) {
            const s = JSON.parse(data.slice(6)) as Snap;
            if (!p.state || s.version >= p.state.version) p.state = s;
          }
        }
      }
    })
    .catch(() => {});
  return p;
}

const settle = () => new Promise((r) => setTimeout(r, 600));
let checks = 0;
const ok = (cond: unknown, msg: string) => {
  assert.ok(cond, msg);
  checks++;
};

async function songPool() {
  const all: any[] = [];
  for (const g of ['pop', 'rock', 'hip-hop', 'electronic', 'latin', 'indie', 'country', 'chill', 'throwback']) {
    all.push(...(await call('GET', `/p/${code0}/songs?q=${encodeURIComponent(g)}`)).data.songs);
  }
  const seen = new Set<string>();
  return all.filter((s) => !s.filler && !s.tooLong && !s.explicit && !seen.has(s.workKey) && seen.add(s.workKey));
}

let code0 = '';
for (let loop = 1; loop <= LOOPS; loop++) {
  // ---- host creates a party ----
  const created = await call('POST', '/parties', '', { partyName: `E2E ${loop}`, name: 'Hana' });
  ok(created.status === 200 && created.data.code, 'host can create a party');
  const code = (code0 = created.data.code);
  const hostToken = created.data.token;
  ok((await call('POST', `/p/${code}/host/autopilot`, hostToken, { on: false })).status === 200, 'host can turn autopilot off');
  const pool = await songPool();

  // ---- guests join through the link, no accounts ----
  ok((await call('GET', `/p/${code}`)).data.name === `E2E ${loop}`, 'share link resolves the party name');
  ok((await call('GET', `/p/ZZZZZZ`)).status === 404, 'unknown party code is a clear 404');
  ok((await call('POST', `/p/${code}/join`, '', { name: '   ' })).status === 400, 'empty name refused');
  const names = ['Ana', 'Ben', 'Cy', 'Dee'];
  const tokens: Record<string, string> = {};
  for (const n of names) tokens[n] = (await call('POST', `/p/${code}/join`, '', { name: n })).data.token;
  const phones = Object.fromEntries([['Hana', phone(code, hostToken)], ...names.map((n) => [n, phone(code, tokens[n])])]);
  await settle();
  ok(phones.Hana.state?.host === true && phones.Ana.state?.host === false, 'creator is host, guests are not');
  ok(phones.Ben.state?.people.length === 5 && phones.Ben.state.people.every((p) => p.online), 'everyone sees all 5 people online');
  ok(phones.Ben.state?.people[0].role === 'host', 'host listed first in people panel');

  // ---- adding + live, shared state ----
  let k = 0;
  const add = (n: string, idx = k++) => call('POST', `/p/${code}/queue`, n === 'Hana' ? hostToken : tokens[n], { songId: pool[idx].id });
  ok((await add('Ana')).status === 200, 'guest can add');
  await settle();
  ok(phones.Ana.state?.nowPlaying, 'first song starts playing');
  // Hold the clock so the dev server's SPEED doesn't play songs out from under the checks.
  ok((await call('POST', `/p/${code}/host/pause`, hostToken, { paused: true })).status === 200, 'host can pause');
  // Ana keeps adding (cooldown 4s)
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 4100));
    ok((await add('Ana')).status === 200, `Ana add #${i + 2}`);
  }
  await new Promise((r) => setTimeout(r, 4100));
  const capped = await add('Ana');
  ok(capped.status === 429 && /waiting/.test(capped.data.error), 'per-person cap of 3 waiting');
  const quick = await add('Ben');
  ok(quick.status === 200, 'Ben adds');
  const tooQuick = await add('Ben');
  ok(tooQuick.status === 429 && /try again/.test(tooQuick.data.error), 'cooldown between adds');
  ok((await add('Cy')).status === 200, 'Cy adds');
  await settle();
  const ana = phones.Ana.state!;
  const versions = new Set(Object.values(phones).map((p) => p.state?.version));
  ok(versions.size === 1, `all phones on the same version (${[...versions]})`);
  ok(
    Object.values(phones).every((p) => JSON.stringify(p.state!.upNext.map((x) => x.id)) === JSON.stringify(ana.upNext.map((x) => x.id))),
    'all phones see the same up-next',
  );
  const byOrder = ana.upNext.map((x) => x.by);
  ok(byOrder.indexOf('Ben') < byOrder.lastIndexOf('Ana') && byOrder.indexOf('Cy') < byOrder.lastIndexOf('Ana'), `fair: Ben and Cy go ahead of Ana's later songs (${byOrder})`);

  // ---- duplicates ----
  const dup = await call('POST', `/p/${code}/queue`, tokens.Dee, { songId: pool[1].id });
  ok(dup.status === 409, 'same song cannot be queued twice');

  // ---- permissions ----
  const benItem = ana.upNext.find((x) => x.by === 'Ben')!;
  const anaItems = ana.upNext.filter((x) => x.by === 'Ana');
  ok((await call('DELETE', `/p/${code}/queue/${benItem.id}`, tokens.Ana)).status === 403, 'guest cannot remove others’ songs');
  ok((await call('POST', `/p/${code}/host/skip`, tokens.Ana, {})).status === 403, 'guest cannot skip');
  ok((await call('POST', `/p/${code}/queue/${benItem.id}/move`, tokens.Ana, { afterId: null })).status === 403, 'guest cannot move others’ songs');

  // ---- guest reorders own songs ----
  const lastAna = anaItems[anaItems.length - 1];
  ok((await call('POST', `/p/${code}/queue/${lastAna.id}/move`, tokens.Ana, { afterId: null })).status === 200, 'guest can move own song');
  await settle();
  const after = phones.Cy.state!.upNext;
  ok(after.filter((x) => x.by === 'Ana')[0].id === lastAna.id, 'Ana’s last song is now her first');
  ok(after.map((x) => x.by).join() === ana.upNext.map((x) => x.by).join(), 'other people kept their spots');

  // ---- host reorders, removes, skips ----
  const cyItem = after.find((x) => x.by === 'Cy')!;
  ok((await call('POST', `/p/${code}/queue/${cyItem.id}/move`, hostToken, { afterId: null })).status === 200, 'host can move any song');
  await settle();
  ok(phones.Dee.state!.upNext[0].id === cyItem.id, 'host move to top seen by everyone');
  ok((await call('DELETE', `/p/${code}/queue/${benItem.id}`, hostToken)).status === 200, 'host can remove any song');
  const playing = phones.Hana.state!.nowPlaying!.id;
  ok((await call('POST', `/p/${code}/host/skip`, hostToken, {})).status === 200, 'host can skip');
  await settle();
  ok(phones.Ben.state!.nowPlaying!.id !== playing && phones.Ben.state!.nowPlaying!.id === cyItem.id, 'skip advanced to the host-moved song for everyone');
  ok(!phones.Ben.state!.upNext.some((x) => x.id === benItem.id), 'removed song gone for everyone');

  // ---- stale move is refused, not misapplied ----
  const stale = await call('POST', `/p/${code}/queue/${phones.Ana.state!.upNext[0].id}/move`, hostToken, { afterId: benItem.id });
  ok(stale.status === 409, 'move anchored on a removed song is refused');

  // ---- idempotent retry ----
  const opId = crypto.randomUUID();
  const r1 = await call('POST', `/p/${code}/queue`, tokens.Dee, { songId: pool[40].id, opId });
  const r2 = await call('POST', `/p/${code}/queue`, tokens.Dee, { songId: pool[40].id, opId });
  ok(r1.status === 200 && r2.status === 200 && r1.data.id === r2.data.id, 'retry with same opId returns the same item');
  await settle();
  ok(phones.Dee.state!.upNext.filter((x) => x.song.id === pool[40].id).length === 1, 'retry did not double-add');

  // ---- 30 people at once ----
  const crowd = await Promise.all(Array.from({ length: 30 }, (_, i) => call('POST', `/p/${code}/join`, '', { name: `P${i}` })));
  await settle();
  const before = phones.Hana.state!.version;
  const res = await Promise.all(crowd.map((c, i) => call('POST', `/p/${code}/queue`, c.data.token, { songId: pool[50 + i].id })));
  await settle();
  ok(res.every((r) => r.status === 200), `30 simultaneous adds accepted (${res.filter((r) => r.status !== 200).map((r) => r.data.error)})`);
  const q = phones.Hana.state!;
  ok(q.version === before + 30, `exactly 30 commits (${q.version - before})`);
  ok(new Set(q.upNext.map((x) => x.song.id)).size === q.upNext.length, 'no duplicate rows in the queue');
  ok(crowd.every((c) => q.upNext.some((x) => x.by === c.data.name)), 'every one of the 30 has a song in the queue');

  // ---- votes ----
  const np = phones.Ana.state!.nowPlaying!.id;
  for (const n of names) await call('POST', `/p/${code}/vote`, tokens[n], { kind: 'skip' });
  await settle();
  ok(phones.Ana.state!.nowPlaying?.id !== np, 'enough skip votes skip the song');
  ok((await call('POST', `/p/${code}/vote`, tokens.Ana, { kind: 'like' })).status === 200, 'guest can like');

  // ---- host ends the party ----
  ok((await call('POST', `/p/${code}/host/close`, tokens.Ana, {})).status === 403, 'guest cannot end the party');
  ok((await call('POST', `/p/${code}/host/close`, hostToken, {})).status === 200, 'host can end the party');
  await settle();
  ok(Object.values(phones).every((p) => (p.state as any).closedAt && !p.state!.nowPlaying && p.state!.upNext.length === 0), 'every phone sees the party ended');
  ok((await call('POST', `/p/${code}/queue`, tokens.Ben, { songId: pool[90].id })).status === 410, 'adds after the end are refused');
  ok((await call('POST', `/p/${code}/join`, '', { name: 'Late' })).status === 410, 'late joiners are told it ended');
  ok((await call('GET', `/p/${code}`)).data.closed === true, 'share link reports the party closed');

  // ---- a guest token from one party is useless in another ----
  const other = await call('POST', '/parties', '', { partyName: 'Other', name: 'Zed' });
  ok((await call('POST', `/p/${other.data.code}/host/skip`, hostToken, {})).status === 401, 'host token does not carry over to another party');

  Object.values(phones).forEach((p) => p.close());
  console.log(`loop ${loop}: party ${code} ok`);
}
console.log(`all ${checks} checks passed`);
process.exit(0);
