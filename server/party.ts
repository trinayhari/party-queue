import { randomBytes, randomUUID } from 'node:crypto';
import { byId, catalog, type CatalogSong } from './catalog.js';

/** Time multiplier so a demo doesn't take 3 minutes per song (SPEED=10). */
export const SPEED = Number(process.env.SPEED ?? 1);
export const MAX_PENDING_PER_GUEST = 3;
export const ADD_COOLDOWN_MS = 4000;
export const REPEAT_WINDOW_MS = 60 * 60 * 1000;

export interface Guest {
  id: string;
  token: string;
  name: string;
  role: 'host' | 'guest';
  joinedAt: number;
  /** Seconds of this guest's songs that have actually played. Drives fairness. */
  airtimeS: number;
  blocked: boolean;
  lastAddAt: number;
}

export interface QueueItem {
  id: string;
  songId: number;
  guestId: string | null; // null = autopilot
  addedAt: number;
  /** The host put it here by hand; new requests don't jump ahead of a leading run of these. */
  hostPlaced: boolean;
}

interface Playing {
  item: QueueItem;
  startedAt: number; // wall clock when the current run started
  playedMsBefore: number; // ms played before the last pause
  paused: boolean;
  skipVotes: string[];
  likes: string[];
}

export interface PartyState {
  code: string;
  name: string;
  createdAt: number;
  /** Bumped by every committed change; clients and SSE event ids use it. */
  version: number;
  guests: Record<string, Guest>;
  /** The up-next list, in play order. An explicit list so people can reorder it. */
  queue: QueueItem[];
  playing: Playing | null;
  history: { item: QueueItem; endedAt: number; skipped: boolean }[];
  clean: boolean;
  autopilot: boolean;
  /** Set when the host ends the party: everything becomes read-only. */
  closedAt?: number;
}

export class HttpError extends Error {
  constructor(
    public status: 400 | 401 | 403 | 404 | 409 | 410 | 429,
    message: string,
  ) {
    super(message);
  }
}

const cleanName = (name: string) => name.trim().replace(/\s+/g, ' ').slice(0, 24);

/**
 * One party's rules. Every method here is synchronous and only touches this party's
 * state, so the service can run each command start to finish with nothing interleaved.
 */
export class Party {
  constructor(public s: PartyState) {}

  static create(partyName: string, hostName: string): { party: Party; host: Guest } {
    const code = randomBytes(3).toString('hex').toUpperCase();
    const party = new Party({
      code,
      name: cleanName(partyName) || 'Party',
      createdAt: Date.now(),
      version: 0,
      guests: {},
      queue: [],
      playing: null,
      history: [],
      clean: false,
      autopilot: true,
    });
    const host = party.join(hostName, 'host');
    return { party, host };
  }

  // ---------- guests ----------

  join(name: string, role: 'host' | 'guest' = 'guest'): Guest {
    const n = cleanName(name);
    if (!n) throw new HttpError(400, 'Pick a name so people know who queued what.');
    const g: Guest = {
      id: randomUUID(),
      token: randomBytes(16).toString('hex'),
      name: n,
      role,
      joinedAt: Date.now(),
      airtimeS: 0,
      blocked: false,
      lastAddAt: 0,
    };
    this.s.guests[g.id] = g;
    return g;
  }

  guestByToken(token: string | undefined): Guest | null {
    if (!token) return null;
    return Object.values(this.s.guests).find((g) => g.token === token) ?? null;
  }

  // ---------- fairness ----------

  /**
   * Fairness key: the airtime the owner will have had when this song starts
   * (played seconds + the song playing now if theirs + their songs ahead of it).
   * A newcomer's first song has a low key, someone's 4th has a high one.
   */
  private keys(queue: QueueItem[]) {
    const running = new Map<string, number>();
    const p = this.s.playing;
    if (p?.item.guestId) {
      running.set(p.item.guestId, (this.s.guests[p.item.guestId]?.airtimeS ?? 0) + (byId.get(p.item.songId)?.durationS ?? 0));
    }
    return queue.map((item) => {
      const gid = item.guestId ?? '';
      const before = running.get(gid) ?? this.s.guests[gid]?.airtimeS ?? 0;
      running.set(gid, before + (byId.get(item.songId)?.durationS ?? 0));
      return before;
    });
  }

