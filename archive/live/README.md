# Live public snapshot

Exported from the running service by `scripts/snapshot-public.mjs`, daily by
`.github/workflows/snapshot.yml`. Written at his ask on 22 December 2026:
"check the data and make sure everything exported into naung repo". The backend
runs on a NEO App without a durable volume, and a pod replacement on 18 December
2026 already started a fresh runtime, so anything the service held and this repo
did not is gone. This directory is the copy that survives that.

Unlike `archive/2026-11-23/`, which is a one-time capture of a page that no
longer exists, this directory is updated in place. Git history is the archive:
each commit holds the state at that run.

## What is here

- `chats/web-thread.json`: the public web conversation, oldest first, merged
  across runs and deduplicated by sender, timestamp and text. Each run reads the
  latest 20 messages the API returns and merges them in, so the file keeps
  messages the API window has already dropped.
- `catalog.json`: the fictional catalogue with the stock and available counts
  the service reports.
- `deltachat-status.json`: the public bot identity the site publishes so
  visitors can join: bot and character addresses, the group invite, the core
  version and the on/off flags. The invite rotates whenever the service gets a
  new native identity, which it does on every pod replacement.
- `state.json`: which runtime produced the last run (state id, pod, start time),
  the counts, and the source URLs. A changed `stateId` means the service was
  replaced, not merely restarted.

## What is deliberately not here

- Private 1:1 Delta Chat messages, and any group message that was never
  published on the web thread. Neither is on a public route.
- Native account databases and keys, `.env` values, and the Midtrans server key.
  These never leave the service, and the seed's own note already forbids
  publishing keys or configuration.
- Orders, reservations and payment events. No public route lists them, so they
  cannot be exported from outside; the Midtrans sandbox dashboard is their only
  record. Stock in `catalog.json` is the visible trace: a paid order lowers it.
- `inviteSvg`, because it is the QR encoding of the `invite` string already
  stored.

## Limits worth knowing

- The messages route returns the latest 20 only. A day with more than 20 new
  messages would lose the middle of that day; `state.json` flags a full window.
  The demo's traffic has been a handful of messages a week.
- A message the service never published on the web thread (posted only in the
  Delta Chat group) is not exported by this route at all.
- The private state directory is `/tmp/naung-ephemeral` on a service with no volume, so nothing survives a pod replacement: chat, stock and bot identity all reset. This directory and git history are what carry the public data across one.
- The service holds up to 100 web messages in memory. A restart before a
  snapshot run can therefore drop messages older than the 20 the API exposes.
  The daily run is what keeps that window from mattering.
