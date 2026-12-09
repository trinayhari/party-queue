import { readFileSync } from 'node:fs';

export interface Song {
  id: number;
  title: string;
  artist: string;
  album: string;
  durationS: number;
  genre: string;
  year: number;
  energy: number;
  explicit: boolean;
}

export interface CatalogSong extends Song {
  /** Same song across radio edit / remaster / live / single versions. */
  workKey: string;
  /** Skits, intros, interludes: not party songs. */
  filler: boolean;
  /** Extended mixes, 20-minute journeys, full album mixes. */
  tooLong: boolean;
}

export const MAX_SONG_S = 8 * 60;

/** Lowercase, strip accents and curly quotes so "mamas casserole" finds "Mama’s Casserole". */
export const fold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’‘`']/g, '')
    .toLowerCase();

const baseTitle = (t: string) =>
  fold(t)
    .replace(/\(.*?\)|\[.*?\]/g, '')
    .replace(/\s+-\s+.*$/, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const FILLER = /^(intro|outro|interlude|prelude|reprise|skit)\b/i;

const raw: Song[] = JSON.parse(
  readFileSync(new URL('../data/catalog.json', import.meta.url), 'utf8'),
);

export const catalog: CatalogSong[] = raw.map((s) => ({
  ...s,
  workKey: `${baseTitle(s.title)}|${fold(s.artist)}`,
  filler: FILLER.test(s.title.trim()) || s.durationS < 60,
  tooLong: s.durationS > MAX_SONG_S,
}));

export const byId = new Map(catalog.map((s) => [s.id, s]));

const haystack = new Map(catalog.map((s) => [s.id, fold(`${s.title} ${s.artist} ${s.album} ${s.genre}`)]));

/** Prefer the plain studio version when a song has several versions. */
const versionRank = (s: CatalogSong) => {
  const t = s.title.toLowerCase();
  if (s.tooLong || s.filler) return 5;
  if (/live|jam/.test(t)) return 3;
  if (/remaster/.test(t)) return 2;
  if (/radio edit/.test(t)) return 1;
  return 0;
};

export function search(q: string, limit = 50): (CatalogSong & { versions: number })[] {
  const terms = fold(q).split(/\s+/).filter(Boolean);
  const hits = terms.length
    ? catalog.filter((s) => terms.every((t) => haystack.get(s.id)!.includes(t)))
    : [...catalog].sort((a, b) => a.title.localeCompare(b.title));
  // Collapse versions of the same song into the best one, but keep the count.
  const groups = new Map<string, CatalogSong[]>();
  for (const s of hits) {
    const g = groups.get(s.workKey) ?? [];
    g.push(s);
    groups.set(s.workKey, g);
  }
  const out = [...groups.values()].map((g) => {
    g.sort((a, b) => versionRank(a) - versionRank(b));
    return { ...g[0], versions: g.length };
  });
  // Push filler and overlong tracks to the bottom.
  out.sort((a, b) => Number(a.filler || a.tooLong) - Number(b.filler || b.tooLong));
  return out.slice(0, limit);
}
