import { networkInterfaces } from 'node:os';
import { serve } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { search } from './catalog.js';
import { HttpError, type Guest } from './party.js';
import { QueueService } from './queue-service.js';

const svc = new QueueService();
const app = new Hono();

const tokenOf = (c: Context) => c.req.header('x-guest-token') ?? c.req.query('t');
const code = (c: Context) => c.req.param('code')!.toUpperCase();
const needGuest = (c: Context): Guest => {
  const g = svc.guest(code(c), tokenOf(c));
  if (!g) throw new HttpError(401, 'Join the party first.');
  return g;
};
const needHost = (c: Context): Guest => {
  const g = needGuest(c);
  if (g.role !== 'host') throw new HttpError(403, 'Only the host can do that.');
  return g;
};
/** Body plus the op id phones send so a retried request isn't applied twice. */
const body = async <T,>(c: Context) => {
  const b = (await c.req.json().catch(() => ({}))) as T & { opId?: string };
  return { ...b, opId: typeof b.opId === 'string' ? b.opId.slice(0, 64) : null };
};

app.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
  console.error(err);
  return c.json({ error: 'Something broke on our side.' }, 500);
});

const lan = Object.values(networkInterfaces())
  .flat()
  .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
// The host usually opens the app on localhost; share links have to point phones at the LAN address.
app.get('/api/info', (c) => c.json({ lanHost: lan ?? null }));

// ---- parties ----
app.post('/api/parties', async (c) => {
  const { partyName, name } = await body<{ partyName?: string; name?: string }>(c);
  return c.json(svc.createParty(String(partyName ?? ''), String(name ?? '')));
});

app.get('/api/p/:code', (c) => {
  const p = svc.party(code(c));
  return c.json({ code: p.s.code, name: p.s.name, closed: !!p.s.closedAt });
});

app.post('/api/p/:code/join', async (c) => {
  const { name, opId } = await body<{ name?: string }>(c);
  const g = svc.exec(code(c), 'join', opId, null, (p) => p.join(String(name ?? '')));
  return c.json({ token: g.token, id: g.id, name: g.name });
});

app.get('/api/p/:code/songs', (c) => {
  const clean = svc.party(code(c)).s.clean;
  return c.json({ songs: search(c.req.query('q') ?? '').map((s) => ({ ...s, blocked: clean && s.explicit })) });
});

// ---- queue ----
app.post('/api/p/:code/queue', async (c) => {
  const g = needGuest(c);
  const { songId, opId } = await body<{ songId: number }>(c);
  return c.json(svc.exec(code(c), 'add', opId, g, (p) => p.add(g, Number(songId))));
});

app.delete('/api/p/:code/queue/:id', async (c) => {
  const g = needGuest(c);
  const { opId } = await body(c);
  svc.exec(code(c), 'remove', opId, g, (p) => p.remove(c.req.param('id'), g));
  return c.json({ ok: true });
});

app.post('/api/p/:code/queue/:id/move', async (c) => {
  const g = needGuest(c);
  const { afterId, opId } = await body<{ afterId: string | null }>(c);
  svc.exec(code(c), 'move', opId, g, (p) => p.move(c.req.param('id'), afterId ?? null, g));
  return c.json({ ok: true });
});

app.post('/api/p/:code/vote', async (c) => {
  const g = needGuest(c);
  const { kind, opId } = await body<{ kind: 'skip' | 'like' }>(c);
  if (kind !== 'skip' && kind !== 'like') throw new HttpError(400, 'Unknown vote.');
  const online = svc.onlineIds(code(c)).size;
  svc.exec(code(c), 'vote', opId, g, (p) => p.vote(g, kind, online));
  return c.json({ ok: true });
});

// ---- host ----
app.post('/api/p/:code/host/skip', async (c) => {
  const g = needHost(c);
  svc.exec(code(c), 'skip', (await body(c)).opId, g, (p) => p.next(true));
  return c.json({ ok: true });
});
app.post('/api/p/:code/host/pause', async (c) => {
  const g = needHost(c);
  const { paused, opId } = await body<{ paused: boolean }>(c);
  svc.exec(code(c), 'pause', opId, g, (p) => p.setPaused(!!paused));
  return c.json({ ok: true });
});
app.post('/api/p/:code/host/clean', async (c) => {
  const g = needHost(c);
  const { on, opId } = await body<{ on: boolean }>(c);
  svc.exec(code(c), 'clean', opId, g, (p) => p.setClean(!!on));
  return c.json({ ok: true });
});
app.post('/api/p/:code/host/autopilot', async (c) => {
  const g = needHost(c);
  const { on, opId } = await body<{ on: boolean }>(c);
  svc.exec(code(c), 'autopilot', opId, g, (p) => p.setAutopilot(!!on));
  return c.json({ ok: true });
});
app.post('/api/p/:code/host/close', async (c) => {
  const g = needHost(c);
  svc.exec(code(c), 'close', (await body(c)).opId, g, (p) => p.close());
  return c.json({ ok: true });
});
app.post('/api/p/:code/host/block/:guestId', async (c) => {
  const g = needHost(c);
  const { blocked, opId } = await body<{ blocked: boolean }>(c);
  svc.exec(code(c), 'block', opId, g, (p) => p.setBlocked(c.req.param('guestId'), !!blocked));
  return c.json({ ok: true });
});

// ---- live updates: one SSE stream per phone; a fresh snapshot after every commit ----
app.get('/api/p/:code/events', (c) => {
  const k = code(c);
  const party = svc.party(k);
  const guest = party.guestByToken(tokenOf(c));
  return streamSSE(c, async (stream) => {
    let dirty = true;
    const unsub = svc.subscribe(k, guest?.id ?? null, () => (dirty = true));
    stream.onAbort(unsub);
    let lastBeat = Date.now();
    while (!stream.aborted) {
      // Coalesce bursts (30 people mashing add) into at most ~5 pushes a second, always the latest.
      if (dirty) {
        dirty = false;
        const snap = party.snapshot(guest ? party.s.guests[guest.id] : null, svc.onlineIds(k));
        await stream.writeSSE({ event: 'state', id: String(snap.version), data: JSON.stringify(snap) });
      } else if (Date.now() - lastBeat > 10000) {
        lastBeat = Date.now();
        await stream.writeSSE({ event: 'ping', data: '' });
      }
      await stream.sleep(200);
    }
  });
});

const port = Number(process.env.PORT ?? 4000);
serve({ fetch: app.fetch, port }, () => {
  console.log(`api listening on :${port}`);
  console.log(`open http://localhost:5173 to start a party (phones: http://${lan ?? 'localhost'}:5173)`);
});
