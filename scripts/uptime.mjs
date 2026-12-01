// Uptime probe for the naung frontend (GitHub Pages) and backend (Biznet NEO).
// Moved from saksi's naung-uptime check (2026-12-01). Reachability only; does
// not prove the bot answers. No dependencies; Node >= 20.
import { writeFileSync, mkdirSync } from "node:fs";

const OUT = "docs/data/uptime.json";
const FRONTEND = "https://vanipy.com/naung/";
const BACKEND = "https://irvan.app.neoapp.id/";
const INTERVAL_HOURS = 6;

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

let code = 0;
let data;
try {
  const fe = await probe(FRONTEND);
  const be = await probe(BACKEND);
  const feOk = fe.http_status === 200;
  const beOk = be.http_status != null && be.http_status < 500;
  data = { check: "uptime", ran_at: wibNow(), status: feOk && beOk ? "ok" : "failed",
           frontend: fe, backend: be, expected_interval_hours: INTERVAL_HOURS,
           note: "Reachability only; does not prove the bot answers." };
  if (!(feOk && beOk)) code = 1;
} catch (e) {
  data = { check: "uptime", ran_at: wibNow(), status: "failed", error: e.name || "Error",
           expected_interval_hours: INTERVAL_HOURS };
  code = 1;
}
mkdirSync("docs/data", { recursive: true });
writeFileSync(OUT, JSON.stringify(data, null, 2) + "\n");
process.exit(code);
