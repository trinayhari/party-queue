# Architecture

Drawn with [Diagrammar](https://github.com/trinayhari/diagrammar) from the `.dg` sources in [diagrams/](diagrams/) (`npx diagrammar render docs/diagrams/system.dg -o docs/diagrams/system.png`).

## System

![System](diagrams/system.png)

## One write through the QueueService

![Write path](diagrams/write-path.png)

<details><summary>Same thing as Mermaid</summary>

```mermaid
flowchart LR
  Host[Host browser<br/>created the party] --> Web[Vite + React<br/>proxies /api]
  Guests[Guest phones x30<br/>via /p/CODE link] --> Web
  Web -- "commands + opId" --> API[Hono REST]
  API -- exec --> S1
  subgraph QS[QueueService: single writer per party]
    S1[1. opId seen? return first result] --> S2[2. Party rules<br/>fair insert, move X after Y, caps, dedupe]
    S2 --> S3[3. version++]
    S3 --> S4[4. append op log + atomic snapshot]
    S4 --> S5[5. notify subscribers]
    Clock[Player clock 250ms] -- tick --> S1
  end
  S4 --> Disk[(data/parties/CODE.json + CODE.log)]
  S5 -- "latest snapshot, at most 5/s" --> SSE[SSE /events]
  SSE -- live state --> Web
```

</details>

## Why writes don't get lost

| Risk with 30 people adding at once | What handles it |
| --- | --- |
| Two adds read the same queue and one overwrites the other | `QueueService.exec` runs each command synchronously (validate → mutate → version++ → persist → publish). Node runs one at a time, so the second add sees the first. No read-modify-write across an `await`. |
| A phone on bad wifi retries and the song gets added twice | Every write carries an `opId`; the service remembers the last 2,000 per party and returns the original result on a retry. |
| Two people reorder at once, each from a slightly stale screen | Moves are intent-based ("put X after Y"), not index-based, so a move still lands where the person meant. If Y is gone, it's refused with 409 and the phone gets fresh state. |
| Server crashes right after saying "Added" | Each commit appends to `CODE.log` and atomically replaces `CODE.json` (write tmp + rename) before the reply. Restart reloads every party. |
| A phone shows an older state after a newer one | Every commit bumps `version`; snapshots carry it and the client ignores anything older. Pushes are coalesced to ≤5/s and always send the latest. |

## Roles

- **Host**: whoever created the party (`POST /api/parties`). Skip, pause, remove any song, drag any song anywhere ("host pick"), block a guest, clean mode, autopilot.
- **Guest**: joins through the share link. Add (3 waiting max, 4s cooldown), remove own, drag own songs (only among the spots their songs already hold, so they can't jump anyone), vote skip, like.

## Scaling past one laptop

The service is the seam: swap the in-process single writer for a per-party actor (e.g. a Durable Object, or a Redis stream consumer keyed by party code), keep the same command/version/opId contract, and fan out snapshots through pub/sub.
