import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateRawSync, gzipSync } from "node:zlib";
import { untargz, unzip } from "../src/lib/archive.js";
import { buildExport } from "../src/lib/export.js";
import { githubClient } from "../src/lib/github.js";
import { loadComposer, readOrg } from "../src/lib/workspace.js";
import { type Actor, createPortal, handlePortal, humanVerdict } from "../src/portal/handler.js";
import { memoryKV } from "../src/portal/kv.js";
import { serveRepos, tar } from "./helpers/githubrepos.js";
import { makeTenant } from "./helpers/tenant.js";

/**
 * The portal with no checkout: the org read from GitHub, through the same handler a Worker runs.
 *
 * GitHub here is a scaffolded tenant on disk served through the API's shapes, so the question
 * every test asks is the one that matters — does the portal show and write what a checkout
 * would have — without the network or anybody's org.
 */

let n = 0;
async function setup() {
  const root = mkdtempSync(join(tmpdir(), "roster-hosted-"));
  const ws = await makeTenant(root, {
    org: "acme",
    staff: [
      { handle: "cto", name: "Chief Technology Officer" },
      { handle: "cmo", name: "Chief Marketing Officer" },
    ],
  });
  const gh = serveRepos("acme", root, ["roster-ops", "cto", "cmo"]);
  const portal = createPortal({
    org: "acme",
    opsName: "roster-ops",
    kv: memoryKV(),
    root: `/@roster-test/${++n}`,
  });
  const as = (canWrite: boolean): Actor => ({ gh, id: "someone", canWrite });
  const get = (path: string, canWrite = false) =>
    handlePortal(new Request(`http://portal${path}`), portal, as(canWrite));
  const post = (path: string, body: unknown, canWrite = true) =>
    handlePortal(
      new Request(`http://portal${path}`, { method: "POST", body: JSON.stringify(body) }),
      portal,
      as(canWrite),
    );
  return { root, ws, gh, portal, get, post };
}

/** Everything but what only git or the clock can say. */
function comparable(data: any) {
  return JSON.parse(
    JSON.stringify(data, (k, v) =>
      [
        "generatedAt",
        "modified",
        "recentCommits",
        "factsChanged",
        "lastCommit",
        "lastMemoryCommit",
      ].includes(k)
        ? undefined
        : v,
    ),
  );
}

test("the org read from GitHub is the org a checkout shows", async () => {
  const { ws, get } = await setup();
  const res = await get("/api/org");
  assert.equal(res?.status, 200);
  const hosted = (await res!.json()) as any;

  const { parseYaml } = await loadComposer(ws.opsDir);
  const disk = buildExport(ws, readOrg(ws.opsDir, parseYaml) as any, parseYaml);
  assert.deepEqual(comparable(hosted).staff, comparable(disk).staff);
  assert.equal(hosted.org, "acme");
  assert.deepEqual(
    hosted.staff.map((s: any) => s.handle),
    ["cto", "cmo"],
  );
});

test("a prompt composes from the snapshot, not from disk", async () => {
  const { get } = await setup();
  const view = (await (await get("/api/prompt?staff=cto&kind=daily"))!.json()) as any;
  assert.equal(view.error, undefined);
  assert.match(view.composed, /Chief Technology Officer/);
  assert.ok(view.layers.length > 1, "the includes were walked");
});

test("a second look asks GitHub only whether anything moved, and a change fetches only it", async () => {
  const { root, gh, get, portal } = await setup();
  await get("/api/org");
  const cold = gh.calls.length;

  await get("/api/org");
  assert.equal(gh.calls.length, cold, "inside a few seconds, nothing is asked at all");

  gh.calls.length = 0;
  await handlePortal(new Request("http://portal/api/sync"), portal, {
    gh,
    id: "x",
    canWrite: false,
  });
  assert.deepEqual(
    gh.calls.filter((c) => !c.endsWith("commits/HEAD")),
    [],
    "unchanged: only the three head checks",
  );

  writeFileSync(join(root, "cto", "CHARTER.md"), "# A charter\n\nWritten by hand.\n");
  gh.calls.length = 0;
  await handlePortal(new Request("http://portal/api/sync"), portal, {
    gh,
    id: "x",
    canWrite: false,
  });
  const blobs = gh.calls.filter((c) => c.includes("/git/blobs/"));
  assert.equal(blobs.length, 1, "one changed file is one blob");
  assert.ok(!gh.calls.some((c) => c.includes("/tarball/")));
  const org = (await (await get("/api/org"))!.json()) as any;
  assert.equal(org.staff.find((s: any) => s.handle === "cto").rig.charterStub, false);
});

