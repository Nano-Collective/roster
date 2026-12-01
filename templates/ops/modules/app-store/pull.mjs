// App Store Connect daily Sales summary. A roster module job: vendor, app and first day in
// ROSTER_CONFIG, the team key in ROSTER_CREDENTIALS, everything under ROSTER_DATA.
import { createSign } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const config = JSON.parse(process.env.ROSTER_CONFIG || "{}");
const keys = JSON.parse(process.env.ROSTER_CREDENTIALS || "{}");
const DATA = process.env.ROSTER_DATA || "data/app-store";
for (const k of ["key_id", "issuer_id", "private_key"]) if (!keys[k]) throw new Error(`app-store needs its ${k}`);
for (const k of ["vendor_number", "app_id", "since"]) if (!config[k]) throw new Error(`app-store needs ${k}`);
const day = (d) => d.toISOString().slice(0, 10);

function token() {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  // Apple refuses a token that lives longer than twenty minutes.
  const unsigned = `${b64({ alg: "ES256", kid: keys.key_id, typ: "JWT" })}.${b64({ iss: keys.issuer_id, iat: now, exp: now + 1200, aud: "appstoreconnect-v1" })}`;
  const sig = createSign("SHA256").update(unsigned).sign({ key: keys.private_key.replaceAll("\\n", "\n"), dsaEncoding: "ieee-p1363" }, "base64url");
  return `${unsigned}.${sig}`;
}
const parseTsv = (text) => {
  const [header, ...rows] = text.trim().split("\n").map((l) => l.split("\t"));
  return rows.map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), r[i]?.trim() ?? ""])));
};

const dir = join(DATA, "days");
mkdirSync(dir, { recursive: true });
const headers = { authorization: `Bearer ${token()}`, accept: "application/a-gzip" };
const last = day(new Date(Date.now() - 2 * 86_400_000));
let pulled = 0;
for (let d = new Date(`${config.since}T00:00:00Z`); day(d) <= last; d = new Date(d.getTime() + 86_400_000)) {
  const date = day(d);
  const file = join(dir, `${date}.json`);
  if (existsSync(file)) continue;
  const params = new URLSearchParams({
    "filter[frequency]": "DAILY",
    "filter[reportType]": "SALES",
    "filter[reportSubType]": "SUMMARY",
    "filter[vendorNumber]": config.vendor_number,
    "filter[reportDate]": date,
    "filter[version]": "1_1",
  });
  const res = await fetch(`https://api.appstoreconnect.apple.com/v1/salesReports?${params}`, { headers });
  let rows;
  if (res.ok) rows = parseTsv(gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8"));
  else {
    const text = await res.text();
    // A day with no sales is a 404 that says so, which is a real zero. Any other 404 is a report
    // not out yet: left for the next run.
    if (res.status === 404 && /no sales/i.test(text)) rows = [];
    else if (res.status === 404) continue;
    else throw new Error(`${res.status} from Apple on ${date}: ${text.slice(0, 200)}`);
  }
  const mine = rows.filter((r) => r["Apple Identifier"] === String(config.app_id) || r["Parent Identifier"] === String(config.app_id));
  writeFileSync(file, `${JSON.stringify({ source: "App Store Connect Sales summary, daily", date, rows: mine }, null, 2)}\n`);
  pulled++;
}

// Product type identifiers, from Apple's reporting guide: a first download, a download again on a
// new or wiped device, an update, and in-app purchases.
const KIND = {};
for (const t of ["1", "1F", "1T", "1E", "1EP", "1EU"]) KIND[t] = "downloads";
for (const t of ["3", "3F", "3T"]) KIND[t] = "redownloads";
for (const t of ["7", "7F", "7T"]) KIND[t] = "updates";
for (const t of ["IA1", "IA9", "IAY", "IAC", "FI1"]) KIND[t] = "purchases";
const cols = ["downloads", "redownloads", "updates", "purchases", "proceeds"];
const daily = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => {
  const { date, rows } = JSON.parse(readFileSync(join(dir, f), "utf8"));
  const out = { date, downloads: 0, redownloads: 0, updates: 0, purchases: 0, proceeds: 0 };
  for (const r of rows) {
    const k = KIND[r["Product Type Identifier"]];
    if (k) out[k] += Number(r.Units || 0);
    if (k === "purchases") out.proceeds += Number(r.Units || 0) * Number(r["Developer Proceeds"] || 0);
  }
  out.proceeds = Math.round(out.proceeds * 100) / 100;
  return out;
});
const weeks = new Map();
for (const r of daily) {
  const t = new Date(`${r.date}T00:00:00Z`);
  const start = day(new Date(t.getTime() - ((t.getUTCDay() + 6) % 7) * 86_400_000));
  const w = weeks.get(start) ?? Object.fromEntries(cols.map((c) => [c, 0]));
  for (const c of cols) w[c] += r[c];
  weeks.set(start, w);
}
const line = (r) => r.join(",");
writeFileSync(join(DATA, "daily.csv"), `${[["date", ...cols], ...daily.map((r) => [r.date, ...cols.map((c) => r[c])])].map(line).join("\n")}\n`);
writeFileSync(join(DATA, "weekly.csv"), `${[["week_start", ...cols], ...[...weeks].map(([s, w]) => [s, ...cols.map((c) => Math.round(w[c] * 100) / 100)])].map(line).join("\n")}\n`);
console.log(`App Store to ${last}: ${pulled} new day(s)`);