  /** Where a new request goes: after every song with an equal or lower key, below any host-placed run at the top. */
  private fairIndex(item: QueueItem) {
    const keys = this.keys([...this.s.queue, item]);
    const mine = keys[keys.length - 1];
    let idx = 0;
    while (idx < this.s.queue.length && this.s.queue[idx].hostPlaced) idx++;
    for (let i = idx; i < this.s.queue.length; i++) if (keys[i] <= mine) idx = i + 1;
    // Never land ahead of one of the owner's own earlier songs.
    for (let i = 0; i < this.s.queue.length; i++) if (this.s.queue[i].guestId === item.guestId) idx = Math.max(idx, i + 1);
    return idx;
  }

  add(guest: Guest, songId: number): QueueItem {
    const song = byId.get(songId);
    if (!song) throw new HttpError(404, 'That song is not in the catalog.');
    if (guest.blocked) throw new HttpError(403, 'The host has paused your requests.');
    const mine = this.s.queue.filter((q) => q.guestId === guest.id).length;
    if (guest.role !== 'host' && mine >= MAX_PENDING_PER_GUEST)
      throw new HttpError(429, `You have ${mine} songs waiting. Add more once one plays.`);
    const wait = guest.lastAddAt + ADD_COOLDOWN_MS - Date.now();
    if (guest.role !== 'host' && wait > 0) throw new HttpError(429, `Easy there, try again in ${Math.ceil(wait / 1000)}s.`);
    this.checkPlayable(song);
    const item: QueueItem = { id: randomUUID(), songId, guestId: guest.id, addedAt: Date.now(), hostPlaced: false };
    guest.lastAddAt = Date.now();
    this.s.queue.splice(this.fairIndex(item), 0, item);
    return item;
  }

  private checkPlayable(song: CatalogSong) {
    if (this.s.clean && song.explicit) throw new HttpError(403, 'The host turned on clean mode, so explicit songs are off.');
    if (song.tooLong) throw new HttpError(400, `That one is ${Math.round(song.durationS / 60)} minutes long. Pick a shorter version.`);
    if (song.filler) throw new HttpError(400, 'That is a skit or interlude, not a party song.');
    const now = this.s.playing && byId.get(this.s.playing.item.songId);
    if (now?.workKey === song.workKey) throw new HttpError(409, 'That song is playing right now.');
    if (this.s.queue.some((q) => byId.get(q.songId)?.workKey === song.workKey))
      throw new HttpError(409, 'Someone already queued that song (or another version of it).');
    const recent = this.s.history.find(
      (h) => Date.now() - h.endedAt < REPEAT_WINDOW_MS && byId.get(h.item.songId)?.workKey === song.workKey,
    );
    if (recent) throw new HttpError(409, 'That song played in the last hour.');
  }

  remove(itemId: string, by: Guest) {
    const item = this.s.queue.find((q) => q.id === itemId);
    if (!item) throw new HttpError(404, 'That song is no longer in the queue.');
    if (by.role !== 'host' && item.guestId !== by.id) throw new HttpError(403, 'Only the host can remove other people’s songs.');
    this.s.queue = this.s.queue.filter((q) => q.id !== itemId);
  }

  /**
   * Move `itemId` to just after `afterId` (null = to the top). Anchored to an item, not
   * an index, so two people reordering at once can't shift each other's target.
   * The host can move anything anywhere. A guest can only reorder their own songs among
   * the spots their songs already hold, so dragging can't jump anyone else.
   */
  move(itemId: string, afterId: string | null, by: Guest) {
    const q = this.s.queue;
    const from = q.findIndex((x) => x.id === itemId);
    if (from < 0) throw new HttpError(409, 'That song already played or was removed.');
    if (afterId === itemId) return;
    if (afterId && !q.some((x) => x.id === afterId)) throw new HttpError(409, 'The queue changed under you, try again.');
    const item = q[from];
    const without = q.filter((x) => x.id !== itemId);
    const to = afterId ? without.findIndex((x) => x.id === afterId) + 1 : 0;
    const moved = [...without.slice(0, to), item, ...without.slice(to)];

    if (by.role === 'host') {
      item.hostPlaced = true;
      this.s.queue = moved;
      return;
    }
    if (item.guestId !== by.id) throw new HttpError(403, 'You can only reorder your own songs.');
    // Keep every song in its slot except the guest's own, which take the new relative order.
    const myNewOrder = moved.filter((x) => x.guestId === by.id);
    let k = 0;
    this.s.queue = q.map((x) => (x.guestId === by.id ? myNewOrder[k++] : x));
  }

