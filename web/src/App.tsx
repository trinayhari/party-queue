import { useEffect, useState } from 'react';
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

const mmss = (s: number) => {
  s = Math.max(0, Math.round(s));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// Host token arrives once as ?host=..., then lives in localStorage and leaves the URL.
const params = new URLSearchParams(location.search);
if (params.get('host')) {
  localStorage.setItem('hostToken', params.get('host')!);
  history.replaceState(null, '', location.pathname);
}
const hostToken = localStorage.getItem('hostToken') ?? '';

function useSession() {
  const [token, setToken] = useState(() => localStorage.getItem('guestToken') ?? '');
  const save = (t: string) => {
    localStorage.setItem('guestToken', t);
    setToken(t);
  };
  return { token, save };
}

async function api<T = unknown>(path: string, token: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const r = await fetch(path, {
    method: init?.method ?? (init?.body ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', 'x-guest-token': token, 'x-host-token': hostToken },
    body: init?.body ? JSON.stringify(init.body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error ?? `Request failed (${r.status})`);
  return data as T;
}

/** Live party state over SSE; EventSource reconnects by itself when wifi blips. */
function useParty(token: string) {
  const [state, setState] = useState<Snapshot | null>(null);
  const [offset, setOffset] = useState(0);
  const [live, setLive] = useState(false);
  useEffect(() => {
    // EventSource gives up for good on a non-200 (a 502 while the server restarts), and a
    // half-dead phone connection can hang silently. So: reconnect ourselves, and treat
    // 25s without a message (server pings every 10s) as dead.
    let es: EventSource | null = null;
    let lastMsg = Date.now();
    let retry: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const open = () => {
      es?.close();
      lastMsg = Date.now();
      es = new EventSource(`/api/events?t=${encodeURIComponent(token)}&h=${encodeURIComponent(hostToken)}`);
      es.addEventListener('ping', () => (lastMsg = Date.now()));
      es.addEventListener('state', (e) => {
        lastMsg = Date.now();
        const s = JSON.parse((e as MessageEvent).data) as Snapshot;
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
    const watchdog = setInterval(() => {
      if (Date.now() - lastMsg > 25000) open();
    }, 5000);
    const onVisible = () => document.visibilityState === 'visible' && Date.now() - lastMsg > 5000 && open();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      closed = true;
      es?.close();
      clearTimeout(retry);
      clearInterval(watchdog);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [token]);
  return { state, offset, live };
}

function useNow(ms = 250) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function App() {
  const { token, save } = useSession();
  const { state, offset, live } = useParty(token);
  const [tab, setTab] = useState<'queue' | 'add'>('queue');
  const [toast, setToast] = useState<{ text: string; bad?: boolean } | null>(null);

  const say = (text: string, bad = false) => {
    setToast({ text, bad });
    setTimeout(() => setToast(null), 3000);
  };
  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn();
      if (ok) say(ok);
    } catch (e) {
      say((e as Error).message, true);
    }
  };

  // Token from a party that no longer knows us (state file wiped): rejoin.
  const isHost = !!state?.host;
  const needsJoin = !isHost && (!token || (state && !state.me));

  if (needsJoin) return <Join onJoined={save} />;
  if (!state) return <main className="center muted">Connecting…</main>;

  return (
    <main>
      <header>
        <h1>aux</h1>
        <span className={`pill ${live ? 'live' : ''}`}>{live ? `● ${state.online} here` : 'reconnecting…'}</span>
        {state.clean && <span className="pill">clean mode</span>}
        {isHost && <span className="pill host">host</span>}
      </header>

      <NowPlaying state={state} offset={offset} token={token} act={act} isHost={isHost} />

      {isHost && <HostPanel state={state} act={act} />}

      {!isHost || state.me ? (
        <nav className="tabs">
          <button className={tab === 'queue' ? 'on' : ''} onClick={() => setTab('queue')}>
            Up next ({state.upNext.length})
          </button>
          <button className={tab === 'add' ? 'on' : ''} onClick={() => setTab('add')}>
            Add a song {state.me && `(${state.me.pending}/${state.me.maxPending})`}
          </button>
        </nav>
      ) : null}

      {tab === 'add' && state.me ? (
        <AddSongs token={token} state={state} act={act} onAdded={() => setTab('queue')} />
      ) : (
        <Queue state={state} token={token} isHost={isHost} act={act} />
      )}

      {toast && <div className={`toast ${toast.bad ? 'bad' : ''}`}>{toast.text}</div>}
    </main>
  );
}

function Join({ onJoined }: { onJoined: (t: string) => void }) {
  const [name, setName] = useState(localStorage.getItem('lastName') ?? '');
  const [err, setErr] = useState('');
  return (
    <main className="center">
      <h1 className="big">aux</h1>
      <p className="muted">Add songs to the party queue. No account, just a name.</p>
      <form
        className="join"
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            const r = await api<{ token: string }>('/api/join', '', { body: { name } });
            localStorage.setItem('lastName', name);
            onJoined(r.token);
          } catch (e) {
            setErr((e as Error).message);
          }
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" maxLength={24} autoFocus />
        <button type="submit">Join</button>
      </form>
      {err && <p className="err">{err}</p>}
    </main>
  );
}

type Act = (fn: () => Promise<unknown>, ok?: string) => Promise<void>;

function NowPlaying({ state, offset, token, act, isHost }: { state: Snapshot; offset: number; token: string; act: Act; isHost: boolean }) {
  const now = useNow();
  const np = state.nowPlaying;
  if (!np) return <section className="now empty">Nothing playing. Add a song to start the party.</section>;
  const since = np.paused ? 0 : ((now - offset - state.serverNow) / 1000) * state.speed;
  const elapsed = Math.min(np.song.durationS, np.elapsedS + since);
  const pct = (elapsed / np.song.durationS) * 100;
  return (
    <section className="now">
      <div className="label">{np.paused ? 'Paused' : 'Now playing'}</div>
      <div className="title big">{np.song.title}</div>
      <div className="artist">
        {np.song.artist} · added by <b>{np.mine ? 'you' : np.by}</b>
      </div>
      <div className="bar">
        <div style={{ width: `${pct}%` }} />
      </div>
      <div className="times">
        <span>{mmss(elapsed)}</span>
        <span>{mmss(np.song.durationS)}</span>
      </div>
      {state.me && (
        <div className="row">
          <button className={np.liked ? 'on' : ''} onClick={() => act(() => api('/api/vote', token, { body: { kind: 'like' } }))}>
            ♥ {np.likes}
          </button>
          <button
            className={np.votedSkip ? 'on warn' : ''}
            onClick={() => act(() => api('/api/vote', token, { body: { kind: 'skip' } }))}
          >
            Vote skip {np.skipVotes}/{np.skipNeeded}
          </button>
        </div>
      )}
      {isHost && (
        <div className="row">
          <button onClick={() => act(() => api('/api/host/pause', token, { body: { paused: !np.paused } }))}>
            {np.paused ? '▶ Resume' : '❚❚ Pause'}
          </button>
          <button className="warn" onClick={() => act(() => api('/api/host/skip', token, { body: {} }), 'Skipped')}>
            ⏭ Skip
          </button>
        </div>
      )}
    </section>
  );
}

function Queue({ state, token, isHost, act }: { state: Snapshot; token: string; isHost: boolean; act: Act }) {
  return (
    <section>
      <ul>
        {state.upNext.map((item, i) => (
          <li key={item.id} className={item.mine ? 'mine' : ''}>
            <span className="pos">{i + 1}</span>
            <div className="grow">
              <div className="title">
                {item.pinned && <span className="tag">pinned</span>}
                {item.song.title} {item.song.explicit && <span className="tag">E</span>}
              </div>
              <div className="artist">
                {item.song.artist} · {item.mine ? 'you' : item.by}
              </div>
            </div>
            <span className="time">in {mmss(item.etaS / state.speed)}</span>
            {isHost && (
              <button className="small" title="Play next" onClick={() => act(() => api(`/api/host/pin/${item.id}`, token, { body: {} }))}>
                {item.pinned ? 'unpin' : '⇡'}
              </button>
            )}
            {(isHost || item.mine) && (
              <button className="small warn" title="Remove" onClick={() => act(() => api(`/api/queue/${item.id}`, token, { method: 'DELETE' }), 'Removed')}>
                ✕
              </button>
            )}
          </li>
        ))}
        {state.upNext.length === 0 && (
          <li className="empty">{state.autopilot ? 'Queue is empty. Autopilot keeps the music going.' : 'Queue is empty.'}</li>
        )}
      </ul>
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

function AddSongs({ token, state, act, onAdded }: { token: string; state: Snapshot; act: Act; onAdded: () => void }) {
  const [q, setQ] = useState('');
  const [songs, setSongs] = useState<SearchSong[]>([]);
  useEffect(() => {
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      fetch(`/api/songs?q=${encodeURIComponent(q)}`, { signal: ctrl.signal })
        .then((r) => r.json())
        .then((d) => setSongs(d.songs))
        .catch(() => {});
    }, 150);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [q, state.clean]);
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
                    await api('/api/queue', token, { body: { songId: s.id } });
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

function HostPanel({ state, act }: { state: Snapshot; act: Act }) {
  const [joinUrl, setJoinUrl] = useState(`${location.protocol}//${location.host}/`);
  const [qr, setQr] = useState('');
  const [open, setOpen] = useState(true);
  useEffect(() => {
    if (!['localhost', '127.0.0.1'].includes(location.hostname)) return;
    fetch('/api/info')
      .then((r) => r.json())
      .then((d) => d.lanHost && setJoinUrl(`${location.protocol}//${d.lanHost}:${location.port}/`))
      .catch(() => {});
  }, []);
  useEffect(() => {
    QRCode.toDataURL(joinUrl, { margin: 1, width: 240 }).then(setQr);
  }, [joinUrl]);
  return (
    <section className="host-panel">
      <div className="row between">
        <h3>Host controls</h3>
        <button className="small" onClick={() => setOpen(!open)}>{open ? 'hide' : 'show'}</button>
      </div>
      {open && (
        <>
          <div className="qr">
            {qr && <img src={qr} alt="Join QR code" />}
            <div>
              <div className="muted">Scan to join</div>
              <div className="mono">{joinUrl}</div>
              <label>
                <input type="checkbox" checked={state.clean} onChange={(e) => act(() => api('/api/host/clean', '', { body: { on: e.target.checked } }))} /> Clean mode (no explicit)
              </label>
              <label>
                <input type="checkbox" checked={state.autopilot} onChange={(e) => act(() => api('/api/host/autopilot', '', { body: { on: e.target.checked } }))} /> Autopilot when queue is empty
              </label>
            </div>
          </div>
          <h3>Guests ({state.guests?.length ?? 0})</h3>
          <ul className="guests">
            {state.guests?.map((g) => (
              <li key={g.id}>
                <span className={`dot ${g.online ? 'on' : ''}`} />
                <div className="grow">
                  {g.name}
                  <div className="artist">
                    {mmss(g.airtimeS)} played · {g.pending} waiting
                  </div>
                </div>
                <button className={`small ${g.blocked ? '' : 'warn'}`} onClick={() => act(() => api(`/api/host/block/${g.id}`, '', { body: { blocked: !g.blocked } }))}>
                  {g.blocked ? 'unblock' : 'block'}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
