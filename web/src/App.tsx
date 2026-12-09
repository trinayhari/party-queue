import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import type { Snapshot } from '../../server/party';

interface SearchSong {
  id: number;
  title: string;
  artist: string;
  durationS: number;
  explicit: boolean;
  genre: string;
  versions: number;
  filler: boolean;
  tooLong: boolean;
  blocked: boolean;
}
type QueueRow = Snapshot['upNext'][number];

const mmss = (s: number) => {
  s = Math.max(0, Math.round(s));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/**
 * crypto.randomUUID only exists on https or localhost. Phones open the party over plain
 * http on the LAN (http://192.168.x.x:5173), so build the id from getRandomValues, which works everywhere.
 */
const uid = () =>
  typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

/** Clipboard API is also https-only; fall back to a hidden textarea + execCommand. */
async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

const tokenKey = (code: string) => `aux:token:${code}`;

/**
 * Every write carries an opId. If the network drops the reply, we retry with the same
 * opId and the server returns the first result instead of applying it twice.
 */
async function api<T = unknown>(path: string, token: string, init?: { method?: string; body?: object }): Promise<T> {
  const opId = uid();
  const send = () =>
    fetch(path, {
      method: init?.method ?? (init?.body ? 'POST' : 'GET'),
      headers: { 'content-type': 'application/json', 'x-guest-token': token },
      body: init?.body || init?.method ? JSON.stringify({ ...init?.body, opId }) : undefined,
    });
  let r: Response;
  try {
    r = await send();
  } catch {
    await new Promise((res) => setTimeout(res, 600));
    r = await send();
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error ?? `Request failed (${r.status})`);
  return data as T;
}

export function App() {
  const m = location.pathname.match(/^\/p\/([A-Za-z0-9]+)/);
  if (!m) return <StartParty />;
  return <PartyPage code={m[1].toUpperCase()} />;
}

// ---------------- start / join ----------------

function StartParty() {
  const [partyName, setPartyName] = useState('');
  const [name, setName] = useState(localStorage.getItem('aux:name') ?? '');
  const [err, setErr] = useState('');
  return (
    <main className="center">
      <h1 className="big">aux</h1>
      <p className="muted">Start a party queue. You’re the host: share the link and everyone adds songs from their phone.</p>
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            const r = await api<{ code: string; token: string }>('/api/parties', '', { body: { partyName, name } });
            localStorage.setItem(tokenKey(r.code), r.token);
            localStorage.setItem('aux:name', name);
            location.href = `/p/${r.code}`;
          } catch (e) {
            setErr((e as Error).message);
          }
        }}
      >
        <input value={partyName} onChange={(e) => setPartyName(e.target.value)} placeholder="Party name (e.g. Sam’s birthday)" maxLength={24} />
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" maxLength={24} required />
        <button type="submit" className="primary">Start party</button>
      </form>
      {err && <p className="err">{err}</p>}
    </main>
  );
}

function Join({ code, onJoined }: { code: string; onJoined: (t: string) => void }) {
  const [name, setName] = useState(localStorage.getItem('aux:name') ?? '');
  const [party, setParty] = useState<{ name: string; closed: boolean } | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    fetch(`/api/p/${code}`)
      .then(async (r) => (r.ok ? setParty(await r.json()) : setErr((await r.json()).error)))
      .catch(() => setErr('Can’t reach the party.'));
  }, [code]);
  return (
    <main className="center">
      <h1 className="big">aux</h1>
      {party?.closed ? (
        <p className="muted">
          <b>{party.name}</b> has ended. <a href="/">Start your own party</a>.
        </p>
      ) : (
      <>
      <p className="muted">{party ? <>You’re invited to <b>{party.name}</b>. Pick a name and add songs.</> : 'Loading…'}</p>
      <form
        className="join"
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            const r = await api<{ token: string }>(`/api/p/${code}/join`, '', { body: { name } });
            localStorage.setItem('aux:name', name);
            localStorage.setItem(tokenKey(code), r.token);
            onJoined(r.token);
          } catch (e) {
            setErr((e as Error).message);
          }
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" maxLength={24} autoFocus />
        <button type="submit" className="primary">Join</button>
      </form>
      </>
      )}
      {err && <p className="err">{err}</p>}
    </main>
  );
}

// ---------------- live state ----------------

