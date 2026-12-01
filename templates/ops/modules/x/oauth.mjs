// OAuth 1.0a for X's user-context keys. Query parameters are part of the signature; a JSON or
// multipart body is not.
import { createHmac, randomBytes } from "node:crypto";

const enc = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function keysFromEnv() {
  const k = JSON.parse(process.env.ROSTER_CREDENTIALS || "{}");
  const keys = { apiKey: k.api_key, apiSecret: k.api_secret, accessToken: k.access_token, accessSecret: k.access_secret };
  if (Object.values(keys).some((v) => !v)) throw new Error("x needs all four of its keys");
  return keys;
}

export function oauthHeader({ method, url, keys, extra = {} }) {
  const oauth = {
    oauth_consumer_key: keys.apiKey,
    oauth_nonce: randomBytes(16).toString("hex"),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: keys.accessToken,
    oauth_version: "1.0",
  };
  const params = Object.entries({ ...oauth, ...extra })
    .map(([k, v]) => [enc(k), enc(v)])
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : 1) : a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const base = [method.toUpperCase(), enc(url), enc(params)].join("&");
  oauth.oauth_signature = createHmac("sha1", `${enc(keys.apiSecret)}&${enc(keys.accessSecret)}`).update(base).digest("base64");
  return `OAuth ${Object.entries(oauth).map(([k, v]) => `${enc(k)}="${enc(v)}"`).join(", ")}`;
}
