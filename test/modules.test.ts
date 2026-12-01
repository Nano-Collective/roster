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
