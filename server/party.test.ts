import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Party, type Guest } from './party.js';
import { QueueService } from './queue-service.js';
import { catalog } from './catalog.js';

const fresh = () => {
  const { party, host } = Party.create('Test', 'Host');
  party.s.autopilot = false;
  return { p: party, host };
};
const add = (p: Party, g: Guest, id: number) => {
  g.lastAddAt = 0; // skip the cooldown in tests
  return p.add(g, id);
};
const ids = (p: Party) => p.s.queue.map((q) => q.songId);

test('a newcomer’s first song goes ahead of a heavy user’s second', () => {
  const { p } = fresh();
  const hog = p.join('Hog');
  const bea = p.join('Bea');
  add(p, hog, 2);
  add(p, hog, 3);
  add(p, hog, 4);
  add(p, bea, 5);
  assert.deepEqual(ids(p), [2, 5, 3, 4]);
});

test('the song playing now counts against its owner', () => {
  const { p } = fresh();
  const hog = p.join('Hog');
  const bea = p.join('Bea');
  add(p, hog, 2);
  p.next(false);
  add(p, hog, 3);
  add(p, bea, 5);
  assert.deepEqual(ids(p), [5, 3]);
});

test('host can drag any song anywhere', () => {
  const { p, host } = fresh();
  const a = p.join('A');
  const b = p.join('B');
  const x = add(p, a, 2);
  add(p, b, 3);
  const z = add(p, a, 4);
  p.move(z.id, null, host); // to the top
  assert.deepEqual(ids(p), [4, 2, 3]);
  p.move(z.id, x.id, host); // after song 2
  assert.deepEqual(ids(p), [2, 4, 3]);
});

test('a guest can only reorder their own songs, within their own spots', () => {
  const { p } = fresh();
  const a = p.join('A');
  const b = p.join('B');
  add(p, a, 2);
  const bSong = add(p, b, 3);
  const a2 = add(p, a, 4);
  // queue: A:2, B:3, A:4 → A drags 4 to the top: their songs swap, B keeps spot 2
  p.move(a2.id, null, a);
  assert.deepEqual(ids(p), [4, 3, 2]);
  assert.throws(() => p.move(bSong.id, null, a), /your own songs/);
});

test('moves are anchored, so a stale anchor is refused rather than misplaced', () => {
  const { p, host } = fresh();
  const a = p.join('A');
  const x = add(p, a, 2);
  const y = add(p, a, 3);
  p.remove(x.id, host);
  assert.throws(() => p.move(y.id, x.id, host), /changed under you/);
});

test('caps waiting songs, refuses duplicates across versions, long tracks and skits', () => {
  const { p } = fresh();
  const a = p.join('A');
  const b = p.join('B');
  add(p, a, 2);
  add(p, a, 3);
  add(p, a, 4);
  assert.throws(() => add(p, a, 5), /3 songs waiting/);
  add(p, b, 1); // Mama’s Casserole (Radio Edit)
  assert.throws(() => add(p, b, 571), /already queued/); // album version
  assert.throws(() => add(p, b, 218), /minutes long/);
  assert.throws(() => add(p, b, 44), /interlude/);
});

test('clean mode refuses explicit songs', () => {
  const { p } = fresh();
  const a = p.join('A');
  p.setClean(true);
  const e = catalog.find((s) => s.explicit && !s.filler && !s.tooLong)!;
  assert.throws(() => add(p, a, e.id), /clean mode/);
});

test('service: 30 simultaneous adds all land, retries are not double-applied, versions are gapless', async () => {
  const svc = new QueueService(false);
  const { code } = svc.createParty('P', 'Host');
  const party = svc.party(code);
  const guests = Array.from({ length: 30 }, (_, i) => svc.exec(code, 'join', null, null, (p) => p.join(`G${i}`)));
  const songs = catalog.filter((s) => !s.filler && !s.tooLong && !/live|remaster|radio edit|extended/i.test(s.title));
  const unique = [...new Map(songs.map((s) => [s.workKey, s])).values()];
  const v0 = party.s.version;
  // Every phone fires at once, and every phone retries its request once (same opId).
  const reqs = guests.flatMap((g, i) => {
    const opId = `op-${i}`;
    const send = () => Promise.resolve().then(() => svc.exec(code, 'add', opId, g, (p) => p.add(g, unique[i].id)));
    return [send(), send()];
  });
  const results = await Promise.all(reqs);
  assert.equal(party.s.queue.length, 30, 'every add landed exactly once');
  assert.equal(new Set(results.map((r) => r.id)).size, 30, 'a retry returns the original result');
  assert.equal(party.s.version, v0 + 30, 'one version per committed change');
});

test('skip needs 40% of the room, at least 2', () => {
  const { p } = fresh();
  const guests = Array.from({ length: 10 }, (_, i) => p.join(`G${i}`));
  add(p, guests[0], 2);
  p.next(false);
  for (let i = 1; i <= 3; i++) p.vote(guests[i], 'skip', 10);
  assert.equal(p.s.playing?.item.songId, 2);
  p.vote(guests[4], 'skip', 10);
  assert.equal(p.s.playing, null);
});

test('host closes the party: music stops, queue clears, every later write is refused', () => {
  const svc = new QueueService(false);
  const { code } = svc.createParty('P', 'Host');
  const party = svc.party(code);
  const host = Object.values(party.s.guests)[0];
  const a = svc.exec(code, 'join', null, null, (p) => p.join('A'));
  svc.exec(code, 'add', null, a, (p) => p.add(a, 2));
  party.s.autopilot = false;
  svc.exec(code, 'next', null, host, (p) => p.next(false)); // A's song is playing
  a.lastAddAt = 0;
  svc.exec(code, 'add', null, a, (p) => p.add(a, 5)); // and one waiting
  svc.exec(code, 'close', null, host, (p) => p.close());
  assert.ok(party.s.closedAt);
  assert.equal(party.s.playing, null);
  assert.equal(party.s.queue.length, 0);
  assert.throws(() => svc.exec(code, 'add', null, a, (p) => p.add(a, 3)), /ended/);
  assert.throws(() => svc.exec(code, 'join', null, null, (p) => p.join('B')), /ended/);
  assert.equal(party.tick(), false, 'the player clock stays stopped');
  assert.equal(party.snapshot(a, new Set()).recap?.songsPlayed, 1);
});
