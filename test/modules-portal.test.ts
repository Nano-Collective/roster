import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setModule } from "../src/lib/modules.js";
import { type Actor, createPortal, handlePortal } from "../src/portal/handler.js";
import { memoryKV } from "../src/portal/kv.js";
import { callTool } from "../src/portal/mcp.js";
import { serveRepos } from "./helpers/githubrepos.js";
import { makeTenant } from "./helpers/tenant.js";

/**
 * The Modules screen's server, read from "GitHub" the way a hosted portal reads it: what is on,
 * what a page is sent, and what turning one on writes.
 */

const MODULE = `id: traffic
name: Traffic
summary: Visits by week.
roster: 1
suggest: [cmo]
config:
  - { id: site, label: Website ID }
jobs:
  - { id: weekly, run: pull.mjs, schedule: "0 6 * * 1" }
pages:
  - { id: overview, title: Overview, file: pages/overview.yaml }
  - { id: custom, title: Custom, file: pages/custom/index.html }
  - { id: outbox, title: Outbox, file: pages/outbox.yaml }
`;

const OUTBOX = `title: Outbox
blocks:
  - { type: files, folder: outbox/ }
  - { type: table, file: outbox/picture.jpg }
`;

const PAGE = `title: Traffic, week by week
blocks:
  - { type: stat, title: Visits, file: series.csv, column: visits }
  - { type: line, file: series.csv, x: week, y: [visits] }
  - { type: table, file: missing.csv }
  - { type: pie, file: series.csv }
  - { type: table, file: "../../cto/STATE.md" }
`;

let n = 0;
async function setup(opts: { on?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "roster-modportal-"));
  const ws = await makeTenant(root, {
    org: "acme",
    staff: [
      { handle: "cto", name: "Chief Technology Officer" },
      { handle: "cmo", name: "Chief Marketing Officer" },
    ],
  });
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  write("roster-ops/modules/traffic/module.yaml", MODULE);
  write("roster-ops/modules/traffic/README.md", "# Traffic\n");
  write("roster-ops/modules/traffic/pull.mjs", "");
  write("roster-ops/modules/traffic/pages/overview.yaml", PAGE);
  write("roster-ops/modules/traffic/pages/custom/index.html", "<p>mine</p>");
  write("cmo/data/traffic/series.csv", "week,visits\n2026-11-02,10\n2026-11-09,15\n");
  write("roster-ops/modules/traffic/pages/outbox.yaml", OUTBOX);
  write("cmo/data/traffic/outbox/draft.md", "A draft.\nImage: picture.jpg\n");
  write("cmo/data/traffic/outbox/picture.jpg", "not really a picture");
  write(
    "cmo/data/traffic/_runs.json",
    JSON.stringify([{ job: "weekly", at: "2026-11-30T06:00:00Z", ok: true, trigger: "schedule" }]),
  );
  if (opts.on) {
    const file = join(ws.opsDir, "org.yaml");
    writeFileSync(
      file,
      setModule(readFileSync(file, "utf8"), {}, "traffic", { owner: "cmo", site: "abc" }),
    );
  }
  const gh = serveRepos("acme", root, ["roster-ops", "cto", "cmo"]);
  const portal = createPortal({
    org: "acme",
    opsName: "roster-ops",
    kv: memoryKV(),
    root: `/@roster-modtest/${++n}`,
  });
  const as = (canWrite: boolean): Actor => ({ gh, id: "someone", canWrite });
  const get = async (path: string) =>
    (await handlePortal(new Request(`http://portal${path}`), portal, as(false)))!.json() as any;
  const post = async (path: string, body: unknown, canWrite = true) => {
    const res = (await handlePortal(
      new Request(`http://portal${path}`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "x-roster": "1" },
      }),
      portal,
      as(canWrite),
    ))!;
    return { status: res.status, body: (await res.json()) as any };
  };
  return { root, ws, gh, get, post, portal, as };
}

test("the Modules screen lists what is on, whose it is, and how its job last went", async () => {
  const t = await setup({ on: true });
  const d = await t.get("/api/modules");
  const m = d.modules.find((x: any) => x.id === "traffic");
  assert.equal(m.on, true);
  assert.equal(m.owner, "cmo");
  assert.deepEqual(m.settings, { site: "abc" });
  assert.deepEqual(m.problems, []);
  assert.equal(m.runs[0].job, "weekly");
  assert.equal(m.builtin, false);
});

