// Post one draft from outbox/, named by the button that started this job (ROSTER_INPUT), then
// move it to posted/ with its link. A roster module job.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { keysFromEnv, oauthHeader } from "./oauth.mjs";

const DATA = process.env.ROSTER_DATA || "data/x";
const input = String(process.env.ROSTER_INPUT || "").trim();
// Only a file directly in outbox/: the input comes from a button, but is checked as if it did not.
if (!/^outbox\/[^/]+\.md$/.test(input) || input.includes("..")) throw new Error(`"${input}" is not a draft in outbox/`);
const file = join(DATA, input);
if (!existsSync(file)) throw new Error(`${input} is not there. Was it posted already?`);
const keys = keysFromEnv();

const raw = readFileSync(file, "utf8");
const image = /^\s*image:\s*`?([^`\s]+)`?\s*$/im.exec(raw)?.[1];
const text = raw.replace(/^\s*image:.*$/im, "").trim();
if (!text) throw new Error(`${input} is empty`);

const TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
let media;
if (image) {
  const path = join(DATA, "outbox", basename(image));
  const type = TYPES[path.split(".").pop().toLowerCase()];
  if (!type || !existsSync(path)) throw new Error(`the image ${image} is not a PNG, JPEG, GIF or WebP in outbox/`);
  const url = "https://api.x.com/2/media/upload";
  const form = new FormData();
  form.append("media", new Blob([readFileSync(path)], { type }), "image");
  form.append("media_category", "tweet_image");
  const res = await fetch(url, { method: "POST", headers: { authorization: oauthHeader({ method: "POST", url, keys }) }, body: form });
  const body = await res.json().catch(() => ({}));
  const id = body.data?.id ?? body.media_id_string;
  if (!res.ok || !id) throw new Error(`the image did not upload: ${res.status} ${JSON.stringify(body).slice(0, 200)}`);
  media = { media_ids: [String(id)] };
}

const url = "https://api.x.com/2/tweets";
const res = await fetch(url, {
  method: "POST",
  headers: { authorization: oauthHeader({ method: "POST", url, keys }), "content-type": "application/json" },
  body: JSON.stringify(media ? { text, media } : { text }),
});
const body = await res.json().catch(() => ({}));
if (!res.ok || !body.data?.id) throw new Error(`X did not post it: ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
const link = `https://x.com/i/status/${body.data.id}`;

mkdirSync(join(DATA, "posted"), { recursive: true });
const done = join(DATA, "posted", basename(file));
renameSync(file, done);
writeFileSync(done, `${readFileSync(done, "utf8").trimEnd()}\n\nPosted: ${link}\n`);
const log = join(DATA, "posted.csv");
if (!existsSync(log)) writeFileSync(log, "posted_at,draft,link\n");
appendFileSync(log, `${new Date().toISOString()},${basename(file)},${link}\n`);
console.log(`Posted ${basename(file)}: ${link}`);
