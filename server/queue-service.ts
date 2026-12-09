import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, Party, type Guest, type PartyState } from './party.js';

/**
 * QueueService: the single writer for every party.
 *
 * Why no writes get lost when 30 phones add at once:
 *  1. Serialized commands. Every change goes through `exec`, which runs one command for one
 *     party start to finish (validate → mutate → bump version → persist → publish) with no
 *     `await` in between. Node runs one such block at a time, so two adds can't read the same
 *     queue and overwrite each other; the second simply sees the first.
 *  2. Idempotent retries. Phones send an `opId` with each change. If a phone's request times
 *     out and it retries, the service returns the first result instead of adding twice.
 *  3. Intent-based moves. Reorders say "put X after Y", not "put X at index 3", so a move
 *     made against a slightly stale screen still lands where the person meant.
 *  4. Durable before acknowledged. Each command is appended to the party's op log and the
 *     snapshot is atomically replaced (write tmp + rename) before the HTTP reply goes out,
 *     so a crash after "Added" can't lose the song.
 *  5. Versioned broadcast. Every commit bumps `version`; each phone's stream gets the new
 *     state, coalesced so a burst of 30 adds becomes a few pushes, never a stale one last.
 */

type Listener = () => void;

interface Room {
  party: Party;
  listeners: Set<Listener>;
  /** guestId -> open live connections */
  online: Map<string, number>;
  /** opId -> result of the command, for idempotent retries */
  ops: Map<string, unknown>;
}

const DATA_DIR = process.env.PARTY_DATA ?? new URL('../data/parties/', import.meta.url).pathname;
const MAX_REMEMBERED_OPS = 2000;

export class QueueService {
  private rooms = new Map<string, Room>();

  constructor(private persist = true) {
    if (persist) {
      mkdirSync(DATA_DIR, { recursive: true });
      for (const f of readdirSync(DATA_DIR).filter((f) => f.endsWith('.json'))) {
        const s = JSON.parse(readFileSync(join(DATA_DIR, f), 'utf8')) as PartyState;
        this.rooms.set(s.code, this.room(new Party(s)));
      }
    }
    // The player clock: advance songs that ended, as a normal serialized command.
    setInterval(() => {
      for (const code of this.rooms.keys()) {
        this.exec(code, 'tick', null, null, (party) => (party.tick() ? true : NO_CHANGE));
      }
    }, 250).unref();
  }

  private room(party: Party): Room {
    return { party, listeners: new Set(), online: new Map(), ops: new Map() };
  }

  private get(code: string): Room {
    const r = this.rooms.get(code.toUpperCase());
    if (!r) throw new HttpError(404, 'No party with that code. Check the link.');
    return r;
  }

  // ---------- commands ----------

  createParty(partyName: string, hostName: string) {
    const { party, host } = Party.create(partyName, hostName);
    this.rooms.set(party.s.code, this.room(party));
    this.commit(party.s.code, 'create', host.id);
    return { code: party.s.code, token: host.token };
  }

  /**
   * Run one command for one party. Synchronous on purpose: nothing else can touch this
   * party's state until it returns. Return NO_CHANGE to skip version bump and broadcast.
   */
  exec<T>(code: string, op: string, opId: string | null, actor: Guest | null, fn: (party: Party) => T): T {
    const room = this.get(code);
    if (opId && room.ops.has(opId)) return room.ops.get(opId) as T; // retry of a committed op
    if (room.party.s.closedAt && op !== 'tick') throw new HttpError(410, 'The host ended this party.');
    const result = fn(room.party);
    if (result === NO_CHANGE) return result;
    if (opId) {
      room.ops.set(opId, result);
      if (room.ops.size > MAX_REMEMBERED_OPS) room.ops.delete(room.ops.keys().next().value!);
    }
    this.commit(code, op, actor?.id ?? null, opId);
    return result;
  }

  private commit(code: string, op: string, actorId: string | null, opId: string | null = null) {
    const room = this.get(code);
    const s = room.party.s;
    s.version++;
    if (this.persist) {
      const base = join(DATA_DIR, s.code);
      appendFileSync(`${base}.log`, JSON.stringify({ v: s.version, at: Date.now(), op, actorId, opId }) + '\n');
      writeFileSync(`${base}.json.tmp`, JSON.stringify(s));
      renameSync(`${base}.json.tmp`, `${base}.json`); // atomic: readers see old or new, never half
    }
    for (const fn of room.listeners) fn();
  }

  // ---------- reads & presence ----------

  party(code: string) {
    return this.get(code).party;
  }

  guest(code: string, token: string | undefined) {
    return this.get(code).party.guestByToken(token);
  }

  onlineIds(code: string) {
    return new Set(this.get(code).online.keys());
  }

  subscribe(code: string, guestId: string | null, fn: Listener) {
    const room = this.get(code);
    room.listeners.add(fn);
    if (guestId) room.online.set(guestId, (room.online.get(guestId) ?? 0) + 1);
    this.notify(room);
    return () => {
      room.listeners.delete(fn);
      if (guestId) {
        const n = (room.online.get(guestId) ?? 1) - 1;
        if (n <= 0) room.online.delete(guestId);
        else room.online.set(guestId, n);
      }
      this.notify(room);
    };
  }

  /** Presence changed: push, but it isn't a state change, so no version bump or write. */
  private notify(room: Room) {
    for (const fn of room.listeners) fn();
  }

  hasParty(code: string) {
    return this.rooms.has(code.toUpperCase());
  }
}

export const NO_CHANGE = Symbol('no-change');

/** Test helper: is a file present (used to assert persistence). */
export const persisted = (code: string) => existsSync(join(DATA_DIR, `${code}.json`));
