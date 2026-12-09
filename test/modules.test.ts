import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { newModuleFiles, setModule } from "../src/lib/modules.js";

/**
 * A module is a promise that what staff build survives an upgrade and can be checked before it
 * runs. So the checks are the product: every one here is a mistake that would otherwise surface
 * as a job that never fires, a page that never loads, or a key nobody was asked for.
 */

const ops = join(import.meta.dirname, "..", "templates", "ops");
const m = (await import(`file://${join(ops, "modules.mjs")}`)) as any;
const { parseYaml } = (await import(`file://${join(ops, "compose.mjs")}`)) as any;

/** An ops repo in a temp folder holding the given files, and its modules read back. */
function opsWith(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "roster-modules-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  try {
    return m.readModules(dir, parseYaml) as any[];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const UMAMI = `id: umami
name: Umami Analytics
summary: Weekly traffic and events from Umami.
roster: 1
suggest: [cmo]
config:
  - { id: site, label: Website ID, pattern: "^[0-9a-f-]+$" }
credentials:
  - { id: token, label: API key }
jobs:
  - { id: weekly, run: jobs/weekly.mjs, schedule: "0 6 * * 1" }
pages:
  - { id: traffic, title: Traffic, file: pages/traffic.yaml }
setup:
  - { say: "Open Umami, then Settings, then API keys.", link: "https://cloud.umami.is/settings" }
  - { ask: token }
  - say: Copy the website ID from the site's settings, then paste it here.
  - { ask: site }
  - { run: weekly }
`;

const umamiFiles = {
  "modules/umami/module.yaml": UMAMI,
  "modules/umami/README.md": "# Umami\n",
  "modules/umami/jobs/weekly.mjs": "",
  "modules/umami/pages/traffic.yaml": "",
};

test("a whole module reads back as written, with nothing wrong", () => {
  const [u] = opsWith(umamiFiles);
  assert.deepEqual(u.problems, []);
  assert.equal(u.name, "Umami Analytics");
  assert.equal(u.data, "data/umami/", "a module with jobs keeps its data under its own id");
  assert.equal(u.credentials[0].secret, "MODULE_UMAMI_TOKEN");
  assert.equal(u.setup[0].say, "Open Umami, then Settings, then API keys.");
  assert.equal(u.setup[2].say, "Copy the website ID from the site's settings, then paste it here.");
  assert.deepEqual(u.jobs[0], {
    id: "weekly",
    run: "jobs/weekly.mjs",
    schedule: "0 6 * * 1",
    button: "",
    after: "",
    alert: "",
  });
});

test("a comma inside quotes is text, not the end of the value", () => {
  assert.deepEqual(parseYaml('- { say: "a, b", link: x }'), [{ say: "a, b", link: "x" }]);
  assert.deepEqual(parseYaml("k: [a, 'b, c']"), { k: ["a", "b, c"] });
});

test("a new module is valid before anything is filled in", () => {
  const files = newModuleFiles("weekly-read", "Weekly read", "A Monday summary of the numbers.");
  const mods = opsWith(
    Object.fromEntries(Object.entries(files).map(([f, t]) => [`modules/weekly-read/${f}`, t])),
  );
  assert.equal(mods.length, 1);
  assert.deepEqual(mods[0].problems, []);
});

test("every way a module can be wrong is named", () => {
  const cases: Array<[string, string, RegExp]> = [
    ["no contract", UMAMI.replace("roster: 1\n", ""), /which contract/],
    ["a newer contract", UMAMI.replace("roster: 1", "roster: 99"), /needs roster contract 99/],
    [
      "two starts",
      UMAMI.replace('schedule: "0 6 * * 1"', 'schedule: "0 6 * * 1", button: Go'),
      /exactly one of schedule/,
    ],
    ["no start", UMAMI.replace(', schedule: "0 6 * * 1"', ""), /exactly one of schedule/],
    ["a named cron", UMAMI.replace("0 6 * * 1", "0 6 * * MON"), /not a five-field cron/],
    ["a missing script", UMAMI.replace("jobs/weekly.mjs", "jobs/daily.mjs"), /not in the module/],
    ["a script outside", UMAMI.replace("jobs/weekly.mjs", "../cmo/x.mjs"), /outside the module/],
    [
      "a page of the wrong kind",
      UMAMI.replace("pages/traffic.yaml", "pages/traffic.md"),
      /\.yaml page/,
    ],
    ["asking for nothing", UMAMI.replace("{ ask: site }", "{ ask: sight }"), /asks for sight/],
    ["never asking", UMAMI.replace("  - { ask: token }\n", ""), /never asks for token/],
    [
      "running nothing",
      UMAMI.replace("{ run: weekly }", "{ run: daily }"),
      /runs daily, which is not/,
    ],
    ["a reserved name", UMAMI.replace("id: site,", "id: owner,"), /roster keeps for itself/],
    [
      "the wrong folder",
      UMAMI.replace("id: umami", "id: plausible"),
      /its folder is modules\/umami/,
    ],
    ["data outside data/", UMAMI.replace("suggest:", "data: memory/\nsuggest:"), /under data\//],
    ["a plain http link", UMAMI.replace("https://cloud", "http://cloud"), /https:/],
  ];
  for (const [what, yaml, want] of cases) {
    const [u] = opsWith({ ...umamiFiles, "modules/umami/module.yaml": yaml });
    assert.ok(
      u.problems.some((p: string) => want.test(p)),
      `${what}: wanted ${want}, got ${JSON.stringify(u.problems)}`,
    );
  }
});

test("a module without a README is not finished", () => {
  const { "modules/umami/README.md": _gone, ...rest } = umamiFiles;
  const [u] = opsWith(rest);
  assert.ok(u.problems.some((p: string) => /README/.test(p)));
});

test("a module that does not parse is reported, and the others still read", () => {
  const mods = opsWith({ ...umamiFiles, "modules/bad/module.yaml": "id: [unclosed\n  - x" });
  assert.deepEqual(
    mods.map((x) => x.id),
    ["bad", "umami"],
  );
  assert.ok(mods[0].problems.length);
  assert.deepEqual(mods[1].problems, []);
});

/** A small module that builds on others, for the checks across modules. */
const composed = (id: string, uses: string[], after = "") => ({
  [`modules/${id}/module.yaml`]: `id: ${id}
name: ${id}
summary: Built on ${uses.join(", ") || "nothing"}.
roster: 1
uses: [${uses.join(", ")}]
${after ? `jobs:\n  - { id: join, run: join.mjs, after: ${after} }\n` : ""}`,
  [`modules/${id}/README.md`]: "x",
  [`modules/${id}/join.mjs`]: "",
});

test("composing: what uses and after point at has to exist", () => {
  const mods = opsWith({
    ...umamiFiles,
    ...composed("report", ["umami", "ghost"], "umami.monthly"),
    ...composed("loose", [], "umami.weekly"),
  });
  const by = Object.fromEntries(mods.map((x) => [x.id, x.problems.join(" | ")]));
  assert.match(by.report!, /uses ghost, and there is no module ghost/);
  assert.match(by.report!, /umami has no job monthly/);
  assert.match(by.loose!, /should list umami under uses/);
});

test("composing: a module that ends up using itself is a loop", () => {
  const mods = opsWith({
    ...composed("a", ["b"]),
    ...composed("b", ["c"]),
    ...composed("c", ["a"]),
  });
  for (const x of mods)
    assert.ok(
      x.problems.some((p: string) => /loop/.test(p)),
      x.id,
    );
  const fine = opsWith({ ...composed("a", ["b"]), ...composed("b", []) });
  for (const x of fine) assert.deepEqual(x.problems, [], x.id);
});

const ORG = {
  org: "acme",
  staff: [{ handle: "cto" }, { handle: "cmo" }],
};

test("turned on: owner, staff, settings and secrets come from org.yaml", () => {
  const mods = opsWith(umamiFiles);
  const [e] = m.enabledModules(
    { ...ORG, modules: { umami: { owner: "cmo", staff: ["cto"], site: "1b2c-3d" } } },
    mods,
  );
  assert.deepEqual(e.problems, []);
  assert.equal(e.owner, "cmo");
  assert.deepEqual(e.settings, { site: "1b2c-3d" });
  assert.deepEqual(e.secrets, [{ field: "token", label: "API key", name: "MODULE_UMAMI_TOKEN" }]);
  assert.deepEqual(
    m
      .modulesOf(
        { ...ORG, modules: { umami: { owner: "cmo", staff: ["cto"], site: "1" } } },
        mods,
        "cto",
      )
      .map((x: any) => x.id),
    ["umami"],
  );
});

test("turned on: what this org got wrong is named", () => {
  const mods = opsWith({ ...umamiFiles, ...composed("report", ["umami"]) });
  const problems = (modules: Record<string, unknown>) =>
    m
      .enabledModules({ ...ORG, modules }, mods)
      .flatMap((e: any) => e.problems)
      .join(" | ");
  assert.match(problems({ umami: { site: "1" } }), /needs an owner/);
  assert.match(problems({ umami: { owner: "cfo", site: "1" } }), /cfo is not a staff member/);
  assert.match(problems({ umami: { owner: "cmo" } }), /needs site/);
  assert.match(problems({ umami: { owner: "cmo", site: "NOT HEX" } }), /does not look like/);
  assert.match(problems({ report: {} }), /uses umami, which this org has not turned on/);
  assert.match(problems({ plausible: {} }), /no modules\/plausible/);
  assert.equal(problems({ umami: { owner: "cmo", site: "1" }, report: {} }), "");
});

test("writing org.yaml keeps the comments and the rest of the file", () => {
  const text = `# The org.\norg: acme\n\n# Who does what.\nstaff:\n  - { handle: cmo }\n`;
  const once = setModule(text, {}, "umami", { owner: "cmo", staff: ["cto"], site: "1b2c" });
  assert.match(once, /^# The org\.\norg: acme\n\n# Who does what\.\nstaff:/);
  assert.deepEqual(parseYaml(once).modules, {
    umami: { owner: "cmo", staff: ["cto"], site: "1b2c" },
  });

  const twice = setModule(once, parseYaml(once), "report", {});
  assert.deepEqual(Object.keys(parseYaml(twice).modules), ["umami", "report"]);
  const gone = setModule(twice, parseYaml(twice), "umami", null);
  assert.deepEqual(Object.keys(parseYaml(gone).modules), ["report"]);
  const none = setModule(gone, parseYaml(gone), "report", null);
  assert.equal(parseYaml(none).modules, undefined);
  assert.match(none, /staff:\n {2}- \{ handle: cmo \}/);
});

const c = (await import(`file://${join(ops, "connectors.mjs")}`)) as any;
const { setConnector } = await import("../src/lib/connectors.js");

test("connectors are modules: saving one moves the old connectors: block under modules:", () => {
  const text = `org: acme\nstaff:\n  - { handle: cto }\n\nconnectors:\n  sentry:\n    staff: [cto]\n\nmodules:\n  umami:\n    owner: cmo\n`;
  const org = parseYaml(text);
  const after = setConnector(text, org, "linear", { staff: ["cto"] });
  const read = parseYaml(after);
  assert.equal(read.connectors, undefined);
  assert.deepEqual(Object.keys(read.modules), ["umami", "sentry", "linear"]);
  assert.deepEqual(
    c.declared(read).map((x: any) => x.id),
    ["sentry", "linear"],
    "the module folder is not read as a service",
  );
  assert.deepEqual(
    m.enabledModules(read, []).map((x: any) => x.id),
    ["umami"],
    "and a service is not read as a module folder",
  );
  // An org.yaml from before is still read as it is.
  assert.deepEqual(
    c.declared(org).map((x: any) => x.id),
    ["sentry"],
  );
});

test("a module with an mcp part is a service its owner and staff get, with its own key", async () => {
  const yaml = `id: tracker
name: Tracker
summary: Issues from our own tracker.
roster: 1
config:
  - { id: team, label: Team }
credentials:
  - { id: token, label: API key }
mcp:
  url: https://mcp.example.com/\${team}/mcp
  headers:
    Authorization: Bearer \${token}
`;
  const mods = opsWith({ "modules/tracker/module.yaml": yaml, "modules/tracker/README.md": "x" });
  assert.deepEqual(mods[0].problems, []);
  const org = { ...ORG, modules: { tracker: { staff: ["cto"], team: "core" } } };
  const extra = m.mcpServices(org, mods);
  const run = await c.prepare({
    org,
    handle: "cto",
    permissions: "write",
    agentId: "claude",
    secrets: { MODULE_TRACKER_TOKEN: "t-1" },
    dir: tmpdir(),
    fetchToken: async () => "",
    extra,
  });
  assert.deepEqual(
    run.connected.map((x: any) => x.id),
    ["tracker"],
  );
  const wired = JSON.stringify(run.wiring.files);
  assert.match(wired, /https:\/\/mcp\.example\.com\/core\/mcp/);
  assert.match(wired, /Bearer t-1/);

  const bad = opsWith({
    // biome-ignore lint/suspicious/noTemplateCurlyInString: module.yaml spells a field this way
    "modules/tracker/module.yaml": yaml.replace("${token}", "${secret}"),
    "modules/tracker/README.md": "x",
  });
  assert.ok(bad[0].problems.some((p: string) => /fills in \$\{secret\}/.test(p)));
  const named = opsWith({
    "modules/sentry/module.yaml": yaml.replace("id: tracker", "id: sentry"),
    "modules/sentry/README.md": "x",
  });
  assert.ok(named[0].problems.some((p: string) => /connector roster ships/.test(p)));
});

/* ------------------------------ jobs ------------------------------ */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const { callerChanges, moduleCaller, moduleCrons } = await import("../src/lib/modulesplan.js");

/** A real ops folder and a real brain git repo, so the runner's git checks are the real ones. */
function jobWorld() {
  const root = mkdtempSync(join(tmpdir(), "roster-jobs-"));
  const opsDir = join(root, "ops");
  const brainDir = join(root, "brain");
  const write = (base: string, rel: string, text: string) => {
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    writeFileSync(join(base, rel), text);
  };
  for (const [rel, text] of Object.entries({
    ...umamiFiles,
    ...composed("report", ["umami"], "umami.weekly"),
  }))
    write(opsDir, rel, text);
  mkdirSync(brainDir);
  const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git(["init", "-q"], brainDir);
  // A Windows runner checks files out with CRLF, and a restored file is then not what was written.
  git(["config", "core.autocrlf", "false"], brainDir);
  write(brainDir, "STATE.md", "state\n");
  git(["add", "."], brainDir);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], brainDir);
  const mods = m.readModules(opsDir, parseYaml);
  return { root, opsDir, brainDir, git, mods, write };
}

const JOB_ORG = {
  ...ORG,
  modules: { umami: { owner: "cmo", site: "ab12" }, report: { owner: "cmo" } },
};

test("a scheduled run does its jobs, then what runs after them, and records each", async () => {
  const w = jobWorld();
  try {
    const seen: any[] = [];
    const { results, paths } = await m.runJobs({
      org: JOB_ORG,
      mods: w.mods,
      opsDir: w.opsDir,
      brainDir: w.brainDir,
      owner: "cmo",
      schedule: "0  6 * * 1",
      secrets: { MODULE_UMAMI_TOKEN: "k", CMO_APP_PRIVATE_KEY: "never" },
      git: w.git,
      clone: async () => null,
      exec: async (script: string, env: any) => {
        seen.push({ script, env });
        w.write(env.ROSTER_DATA, "out.json", "{}");
        return { ok: true };
      },
    });
    assert.deepEqual(
      results.map((r: any) => `${r.module}.${r.job}:${r.trigger}`),
      ["umami.weekly:schedule", "report.join:after"],
    );
    assert.deepEqual(paths, ["data/umami/", "data/report/"]);
    const env = seen[0].env;
    assert.deepEqual(JSON.parse(env.ROSTER_CREDENTIALS), { token: "k" }, "its own key only");
    assert.deepEqual(JSON.parse(env.ROSTER_CONFIG), { site: "ab12" });
    assert.ok(!JSON.stringify(env).includes("never"), "no other secret reaches a job");
    assert.equal(JSON.parse(seen[1].env.ROSTER_USES).umami, join(w.brainDir, "data/umami/"));
    const runs = JSON.parse(readFileSync(join(w.brainDir, "data/umami/_runs.json"), "utf8"));
    assert.equal(runs[0].ok, true);
    assert.equal(runs[0].job, "weekly");
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("a job that writes outside its data is undone and fails, and nothing runs after it", async () => {
  const w = jobWorld();
  try {
    const { results } = await m.runJobs({
      org: JOB_ORG,
      mods: w.mods,
      opsDir: w.opsDir,
      brainDir: w.brainDir,
      owner: "cmo",
      module: "umami",
      job: "weekly",
      secrets: {},
      git: w.git,
      clone: async () => null,
      exec: async () => {
        w.write(w.brainDir, "STATE.md", "vandalised\n");
        w.write(w.brainDir, "memory/new.md", "x");
        return { ok: true };
      },
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, false);
    assert.match(results[0].note, /wrote outside data\/umami\//);
    assert.equal(readFileSync(join(w.brainDir, "STATE.md"), "utf8"), "state\n");
    assert.ok(!existsSync(join(w.brainDir, "memory/new.md")));
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("nothing runs for another owner's cron, or for a module with problems", async () => {
  const w = jobWorld();
  try {
    const none = m.jobsToRun({ ...JOB_ORG }, w.mods, { owner: "cto", schedule: "0 6 * * 1" });
    assert.deepEqual(none, []);
    const broken = m.jobsToRun({ ...JOB_ORG, modules: { umami: { owner: "cmo" } } }, w.mods, {
      owner: "cmo",
      schedule: "0 6 * * 1",
    });
    assert.deepEqual(broken, [], "umami without its site setting does not run");
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("the modules workflow carries every cron its owner's modules fire on, and only theirs", () => {
  const w = jobWorld();
  try {
    const cmo = { handle: "cmo", dir: "cmo", secretPrefix: "CMO" };
    const text = moduleCaller(JOB_ORG, w.mods, cmo, "acme/roster-ops")!;
    assert.match(text, /- cron: "0 6 \* \* 1"/);
    assert.match(text, /uses: acme\/roster-ops\/\.github\/workflows\/module-job\.yaml@main/);
    assert.match(text, /secret_prefix: CMO/);
    assert.match(text, /group: cmo-modules/);
    assert.match(text, /Jobs: umami\.weekly, report\.join/);
    assert.deepEqual(moduleCrons(JOB_ORG, w.mods, "cmo"), ["0 6 * * 1"]);
    assert.equal(moduleCaller(JOB_ORG, w.mods, { ...cmo, handle: "cto" }, "acme/roster-ops"), null);

    const have: Record<string, string> = {
      "cto/.github/workflows/cto-modules.yaml": text.replaceAll("cmo", "cto"),
      "cmo/.github/workflows/cmo-modules.yaml": "name: mine, by hand\n",
    };
    const changes = callerChanges(
      JOB_ORG,
      w.mods,
      [cmo, { handle: "cto", dir: "cto", secretPrefix: "CTO" }],
      "acme/roster-ops",
      (dir: string, path: string) => have[`${dir}/${path}`],
    );
    assert.deepEqual(
      changes.map((c: any) => `${c.dir}:${c.text === null ? "delete" : "write"}`),
      ["cto:delete"],
      "a hand-written file is left alone, and one cto no longer needs goes",
    );
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

/* ------------------------------ prompts ------------------------------ */

const { makeTenant } = await import("./helpers/tenant.js");

test("staff are told about their modules, the org's others, and to use modules first", async () => {
  const root = mkdtempSync(join(tmpdir(), "roster-modprompt-"));
  try {
    const ws = await makeTenant(root, {
      staff: [
        { handle: "cto", name: "Chief Technology Officer" },
        { handle: "cmo", name: "Chief Marketing Officer" },
      ],
    });
    for (const [rel, text] of Object.entries({
      ...umamiFiles,
      "modules/umami/STAFF.md": "# Umami\n\nseries.csv has one row per week. {{not.a.token}}\n",
      ...composed("spare", []),
    })) {
      mkdirSync(dirname(join(ws.opsDir, rel)), { recursive: true });
      writeFileSync(join(ws.opsDir, rel), text);
    }
    const orgFile = join(ws.opsDir, "org.yaml");
    writeFileSync(
      orgFile,
      setModule(readFileSync(orgFile, "utf8"), {}, "umami", {
        owner: "cmo",
        staff: ["cto"],
        site: "ab12",
      }),
    );
    const { compose } = (await import(`file://${join(ops, "compose.mjs")}`)) as any;
    // The framework's prompts, the same ones a tenant is given.
    const say = (staff: string) =>
      compose({ opsDir: ws.opsDir, brainsDir: root, staff, kind: "daily" }) as string;
    const cmo = say("cmo");
    assert.match(cmo, /## Modules/);
    assert.match(cmo, /\*\*Umami Analytics\*\* \(`umami`\)/);
    assert.match(cmo, /Its data is in `cmo\/data\/umami\/` \(yours\)/);
    assert.match(cmo, /series\.csv has one row per week\. \{\{not\.a\.token\}\}/);
    assert.match(cmo, /The org also has: .*`spare`/);
    assert.match(cmo, /Do not add workflows to a brain or product repo by hand/);
    assert.match(say("cto"), /\(cmo's, read only\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a setting or key can be spelled with _, the way services name them", () => {
  const [u] = opsWith({
    ...umamiFiles,
    "modules/umami/module.yaml": UMAMI.replace("{ id: token,", "{ id: api_key,").replace(
      "{ ask: token }",
      "{ ask: api_key }",
    ),
  });
  assert.deepEqual(u.problems, []);
  assert.equal(u.credentials[0].secret, "MODULE_UMAMI_API_KEY");
});

test("an alerting job opens an issue when it fails, adds to it while it fails, and closes it", async () => {
  const fail = {
    title: "Sync canary is failing",
    ok: false,
    module: "c",
    job: "check",
    output: "FAIL",
  };
  const pass = { ...fail, ok: true };
  assert.deepEqual(
    (await m.alertActions([fail], [])).map((a: any) => a.kind),
    ["open"],
  );
  const open = [{ number: 7, title: "Sync canary is failing" }];
  assert.deepEqual(
    (await m.alertActions([fail], open)).map((a: any) => `${a.kind}:${a.number}`),
    ["comment:7"],
  );
  assert.deepEqual(
    (await m.alertActions([pass], open)).map((a: any) => `${a.kind}:${a.number}`),
    ["close:7"],
  );
  assert.deepEqual(await m.alertActions([pass], []), [], "nothing to stand down");
  assert.deepEqual(
    await m
      .alertActions([fail], [{ number: 8, title: "Something else" }])
      .then((x: any) => x[0].kind),
    "open",
    "only an issue with its exact title is its own",
  );
});

test("a failed job's row says what it said last, with its keys cut out", async () => {
  // @ts-expect-error: the framework's own module, plain JS.
  const { errorLine } = await import("../templates/ops/modules.mjs");
  const out = [
    "file:///x/pull.mjs:12",
    "  if (!res.ok) throw new Error(message);",
    "                     ^",
    "",
    "Error: 401 from https://ssl.bing.com/api?apikey=sekrit-value-123 Unauthorized",
    "    at file:///x/pull.mjs:12:22",
    "",
    "Node.js v24.1.0",
  ].join("\n");
  assert.equal(
    errorLine(out, JSON.stringify({ token: "sekrit-value-123" })),
    "Error: 401 from https://ssl.bing.com/api?apikey=[key] Unauthorized",
  );
  const pem = "-----BEGIN KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEF\n-----END KEY-----";
  assert.equal(
    errorLine("bad line MIIEvQIBADANBgkqhkiG9w0BAQEF here", JSON.stringify({ k: pem })),
    "bad line [key] here",
  );
  assert.equal(errorLine("", "{}"), "");
  assert.equal(errorLine("x".repeat(400), "{}").length, 300);
});