test("a page is sent with the files its blocks read, and no file outside its data", async () => {
  const t = await setup({ on: true });
  const p = await t.get("/api/modules/page?m=traffic&p=overview");
  assert.equal(p.title, "Traffic, week by week");
  assert.deepEqual(Object.keys(p.files), ["series.csv"]);
  assert.match(p.files["series.csv"], /2026-11-09,15/);
  // A file no job has written yet is not a fault: its block says there is no data yet.
  assert.deepEqual(p.missing, ["missing.csv"]);
  const problems = p.problems.join(" | ");
  assert.doesNotMatch(problems, /missing\.csv/);
  assert.match(problems, /block 4 should have a type/);
  assert.match(problems, /STATE\.md is not a file this page can read/);
  assert.ok(!JSON.stringify(p).includes("Chief Technology"), "nothing from another repo");

  const custom = await t.get("/api/modules/page?m=traffic&p=custom");
  assert.equal(custom.kind, "html");
  assert.equal(custom.html, "<p>mine</p>");
  assert.deepEqual(Object.keys(custom.files).sort(), ["_runs.json", "series.csv"]);
});

test("a picture beside a draft does not cost the page: it is left out of the list", async () => {
  const t = await setup({ on: true });
  // The hosted portal does not hold a picture's bytes, and reading one throws.
  const p = await t.get("/api/modules/page?m=traffic&p=outbox");
  assert.equal(p.error, undefined, JSON.stringify(p));
  assert.deepEqual(p.blocks[0].items, ["outbox/draft.md"]);
  assert.deepEqual(Object.keys(p.files), ["outbox/draft.md"]);
  // Named by a block, it is said, since somebody asked for it.
  assert.match(p.problems.join(" | "), /outbox\/picture\.jpg is not text a page can show/);
});

test("a page of a module that is off is not served", async () => {
  const t = await setup();
  const p = await t.get("/api/modules/page?m=traffic&p=overview");
  assert.match(p.error, /not turned on/);
});

