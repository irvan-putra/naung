// Public data snapshot for the naung demo, exported into this repo so the
// public conversation, the catalogue and the public bot identity survive the
// backend. His ask, 2026-12-22: "check the data and make sure everything
// exported into naung repo". The backend is a NEO App with no durable volume,
// and a pod replacement has already taken one runtime's chat with it; the repo
// is the copy that outlives it.
//
// Read-only: this script only GETs the same public read APIs the Pages
// frontend uses, and writes files under archive/live/. It never posts, never
// restarts the service, and never touches a private route, an order or a key.
// No dependencies; Node >= 20.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const BACKEND = "https://irvan.app.neoapp.id";
const DIR = "archive/live";
const MESSAGES = DIR + "/chats/web-thread.json";
const CATALOG = DIR + "/catalog.json";
const STATUS = DIR + "/deltachat-status.json";
const STATE = DIR + "/state.json";
const MAX_MESSAGES = 5000;      // bound the file; oldest are dropped first
const API_MESSAGE_WINDOW = 20;  // /api/visitor/messages returns the latest 20

const wibNow = () => {
  const s = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Jakarta", hour12: false });
  return s.replace(" ", "T") + "+07:00";
};

async function getJson(path) {
  const url = BACKEND + path;
  const r = await fetch(url, { redirect: "manual", headers: { "user-agent": "naung-snapshot" }, signal: AbortSignal.timeout(20000) });
  if (r.status !== 200) throw new Error(path + " answered " + r.status);
  const body = await r.text();
  return { url, json: JSON.parse(body), body };
}

// Public bot identity only. inviteSvg is the QR encoding of the same invite
// string, so it is not stored twice; account databases and keys never leave
// the service and are not part of any public route.
function publicStatus(s) {
  return {
    botAddress: s.botAddress, characters: s.characters, invite: s.invite,
    coreVersion: s.coreVersion, coreSource: s.coreSource, chatCount: s.chatCount,
    echoed: s.echoed, configured: s.configured, messagingEnabled: s.messagingEnabled,
    publicMode: s.publicMode, fenrirEnabled: s.fenrirEnabled,
    ownerAutoAdded: s.ownerAutoAdded, sharedGroupLinked: s.sharedGroupLinked,
  };
}

const keyOf = (m) => [m.from ?? "", m.timestamp ?? "", m.time ?? "", m.text ?? ""].join("\u0000");
const timeOf = (m) => (typeof m.timestamp === "string" ? m.timestamp : "");

function mergeMessages(existing, incoming) {
  const byKey = new Map();
  for (const m of existing) byKey.set(keyOf(m), m);
  let added = 0;
  for (const m of incoming) {
    const k = keyOf(m);
    if (!byKey.has(k)) added += 1;
    byKey.set(k, m);           // same message again: keep the newer delivery state
  }
  const all = [...byKey.values()].sort((a, b) => (timeOf(a) < timeOf(b) ? -1 : timeOf(a) > timeOf(b) ? 1 : 0));
  const trimmed = all.length > MAX_MESSAGES ? all.slice(all.length - MAX_MESSAGES) : all;
  return { messages: trimmed, added, dropped: all.length - trimmed.length };
}

let code = 0;
const ranAt = wibNow();
try {
  const info = await getJson("/api/server-info");
  const thread = await getJson("/api/visitor/messages");
  const catalog = await getJson("/api/pay/catalog");
  const status = await getJson("/api/deltachat/status");
  const history = await getJson("/api/history");

  let existing = [];
  try { existing = JSON.parse(readFileSync(MESSAGES, "utf8")).messages || []; } catch { existing = []; }
  const incoming = Array.isArray(thread.json.messages) ? thread.json.messages.slice().reverse() : [];
  const merged = mergeMessages(existing, incoming);

  mkdirSync(DIR + "/chats", { recursive: true });
  writeFileSync(MESSAGES, JSON.stringify({
    count: merged.messages.length,
    firstTimestamp: timeOf(merged.messages[0] || {}) || null,
    lastTimestamp: timeOf(merged.messages[merged.messages.length - 1] || {}) || null,
    note: "Public web thread, oldest first, merged across runs and deduplicated by sender, timestamp and text. Public by design; never private 1:1 messages.",
    messages: merged.messages,
  }, null, 2) + "\n");

  writeFileSync(CATALOG, JSON.stringify({
    note: "Catalogue and stock as the service reports them. Orders, reservations and payment events are not exposed on any public route and are not captured here.",
    items: catalog.json,
  }, null, 2) + "\n");

  writeFileSync(STATUS, JSON.stringify({
    note: "Public bot identity, published by the site itself so visitors can join the group. Rotates whenever the service gets a new native identity.",
    status: publicStatus(status.json),
  }, null, 2) + "\n");

  const runtime = info.json;
  // Keep the recorded start time stable while the runtime is the same, so a
  // quiet day changes one line (lastRunAt) and nothing else. A new stateId is
  // the signal that the service was replaced rather than restarted.
  let previousRuntime = null;
  try { previousRuntime = JSON.parse(readFileSync(STATE, "utf8")).runtime || null; } catch { previousRuntime = null; }
  const startedAt = typeof runtime.uptimeSeconds === "number"
    ? new Date(Date.now() - runtime.uptimeSeconds * 1000).toISOString() : null;
  const runtimeRecord = previousRuntime && previousRuntime.stateId === runtime.stateId
    ? previousRuntime
    : { stateId: runtime.stateId ?? null, pod: runtime.pod ?? null, startedAt, node: runtime.node ?? null };
  writeFileSync(STATE, JSON.stringify({
    lastRunAt: ranAt,
    runtime: runtimeRecord,
    counts: {
      messages: merged.messages.length,
      messagesAddedThisRun: merged.added,
      historyRecords: Array.isArray(history.json.records) ? history.json.records.length : null,
      catalogItems: Array.isArray(catalog.json) ? catalog.json.length : null,
    },
    apiMessageWindow: API_MESSAGE_WINDOW,
    possiblyTruncated: incoming.length >= API_MESSAGE_WINDOW,
    sources: [info.url, thread.url, catalog.url, status.url, history.url],
  }, null, 2) + "\n");

  console.log("snapshot: " + merged.messages.length + " messages (+" + merged.added + "), "
    + (Array.isArray(catalog.json) ? catalog.json.length : 0) + " catalogue items, state "
    + (runtime.stateId ?? "unknown"));
  if (merged.dropped) console.log("snapshot: dropped " + merged.dropped + " oldest messages over the " + MAX_MESSAGES + " cap");
  if (incoming.length >= API_MESSAGE_WINDOW) console.log("snapshot: warning - the API window was full (" + API_MESSAGE_WINDOW + "), so older messages may have been missed between runs");
} catch (e) {
  // Leave the last good snapshot in place; a failed run is visible as a red
  // workflow and a missing daily commit, not as an empty archive.
  console.error("snapshot failed: " + (e && e.name ? e.name : "Error") + ": " + (e && e.message ? e.message : ""));
  code = 1;
}
process.exit(code);
