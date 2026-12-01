// Google Analytics 4, through the Data API. A roster module job: the property and first day in
// ROSTER_CONFIG, the service account's JSON key in ROSTER_CREDENTIALS, output under ROSTER_DATA.
import { createSign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const config = JSON.parse(process.env.ROSTER_CONFIG || "{}");
const { service_account } = JSON.parse(process.env.ROSTER_CREDENTIALS || "{}");
const DATA = process.env.ROSTER_DATA || "data/google-analytics";
if (!service_account || !config.property || !config.since) {
  throw new Error("google-analytics needs the service account's key, the property ID and the first day");
}
const account = JSON.parse(service_account);
const day = (d) => d.toISOString().slice(0, 10);

async function token() {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/analytics.readonly",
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
const thisMonday = new Date(`${day(new Date())}T00:00:00Z`);
thisMonday.setUTCDate(thisMonday.getUTCDate() - ((thisMonday.getUTCDay() + 6) % 7));
const end = day(new Date(thisMonday.getTime() - 86_400_000));
async function report(dimensions, metrics, limit = 10000) {
  const res = await fetch(`https://analyticsdata.googleapis.com/v1beta/properties/${config.property}:runReport`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify({
      dateRanges: [{ startDate: config.since, endDate: end }],
      dimensions: dimensions.map((name) => ({ name })),
      metrics: metrics.map((name) => ({ name })),
      limit,
    }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`${res.status} from Google Analytics: ${JSON.stringify(body).slice(0, 200)}`);
  return (body.rows ?? []).map((r) => [...r.dimensionValues.map((v) => v.value), ...r.metricValues.map((v) => Number(v.value))]);
}

const cell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : v);
const csv = (header, rows) => `${[header, ...rows].map((r) => r.map(cell).join(",")).join("\n")}\n`;
mkdirSync(DATA, { recursive: true });
// isoYearIsoWeek counts a week from Monday, so each row is one finished Monday-to-Sunday week.
const weeks = await report(["isoYearIsoWeek"], ["sessions", "activeUsers", "newUsers", "screenPageViews", "eventCount"]);
const mondayOf = (yw) => {
  const [y, w] = [Number(yw.slice(0, 4)), Number(yw.slice(4))];
  const jan4 = new Date(Date.UTC(y, 0, 4));
  const start = new Date(jan4.getTime() - ((jan4.getUTCDay() + 6) % 7) * 86_400_000);
  return day(new Date(start.getTime() + (w - 1) * 7 * 86_400_000));
};
const weekly = weeks.map(([yw, ...m]) => [mondayOf(yw), ...m]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
writeFileSync(join(DATA, "weekly.csv"), csv(["week_start", "sessions", "active_users", "new_users", "views", "events"], weekly));
writeFileSync(join(DATA, "pages.csv"), csv(["page", "views", "active_users"], await report(["pagePath"], ["screenPageViews", "activeUsers"], 500)));
writeFileSync(join(DATA, "sources.csv"), csv(["source", "sessions", "active_users"], await report(["sessionSource"], ["sessions", "activeUsers"], 500)));
console.log(`Google Analytics ${config.since}..${end}: ${weekly.length} weeks`);
