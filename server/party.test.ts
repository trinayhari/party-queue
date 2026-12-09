import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.PARTY_STATE = join(tmpdir(), `party-test-${process.pid}.json`);
const { Party } = await import('./party.js');

const fresh = () => {
  const p = new Party();
  p.s = { guests: {}, queue: [], playing: null, history: [], clean: false, autopilot: false };
  return p;
};
const add = (p: InstanceType<typeof Party>, g: ReturnType<InstanceType<typeof Party>['join']>, id: number) => {
  g.lastAddAt = 0; // skip the cooldown in tests
  return p.add(g, id);
};

test('a newcomer’s first song goes ahead of a heavy user’s second', () => {
  const p = fresh();
  const hog = p.join('Hog');
  const bea = p.join('Bea');
  add(p, hog, 2);
  add(p, hog, 3);
  add(p, hog, 4);
  add(p, bea, 5);
  assert.deepEqual(p.orderedQueue().map((q) => q.songId), [2, 5, 3, 4]);
});

test('the song playing now counts against its owner', () => {
  const p = fresh();
  const hog = p.join('Hog');
  const bea = p.join('Bea');
  add(p, hog, 2);
  p.next(false); // hog's song starts
  add(p, hog, 3);
  add(p, bea, 5);
  assert.deepEqual(p.orderedQueue().map((q) => q.songId), [5, 3]);
});

test('caps waiting songs, refuses duplicates across versions, long tracks and skits', () => {
  const p = fresh();
  const a = p.join('A');
  const b = p.join('B');
  add(p, a, 2);
  add(p, a, 3);
  add(p, a, 4);
  assert.throws(() => add(p, a, 5), /3 songs waiting/);
  add(p, b, 1); // Mama’s Casserole (Radio Edit)
  assert.throws(() => add(p, b, 571), /already queued/); // Mama’s Casserole, album version
  assert.throws(() => add(p, b, 218), /minutes long/);
  assert.throws(() => add(p, b, 44), /interlude/);
});

test('clean mode refuses explicit songs', async () => {
  const { catalog } = await import('./catalog.js');
  const p = fresh();
  const a = p.join('A');
  p.setClean(true);
  const e = catalog.find((s) => s.explicit && !s.filler && !s.tooLong)!;
  assert.throws(() => add(p, a, e.id), /clean mode/);
});

test('skip needs 40% of the room, at least 2', () => {
  const p = fresh();
  const guests = Array.from({ length: 10 }, (_, i) => p.join(`G${i}`));
  guests.forEach((g) => p.connect(g.id));
  add(p, guests[0], 2);
  p.next(false);
  for (let i = 1; i <= 3; i++) p.vote(guests[i], 'skip');
  assert.equal(p.s.playing?.item.songId, 2);
  p.vote(guests[4], 'skip');
  assert.equal(p.s.playing, null);
});