test("a cold load touches the cache a few times, not once per file", async () => {
  // On a Worker every cache read and write is a subrequest, and the free plan allows 50 a
  // request. Once per file put a first sign-in over that, and it failed as "not one of the
  // humans" because the org could not be read.
  const root = mkdtempSync(join(tmpdir(), "roster-hosted-"));
  await makeTenant(root, {
    org: "acme",
    staff: [{ handle: "cto", name: "Chief Technology Officer" }],
  });
  const gh = serveRepos("acme", root, ["roster-ops", "cto"]);
  const shared = memoryKV();
  let ops = 0;
  const counted = {
    get(k: string) {
      ops++;
      return shared.get(k);
    },
    put(k: string, v: string) {
      ops++;
      return shared.put(k, v);
    },
  };
  const open = () =>
    createPortal({ org: "acme", opsName: "roster-ops", kv: counted, root: `/@roster-test/${++n}` });
  const actor: Actor = { gh, id: "someone", canWrite: false };

  const cold = open();
  const res = await handlePortal(new Request("http://portal/api/org"), cold, actor);
  assert.equal(res!.status, 200);
  assert.ok(ops <= 12, `a cold load of two repos made ${ops} cache calls`);

  // A fresh Worker, the same cache: the bodies come from it, not GitHub.
  gh.calls.length = 0;
  ops = 0;
  await handlePortal(new Request("http://portal/api/org"), open(), actor);
  assert.ok(!gh.calls.some((c) => c.includes("/tarball/") || c.includes("/git/blobs/")));
  assert.ok(ops <= 12, `a warm load made ${ops} cache calls`);
});

test("a repository that is mostly media is read without downloading the media", async () => {
  // Pip's cmo is 86 MB of images and video beside 4 MB of notes. Its tarball did not fit in a
  // Worker, which was killed on every cold start: "The org did not arrive".
  const { root, ws, gh, get } = await setup();
  writeFileSync(join(root, "cmo", "launch.mp4"), Buffer.alloc(9 * 1024 * 1024));
  for (let i = 0; i < 120; i++) writeFileSync(join(root, "cmo", `note-${i}.md`), `# Note ${i}\n`);
  const hosted = (await (await get("/api/org"))!.json()) as any;
  assert.ok(!gh.calls.some((c) => c.includes("/cmo/tarball/")), "the tarball is left alone");
  assert.ok(!gh.calls.some((c) => c.includes("/cmo/git/blobs/")), "and so is a call per file");

  const { parseYaml } = await loadComposer(ws.opsDir);
  const disk = buildExport(ws, readOrg(ws.opsDir, parseYaml) as any, parseYaml);
  assert.deepEqual(comparable(hosted).staff, comparable(disk).staff);
});

test("a save is one commit as the person, against the version that was read", async () => {
  const { root, gh, get, post } = await setup();
  await get("/api/orglayer");
  const before = readFileSync(join(root, "roster-ops", "org", "voice.md"), "utf8");

  const refused = await post("/api/save", { path: "roster-ops/org/voice.md", text: "x" }, false);
  assert.equal(refused?.status, 403);
  assert.equal(gh.writes.length, 0);

  const res = await post("/api/save", {
    path: "roster-ops/org/voice.md",
    text: `${before}\nPlain words.\n`,
  });
  const saved = (await res!.json()) as any;
  assert.equal(res?.status, 200, JSON.stringify(saved));
  assert.equal(saved.committed, true);
  assert.equal(gh.writes.length, 1);
  assert.equal(gh.writes[0]!.path, "org/voice.md");
  assert.ok(gh.writes[0]!.sha, "the write names the version it replaces");

  const noop = (await (await post("/api/save", {
    path: "roster-ops/org/voice.md",
    text: `${before}\nPlain words.\n`,
  }))!.json()) as any;
  assert.equal(noop.note, "no change", "the snapshot already holds what was written");
});

