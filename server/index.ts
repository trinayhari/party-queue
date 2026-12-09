import { networkInterfaces } from 'node:os';
import { serve } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { search } from './catalog.js';
import { HttpError, Party } from './party.js';

const party = new Party();
const app = new Hono();

const guestOf = (c: Context) => party.guestByToken(c.req.header('x-guest-token') ?? c.req.query('t'));
const hostOf = (c: Context) => party.isHost(c.req.header('x-host-token') ?? c.req.query('h'));
const needGuest = (c: Context) => {
  const g = guestOf(c);
  if (!g) throw new HttpError(401, 'Join the party first.');
  return g;
};
const needHost = (c: Context) => {
  if (!hostOf(c)) throw new HttpError(403, 'Host only.');
};

app.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
  console.error(err);
  return c.json({ error: 'Something broke on our side.' }, 500);
});

app.get('/api/songs', (c) => {
  const clean = party.s.clean;
  const songs = search(c.req.query('q') ?? '').map((s) => ({
    ...s,
    blocked: clean && s.explicit,
  }));
  return c.json({ songs });
});

app.post('/api/join', async (c) => {
  const { name } = await c.req.json<{ name?: string }>();
  const g = party.join(String(name ?? ''));
  return c.json({ token: g.token, id: g.id, name: g.name });
});

app.post('/api/queue', async (c) => {
  const g = needGuest(c);
  const { songId } = await c.req.json<{ songId: number }>();
  return c.json(party.add(g, Number(songId)));
});

app.delete('/api/queue/:id', (c) => {
  party.remove(c.req.param('id'), { guest: guestOf(c), host: hostOf(c) });
  return c.json({ ok: true });
});

app.post('/api/vote', async (c) => {
  const g = needGuest(c);
  const { kind } = await c.req.json<{ kind: 'skip' | 'like' }>();
  if (kind !== 'skip' && kind !== 'like') throw new HttpError(400, 'Unknown vote.');
  party.vote(g, kind);
  return c.json({ ok: true });
});

// ---- host ----
app.post('/api/host/skip', (c) => (needHost(c), party.next(true), c.json({ ok: true })));
app.post('/api/host/pause', async (c) => {
  needHost(c);
  const { paused } = await c.req.json<{ paused: boolean }>();
  party.setPaused(!!paused);
  return c.json({ ok: true });
});
app.post('/api/host/pin/:id', (c) => (needHost(c), party.pin(c.req.param('id')), c.json({ ok: true })));
app.post('/api/host/clean', async (c) => {
  needHost(c);
  party.setClean(!!(await c.req.json<{ on: boolean }>()).on);
  return c.json({ ok: true });
});
app.post('/api/host/autopilot', async (c) => {
  needHost(c);
  party.setAutopilot(!!(await c.req.json<{ on: boolean }>()).on);
  return c.json({ ok: true });
});
app.post('/api/host/block/:guestId', async (c) => {
  needHost(c);
  party.setBlocked(c.req.param('guestId'), !!(await c.req.json<{ blocked: boolean }>()).blocked);
  return c.json({ ok: true });
});

// ---- live updates: one SSE stream per phone, a fresh snapshot on every change ----
app.get('/api/events', (c) => {
  const guest = guestOf(c);
  const host = hostOf(c);
  return streamSSE(c, async (stream) => {
    let dirty = true;
    const unsub = party.subscribe(() => (dirty = true));
    const disconnect = party.connect(guest?.id ?? null);
    stream.onAbort(() => {
      unsub();
      disconnect();
    });
    let lastBeat = 0;
    while (!stream.aborted) {
      // Coalesce bursts of changes (30 people mashing add) into at most ~5 pushes a second.
      if (dirty) {
        dirty = false;
        await stream.writeSSE({ event: 'state', data: JSON.stringify(party.snapshot({ guest: party.guestByToken(guest?.token), host })) });
      } else if (Date.now() - lastBeat > 10000) {
        lastBeat = Date.now();
        await stream.writeSSE({ event: 'ping', data: '' });
      }
      await stream.sleep(200);
    }
  });
});

const lan = Object.values(networkInterfaces())
  .flat()
  .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;

// The host usually opens the app on localhost; the QR code has to point phones at the LAN address.
app.get('/api/info', (c) => c.json({ lanHost: lan ?? null }));

const port = Number(process.env.PORT ?? 4000);
serve({ fetch: app.fetch, port }, () => {
  console.log(`api listening on :${port}`);
  console.log(`host link: http://${lan ?? 'localhost'}:5173/?host=${party.hostToken}`);
});