  // ---------- player ----------

  private elapsedMs(p: Playing) {
    return p.playedMsBefore + (p.paused ? 0 : (Date.now() - p.startedAt) * SPEED);
  }

  /** Called on a timer by the service. Returns true if it changed anything. */
  tick(): boolean {
    if (this.s.closedAt) return false;
    const p = this.s.playing;
    if (!p) {
      if (this.s.queue.length || this.s.autopilot) {
        this.next(false);
        return !!this.s.playing;
      }
      return false;
    }
    const song = byId.get(p.item.songId)!;
    if (!p.paused && this.elapsedMs(p) >= song.durationS * 1000) {
      this.next(false);
      return true;
    }
    return false;
  }

  next(skipped: boolean) {
    const p = this.s.playing;
    if (p) {
      const song = byId.get(p.item.songId)!;
      const played = Math.min(song.durationS, this.elapsedMs(p) / 1000);
      // A skipped song still costs its owner what played, plus a minimum so skip-bait is not free.
      const g = p.item.guestId ? this.s.guests[p.item.guestId] : null;
      if (g) g.airtimeS += skipped ? Math.max(played, 60) : song.durationS;
      this.s.history.unshift({ item: p.item, endedAt: Date.now(), skipped });
      this.s.history = this.s.history.slice(0, 100);
    }
    let item: QueueItem | null = this.s.queue.shift() ?? null;
    if (!item && this.s.autopilot) item = this.autopilotPick();
    this.s.playing = item ? { item, startedAt: Date.now(), playedMsBefore: 0, paused: false, skipVotes: [], likes: [] } : null;
  }

  /** Dead air kills a party: when the queue is empty, keep going with something that fits the vibe. */
  private autopilotPick(): QueueItem | null {
    const recent = this.s.history.slice(0, 5).map((h) => byId.get(h.item.songId)!);
    const playedRecently = new Set(
      this.s.history.filter((h) => Date.now() - h.endedAt < REPEAT_WINDOW_MS).map((h) => byId.get(h.item.songId)!.workKey),
    );
    const energy = recent.length ? recent.reduce((a, s) => a + s.energy, 0) / recent.length : 0.7;
    const genres = new Set(this.s.history.slice(0, 10).map((h) => byId.get(h.item.songId)!.genre));
    const pool = catalog.filter(
      (s) =>
        !s.filler && !s.tooLong && !/\b(live|jam|remaster)/i.test(s.title) && !(this.s.clean && s.explicit) && !playedRecently.has(s.workKey),
    );
    if (!pool.length) return null;
    const best = pool
      .map((s) => ({ s, score: Math.abs(s.energy - energy) - (genres.has(s.genre) ? 0.1 : 0) + Math.random() * 0.15 }))
      .sort((a, b) => a.score - b.score)[0].s;
    return { id: randomUUID(), songId: best.id, guestId: null, addedAt: Date.now(), hostPlaced: false };
  }

  /** 40% of the people here, at least 2, but never more than are here (a lone guest can still skip). */
  skipThreshold(onlineCount: number) {
    const n = Math.max(1, onlineCount);
    return Math.min(n, Math.max(2, Math.ceil(n * 0.4)));
  }

  vote(guest: Guest, kind: 'skip' | 'like', onlineCount: number) {
    const p = this.s.playing;
    if (!p) throw new HttpError(404, 'Nothing is playing.');
    const list = kind === 'skip' ? p.skipVotes : p.likes;
    const i = list.indexOf(guest.id);
    if (i >= 0) list.splice(i, 1);
    else list.push(guest.id);
    if (kind === 'skip' && p.skipVotes.length >= this.skipThreshold(onlineCount)) this.next(true);
  }

  // ---------- host ----------

  setPaused(paused: boolean) {
    const p = this.s.playing;
    if (!p || p.paused === paused) return;
    if (paused) p.playedMsBefore = this.elapsedMs(p);
    else p.startedAt = Date.now();
    p.paused = paused;
  }

