// Apple's Analytics Reports: store page impressions and views, downloads and sessions, which a
// small app's Sales summary can miss entirely. Apple writes them only once a standing (ONGOING)
// request exists, and backfills the days before it from a ONE_TIME_SNAPSHOT; making either needs
// an Admin key, once. Runs after the Sales pull, as a roster module job.
import { createSign } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const config = JSON.parse(process.env.ROSTER_CONFIG || "{}");
const keys = JSON.parse(process.env.ROSTER_CREDENTIALS || "{}");
const DATA = process.env.ROSTER_DATA || "data/app-store";
const API = "https://api.appstoreconnect.apple.com";
const APP = String(config.app_id);
const REPORTS = {
  "App Store Discovery and Engagement Standard": "engagement",
  "App Downloads Standard": "downloads",
  "App Sessions Standard": "sessions",
};

function token() {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const unsigned = `${b64({ alg: "ES256", kid: keys.key_id, typ: "JWT" })}.${b64({ iss: keys.issuer_id, iat: now, exp: now + 1200, aud: "appstoreconnect-v1" })}`;
  const sig = createSign("SHA256").update(unsigned).sign({ key: keys.private_key.replaceAll("\\n", "\n"), dsaEncoding: "ieee-p1363" }, "base64url");
  return `${unsigned}.${sig}`;
}
const auth = { authorization: `Bearer ${token()}` };
async function list(path) {
  const out = [];
  let url = `${API}${path}`;
  while (url) {
    const res = await fetch(url, { headers: auth });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${res.status} from App Store Connect ${path}: ${JSON.stringify(body).slice(0, 200)}`);
    out.push(...(body.data ?? []));
    url = body.links?.next;
  }
  return out;
}

const requests = (await list(`/v1/apps/${APP}/analyticsReportRequests`)).filter((r) => !r.attributes.stoppedDueToInactivity);
for (const accessType of ["ONGOING", "ONE_TIME_SNAPSHOT"]) {
  if (requests.some((r) => r.attributes.accessType === accessType)) continue;
  const res = await fetch(`${API}/v1/analyticsReportRequests`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ data: { type: "analyticsReportRequests", attributes: { accessType }, relationships: { app: { data: { type: "apps", id: APP } } } } }),
  });
  if (res.status === 403) throw new Error(`Apple's ${accessType} analytics request does not exist yet, and only an Admin key can make it. Run once with an Admin key.`);
  if (!res.ok) throw new Error(`${res.status} asking Apple for ${accessType} reports: ${(await res.text()).slice(0, 200)}`);
  console.log(`Asked Apple for ${accessType} reports; the first ones arrive in a day or two.`);
}

const parseTsv = (text) => {
  const [header, ...rows] = text.trim().split("\n").map((l) => l.split("\t"));
  return rows.map((r) => Object.fromEntries(header.map((h, i) => [h.trim().toLowerCase(), r[i]?.trim() ?? ""])));
};
let saved = 0;
for (const request of requests) {
  const suffix = request.attributes.accessType === "ONE_TIME_SNAPSHOT" ? "-snapshot" : "";
  for (const report of (await list(`/v1/analyticsReportRequests/${request.id}/reports`)).filter((r) => REPORTS[r.attributes.name])) {
    const dir = join(DATA, "analytics", REPORTS[report.attributes.name]);
    mkdirSync(dir, { recursive: true });
    for (const instance of await list(`/v1/analyticsReports/${report.id}/instances?filter[granularity]=DAILY`)) {
      const file = join(dir, `${instance.attributes.processingDate}${suffix}.tsv`);
      if (existsSync(file)) continue;
      // Each segment is a gzipped TSV with its own header; the first header is kept.
      const parts = [];
      for (const segment of await list(`/v1/analyticsReportInstances/${instance.id}/segments`)) {
        const res = await fetch(segment.attributes.url);
        if (!res.ok) throw new Error(`${res.status} downloading a ${report.attributes.name} segment`);
        const text = gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8").trim();
        parts.push(parts.length ? text.split("\n").slice(1).join("\n") : text);
      }
      writeFileSync(file, `${parts.filter(Boolean).join("\n")}\n`);
      saved++;
    }
  }
}

/** One number per day from a report folder: the newest file carrying a date wins, so nothing counts twice. */
function daily(kind, column, match) {
  const dir = join(DATA, "analytics", kind);
  const owner = new Map();
  const files = existsSync(dir) ? readdirSync(dir).sort() : [];
  const rowsOf = new Map(files.map((f) => [f, parseTsv(readFileSync(join(dir, f), "utf8"))]));
  for (const [f, rows] of rowsOf) for (const r of rows) if (r.date) owner.set(r.date, f);
  const days = new Map();
  for (const [f, rows] of rowsOf) {
    for (const r of rows) {
      if (!r.date || owner.get(r.date) !== f) continue;
      if (match && !match[1].test(r[match[0]] ?? "")) continue;
      days.set(r.date, (days.get(r.date) ?? 0) + Number(r[column] || 0));
    }
  }
  return days;
}
const series = {
  first_downloads: daily("downloads", "counts", ["download type", /^first/i]),
  redownloads: daily("downloads", "counts", ["download type", /^redownload/i]),
  impressions: daily("engagement", "counts", ["event", /^impression/i]),
  page_views: daily("engagement", "counts", ["event", /^page ?view/i]),
  sessions: daily("sessions", "sessions"),
};
const day = (d) => d.toISOString().slice(0, 10);
const weeks = new Map();
for (const [name, days] of Object.entries(series)) {
  for (const [date, n] of days) {
    const t = new Date(`${date}T00:00:00Z`);
    const start = day(new Date(t.getTime() - ((t.getUTCDay() + 6) % 7) * 86_400_000));
    const w = weeks.get(start) ?? Object.fromEntries(Object.keys(series).map((k) => [k, 0]));
    w[name] += n;
    weeks.set(start, w);
  }
}
const cols = Object.keys(series);
const rows = [...weeks].sort(([a], [b]) => (a < b ? -1 : 1)).map(([s, w]) => [s, ...cols.map((c) => w[c])]);
writeFileSync(join(DATA, "analytics-weekly.csv"), `${[["week_start", ...cols], ...rows].map((r) => r.join(",")).join("\n")}\n`);
console.log(`App Store analytics: ${saved} new daily file(s), ${rows.length} weeks`);