test("a save refuses a file that moved on GitHub since it was read", async () => {
  const { root, get, post } = await setup();
  await get("/api/orglayer");
  const before = readFileSync(join(root, "roster-ops", "org", "voice.md"), "utf8");
  // Somebody else's push, after this page read the file.
  writeFileSync(join(root, "roster-ops", "org", "voice.md"), "# Voice\n\nChanged elsewhere.\n");
  const res = await post("/api/save", {
    path: "roster-ops/org/voice.md",
    text: "# Voice\n\nMine.\n",
    base: before,
  });
  assert.equal(res?.status, 409);
  assert.match(((await res!.json()) as any).error, /changed on GitHub since this page read it/);
});

test("only the files the portal may write can be saved", async () => {
  const { post, gh } = await setup();
  const res = await post("/api/save", { path: "cto/.github/workflows/cto-daily.yaml", text: "x" });
  assert.equal(res?.status, 400);
  assert.match(((await res!.json()) as any).error, /not a file the portal may write/);
  assert.equal(gh.writes.length, 0);
});

test("files outside the org cannot be read through /api/file", async () => {
  const { get } = await setup();
  assert.equal((await get("/api/file?path=../../etc/passwd"))?.status, 404);
  const charter = await get("/api/file?path=cto/CHARTER.md");
  assert.equal(charter?.status, 200);
  assert.match(await charter!.text(), /CHARTER|Charter|charter/);
});

test("with no org there is the setup screen, and the docs", async () => {
  const gh = serveRepos("acme", tmpdir(), []);
  const actor: Actor = { gh, id: "x", canWrite: false };
  const org = await handlePortal(new Request("http://portal/api/org"), null, actor);
  assert.equal(org?.status, 409);
  assert.equal(((await org!.json()) as any).mode, "setup");
  const docs = await handlePortal(new Request("http://portal/api/docs"), null, actor);
  assert.equal(docs?.status, 200);
  assert.equal(await handlePortal(new Request("http://portal/api/doctor"), null, actor), undefined);
});

test("a GET is asked conditionally, and a 304 is answered from what was kept", async () => {
  const seen: Array<string | null> = [];
  const fake = (async (_url: string, init: RequestInit) => {
    const h = init.headers as Record<string, string>;
    seen.push(h["if-none-match"] ?? null);
    if (h["if-none-match"] === '"v1"') return new Response(null, { status: 304 });
    return new Response(JSON.stringify({ n: 1 }), { status: 200, headers: { etag: '"v1"' } });
  }) as unknown as typeof fetch;
  const gh = githubClient("t", { fetch: fake });
  const first = await gh.request("GET", "repos/acme/cto");
  const second = await gh.request("GET", "repos/acme/cto");
  assert.deepEqual(seen, [null, '"v1"']);
  assert.deepEqual(second.data, first.data);
  assert.equal(second.cached, true);
});

test("the API limit is said plainly", async () => {
  const fake = (async () =>
    new Response('{"message":"API rate limit exceeded"}', {
      status: 403,
      headers: { "x-ratelimit-remaining": "0" },
    })) as unknown as typeof fetch;
  const res = await githubClient("t", { fetch: fake }).request("GET", "user");
  assert.equal(res.ok, false);
  assert.match(res.error!, /limit for this hour is used up/);
});

test("a run record unzips, and a tarball untars, with no dependency", async () => {
  const body = Buffer.from(JSON.stringify({ v: 1, cost_usd: 1.5 }));
  const zipped = zip("run.json", deflateRawSync(body), body.length);
  const files = await unzip(new Uint8Array(zipped));
  assert.deepEqual(JSON.parse(Buffer.from(files.get("run.json")!).toString()), {
    v: 1,
    cost_usd: 1.5,
  });

  const tgz = gzipSync(
    tar(
      "acme-cto-abc",
      new Map([
        ["memory/INDEX.md", Buffer.from("# Memory\n")],
        ["big.png", Buffer.alloc(10)],
      ]),
    ),
  );
  const entries = await untargz(new Uint8Array(tgz), (p) => p.endsWith(".md"));
  assert.deepEqual(
    entries.map((e) => [e.path, e.size, e.data ? Buffer.from(e.data).toString() : null]),
    [
      ["memory/INDEX.md", 9, "# Memory\n"],
      ["big.png", 10, null],
    ],
  );
});