  setBlocked(guestId: string, blocked: boolean) {
    const g = this.s.guests[guestId];
    if (!g) throw new HttpError(404, 'No such guest.');
    if (g.role === 'host') throw new HttpError(400, 'The host can’t block themselves.');
    g.blocked = blocked;
    if (blocked) this.s.queue = this.s.queue.filter((q) => q.guestId !== guestId);
  }

  setClean(clean: boolean) {
    this.s.clean = clean;
    if (clean) this.s.queue = this.s.queue.filter((q) => !byId.get(q.songId)?.explicit);
  }

  /** Host ends the party: the music stops, the queue clears, and every phone shows the wrap-up. */
  close() {
    const p = this.s.playing;
    if (p) this.s.history.unshift({ item: p.item, endedAt: Date.now(), skipped: false });
    this.s.playing = null;
    this.s.queue = [];
    this.s.closedAt = Date.now();
  }

  setAutopilot(on: boolean) {
    this.s.autopilot = on;
  }

  // ---------- view ----------

  snapshot(viewer: Guest | null, online: Set<string>) {
    const isHost = viewer?.role === 'host';
    const view = (item: QueueItem) => {
      const song = byId.get(item.songId)!;
      const g = item.guestId ? this.s.guests[item.guestId] : null;
      return {
        id: item.id,
        song: { id: song.id, title: song.title, artist: song.artist, durationS: song.durationS, explicit: song.explicit, genre: song.genre },
        by: g ? g.name : 'Autopilot',
        guestId: item.guestId,
        mine: !!viewer && item.guestId === viewer.id,
        hostPlaced: item.hostPlaced,
      };
    };
    const p = this.s.playing;
    let etaS = p ? Math.max(0, byId.get(p.item.songId)!.durationS - this.elapsedMs(p) / 1000) : 0;
    const upNext = this.s.queue.map((item) => {
      const v = { ...view(item), etaS: Math.round(etaS) };
      etaS += byId.get(item.songId)!.durationS;
      return v;
    });
    return {
      code: this.s.code,
      name: this.s.name,
      version: this.s.version,
      closedAt: this.s.closedAt ?? null,
      // The wrap-up shown when the party ends.
      recap: this.s.closedAt
        ? {
            songsPlayed: this.s.history.length,
            minutes: Math.round(this.s.history.reduce((a, h) => a + (byId.get(h.item.songId)?.durationS ?? 0), 0) / 60),
            people: Object.keys(this.s.guests).length,
            topDjs: Object.values(this.s.guests)
              .map((g) => ({ name: g.name, songs: this.s.history.filter((h) => h.item.guestId === g.id).length }))
              .filter((d) => d.songs > 0)
              .sort((a, b) => b.songs - a.songs)
              .slice(0, 3),
          }
        : null,
      serverNow: Date.now(),
      speed: SPEED,
      nowPlaying: p
        ? {
            ...view(p.item),
            elapsedS: this.elapsedMs(p) / 1000,
            paused: p.paused,
            skipVotes: p.skipVotes.length,
            skipNeeded: this.skipThreshold(online.size),
            votedSkip: !!viewer && p.skipVotes.includes(viewer.id),
            likes: p.likes.length,
            liked: !!viewer && p.likes.includes(viewer.id),
          }
        : null,
      upNext,
      history: this.s.history.slice(0, 8).map((h) => ({ ...view(h.item), skipped: h.skipped })),
      online: online.size,
      clean: this.s.clean,
      autopilot: this.s.autopilot,
      me: viewer
        ? {
            id: viewer.id,
            name: viewer.name,
            role: viewer.role,
            pending: this.s.queue.filter((q) => q.guestId === viewer.id).length,
            maxPending: viewer.role === 'host' ? 99 : MAX_PENDING_PER_GUEST,
            blocked: viewer.blocked,
          }
        : null,
      host: isHost,
      // Everyone sees who's here; only the host sees block state.
      people: Object.values(this.s.guests)
        .map((g) => ({
          id: g.id,
          name: g.name,
          role: g.role,
          online: online.has(g.id),
          airtimeS: Math.round(g.airtimeS),
          waiting: this.s.queue.filter((q) => q.guestId === g.id).length,
          playingNow: p?.item.guestId === g.id,
          blocked: isHost ? g.blocked : undefined,
        }))
        .sort((a, b) => Number(b.role === 'host') - Number(a.role === 'host') || Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)),
    };
  }
}

export type Snapshot = ReturnType<Party['snapshot']>;
