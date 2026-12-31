# Naung

A fictional-store demo with a public chat frontend on GitHub Pages and a chat backend on Biznet NEO. The web chat and Delta Chat group share one public conversation, with separate fictional character bot accounts and sandbox-only checkout.

- **Frontend:** https://vanipy.com/naung/ (GitHub Pages, `main/docs`)
- **Backend:** https://irvan.app.neoapp.id/ (Biznet NEO). It owns the public chat data, Delta Chat relay, bot replies and sandbox shop.
- **Uptime probe:** `.github/workflows/uptime.yml` runs `scripts/uptime.mjs` every 6 hours; results land in `docs/data/uptime.json` (moved into this repo 2026-12-01).
- **Public data snapshot:** `scripts/snapshot-public.mjs`, run daily by `.github/workflows/snapshot.yml`, exports the public conversation, catalogue and bot identity to `archive/live/`. The backend has no durable volume, so this repo is the copy that outlives a pod replacement.
- **Public chat API:** `GET /api/visitor/messages` and `POST /api/visitor/send` on the NEO host. The Pages frontend uses cross-origin requests to these routes.

The Pages frontend renders the live fictional catalog, stock, Delta Chat bot status and public invite, archived public conversation, and server details from read-only JSON routes. Its backend base URL is configured once in `docs/index.html`. Sandbox checkout runs on Pages; the NEO host keeps the backend APIs, Delta Chat bot and payment notifications. Human-facing NEO paths redirect permanently to their matching Pages sections. Existing bot-issued NEO checkout links redirect with order details preserved.

### The Delta Chat core and client come from senyap

