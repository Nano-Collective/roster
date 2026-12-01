// Bing Webmaster Tools. Bing picks the window, so every run keeps a snapshot, and the tables are
// rebuilt from all of them. A roster module job: ROSTER_CONFIG, ROSTER_CREDENTIALS, ROSTER_DATA.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { site } = JSON.parse(process.env.ROSTER_CONFIG || "{}");
const { token } = JSON.parse(process.env.ROSTER_CREDENTIALS || "{}");
const DATA = process.env.ROSTER_DATA || "data/bing-webmasters";
if (!site || !token) throw new Error("bing-webmasters needs the site address and the API key");
const day = (d) => d.toISOString().slice(0, 10);

async function call(method) {
  const res = await fetch(`https://ssl.bing.com/webmaster/api.svc/json/${method}?${new URLSearchParams({ siteUrl: site, apikey: token })}`);
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} from Bing ${method}: ${text.slice(0, 200)}`);
  return JSON.parse(text).d ?? [];
}
// Bing's dates arrive as "/Date(1757894400000)/".
const date = (v) => {
  const m = /\/Date\((-?\d+)/.exec(String(v));
  return m ? day(new Date(Number(m[1]))) : String(v);
};

const [traffic, queries] = await Promise.all([call("GetRankAndTrafficStats"), call("GetQueryStats")]);
const snaps = join(DATA, "snapshots");
mkdirSync(snaps, { recursive: true });
const today = day(new Date());
writeFileSync(join(snaps, `${today}.json`), `${JSON.stringify({ source: "Bing Webmaster Tools API", site, pulled: today, traffic, queries }, null, 2)}\n`);

const days = new Map();
for (const f of readdirSync(snaps).filter((n) => n.endsWith(".json")).sort()) {
  for (const r of JSON.parse(readFileSync(join(snaps, f), "utf8")).traffic ?? []) {
    days.set(date(r.Date), { clicks: Number(r.Clicks ?? 0), impressions: Number(r.Impressions ?? 0) });
  }
}
const sorted = [...days].sort(([a], [b]) => (a < b ? -1 : 1));
const csv = (header, rows) => `${[header, ...rows].map((r) => r.map((c) => (/[",\n]/.test(String(c)) ? `"${String(c).replaceAll('"', '""')}"` : c)).join(",")).join("\n")}\n`;
writeFileSync(join(DATA, "daily.csv"), csv(["date", "clicks", "impressions"], sorted.map(([d, r]) => [d, r.clicks, r.impressions])));
const weeks = new Map();
for (const [d, r] of sorted) {
  const t = new Date(`${d}T00:00:00Z`);
  const start = day(new Date(t.getTime() - ((t.getUTCDay() + 6) % 7) * 86_400_000));
  const w = weeks.get(start) ?? { clicks: 0, impressions: 0 };
  w.clicks += r.clicks;
  w.impressions += r.impressions;
  weeks.set(start, w);
}
writeFileSync(join(DATA, "weekly.csv"), csv(["week_start", "clicks", "impressions"], [...weeks].map(([s, w]) => [s, w.clicks, w.impressions])));
writeFileSync(
  join(DATA, "queries.csv"),
  csv(["query", "clicks", "impressions", "position"], queries.map((q) => [q.Query, q.Clicks, q.Impressions, q.AvgImpressionPosition ?? ""])),
);
console.log(`Bing: ${traffic.length} days, ${queries.length} queries`);