/** One deflated entry, in the layout GitHub's artifact zips use. */
function zip(name: string, data: Buffer, size: number): Buffer {
  const nameBuf = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(size, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(size, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE(0, 42);
  const at = 30 + nameBuf.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + nameBuf.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([local, nameBuf, data, central, nameBuf, end]);
}

test("a read that times out is asked once more; a write never is", async () => {
  const seen: string[] = [];
  let n = 0;
  const fake = (async (_url: string, init: RequestInit) => {
    seen.push(String(init.method));
    n++;
    return n === 1
      ? new Response("bad gateway", { status: 502 })
      : Response.json({ data: { ok: true } });
  }) as unknown as typeof fetch;
  const read = await githubClient("t", { fetch: fake }).graphql("query { viewer { login } }");
  assert.equal(read.ok, true);
  assert.equal(seen.length, 2);

  seen.length = 0;
  n = 0;
  const write = await githubClient("t", { fetch: fake }).request("POST", "repos/a/b/issues", {
    body: { title: "x" },
  });
  assert.equal(write.ok, false);
  assert.equal(seen.length, 1, "a post is never sent twice");
});

test("a first load can stream what it is doing, and ends with the org", async () => {
  const { get } = await setup();
  const res = await get("/api/org?progress=1");
  assert.match(res!.headers.get("content-type") ?? "", /ndjson/);
  const lines = (await res!.text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const steps = lines.filter((l) => l.step);
  assert.ok(
    steps.some((l) => l.repo === "cto" && l.step === "checking for changes"),
    "each repository says what it is doing",
  );
  assert.ok(steps.some((l) => l.repo === "cto" && l.step === "ready"));
  assert.equal(lines.at(-1).org.org, "acme", "and the org comes last");
});

test("a first load that is cut off is asked for again; an error the server sent is not", async () => {
  // @ts-expect-error: the page's own module, plain JavaScript with no types
  const { getOrgWithProgress } = await import("../templates/portal/js/api.js");
  const step = '{"repo":"cto","step":"checking for changes"}\n';
  const org = '{"org":{"org":"acme"}}\n';
  const real = globalThis.fetch;
  let asked = 0;
  const serve = (...answers: Array<string | null>) => {
    asked = 0;
    globalThis.fetch = (async () => {
      const text = answers[Math.min(asked++, answers.length - 1)];
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          // null is a connection that drops after the first step rather than ending.
          if (sent) return text === null ? c.error(new TypeError("network error")) : c.close();
          sent = true;
          c.enqueue(new TextEncoder().encode(text ?? step));
        },
      });
      return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
    }) as typeof fetch;
  };
  try {
    serve(step, step + org);
    assert.equal((await getOrgWithProgress(() => {})).org, "acme");
    assert.equal(asked, 2, "ended early, asked again");

    serve(null, step + org);
    assert.equal((await getOrgWithProgress(() => {})).org, "acme");
    assert.equal(asked, 2, "dropped, asked again");

    serve('{"error":"Bad credentials"}\n');
    await assert.rejects(
      getOrgWithProgress(() => {}),
      /Bad credentials/,
    );
    assert.equal(asked, 1, "an error is an answer");

    serve(step);
    await assert.rejects(
      getOrgWithProgress(() => {}),
      /did not arrive/,
    );
    assert.equal(asked, 3, "and it does give up");
  } finally {
    globalThis.fetch = real;
  }
});

test("GitHub not answering is not a no, so it does not sign anybody out", async () => {
  /* Any failed read of org.yaml used to count as "not one of the humans": the portal cleared
     the cookie and every MCP client was sent to sign in again, on a 502. */
  const { root, gh, portal } = await setup();
  const human = readFileSync(join(root, "roster-ops", "org.yaml"), "utf8").match(
    /github: ([\w-]+)/,
  )?.[1];
  assert.ok(human, "the tenant names a human");
  assert.equal(await humanVerdict(portal, gh, human), "yes");
  assert.equal(await humanVerdict(portal, gh, "somebody-else"), "no");

  const failing = (status?: number) =>
    ({ ...gh, request: async () => ({ ok: false, status, error: "nope" }) }) as typeof gh;
  const fresh = () =>
    createPortal({
      org: "acme",
      opsName: "roster-ops",
      kv: memoryKV(),
      root: `/@roster-test/${++n}`,
    });
  for (const status of [undefined, 502, 503, 403, 429]) {
    assert.equal(
      await humanVerdict(fresh(), failing(status), human),
      "unknown",
      `status ${status}`,
    );
  }
  // The token refused, or the ops repo gone from view: those are a no.
  assert.equal(await humanVerdict(fresh(), failing(401), human), "no");
  assert.equal(await humanVerdict(fresh(), failing(404), human), "no");
});
