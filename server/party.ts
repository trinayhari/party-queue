import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
  /** Host pinned it to play next. */
  pinned: boolean;
}

interface Playing {
  item: QueueItem;
  startedAt: number; // wall clock when the current run started
  playedMsBefore: number; // ms played before the last pause
  paused: boolean;
  skipVotes: string[];
  likes: string[];
}

interface State {
  guests: Record<string, Guest>;
  queue: QueueItem[];
  playing: Playing | null;
  history: { item: QueueItem; endedAt: number; skipped: boolean }[];
  clean: boolean;
  autopilot: boolean;
}

const STATE_FILE = new URL('../data/party-state.json', import.meta.url);

export class HttpError extends Error {
  constructor(
    public status: 400 | 401 | 403 | 404 | 409 | 429,
    message: string,
  ) {
    super(message);
  }
}

export class Party {
  s: State;
  readonly hostToken: string;
  private listeners = new Set<() => void>();
  /** guestId -> number of open live connections */
  private online = new Map<string, number>();
  private saveTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.hostToken = process.env.HOST_TOKEN ?? randomBytes(6).toString('hex');
    this.s = existsSync(STATE_FILE)
      ? JSON.parse(readFileSync(STATE_FILE, 'utf8'))
      : { guests: {}, queue: [], playing: null, history: [], clean: false, autopilot: true };
    if (this.s.playing && !this.s.playing.paused) {
      // Resume where the song was rather than replaying time that passed while down.
      this.s.playing.startedAt = Date.now();
    }
    setInterval(() => this.tick(), 250).unref();
  }

  // ---------- plumbing ----------

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  connect(guestId: string | null) {
    if (guestId) this.online.set(guestId, (this.online.get(guestId) ?? 0) + 1);
    this.changed();
    return () => {
      if (guestId) {
        const n = (this.online.get(guestId) ?? 1) - 1;
        if (n <= 0) this.online.delete(guestId);
        else this.online.set(guestId, n);
      }
      this.changed();
    };
  }

  private changed() {
    for (const fn of this.listeners) fn();
    if (!this.saveTimer) {
      this.saveTimer = setTimeout(() => {
        this.saveTimer = null;
        writeFileSync(STATE_FILE, JSON.stringify(this.s));
      }, 500);
    }
  }

  // ---------- guests ----------

  join(name: string): Guest {
    const clean = name.trim().replace(/\s+/g, ' ').slice(0, 24);
    if (!clean) throw new HttpError(400, 'Pick a name so people know who queued what.');
    const g: Guest = {
      id: randomUUID(),
      token: randomBytes(16).toString('hex'),
      name: clean,
      joinedAt: Date.now(),
      airtimeS: 0,
      blocked: false,
      lastAddAt: 0,
    };
    this.s.guests[g.id] = g;
    this.changed();
    return g;
  }

  guestByToken(token: string | undefined): Guest | null {
    if (!token) return null;
    return Object.values(this.s.guests).find((g) => g.token === token) ?? null;
  }

  isHost(token: string | undefined) {
    return !!token && token === this.hostToken;
  }

  // ---------- fairness ----------

  /**
   * Fair order: each guest's pending songs get a key equal to the airtime that guest
   * will have had when the song starts (played seconds + their earlier pending songs).
   * Lowest key plays first, so someone who just joined goes ahead of someone who has
   * had four songs, and a 7-minute song costs more turn than a 2-minute one.
   * Host-pinned songs go first. Ties break by when the song was added.
   */
  orderedQueue(): QueueItem[] {
    const running = new Map<string, number>();
    // The song playing now already counts against its owner.
    const p = this.s.playing;
    if (p?.item.guestId) {
      const g = this.s.guests[p.item.guestId];
      running.set(p.item.guestId, (g?.airtimeS ?? 0) + (byId.get(p.item.songId)?.durationS ?? 0));
    }
    const keyed = this.s.queue
      .slice()
      .sort((a, b) => a.addedAt - b.addedAt)
      .map((item) => {
        const gid = item.guestId ?? '';
        const before = running.get(gid) ?? this.s.guests[gid]?.airtimeS ?? 0;
        running.set(gid, before + (byId.get(item.songId)?.durationS ?? 0));
        return { item, key: before };
      });
    keyed.sort(
      (a, b) =>
        Number(b.item.pinned) - Number(a.item.pinned) ||
        a.key - b.key ||
        a.item.addedAt - b.item.addedAt,
    );
    return keyed.map((k) => k.item);
  }

  add(guest: Guest, songId: number): QueueItem {
    const song = byId.get(songId);
    if (!song) throw new HttpError(404, 'That song is not in the catalog.');
    if (guest.blocked) throw new HttpError(403, 'The host has paused your requests.');
    const mine = this.s.queue.filter((q) => q.guestId === guest.id).length;
    if (mine >= MAX_PENDING_PER_GUEST)
      throw new HttpError(429, `You have ${mine} songs waiting. Add more once one plays.`);
    const wait = guest.lastAddAt + ADD_COOLDOWN_MS - Date.now();
    if (wait > 0) throw new HttpError(429, `Easy there, try again in ${Math.ceil(wait / 1000)}s.`);
    this.checkPlayable(song);
    const item: QueueItem = {
      id: randomUUID(),
      songId,
      guestId: guest.id,
      addedAt: Date.now(),
      pinned: false,
    };
    guest.lastAddAt = Date.now();
    this.s.queue.push(item);
    this.changed();
    return item;
  }

  private checkPlayable(song: CatalogSong) {
    if (this.s.clean && song.explicit)
      throw new HttpError(403, 'The host turned on clean mode, so explicit songs are off.');
    if (song.tooLong)
      throw new HttpError(400, `That one is ${Math.round(song.durationS / 60)} minutes long. Pick a shorter version.`);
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

  remove(itemId: string, by: { guest?: Guest | null; host?: boolean }) {
    const item = this.s.queue.find((q) => q.id === itemId);
    if (!item) throw new HttpError(404, 'That song is no longer in the queue.');
    if (!by.host && item.guestId !== by.guest?.id) throw new HttpError(403, 'Only the host can remove other people’s songs.');
    this.s.queue = this.s.queue.filter((q) => q.id !== itemId);
    this.changed();
  }

  // ---------- player ----------

  private elapsedMs(p: Playing) {
    return p.playedMsBefore + (p.paused ? 0 : (Date.now() - p.startedAt) * SPEED);
  }

  private tick() {
    const p = this.s.playing;
    if (!p) {
      if (this.s.queue.length || this.s.autopilot) this.next(false);
      return;
    }
    const song = byId.get(p.item.songId)!;
    if (!p.paused && this.elapsedMs(p) >= song.durationS * 1000) this.next(false);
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
    const [first] = this.orderedQueue();
    let item: QueueItem | null = first ?? null;
    if (item) this.s.queue = this.s.queue.filter((q) => q.id !== item!.id);
    else if (this.s.autopilot) item = this.autopilotPick();
    this.s.playing = item
      ? { item, startedAt: Date.now(), playedMsBefore: 0, paused: false, skipVotes: [], likes: [] }
      : null;
    this.changed();
  }

  /** Dead air kills a party: when the queue is empty, keep going with something that fits the vibe. */
  private autopilotPick(): QueueItem | null {
    const recent = this.s.history.slice(0, 5).map((h) => byId.get(h.item.songId)!);
    const playedRecently = new Set(
      this.s.history.filter((h) => Date.now() - h.endedAt < REPEAT_WINDOW_MS).map((h) => byId.get(h.item.songId)!.workKey),
    );
    const energy = recent.length ? recent.reduce((a, s) => a + s.energy, 0) / recent.length : 0.7;
    const liked = new Set(
      this.s.history.slice(0, 10).map((h) => byId.get(h.item.songId)!.genre),
    );
    const pool = catalog.filter(
      (s) => !s.filler && !s.tooLong && !(this.s.clean && s.explicit) && !playedRecently.has(s.workKey),
    );
    if (!pool.length) return null;
    const scored = pool
      .map((s) => ({ s, score: Math.abs(s.energy - energy) - (liked.has(s.genre) ? 0.1 : 0) + Math.random() * 0.15 }))
      .sort((a, b) => a.score - b.score);
    return { id: randomUUID(), songId: scored[0].s.id, guestId: null, addedAt: Date.now(), pinned: false };
  }

  skipThreshold() {
    const n = Math.max(1, this.online.size);
    return Math.max(2, Math.ceil(n * 0.4));
  }

  vote(guest: Guest, kind: 'skip' | 'like') {
    const p = this.s.playing;
    if (!p) throw new HttpError(404, 'Nothing is playing.');
    const list = kind === 'skip' ? p.skipVotes : p.likes;
    const i = list.indexOf(guest.id);
    if (i >= 0) list.splice(i, 1);
    else list.push(guest.id);
    if (kind === 'skip' && p.skipVotes.length >= this.skipThreshold()) this.next(true);
    else this.changed();
  }

  // ---------- host ----------

  setPaused(paused: boolean) {
    const p = this.s.playing;
    if (!p || p.paused === paused) return;
    if (paused) p.playedMsBefore = this.elapsedMs(p);
    else p.startedAt = Date.now();
    p.paused = paused;
    this.changed();
  }

  pin(itemId: string) {
    const item = this.s.queue.find((q) => q.id === itemId);
    if (!item) throw new HttpError(404, 'That song is no longer in the queue.');
    item.pinned = !item.pinned;
    this.changed();
  }

  setBlocked(guestId: string, blocked: boolean) {
    const g = this.s.guests[guestId];
    if (!g) throw new HttpError(404, 'No such guest.');
    g.blocked = blocked;
    if (blocked) this.s.queue = this.s.queue.filter((q) => q.guestId !== guestId);
    this.changed();
  }

  setClean(clean: boolean) {
    this.s.clean = clean;
    if (clean) this.s.queue = this.s.queue.filter((q) => !byId.get(q.songId)?.explicit);
    this.changed();
  }

  setAutopilot(on: boolean) {
    this.s.autopilot = on;
    this.changed();
  }

  // ---------- view ----------

  snapshot(viewer: { guest: Guest | null; host: boolean }) {
    const view = (item: QueueItem) => {
      const song = byId.get(item.songId)!;
      const g = item.guestId ? this.s.guests[item.guestId] : null;
      return {
        id: item.id,
        song: { id: song.id, title: song.title, artist: song.artist, durationS: song.durationS, explicit: song.explicit, genre: song.genre },
        by: g ? g.name : 'Autopilot',
        mine: !!viewer.guest && item.guestId === viewer.guest.id,
        pinned: item.pinned,
        guestId: viewer.host ? item.guestId : undefined,
      };
    };
    const p = this.s.playing;
    let etaS = p ? Math.max(0, byId.get(p.item.songId)!.durationS - this.elapsedMs(p) / 1000) : 0;
    const upNext = this.orderedQueue().map((item) => {
      const v = { ...view(item), etaS: Math.round(etaS) };
      etaS += byId.get(item.songId)!.durationS;
      return v;
    });
    return {
      serverNow: Date.now(),
      speed: SPEED,
      nowPlaying: p
        ? {
            ...view(p.item),
            elapsedS: this.elapsedMs(p) / 1000,
            paused: p.paused,
            skipVotes: p.skipVotes.length,
            skipNeeded: this.skipThreshold(),
            votedSkip: !!viewer.guest && p.skipVotes.includes(viewer.guest.id),
            likes: p.likes.length,
            liked: !!viewer.guest && p.likes.includes(viewer.guest.id),
          }
        : null,
      upNext,
      history: this.s.history.slice(0, 8).map((h) => ({ ...view(h.item), skipped: h.skipped })),
      online: this.online.size,
      clean: this.s.clean,
      autopilot: this.s.autopilot,
      me: viewer.guest
        ? {
            id: viewer.guest.id,
            name: viewer.guest.name,
            pending: this.s.queue.filter((q) => q.guestId === viewer.guest!.id).length,
            maxPending: MAX_PENDING_PER_GUEST,
            blocked: viewer.guest.blocked,
          }
        : null,
      host: viewer.host,
      guests: viewer.host
        ? Object.values(this.s.guests)
            .map((g) => ({
              id: g.id,
              name: g.name,
              airtimeS: Math.round(g.airtimeS),
              pending: this.s.queue.filter((q) => q.guestId === g.id).length,
              online: this.online.has(g.id),
              blocked: g.blocked,
            }))
            .sort((a, b) => Number(b.online) - Number(a.online) || b.airtimeS - a.airtimeS)
        : undefined,
    };
  }
}

export type Snapshot = ReturnType<Party['snapshot']>;