/** Live party state over SSE, with our own reconnect (EventSource gives up on a 502). */
function useParty(code: string, token: string) {
  const [state, setState] = useState<Snapshot | null>(null);
  const [offset, setOffset] = useState(0);
  const [live, setLive] = useState(false);
  useEffect(() => {
    let es: EventSource | null = null;
    let lastMsg = Date.now();
    let retry: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    let version = -1;
    const open = () => {
      es?.close();
      lastMsg = Date.now();
      es = new EventSource(`/api/p/${code}/events?t=${encodeURIComponent(token)}`);
      es.addEventListener('ping', () => (lastMsg = Date.now()));
      es.addEventListener('state', (e) => {
        lastMsg = Date.now();
        const s = JSON.parse((e as MessageEvent).data) as Snapshot;
        // Never let an older snapshot (e.g. from a connection being replaced) overwrite a newer one.
        if (s.version < version) return;
        version = s.version;
        setOffset(Date.now() - s.serverNow);
        setState(s);
        setLive(true);
      });
      es.onerror = () => {
        setLive(false);
        if (es?.readyState === EventSource.CLOSED && !closed) {
          clearTimeout(retry);
          retry = setTimeout(open, 1500);
        }
      };
    };
    open();
    const watchdog = setInterval(() => Date.now() - lastMsg > 25000 && open(), 5000);
    const onVisible = () => document.visibilityState === 'visible' && Date.now() - lastMsg > 5000 && open();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      closed = true;
      es?.close();
      clearTimeout(retry);
      clearInterval(watchdog);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [code, token]);
  return { state, setState, offset, live };
}

function useNow(ms = 250) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

type Act = (fn: () => Promise<unknown>, ok?: string) => Promise<void>;

function PartyPage({ code }: { code: string }) {
  const [token, setToken] = useState(() => localStorage.getItem(tokenKey(code)) ?? '');
  const { state, setState, offset, live } = useParty(code, token);
  const [tab, setTab] = useState<'queue' | 'add' | 'people'>('queue');
  const [share, setShare] = useState(false);
  const [toast, setToast] = useState<{ text: string; bad?: boolean } | null>(null);

  const say = (text: string, bad = false) => {
    setToast({ text, bad });
    setTimeout(() => setToast(null), 3000);
  };
  const act: Act = async (fn, ok) => {
    try {
      await fn();
      if (ok) say(ok);
    } catch (e) {
      say((e as Error).message, true);
    }
  };

  if (!token || (state && !state.me)) return <Join code={code} onJoined={setToken} />;
  if (!state) return <main className="center muted">Connecting…</main>;
  const isHost = state.host;
  const base = `/api/p/${code}`;
  if (state.closedAt) return <Recap state={state} />;

  return (
    <main>
      <header>
        <div className="grow">
          <h1>{state.name}</h1>
          <span className={`pill ${live ? 'live' : ''}`}>{live ? `● ${state.online} here` : 'reconnecting…'}</span>
          {state.clean && <span className="pill">clean mode</span>}
          {isHost && <span className="pill host">you’re the host</span>}
        </div>
        <button onClick={() => setShare(true)}>Share</button>
      </header>

      <NowPlaying state={state} offset={offset} base={base} token={token} act={act} />

      {isHost && <HostSettings state={state} base={base} token={token} act={act} />}

      <nav className="tabs">
        <button className={tab === 'queue' ? 'on' : ''} onClick={() => setTab('queue')}>
          Up next ({state.upNext.length})
        </button>
        <button className={tab === 'add' ? 'on' : ''} onClick={() => setTab('add')}>
          Add {state.me && !isHost && `(${state.me.pending}/${state.me.maxPending})`}
        </button>
        <button className={tab === 'people' ? 'on' : ''} onClick={() => setTab('people')}>
          People ({state.people.length})
        </button>
      </nav>

      {tab === 'add' && <AddSongs base={base} token={token} state={state} act={act} onAdded={() => {}} />}
      {tab === 'queue' && <Queue state={state} setState={setState} base={base} token={token} act={act} />}
      {tab === 'people' && <People state={state} base={base} token={token} act={act} />}

      {share && <ShareSheet code={code} name={state.name} onClose={() => setShare(false)} />}
      {toast && <div className={`toast ${toast.bad ? 'bad' : ''}`}>{toast.text}</div>}
    </main>
  );
}

// ---------------- party over ----------------

function Recap({ state }: { state: Snapshot }) {
  const r = state.recap!;
  return (
    <main className="center">
      <div className="label">Party’s over</div>
      <h1 className="big">{state.name}</h1>
      <p className="muted">
        {state.host ? 'You ended the party.' : 'The host ended the party.'} Thanks for the tunes.
      </p>
      <section className="now recap">
        <div className="stats">
          <div><b>{r.songsPlayed}</b><span>songs played</span></div>
          <div><b>{r.minutes}</b><span>minutes of music</span></div>
          <div><b>{r.people}</b><span>people</span></div>
        </div>
        {r.topDjs.length > 0 && (
          <>
            <h3>Top DJs</h3>
            <ul>
              {r.topDjs.map((d, i) => (
                <li key={d.name}>
                  <span className="pos">{i + 1}</span>
                  <div className="grow">{d.name}</div>
                  <span className="time">{d.songs} songs</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
      {state.history.length > 0 && (
        <>
          <h3>Last played</h3>
          <ul className="history">
            {state.history.slice(0, 5).map((h) => (
              <li key={h.id}>
                <div className="grow">
                  <div className="title">{h.song.title}</div>
                  <div className="artist">{h.song.artist} · {h.by}</div>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      <p><a className="button primary" href="/">Start a new party</a></p>
    </main>
  );
}

// ---------------- now playing ----------------

function NowPlaying({ state, offset, base, token, act }: { state: Snapshot; offset: number; base: string; token: string; act: Act }) {
  const now = useNow();
  const np = state.nowPlaying;
  if (!np) return <section className="now empty">Nothing playing. Add a song to start the party.</section>;
  const since = np.paused ? 0 : ((now - offset - state.serverNow) / 1000) * state.speed;
  const elapsed = Math.min(np.song.durationS, np.elapsedS + since);
  return (
    <section className="now">
      <div className="label">{np.paused ? 'Paused' : 'Now playing'}</div>
      <div className="title big">{np.song.title}</div>
      <div className="artist">
        {np.song.artist} · added by <b>{np.mine ? 'you' : np.by}</b>
      </div>
      <div className="bar">
        <div style={{ width: `${(elapsed / np.song.durationS) * 100}%` }} />
      </div>
      <div className="times">
        <span>{mmss(elapsed)}</span>
        <span>{mmss(np.song.durationS)}</span>
      </div>
      <div className="row">
        <button className={np.liked ? 'on' : ''} onClick={() => act(() => api(`${base}/vote`, token, { body: { kind: 'like' } }))}>
          ♥ {np.likes}
        </button>
        {state.host ? (
          <>
            <button onClick={() => act(() => api(`${base}/host/pause`, token, { body: { paused: !np.paused } }))}>
              {np.paused ? '▶ Resume' : '❚❚ Pause'}
            </button>
            <button className="warn" onClick={() => act(() => api(`${base}/host/skip`, token, { body: {} }), 'Skipped')}>
              ⏭ Skip
            </button>
          </>
        ) : (
          <button className={np.votedSkip ? 'on warn' : ''} onClick={() => act(() => api(`${base}/vote`, token, { body: { kind: 'skip' } }))}>
            Vote skip {np.skipVotes}/{np.skipNeeded}
          </button>
        )}
      </div>
    </section>
  );
}

// ---------------- queue with drag to reorder ----------------

/**
 * Spotify-style: grab the ⠿ handle and drag. The host can drag any song; a guest can drag
 * their own songs (the server keeps everyone else's spots). The move is applied locally
 * right away and the server's next snapshot confirms or corrects it.
 */
function Queue({
  state,
  setState,
  base,
  token,
  act,
}: {
  state: Snapshot;
  setState: (s: Snapshot) => void;
  base: string;
  token: string;
  act: Act;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const [drag, setDrag] = useState<{ id: string; startY: number; y: number; target: number } | null>(null);
  const rows = state.upNext;
  const canMove = (r: QueueRow) => state.host || r.mine;

  const targetFor = (y: number, fromIdx: number) => {
    const els = [...(listRef.current?.querySelectorAll<HTMLLIElement>('li[data-id]') ?? [])];
    let t = 0;
    els.forEach((el, i) => {
      const r = el.getBoundingClientRect();
      if (y > r.top + r.height / 2) t = i + 1;
    });
    // t is an insertion index in the full list; convert to the index after removing the dragged row
    return t > fromIdx ? t - 1 : t;
  };

  const drop = () => {
    if (!drag) return;
    const from = rows.findIndex((r) => r.id === drag.id);
    const to = drag.target;
    setDrag(null);
    if (from < 0 || to === from) return;
    const without = rows.filter((r) => r.id !== drag.id);
    const afterId = to === 0 ? null : without[to - 1].id;
    // Optimistic: show the new order now (the host's exact; a guest's may be adjusted by the server).
    setState({ ...state, upNext: [...without.slice(0, to), rows[from], ...without.slice(to)] });
    act(() => api(`${base}/queue/${drag.id}/move`, token, { body: { afterId } }));
  };

  const moveTo = (id: string, afterId: string | null) => act(() => api(`${base}/queue/${id}/move`, token, { body: { afterId } }));

  return (
    <section>
      <ul ref={listRef} className={drag ? 'dragging' : ''}>
        {rows.map((item, i) => {
          const dragging = drag?.id === item.id;
          const from = drag ? rows.findIndex((r) => r.id === drag.id) : -1;
          // show a drop line above the row the dragged song will land before
          const lineAbove = drag && !dragging && drag.target === (i > from ? i - 1 : i) && drag.target !== from;
          const lineBelow = drag && !dragging && i === rows.length - 1 && drag.target === rows.length - 1 && from !== rows.length - 1;
          return (
            <li
              key={item.id}
              data-id={item.id}
              className={`${item.mine ? 'mine' : ''} ${dragging ? 'lifted' : ''} ${lineAbove ? 'drop-above' : ''} ${lineBelow ? 'drop-below' : ''}`}
              style={dragging ? { transform: `translateY(${drag.y - drag.startY}px)` } : undefined}
            >
              {canMove(item) ? (
                <span
                  className="handle"
                  title="Drag to reorder"
                  onPointerDown={(e) => {
                    (e.target as HTMLElement).setPointerCapture(e.pointerId);
                    setDrag({ id: item.id, startY: e.clientY, y: e.clientY, target: i });
                  }}
                  onPointerMove={(e) => drag?.id === item.id && setDrag({ ...drag, y: e.clientY, target: targetFor(e.clientY, i) })}
                  onPointerUp={drop}
                  onPointerCancel={() => setDrag(null)}
                >
                  ⠿
                </span>
              ) : (
                <span className="pos">{i + 1}</span>
              )}
              <div className="grow">
                <div className="title">
                  {item.hostPlaced && <span className="tag">host pick</span>}
                  {item.song.title} {item.song.explicit && <span className="tag">E</span>}
                </div>
                <div className="artist">
                  {item.song.artist} · {item.mine ? 'you' : item.by}
                </div>
              </div>
              <span className="time">in {mmss(item.etaS / state.speed)}</span>
              {state.host && i > 0 && (
                <button className="small" title="Play next" onClick={() => moveTo(item.id, null)}>
                  ⇡ next
                </button>
              )}
              {(state.host || item.mine) && (
                <button className="small warn" title="Remove" onClick={() => act(() => api(`${base}/queue/${item.id}`, token, { method: 'DELETE' }), 'Removed')}>
                  ✕
                </button>
              )}
            </li>
          );
        })}
        {rows.length === 0 && <li className="empty">{state.autopilot ? 'Queue is empty. Autopilot keeps the music going.' : 'Queue is empty.'}</li>}
      </ul>
      {rows.some(canMove) && <p className="hint muted">Drag ⠿ to reorder{state.host ? '' : ' your songs'}.</p>}
      {state.history.length > 0 && (
        <>
          <h3>Recently played</h3>
          <ul className="history">
            {state.history.map((h) => (
              <li key={h.id}>
                <div className="grow">
                  <div className="title">{h.song.title}</div>
                  <div className="artist">
                    {h.song.artist} · {h.by}
                    {h.skipped && ' · skipped'}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

// ---------------- add songs ----------------

function AddSongs({ base, token, state, act, onAdded }: { base: string; token: string; state: Snapshot; act: Act; onAdded: () => void }) {
  const [q, setQ] = useState('');
  const [songs, setSongs] = useState<SearchSong[]>([]);
  useEffect(() => {
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      fetch(`${base}/songs?q=${encodeURIComponent(q)}`, { signal: ctrl.signal })
        .then((r) => r.json())
        .then((d) => setSongs(d.songs))
        .catch(() => {});
    }, 150);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [q, state.clean, base]);
  const full = !!state.me && state.me.pending >= state.me.maxPending;
  return (
    <section>
      {state.me?.blocked && <p className="err">The host paused your requests.</p>}
      {full && <p className="muted">You have {state.me!.maxPending} songs waiting. You can add more once one plays.</p>}
      <input type="search" placeholder="Search songs, artists, albums, genres" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      <ul>
        {songs.map((s) => {
          const why = s.blocked ? 'explicit' : s.tooLong ? `${Math.round(s.durationS / 60)} min` : s.filler ? 'interlude' : '';
          return (
            <li key={s.id} className={why ? 'dim' : ''}>
              <div className="grow">
                <div className="title">
                  {s.title} {s.explicit && <span className="tag">E</span>}
                </div>
                <div className="artist">
                  {s.artist} · {s.genre}
                  {s.versions > 1 && ` · ${s.versions} versions`}
                </div>
              </div>
              <span className="time">{mmss(s.durationS)}</span>
              <button
                className="small"
                disabled={!!why || full}
                title={why}
                onClick={() =>
                  act(async () => {
                    await api(`${base}/queue`, token, { body: { songId: s.id } });
                    onAdded();
                  }, `Added “${s.title}”`)
                }
              >
                {why || 'Add'}
              </button>
            </li>
          );
        })}
        {songs.length === 0 && <li className="empty">No results</li>}
      </ul>
    </section>
  );
}

// ---------------- people ----------------

function People({ state, base, token, act }: { state: Snapshot; base: string; token: string; act: Act }) {
  return (
    <section>
      <ul className="people">
        {state.people.map((g) => (
          <li key={g.id} className={g.id === state.me?.id ? 'mine' : ''}>
            <span className={`avatar ${g.online ? 'on' : ''}`}>{g.name.slice(0, 1).toUpperCase()}</span>
            <div className="grow">
              <div className="title">
                {g.name}
                {g.id === state.me?.id && ' (you)'} {g.role === 'host' && <span className="tag host">host</span>}
                {g.playingNow && <span className="tag live">♪ playing</span>}
              </div>
              <div className="artist">
                {g.online ? 'here' : 'away'} · {g.waiting} waiting · {mmss(g.airtimeS)} played
                {g.blocked && ' · blocked'}
              </div>
            </div>
            {state.host && g.role !== 'host' && (
              <button className={`small ${g.blocked ? '' : 'warn'}`} onClick={() => act(() => api(`${base}/host/block/${g.id}`, token, { body: { blocked: !g.blocked } }))}>
                {g.blocked ? 'unblock' : 'block'}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

// ---------------- host ----------------

function HostSettings({ state, base, token, act }: { state: Snapshot; base: string; token: string; act: Act }) {
  return (
    <section className="host-panel row">
      <label>
        <input type="checkbox" checked={state.clean} onChange={(e) => act(() => api(`${base}/host/clean`, token, { body: { on: e.target.checked } }))} /> Clean mode
      </label>
      <label>
        <input type="checkbox" checked={state.autopilot} onChange={(e) => act(() => api(`${base}/host/autopilot`, token, { body: { on: e.target.checked } }))} /> Autopilot
      </label>
      <button
        className="small warn end"
        onClick={() => {
          if (confirm(`End ${state.name} for everyone? The music stops and the queue is cleared.`))
            act(() => api(`${base}/host/close`, token, { body: {} }));
        }}
      >
        End party
      </button>
    </section>
  );
}

function ShareSheet({ code, name, onClose }: { code: string; name: string; onClose: () => void }) {
  const [url, setUrl] = useState(`${location.protocol}//${location.host}/p/${code}`);
  const [qr, setQr] = useState('');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!['localhost', '127.0.0.1'].includes(location.hostname)) return;
    fetch('/api/info')
      .then((r) => r.json())
      .then((d) => d.lanHost && setUrl(`${location.protocol}//${d.lanHost}:${location.port}/p/${code}`))
      .catch(() => {});
  }, [code]);
  useEffect(() => {
    QRCode.toDataURL(url, { margin: 1, width: 360 }).then(setQr);
  }, [url]);
  return (
    <div className="sheet" onClick={onClose}>
      <div className="sheet-body" onClick={(e) => e.stopPropagation()}>
        <h3>Invite people to {name}</h3>
        {qr && <img src={qr} alt="QR code to join" />}
        <div className="mono">{url}</div>
        <div className="row">
          <button
            className="primary"
            onClick={async () => {
              if (typeof navigator.share === 'function') await navigator.share({ title: name, url }).catch(() => {});
              else setCopied(await copyText(url));
            }}
          >
            {copied ? 'Copied' : 'Copy link'}
          </button>
          <button onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}
