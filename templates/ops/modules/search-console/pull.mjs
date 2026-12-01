// Google Search Console, from the first day to three days ago, replaced on every run. A roster
// module job: the property and first day in ROSTER_CONFIG, the service account's JSON key in
// ROSTER_CREDENTIALS, everything written under ROSTER_DATA.
import { createSign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const config = JSON.parse(process.env.ROSTER_CONFIG || "{}");
const { service_account } = JSON.parse(process.env.ROSTER_CREDENTIALS || "{}");
const DATA = process.env.ROSTER_DATA || "data/search-console";
if (!service_account || !config.property || !config.since) {
  throw new Error("search-console needs the service account's key, the property and the first day");
}
const account = JSON.parse(service_account);
const day = (d) => d.toISOString().slice(0, 10);

/** A service account's access token, signed here: no Google library needed. */
async function token() {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/webmasters.readonly",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  })}`;
  const sig = createSign("RSA-SHA256").update(unsigned).sign(account.private_key, "base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Google refused the service account: ${JSON.stringify(body).slice(0, 200)}`);
  return body.access_token;
}

const bearer = await token();
const end = day(new Date(Date.now() - 3 * 86_400_000));
const url = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(config.property)}/searchAnalytics/query`;
async function query(dimension) {
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify({ startDate: config.since, endDate: end, dimensions: [dimension], rowLimit: 25000 }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`${res.status} from Search Console: ${JSON.stringify(body).slice(0, 200)}`);
  return body.rows ?? [];
}

const cell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : v);
const csv = (header, rows) => `${[header, ...rows].map((r) => r.map(cell).join(",")).join("\n")}\n`;
const pct = (x) => Math.round(x * 10000) / 100;
const pos = (x) => Math.round(x * 100) / 100;
const row = (r) => [r.keys[0], r.clicks, r.impressions, pct(r.ctr), pos(r.position)];
const tail = ["clicks", "impressions", "ctr", "position"];

mkdirSync(DATA, { recursive: true });
const [dates, queries, pages, countries] = await Promise.all(["date", "query", "page", "country"].map(query));
writeFileSync(join(DATA, "daily.csv"), csv(["date", ...tail], dates.map(row)));
writeFileSync(join(DATA, "queries.csv"), csv(["query", ...tail], queries.map(row)));
writeFileSync(join(DATA, "pages.csv"), csv(["page", ...tail], pages.map(row)));
writeFileSync(join(DATA, "countries.csv"), csv(["country", ...tail], countries.map((r) => [r.keys[0].toUpperCase(), ...row(r).slice(1)])));

// Weeks from the days. Position is impression-weighted, so the week's is worked out, not averaged.
const weeks = new Map();
for (const r of dates) {
  const d = new Date(`${r.keys[0]}T00:00:00Z`);
  const start = day(new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000));
  const w = weeks.get(start) ?? { clicks: 0, impressions: 0, weighted: 0 };
  w.clicks += r.clicks;
  w.impressions += r.impressions;
  w.weighted += r.position * r.impressions;
  weeks.set(start, w);
}
const weekly = [...weeks].sort(([a], [b]) => (a < b ? -1 : 1)).map(([start, w]) => [
  start,
  w.clicks,
  w.impressions,
  w.impressions ? pct(w.clicks / w.impressions) : 0,
  w.impressions ? pos(w.weighted / w.impressions) : 0,
]);
writeFileSync(join(DATA, "weekly.csv"), csv(["week_start", ...tail], weekly));
console.log(`Search Console ${config.since}..${end}: ${dates.reduce((n, r) => n + r.clicks, 0)} clicks`);
