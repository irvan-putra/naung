// Uptime probe for the naung frontend (GitHub Pages) and backend (Biznet NEO).
// This repo's naung-uptime check, moved in 2026-12-01; daily since 2026-12-11
// (his review choice: "run only daily"). The backend root 301s by
// design, so reachability of the root does not prove the app answers; the API
// probe of /api/server-info must return 200 with a JSON body. No dependencies;
// Node >= 20.
import { writeFileSync, mkdirSync } from "node:fs";

const OUT = "docs/data/uptime.json";
const FRONTEND = "https://vanipy.com/naung/";
const BACKEND = "https://irvan.app.neoapp.id/";
const API = BACKEND + "api/server-info";
const INTERVAL_HOURS = 24;  // daily schedule, see .github/workflows/uptime.yml

const wibNow = () => {
  const s = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Jakarta", hour12: false });
  return s.replace(" ", "T") + "+07:00";
};

async function probe(url) {
  const start = Date.now();
  try {
    const r = await fetch(url, { redirect: "manual", headers: { "user-agent": "naung-watch" }, signal: AbortSignal.timeout(20000) });
    return { url, http_status: r.status, ms: Date.now() - start };
  } catch (e) {
    return { url, error: e.name || "Error", ms: Date.now() - start };
  }
}

async function probeJson(url) {
  const start = Date.now();
  try {
    const r = await fetch(url, { redirect: "manual", headers: { "user-agent": "naung-watch" }, signal: AbortSignal.timeout(20000) });
    const body = await r.text();
    let json = false;
    try { JSON.parse(body); json = true; } catch {}
    const out = { url, http_status: r.status, json, ms: Date.now() - start };
    if (!json) out.body_head = body.slice(0, 40).trim();
    return out;
  } catch (e) {
    return { url, error: e.name || "Error", ms: Date.now() - start };
  }
}

let code = 0;
let data;
try {
  const fe = await probe(FRONTEND);
  const be = await probe(BACKEND);
  const api = await probeJson(API);
  const feOk = fe.http_status === 200;
  const beOk = be.http_status != null && be.http_status < 500;
  const apiOk = api.http_status === 200 && api.json === true;
  // A project the provider has deleted answers 404 on every route, with its own
  // not-found body. That is closed, not down (2026-12-28, when the NEO project
  // was deleted): the frontend keeps being probed, the backend is recorded as
  // closed, and the run stays green. A failing frontend still fails.
  const gone = be.http_status === 404 && api.http_status === 404 &&
               (api.body_head || "").startsWith("404 page not found");
  const status = gone ? (feOk ? "closed" : "failed")
                      : (feOk && beOk && apiOk ? "ok" : "failed");
  data = { check: "uptime", ran_at: wibNow(), status,
           frontend: fe, backend: be, api,
           expected_interval_hours: INTERVAL_HOURS,
           note: gone
             ? "The NEO project was deleted on 2026-12-28, so the provider answers 404 on every route; the backend is recorded as closed, not failing."
             : "The backend root redirects by design; the api probe is the health signal: /api/server-info must answer 200 with JSON." };
  if (status === "failed") code = 1;
} catch (e) {
  data = { check: "uptime", ran_at: wibNow(), status: "failed", error: e.name || "Error",
           expected_interval_hours: INTERVAL_HOURS };
  code = 1;
}
mkdirSync("docs/data", { recursive: true });
writeFileSync(OUT, JSON.stringify(data, null, 2) + "\n");
process.exit(code);