test("turning one on writes org.yaml, and says when its workflow could not be written", async () => {
  const t = await setup();
  const refused = await t.post("/api/modules/save", { id: "traffic", owner: "cmo" }, false);
  assert.equal(refused.status, 403);
  const empty = await t.post("/api/modules/save", { id: "traffic", owner: "cmo" });
  assert.match(empty.body.error, /needs site/);

  const r = await t.post("/api/modules/save", {
    id: "traffic",
    owner: "cmo",
    staff: ["cto"],
    settings: { site: "abc" },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const org = readFileSync(join(t.ws.opsDir, "org.yaml"), "utf8");
  assert.match(org, /modules:\n {2}traffic:\n {4}owner: cmo\n {4}staff: \[cto\]\n {4}site: abc/);
  // The fake GitHub has no Git Data API, so the workflow commit fails, and that is reported
  // rather than undoing the save.
  assert.equal(r.body.callers.length, 1);
  assert.equal(r.body.callers[0].path, "cmo/.github/workflows/cmo-modules.yaml");
  assert.equal(r.body.callers[0].ok, false);
});

test("Run now on a module turned on by hand tries to write its missing workflow", async () => {
  const t = await setup({ on: true });
  const r = await t.post("/api/modules/run", { id: "traffic", job: "weekly" });
  // The fake GitHub starts no workflows and has no Git Data API, so the write is tried and
  // fails, and the reason the run could not start is what comes back.
  assert.equal(r.status, 400);
  assert.match(r.body.error, /could not start cmo-modules\.yaml/);
  const off = await t.post("/api/modules/run", { id: "nope", job: "weekly" });
  assert.match(off.body.error, /nope is not turned on/);
});

test("a module is proposed as a pull request only once it checks out", async () => {
  const t = await setup();
  const files = {
    "module.yaml": `id: plausible
name: Plausible
summary: Visits by week from Plausible.
roster: 1
credentials:
  - { id: token, label: API key }
jobs:
  - { id: weekly, run: pull.mjs, schedule: "0 6 * * 1" }
`,
    "README.md": "# Plausible\n",
    "pull.mjs": "console.log('hi')\n",
  };
  const refused = await t.post("/api/modules/propose", { id: "plausible", files }, false);
  assert.equal(refused.status, 403);

  const missing = { ...files, "module.yaml": files["module.yaml"].replace("pull.mjs", "gone.mjs") };
  const bad = await t.post("/api/modules/propose", { id: "plausible", files: missing });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /plausible has problems:[\s\S]*gone\.mjs/);

  for (const path of ["../org.yaml", "/etc/x", "a//b", "pages/./x"]) {
    const r = await t.post("/api/modules/propose", {
      id: "plausible",
      files: { ...files, [path]: "x" },
    });
    assert.match(r.body.error, /not a path inside/, path);
  }
  const noYaml = await t.post("/api/modules/propose", {
    id: "plausible",
    files: { "README.md": "x" },
  });
  assert.match(noYaml.body.error, /needs module\.yaml/);
  const badId = await t.post("/api/modules/propose", { id: "Bad_Id", files });
  assert.match(badId.body.error, /not a usable id/);

  // Valid: it reaches GitHub, which in this fake has no Git Data API, so the write is what fails.
  const ok = await t.post("/api/modules/propose", { id: "plausible", files });
  assert.match(ok.body.error, /failed/);
  assert.doesNotMatch(ok.body.error, /problems/);
});

test("connected agents list, read and propose modules over MCP", async () => {
  const t = await setup({ on: true });
  const actor = t.as(true);
  const list = await callTool("list_modules", {}, t.portal, actor);
  assert.match(list, /- traffic \(Traffic\): Visits by week\. \[on, owned by cmo/);
  const yaml = await callTool("read_module", { id: "traffic" }, t.portal, actor);
  assert.match(yaml, /^id: traffic/);
  await assert.rejects(
    callTool("read_module", { id: "traffic", file: "../../org.yaml" }, t.portal, actor),
  );
  await assert.rejects(
    callTool("create_module", { id: "x2", files: { "module.yaml": "id: x2\n" } }, t.portal, actor),
    /x2 has problems/,
  );
});

test("a key kept on the owner's repo alone is stored, not missing", async () => {
  const t = await setup();
  const keyed = `id: keyed
name: Keyed
summary: Needs a key.
roster: 1
credentials:
  - { id: token, label: Token }
jobs:
  - { id: sync, run: sync.mjs, schedule: "0 6 * * *" }
`;
  mkdirSync(join(t.root, "roster-ops/modules/keyed"), { recursive: true });
  writeFileSync(join(t.root, "roster-ops/modules/keyed/module.yaml"), keyed);
  writeFileSync(join(t.root, "roster-ops/modules/keyed/README.md"), "# Keyed\n");
  writeFileSync(join(t.root, "roster-ops/modules/keyed/sync.mjs"), "");
  const file = join(t.ws.opsDir, "org.yaml");
  writeFileSync(file, setModule(readFileSync(file, "utf8"), {}, "keyed", { owner: "cmo" }));

  const on: Record<string, string[]> = { cmo: ["MODULE_KEYED_TOKEN"], cto: [] };
  const gh = {
    graphql: t.gh.graphql.bind(t.gh),
    async request(method: string, path: string, opts?: any) {
      const m = /^repos\/acme\/([^/]+)\/actions\/(organization-)?secrets$/.exec(
        path.split("?")[0]!,
      );
      if (method === "GET" && m) {
        const names = m[2] ? [] : (on[m[1]!] ?? []);
        return { ok: true, status: 200, data: { secrets: names.map((name) => ({ name })) } };
      }
      return t.gh.request(method, path, opts);
    },
  } as unknown as Actor["gh"];
  const get = async () =>
    (
      (await (await handlePortal(new Request("http://portal/api/modules"), t.portal, {
        gh,
        id: "someone",
        canWrite: false,
      }))!.json()) as any
    ).modules.find((x: any) => x.id === "keyed");

  assert.equal((await get()).keys, "stored");
  on.cmo = [];
  on.cto = ["MODULE_KEYED_TOKEN"];
  assert.equal((await get()).keys, "missing");
});
