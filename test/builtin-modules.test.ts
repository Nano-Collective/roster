import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/**
 * The modules roster ships, run as a job would run them: their own script, in a fresh data
 * folder, with the environment the runner gives them. Only `fetch` is a stand-in, answering by
 * URL from a table, so what each one writes is checked without a network or anybody's keys.
 */

const MODULES = join(import.meta.dirname, "..", "templates", "ops", "modules");

/** A preload that replaces fetch with answers looked up by a piece of the URL. */
const STUB = `
const table = JSON.parse(process.env.FETCH_TABLE);
const seen = [];
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  seen.push((init.method || "GET") + " " + url);
  process.on("exit", () => require("node:fs").writeFileSync(process.env.FETCH_LOG, JSON.stringify(seen)));
  const hit = Object.keys(table).find((k) => url.includes(k));
  if (!hit) return new Response("no stub for " + url, { status: 599 });
  const [status, body] = table[hit];
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
};
`;

function run(
  module: string,
  script: string,
  opts: {
    config?: Record<string, string>;
    credentials?: Record<string, string>;
    input?: string;
    table: Record<string, [number, unknown]>;
    files?: Record<string, string>;
  },
) {
  const dir = mkdtempSync(join(tmpdir(), `roster-builtin-${module}-`));
  const data = join(dir, "data", module);
  mkdirSync(data, { recursive: true });
  for (const [rel, text] of Object.entries(opts.files ?? {})) {
    mkdirSync(join(data, rel, ".."), { recursive: true });
    writeFileSync(join(data, rel), text);
  }
  const stub = join(dir, "stub.cjs");
  writeFileSync(stub, STUB);
  const log = join(dir, "fetch.json");
  const res = spawnSync(process.execPath, ["--require", stub, join(MODULES, module, script)], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      ROSTER_CONFIG: JSON.stringify(opts.config ?? {}),
      ROSTER_CREDENTIALS: JSON.stringify(opts.credentials ?? {}),
      ROSTER_INPUT: opts.input ?? "",
      ROSTER_DATA: data,
      FETCH_TABLE: JSON.stringify(opts.table),
      FETCH_LOG: log,
    },
  });
  const read = (rel: string) => readFileSync(join(data, rel), "utf8");
  const has = (rel: string) => existsSync(join(data, rel));
  const calls = existsSync(log) ? (JSON.parse(readFileSync(log, "utf8")) as string[]) : [];
  return { ...res, read, has, calls, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("umami: one file per finished week, and a table that never sums visitors", () => {
  const since = new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10);
  const r = run("umami", "pull.mjs", {
    config: { site: "0".repeat(36), since, events: "signup", countries: "cn" },
    credentials: { token: "k" },
    table: {
      "/stats": [200, { pageviews: 100, visits: 40, visitors: { value: 30 }, bounces: 5 }],
      "type=event": [200, [{ x: "signup", y: 3 }]],
      "/metrics": [200, []],
    },
  });
  try {
    assert.equal(r.status, 0, r.stderr);
    const lines = r.read("weekly.csv").trim().split("\n");
    assert.equal(
      lines[0],
      "week_start,week_end,views,visits,visitors,bounces,signup,cn_visitors,cn_signup",
    );
    assert.ok(lines.length >= 3, "two or three finished weeks in 20 days");
    assert.match(lines[1]!, /,100,40,30,5,3,0,3$/);
    assert.ok(r.has("lifetime.json"));
    assert.ok(
      r.calls.every((c) => c.includes("/websites/000")),
      "only this site is asked about",
    );
  } finally {
    r.done();
  }
});

test("umami: a missing key or setting fails the job, saying which", () => {
  const r = run("umami", "pull.mjs", { config: { site: "x" }, table: {} });
  try {
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /needs its API key/);
  } finally {
    r.done();
  }
});

test("search console: weeks are summed from days, and position is weighted, not averaged", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const account = JSON.stringify({
    client_email: "sa@example.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  });
  const row = (key: string, clicks: number, impressions: number, position: number) => ({
    keys: [key],
    clicks,
    impressions,
    ctr: clicks / impressions,
    position,
  });
  const r = run("search-console", "pull.mjs", {
    config: { property: "sc-domain:example.com", since: "2026-11-02" },
    credentials: { service_account: account },
    table: {
      "oauth2.googleapis.com/token": [200, { access_token: "t" }],
      searchAnalytics: [
        200,
        { rows: [row("2026-11-02", 2, 100, 10), row("2026-11-03", 8, 300, 2)] },
      ],
    },
  });
  try {
    assert.equal(r.status, 0, r.stderr);
    // Both days fall in the week of Monday 2 November; (10*100 + 2*300) / 400 = 4.
    assert.match(
      r.read("weekly.csv"),
      /^week_start,clicks,impressions,ctr,position\n2026-11-02,10,400,2\.5,4\n/,
    );
    assert.ok(r.has("queries.csv") && r.has("pages.csv") && r.has("countries.csv"));
  } finally {
    r.done();
  }
});

test("x: Post sends the draft it was given, moves it to posted/, and logs the link", () => {
  const keys = { api_key: "a", api_secret: "b", access_token: "c", access_secret: "d" };
  const r = run("x", "post.mjs", {
    credentials: keys,
    input: "outbox/2026-12-01-puzzle.md",
    files: {
      "outbox/2026-12-01-puzzle.md": "Today's puzzle is up.\n",
      "outbox/other.md": "not this one",
    },
    table: { "api.x.com/2/tweets": [201, { data: { id: "123" } }] },
  });
  try {
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.has("outbox/2026-12-01-puzzle.md"));
    assert.ok(r.has("outbox/other.md"), "only the draft it was given");
    assert.match(
      r.read("posted/2026-12-01-puzzle.md"),
      /Today's puzzle is up\.\n\nPosted: https:\/\/x\.com\/i\/status\/123\n$/,
    );
    assert.match(r.read("posted.csv"), /2026-12-01-puzzle\.md,https:\/\/x\.com\/i\/status\/123/);
    assert.deepEqual(r.calls, ["POST https://api.x.com/2/tweets"]);
  } finally {
    r.done();
  }
});

test("x: Post refuses anything that is not a draft in outbox/", () => {
  for (const input of ["../../cto/STATE.md", "posted/a.md", "outbox/../posted.csv", ""]) {
    const r = run("x", "post.mjs", {
      credentials: { api_key: "a", api_secret: "b", access_token: "c", access_secret: "d" },
      input,
      table: { "api.x.com": [201, { data: { id: "1" } }] },
    });
    try {
      assert.notEqual(r.status, 0, input);
      assert.deepEqual(r.calls, [], `${input} reached X`);
    } finally {
      r.done();
    }
  }
});

test("x: a draft that X refuses stays in the outbox", () => {
  const r = run("x", "post.mjs", {
    credentials: { api_key: "a", api_secret: "b", access_token: "c", access_secret: "d" },
    input: "outbox/a.md",
    files: { "outbox/a.md": "hello" },
    table: { "api.x.com/2/tweets": [402, { title: "CreditsDepleted" }] },
  });
  try {
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /CreditsDepleted/);
    assert.ok(r.has("outbox/a.md"));
  } finally {
    r.done();
  }
});
