// The account's posts from the last 30 days and their numbers. X gives the private ones (link
// clicks, profile clicks) only for posts under 30 days old. A roster module job.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { keysFromEnv, oauthHeader } from "./oauth.mjs";

const DATA = process.env.ROSTER_DATA || "data/x";
const keys = keysFromEnv();
async function get(url, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(qs ? `${url}?${qs}` : url, { headers: { authorization: oauthHeader({ method: "GET", url, keys, extra: params }) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${res.status} from X: ${JSON.stringify(body).slice(0, 200)}`);
  return body;
}

const me = (await get("https://api.x.com/2/users/me")).data;
const since = new Date(Date.now() - 30 * 86_400_000 + 3_600_000);
const posts = [];
let next;
do {
  const page = await get(`https://api.x.com/2/users/${me.id}/tweets`, {
    max_results: "100",
    start_time: since.toISOString().replace(/\.\d+Z$/, "Z"),
    exclude: "retweets",
    "tweet.fields": "created_at,public_metrics,non_public_metrics",
    ...(next ? { pagination_token: next } : {}),
  });
  posts.push(...(page.data ?? []));
  next = page.meta?.next_token;
} while (next);

const cell = (v) => (/[",\n]/.test(String(v ?? "")) ? `"${String(v).replaceAll('"', '""').replaceAll("\n", " ")}"` : (v ?? ""));
const header = ["created", "posts", "impressions", "likes", "reposts", "replies", "link_clicks", "profile_clicks", "url", "text"];
const rows = posts
  .map((p) => {
    const pub = p.public_metrics ?? {};
    const priv = p.non_public_metrics ?? {};
    return [p.created_at, 1, priv.impression_count ?? pub.impression_count ?? "", pub.like_count ?? "", pub.retweet_count ?? "", pub.reply_count ?? "", priv.url_link_clicks ?? "", priv.user_profile_clicks ?? "", `https://x.com/${me.username}/status/${p.id}`, p.text];
  })
  .sort((a, b) => (a[0] < b[0] ? -1 : 1));
mkdirSync(DATA, { recursive: true });
writeFileSync(join(DATA, "posts.csv"), `${[header, ...rows].map((r) => r.map(cell).join(",")).join("\n")}\n`);
console.log(`X @${me.username}: ${rows.length} posts in 30 days`);