Both halves of the Delta Chat stack are built from [senyap](https://github.com/irvan-putra/senyap), the fork of chatmail/core this project follows, and both are fetched at install time and checked against a pinned sha256:

- `scripts/fetch-rpc-server.mjs` (postinstall) installs the `deltachat-rpc-server` binary into `bin/`, from the `rpc-server-musl-20261124-1232` release.
- `scripts/fetch-rpc-client.mjs` (preinstall) installs the `@deltachat/jsonrpc-client` package into `vendor/deltachat-jsonrpc-client`, from the `jsonrpc-client-20261226-0122` release. `package.json` points at that directory through `file:` and `overrides`, so the client the app uses and the one inside `@deltachat/stdio-rpc-server` are the same fork build rather than whatever the npm registry has.

An install fails rather than falling back when either download or checksum does not match. To move to a newer core, change the URL and sha256 in both scripts and the release tags named above.

### Payment status checks

Midtrans notifications (`POST /api/pay/notification`, signature-verified) are the primary source of order state. Provider status reads only fill gaps: a verified answer is cached per order for 30 seconds and shared by every reader, concurrent reads of one order share one provider request, and failed provider reads back off per order (15 seconds doubling to a 5-minute cap) until a notification or a later successful read resets it. The 5-second checkout poll and the 15-second reconcile loop therefore stop causing repeated provider requests.

The visitor chat and linked Delta Chat group are public, not private. Do not enter secrets or personal payment details. Instinct stand-in replies are checked about once a day and can take about a day. Posts made only in the Delta Chat group can be missed.

### Cross-origin visitor and Pages read APIs

The intended browser origin is exactly `https://vanipy.com`. The backend returns CORS headers for that origin on visitor APIs and read-only Pages APIs. Pages read APIs are GET-only with OPTIONS preflight; checkout/order creation and payment status do not receive cross-origin access. CORS is not authentication, so the visitor write endpoint also enforces message length, request-body size, a 2-second minimum interval, a per-IP hourly cap, and a service-wide hourly cap. It accepts URL-encoded text and returns JSON instead of redirecting. Legacy human-facing NEO pages return permanent redirects to the corresponding Pages section; APIs and bot POST routes stay on NEO.

The current rate limiter is in-memory and per process; it resets on restart and is not a substitute for a provider-level abuse/WAF limit. The code defaults to the socket peer address for per-IP limits. `NAUNG_TRUST_PROXY_XFF=true` is an opt-in to use the first `X-Forwarded-For` value; only set it after confirming NEO ingress strips client-supplied forwarding headers and sets its own. Until then, clients may share the proxy socket key, so the per-IP allowance can apply to all visitors behind that proxy.

## Host configuration

The service reads its configuration from environment variables set on the NEO App. Only the names are recorded here; every value lives in the NEO portal, and the secret ones have no copy in this repo. Recreating the app means setting these again.

| Variable                                                 | What it does                                                                                   |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `PORT`                                                   | Port the service listens on.                                                                   |
| `PUBLIC_BASE_URL`                                        | Public base for bot-issued checkout links; defaults to the NEO host.                           |
| `DC_DEMO_PUBLIC=1`                                       | Opens the Delta Chat demo pages without a password.                                            |
| `DC_DEMO_PASSWORD`                                       | HTTP Basic gate for those pages when public mode is off. Secret.                               |
| `DELTA_CHAT_RPC_SERVER`                                  | Points at an already-running core instead of the bundled binary.                               |
| `FENRIR_API_KEY`                                         | AI replies. Secret.                                                                            |
| `FENRIR_BASE_URL`, `FENRIR_MODEL`, `FENRIR_MAX_REQUESTS` | AI endpoint, model and request cap.                                                            |
| `MIDTRANS_SERVER_KEY`                                    | Sandbox server key, used to verify payment notifications. Secret.                              |
| `MIDTRANS_CLIENT_KEY`                                    | Sandbox client key, public by design (Snap JS).                                                |
| `NAUNG_DATA_DIR`                                         | Private state directory outside the source tree. Without it nothing persists across a restart. |
| `NAUNG_BUNDLED_HISTORY=1`                                | Imports the committed seed into a fresh state directory.                                       |
| `NAUNG_HISTORY_SEED_PATH`                                | Imports a private seed instead of the bundled one.                                             |
| `NAUNG_OWNER_CONTACT_INVITE`                             | Owner contact invite for the group auto-add. Secret.                                           |
| `NAUNG_TRUST_PROXY_XFF=true`                             | Trusts the first `X-Forwarded-For` value for per-IP limits.                                    |
| `NAUNG_NATIVE_TEST_DIR`                                  | Test-only scratch directory.                                                                   |

Every value lives only on the NEO project, and NEO treats the secret ones as write-only: an agent can list the names but cannot read the values, and only the owner can reveal one in the portal. So each secret has a written recovery path rather than a stored copy, and every one of them can be regenerated:

- `FENRIR_API_KEY`: from his Fenrir account, which issued the key.
- `MIDTRANS_SERVER_KEY` and `MIDTRANS_CLIENT_KEY`: from the Midtrans dashboard, sandbox environment, where he manages the merchant keys.
- `DC_DEMO_PASSWORD`: by reset; he sets a new one on the project.
- `NAUNG_OWNER_CONTACT_INVITE`: from his own ArcaneChat profile, a fresh invite for the owner account.

He sets all five, not an agent.

## Public data snapshot

`scripts/snapshot-public.mjs` exports what the service publishes and nothing else: the public web conversation, the catalogue with stock, and the public bot identity (addresses, group invite, flags), into `archive/live/`. `.github/workflows/snapshot.yml` runs it daily and commits the result, so the public conversation outlives the backend. The script only GETs the same read-only routes the Pages frontend uses; it never posts, never restarts the service, and never reads a private route.

Three things it cannot capture, because no public route exposes them: orders, reservations and payment events (the Midtrans sandbox dashboard is their only record, and a paid order shows up here as lower stock), private 1:1 chats and messages posted only in the group, and the native account databases and keys. `archive/live/README.md` has the details and the limits.

`NAUNG_DATA_DIR` is `/tmp/naung-ephemeral` and the service runs with no volume, so the private state directory is the container's own `/tmp`. A pod replacement takes the chat, the stock and the bot identity with it, which is what happened on 18 December 2026. A volume was tried before and blocked deploys, so it stays off; the daily snapshot is the copy that survives the replacement.

## Private storage

Set `NAUNG_DATA_DIR` to a private mounted directory outside this source tree. The app stores public conversation records, catalog/stock/orders, original message references, native account databases and the original published group invite there. Native keys and state must never be committed or served as static files. The process holds an OS `flock` writer lock for its lifetime. Missing or corrupt saved state fails closed.

Configuring a directory or volume is not proof that a hosting provider retains it through restart/redeploy. This repository's local checks do not certify hosted durability.

### NEO App persistent-volume billing (learned 2026-11-23)

A persistent volume attached to the original NEO App deployment kept accruing disk charges on its own meter. The fix was to clone the app into a new project configured without a volume, repoint irvan.app.neoapp.id to the new service, then delete the old service. Verification at 10:34 WIB the same day: the old service's disk line stayed frozen at 17 GB-hours (Rp68) after deletion, and the new app shows no storage line at all, so storage billing genuinely stopped rather than sitting as a pending deletion. After any storage change, verify the provider's usage lines directly; deleting a service alone is not proof that its disk charges have stopped.

## Later group members

For each arrival, the app uses Delta Chat's original-message resend across the three bot accounts, limited to the latest 100 eligible bot-owned public-group messages. These preserve the original senders and let clients that already have them deduplicate. Pending originals retry on the next check. Private chats are never scanned.

Delta Chat does not let a bot resend another human's originals. Native human public messages are therefore provided to a newcomer in a separate, clearly labelled historical transcript, not reposted into the group. This transcript uses only public-native-message records, with display names explicitly described as self-reported. Previously served recipients are retained with private state to avoid repeat transcripts after restart.

## Optional owner group addition

`NAUNG_OWNER_CONTACT_INVITE` accepts a privately configured owner contact QR link. The app uses its secure-join key-contact, keeps encryption intact, and adds only that account to its public group. Do not put the link in source or logs. An offline contact handshake is reported as pending without taking the demo offline. Status exposes booleans only, not the contact link.

## Checks

`node --test pay.test.cjs shared-room.test.cjs character-team.test.cjs public-replay.test.cjs persistence.test.cjs persistence-server-test.cjs`

`node character-native-test.cjs` performs a real local native-core test with mocked AI. It checks three actual bot senders, later-member replay without duplicate old-member replies, a newcomer-only human public-history transcript, private-message exclusion, and the one-call/no-loop guards. It uses synthetic chatmail accounts and no model credit.

### Speaker attribution and chat time

Chat records now carry trusted origin/speaker metadata rather than inferring
bot authority from a participant's display name. Other speakers' history is
quoted room context. Reply labels are owned by the selected native sender,
not generated transcript headers. Native group delivery is awaited and a
pending/failed status is visible on the web if delivery does not succeed.

Chat time is rendered in Asia/Jakarta with a WIB label, independent of the
host timezone. New public records retain an ISO timestamp; known legacy
UTC HH:MM records are converted for display without rewriting saved history.
Delta Chat handset timestamps remain under the handset client's own settings.

---

## Roadmap

One line per open item, and the line points at the issue that carries it.

- **The bot's own dependencies.** Vendor senyap's TypeScript bindings instead of taking them from npm (#1).
- **The coverage gate.** Lines and functions at 100 with branches short in server.js, pay.js and dc.js (#3); the gate prints a figure and publishes no point (#4).
- **Mutation testing.** The gate, the weekly run and the first measurement (#2).

Built with AI assistance (Instinct and others). Not everything has been reviewed by Irvan.
