// Umami, week by week. One file per finished Monday-to-Sunday week, written once; weekly.csv and
// lifetime.json rebuilt from them on every run. Runs as a roster module job: settings in
// ROSTER_CONFIG, the key in ROSTER_CREDENTIALS, and everything written under ROSTER_DATA.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const config = JSON.parse(process.env.ROSTER_CONFIG || "{}");
const { token } = JSON.parse(process.env.ROSTER_CREDENTIALS || "{}");
const DATA = process.env.ROSTER_DATA || "data/umami";
const API = (config.api || "https://api.umami.is/v1").replace(/\/+$/, "");
const SITE = config.site;
const SINCE = config.since;
const EVENTS = String(config.events || "").split(",").map((s) => s.trim()).filter(Boolean);
const COUNTRIES = String(config.countries || "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
if (!token || !SITE || !SINCE) throw new Error("umami needs its API key, the Website ID and the first day");

const day = (d) => d.toISOString().slice(0, 10);
const utc = (s) => new Date(`${s}T00:00:00Z`);
const addDays = (d, n) => new Date(d.getTime() + n * 86_400_000);
const monday = (d) => addDays(utc(day(d)), -((d.getUTCDay() + 6) % 7));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ms = (date, end = false) => Date.parse(`${date}T${end ? "23:59:59.999" : "00:00:00.000"}Z`);

async function get(path, params, tries = 5) {
  await sleep(350); // one call at a time, so a backfill stays under the rate limit
  const res = await fetch(`${API}/websites/${SITE}${path}?${new URLSearchParams(params)}`, {
    headers: { "x-umami-api-key": token, authorization: `Bearer ${token}`, accept: "application/json" },
  });
  const text = await res.text();
  if (res.status === 429 && tries > 1) {
    await sleep(15_000);
    return get(path, params, tries - 1);
  }
  if (!res.ok) throw new Error(`${res.status} from Umami ${path}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

const weeks = [];
for (let s = monday(utc(SINCE)); s < monday(new Date()); s = addDays(s, 7)) {
  weeks.push({ start: day(s), end: day(addDays(s, 6)) });
}
const dir = join(DATA, "weeks");
mkdirSync(dir, { recursive: true });
const file = (w) => join(dir, `${w.start}--${w.end}.json`);
let pulled = 0;
for (const w of weeks.filter((x) => !existsSync(file(x)))) {
  const range = { startAt: ms(w.start), endAt: ms(w.end, true) };
  const metrics = (type) => get("/metrics", { ...range, type, limit: 500 });
  const out = { source: "Umami API", range: w, pulled: day(new Date()), stats: await get("/stats", range) };
  for (const type of ["path", "referrer", "country", "event"]) out[type] = await metrics(type);
  // Events within each country asked for. Asked as events filtered by country, one call each.
  out.eventsByCountry = {};
  for (const c of COUNTRIES) out.eventsByCountry[c] = await get("/metrics", { ...range, type: "event", limit: 500, country: c });
  writeFileSync(file(w), `${JSON.stringify(out, null, 2)}\n`);
  pulled++;
}

// A stat arrives as a number, or as { value } from older Umami versions.
const v = (x) => (typeof x === "object" && x !== null ? Number(x.value ?? 0) : Number(x ?? 0));
const rows = readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => {
    const w = JSON.parse(readFileSync(join(dir, f), "utf8"));
    const s = w.stats ?? {};
    const events = Object.fromEntries((w.event ?? []).map((e) => [e.x, e.y]));
    const country = Object.fromEntries((w.country ?? []).map((e) => [e.x, e.y]));
    const byCountry = COUNTRIES.flatMap((c) => {
      const ev = Object.fromEntries((w.eventsByCountry?.[c] ?? []).map((e) => [e.x, e.y]));
      return [country[c] ?? 0, ...EVENTS.map((e) => ev[e] ?? 0)];
    });
    return [w.range.start, w.range.end, v(s.pageviews), v(s.visits), v(s.visitors), v(s.bounces), ...EVENTS.map((e) => events[e] ?? 0), ...byCountry];
  });
const col = (e) => e.replace(/[^A-Za-z0-9]+/g, "_");
const header = [
  "week_start", "week_end", "views", "visits", "visitors", "bounces",
  ...EVENTS.map(col),
  ...COUNTRIES.flatMap((c) => [`${c.toLowerCase()}_visitors`, ...EVENTS.map((e) => `${c.toLowerCase()}_${col(e)}`)]),
];
writeFileSync(join(DATA, "weekly.csv"), `${[header, ...rows].map((r) => r.join(",")).join("\n")}\n`);

if (weeks.length) {
  const life = { startAt: ms(SINCE), endAt: ms(weeks.at(-1).end, true) };
  const lifetime = {
    source: "Umami API",
    range: { start: SINCE, end: weeks.at(-1).end },
    pulled: day(new Date()),
    stats: await get("/stats", life),
    events: await get("/metrics", { ...life, type: "event", limit: 500 }),
  };
  writeFileSync(join(DATA, "lifetime.json"), `${JSON.stringify(lifetime, null, 2)}\n`);
}
console.log(`Umami: ${pulled} new week(s), ${weeks.length} in all`);
