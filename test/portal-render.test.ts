import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildExport } from "../src/lib/export.js";
import { loadComposer, readOrg } from "../src/lib/workspace.js";
import { testWorkspace } from "./helpers/workspace.js";

/**
 * The portal has no build step and no browser in CI, so a runtime error in a render
 * function would ship silently: the server still answers 200 and the page is blank.
 *
 * This runs the page's own modules against the real export, in a DOM shim thin enough to
 * be honest about what it proves — that every view renders without throwing, and produces
 * elements. It is not a substitute for looking at it.
 *
 * The UI used to be one HTML file, and this used to extract its `<script>` with a regex and
 * run it in a `vm` context. It is now a shell plus a dozen ES modules, so the shim is
 * installed on `globalThis` and the modules are imported for real. `sandbox` keeps the
 * property names the old harness used — `s.view`, `s.DATA`, `s.INBOX` — mapped onto the
 * state object the modules share, so what these tests assert did not have to move with it.
 */

const ROOT = join(import.meta.dirname, "..");
// A generated tenant; ROSTER_TEST_WORKSPACE points it at a real one, which is how a shape
// the portal cannot render gets caught before it ships.
const ws = await testWorkspace();
const { parseYaml } = await loadComposer(ws.opsDir);
const ORG = JSON.parse(
  JSON.stringify(buildExport(ws, readOrg(ws.opsDir, parseYaml) as any, parseYaml)),
);

function makeNode(tag: string): any {
  const node: any = {
    tagName: tag.toUpperCase(),
    children: [] as any[],
    style: {},
    dataset: {},
    hidden: false,
    // Real enough to be worth asserting on: classList.add used to be a no-op, so a test
    // could not tell a highlighted diff row from an ordinary one.
    classList: {
      add(...cs: string[]) {
        node.className = [node.className, ...cs].filter(Boolean).join(" ");
      },
      remove(...cs: string[]) {
        node.className = String(node.className ?? "")
          .split(/\s+/)
          .filter((c) => c && !cs.includes(c))
          .join(" ");
      },
      contains(c: string) {
        return String(node.className ?? "")
          .split(/\s+/)
          .includes(c);
      },
      toggle() {},
    },
    attributes: {} as Record<string, string>,
    _text: "",
    set textContent(v: string) {
      node._text = v;
      node.children.length = 0;
    },
    get textContent() {
      return (
        node._text +
        node.children.map((c: any) => (typeof c === "string" ? c : c.textContent)).join("")
      );
    },
    set innerHTML(v: string) {
      node._html = v;
    },
    get innerHTML() {
      return node._html ?? "";
    },
    append(...kids: any[]) {
      node.children.push(...kids);
    },
    replaceChildren(...kids: any[]) {
      node.children = kids;
    },
    insertAdjacentHTML(_pos: string, html: string) {
      node._html = (node._html ?? "") + html;
    },
    setAttribute(k: string, v: string) {
      node.attributes[k] = v;
    },
    getAttribute(k: string) {
      return node.attributes[k] ?? null;
    },
    removeAttribute(k: string) {
      delete node.attributes[k];
    },
    addEventListener() {},
    querySelector: () => makeNode("div"),
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ width: 900, height: 600, left: 0, top: 0 }),
    getContext: () => new Proxy({}, { get: () => () => ({}) }),
    focus() {},
    remove() {},
    isConnected: true,
  };
  return node;
}

/** The fixture inbox. Threads are timelines now, not just comments. */
const INBOX_FIXTURE = {
  repos: [{ name: "product", owner: "acme", role: "product" }],
  fetchedAt: new Date().toISOString(),
  errors: [],
  items: [
    {
      repo: "acme/product",
      role: "product",
      kind: "pr",
      number: 7,
      title: "An older pull request",
      labels: ["build"],
      assignees: [],
      author: "bot",
      updatedAt: "2026-01-01T00:00:00Z",
      url: "https://example.invalid/7",
      checks: "passing",
      state: "OPEN",
      createdAt: "2026-01-01T00:00:00Z",
      body: "PR body",
      comments: [],
      events: [],
    },
    {
      repo: "acme/brain",
      role: "brain",
      kind: "issue",
      number: 3,
      title: "Needs a ruling",
      labels: ["decision"],
      assignees: [],
      author: "bot",
      updatedAt: "2026-06-01T00:00:00Z",
      url: "https://example.invalid/3",
      state: "OPEN",
      createdAt: "2026-05-01T00:00:00Z",
      body: "| | ask |\n|---|---|\n| a | b |",
      comments: [{ author: "cmo", createdAt: "2026-05-02T00:00:00Z", body: "a reply" }],
      reactions: [],
      events: [
        { type: "labeled", actor: "cmo", createdAt: "2026-05-02T00:00:00Z", label: "decision" },
        { type: "assigned", actor: "cmo", createdAt: "2026-05-02T00:00:00Z", assignee: "will" },
        {
          type: "comment",
          actor: "cmo",
          createdAt: "2026-05-02T00:00:00Z",
          body: "a reply",
          // How an agent says "seen" without writing anything.
          reactions: [{ content: "EYES", count: 1, by: ["acme-cto"] }],
        },
        {
          type: "referenced",
          actor: "cto",
          createdAt: "2026-05-03T00:00:00Z",
          commit: {
            sha: "ac2f197",
            subject: "ruling: it is a mode, not a kind",
            url: "https://example.invalid/c",
          },
        },
        {
          type: "cross-referenced",
          actor: "cto",
          createdAt: "2026-05-04T00:00:00Z",
          source: {
            repo: "acme/product",
            number: 7,
            title: "An older pull request",
            url: "https://example.invalid/7",
            state: "OPEN",
            kind: "pr",
          },
        },
      ],
    },
    /* A second open issue, so the inbox has a list rather than a single row. It carries no
       replies, which is what "a row says how much conversation is on it" reads as the quiet
       case — that used to be a pull request, and pull requests are not on this screen. */
    {
      repo: "acme/brain",
      role: "brain",
      kind: "issue",
      number: 4,
      title: "A quiet question",
      labels: [],
      assignees: [],
      author: "bot",
      updatedAt: "2026-05-25T00:00:00Z",
      url: "https://example.invalid/4",
      state: "OPEN",
      createdAt: "2026-05-25T00:00:00Z",
      body: "nobody has answered this",
      comments: [],
      reactions: [],
      events: [],
    },
    {
      repo: "acme/brain",
      role: "brain",
      kind: "issue",
      number: 2,
      title: "Something already settled",
      labels: [],
      assignees: [],
      author: "bot",
      updatedAt: "2026-05-20T00:00:00Z",
      url: "https://example.invalid/2",
      state: "CLOSED",
      createdAt: "2026-04-01T00:00:00Z",
      body: "done",
      comments: [],
      events: [],
    },
    {
      repo: "acme/product",
      role: "product",
      kind: "pr",
      number: 6,
      title: "A pull request that landed",
      labels: [],
      assignees: [],
      author: "bot",
      updatedAt: "2026-05-19T00:00:00Z",
      url: "https://example.invalid/6",
      state: "MERGED",
      createdAt: "2026-04-01T00:00:00Z",
      body: "shipped",
      comments: [],
      events: [],
    },
    /* Green checks and a branch that no longer applies: the state the screen used to render
       as ready to merge, because nothing on it read `mergeable`. */
    {
      repo: "acme/product",
      role: "product",
      kind: "pr",
      number: 8,
      title: "A pull request that no longer applies",
      labels: [],
      assignees: [],
      author: "bot",
      updatedAt: "2026-06-02T00:00:00Z",
      url: "https://example.invalid/8",
      checks: "passing",
      mergeable: "CONFLICTING",
      state: "OPEN",
      createdAt: "2026-06-01T00:00:00Z",
      body: "conflicted",
      comments: [],
      events: [],
    },
  ],
};

/** A composed prompt and the layers behind it, as /api/prompt shapes them. */
const PROMPT_FIXTURE = {
  staff: "cto",
  kind: "daily",
  composed: "# You are the CTO\n\nDo a day's work, then hand off.\n",
  layers: [
    {
      rel: "prompts/daily.md",
      path: "roster-ops/prompts/daily.md",
      repo: "roster-ops",
      bytes: 4598,
      optional: false,
      missing: false,
      editable: true,
    },
    {
      rel: "org/voice.md",
      path: "roster-ops/org/voice.md",
      repo: "roster-ops",
      bytes: 3170,
      optional: false,
      missing: false,
      editable: true,
    },
    {
      rel: "staff:prompts/boot.md",
      path: "technology/prompts/boot.md",
      repo: "technology",
      bytes: 0,
      optional: true,
      missing: true,
      editable: false,
    },
  ],
  runtime: [
    {
      rel: "CHARTER.md",
      path: "technology/CHARTER.md",
      repo: "technology",
      bytes: 5802,
      optional: false,
      missing: false,
      editable: true,
    },
    {
      rel: "memory/INDEX.md",
      path: "technology/memory/INDEX.md",
      repo: "technology",
      bytes: 35148,
      optional: false,
      missing: false,
      editable: false,
    },
  ],
  /* An empty list here is how a ReferenceError in the problem renderer shipped: the code path
     never ran, so every view test passed and the screen was blank in a browser. */
  problems: [
    {
      id: "stub",
      level: "error",
      title: "business.md is still the scaffold",
      detail: "Every run is composed on top of it.",
      path: "roster-ops/org/business.md",
      want: "`roster-ops/org/business.md` is still the scaffold. Interview me and write it.",
    },
    {
      id: "echo",
      level: "warning",
      title: "2 lines said in more than one layer",
      detail: "The same rule is stated twice on every run.",
      want: "These lines appear in more than one layer. Decide where each belongs.",
    },
  ],
};

/** One pull request in the detail the inbox does not carry, as /api/pr shapes it. */
const PR_FIXTURE = {
  base: "main",
  head: "cto/a-branch",
  draft: false,
  mergeable: true,
  mergeState: "clean",
  additions: 3,
  deletions: 1,
  changedFiles: 1,
  commits: [
    {
      sha: "ac2f197",
      subject: "ruling: it is a mode, not a kind",
      author: "acme-cto",
      date: "2026-05-03T00:00:00Z",
      url: "https://example.invalid/c",
    },
  ],
  files: [
    {
      path: "src/mode.ts",
      status: "modified",
      additions: 3,
      deletions: 1,
      patch:
        "@@ -1,2 +1,4 @@\n context\n-const old = 1\n+const now = 2\n+const also = 3\n+const more = 4",
    },
  ],
  errors: [],
};

/** Whatever the URL asks for, out of fixtures. Overridable per test via `s.fetch`. */
function fixtureFetch(u: string) {
  const url = String(u);
  return {
    ok: true,
    json: async () =>
      url.startsWith("/api/runs")
        ? runsFixture
        : url.startsWith("/api/charter-example")
          ? charterExampleFixture
          : url.startsWith("/api/staff/progress")
            ? progressFixture
            : url.startsWith("/api/repos")
              ? { repos: [{ name: "product", owner: "acme", role: "product" }] }
              : url.startsWith("/api/labels")
                ? {
                    labels: [
                      { name: "decision", color: "aaa", description: "" },
                      { name: "build", color: "bbb", description: "" },
                    ],
                  }
                : // Before /api/pr, which every one of these also starts with.
                  url.startsWith("/api/promptaudit")
                  ? {
                      staff: "cto",
                      errors: [],
                      problems: PROMPT_FIXTURE.problems.map((p) => ({
                        ...p,
                        kind: "daily",
                        kinds: ["daily"],
                      })),
                    }
                  : url.startsWith("/api/prompt")
                    ? PROMPT_FIXTURE
                    : url.startsWith("/api/pr?")
                      ? PR_FIXTURE
                      : url.startsWith("/api/inbox")
                        ? INBOX_FIXTURE
                        : // Before /api/docs, which is a prefix of it.
                          url.startsWith("/api/docsearch")
                          ? DOC_HITS_FIXTURE
                          : url.startsWith("/api/docs")
                            ? [
                                { file: "README.md", title: "Overview" },
                                { file: "agents.md", title: "Choosing a coding agent" },
                              ]
                            : url.startsWith("/api/orglayer")
                              ? ORG_LAYER_FIXTURE
                              : url.startsWith("/api/staff/plan")
                                ? url.includes("action=retire")
                                  ? {
                                      action: "retire",
                                      plan: {
                                        handle: "cmo",
                                        name: "Chief Marketing Officer",
                                        dir: "marketing",
                                        brain: "acme/marketing",
                                        workflows: ["cmo-daily.yaml", "cmo-mention.yaml"],
                                        peers: [
                                          {
                                            handle: "cto",
                                            dir: "technology",
                                            brain: "acme/technology",
                                            label: "from-cmo",
                                          },
                                        ],
                                        keeps: [
                                          "acme/marketing is untouched",
                                          "103 facts and everything in memory/notes/",
                                        ],
                                        warnings: [],
                                      },
                                    }
                                  : {
                                      action: "hire",
                                      plan: {
                                        dir: "finance",
                                        files: ["CHARTER.md", "staff.yaml"],
                                        labels: ["will", "cfo"],
                                        secrets: ["CFO_APP_ID"],
                                        peers: [
                                          {
                                            handle: "cto",
                                            dir: "technology",
                                            brain: "acme/technology",
                                            label: "from-cfo",
                                          },
                                        ],
                                        warnings: [
                                          "schedule was chosen to sit clear of everyone else's",
                                        ],
                                        staff: {
                                          handle: "cfo",
                                          name: "Chief Financial Officer",
                                          brain: "acme/finance",
                                          schedule: "0 9 * * 1-5",
                                          model: "a-model",
                                        },
                                      },
                                    }
                                : url.startsWith("/api/prompt")
                                  ? PROMPT_FIXTURE
                                  : url.startsWith("/api/thread")
                                    ? INBOX_FIXTURE.items[1]
                                    : url.startsWith("/api/sync")
                                      ? { results: [] }
                                      : url.startsWith("/api/setup/repos")
                                        ? {
                                            repos: [
                                              {
                                                name: "acme-web",
                                                visibility: "PUBLIC",
                                                description: "the site",
                                              },
                                            ],
                                          }
                                        : url.startsWith("/api/setup/status")
                                          ? SETUP_FIXTURE
                                          : url.startsWith("/api/brief")
                                            ? {
                                                kind: "discover",
                                                text: BRIEF_TEXT,
                                                targets: ["roster-ops/org/business.md"],
                                              }
                                            : (orgOverride ?? ORG),
    text: async () =>
      url.startsWith("/api/doc?")
        ? "# Choosing a coding agent\n\nSee [manual steps](manual-steps.md).\n"
        : "sample",
  };
}

/** What `/api/charter-example` answers with: a match, unless a test says there is none. */
let charterExampleFixture: Record<string, unknown> = {
  kind: "cto",
  text: "# Charter — Acme's CTO\n\n## Who I am\n",
};

/** What `/api/staff/progress` answers with: App secrets set, never run. */
let progressFixture: Record<string, unknown> = { app: true, publicApp: true, ran: false };

/** What `/api/runs` answers with. Swapped for the offline shape by the test that needs it. */
const RUNS_ONLINE = {
  online: true,
  fetchedAt: new Date().toISOString(),
  budget: 50,
  spend: { usd: 61.5, known: 2, runs: 3 },
  staff: [
    {
      handle: "cto",
      name: "Chief Technology Officer",
      brain: "acme/technology",
      budget: null,
      spend: { usd: 61.5, known: 2, runs: 3 },
      errors: [],
      runs: [
        {
          id: 3,
          kind: "daily",
          url: "https://github.com/acme/technology/actions/runs/3",
          createdAt: new Date().toISOString(),
          status: "completed",
          conclusion: "success",
          minutes: 41,
          record: { outcome: "success", duration_s: 2400, turns: 88, cost_usd: 40.25 },
        },
        {
          id: 2,
          kind: "mention",
          url: "https://github.com/acme/technology/actions/runs/2",
          createdAt: new Date(Date.now() - 86400_000).toISOString(),
          status: "completed",
          conclusion: "failure",
          minutes: 1,
          record: { outcome: "setup-failure", duration_s: 40, turns: null, cost_usd: null },
        },
        {
          id: 1,
          kind: "daily",
          url: "https://github.com/acme/technology/actions/runs/1",
          createdAt: new Date(Date.now() - 2 * 86400_000).toISOString(),
          status: "completed",
          conclusion: "success",
          minutes: 30,
          record: null,
        },
      ],
    },
  ],
};
let runsFixture: Record<string, unknown> = RUNS_ONLINE;

/* What `/api/org` answers with. Overridden by the setup tests, which need the one shape
   the live workspace never has: no tenant at all. */
let orgOverride: Record<string, unknown> | null = null;

/** What `/api/setup/status` answers with before there is a tenant. */
const SETUP_FIXTURE = {
  tenant: { found: false, repos: [] as string[] },
  gh: { ok: true, login: "someone" },
  orgs: ["acme", "other-co"],
  agents: [
    {
      id: "claude-code-action",
      label: "Claude Code (GitHub Action)",
      tokenEnv: "CLAUDE_CODE_OAUTH_TOKEN",
      note: "the reference",
    },
    { id: "codex", label: "Codex", tokenEnv: "CODEX_API_KEY", note: "OpenAI's" },
  ],
};
const BRIEF_TEXT = "Write org/business.md.\n\n<<<ROSTER FILE roster-ops/org/business.md>>>";

/* The org layer, as the server finds it on disk. The Org screen used to carry this list in the
   page, so a tenant with a file of its own could not open it and a tenant missing one got a
   viewer full of "not found". */
const ORG_LAYER_FIXTURE = {
  opsName: "roster-ops",
  files: [
    { path: "org.yaml", bytes: 900, group: "org", title: "" },
    { path: "org/business.md", bytes: 3000, group: "org", title: "What Acme is" },
    { path: "org/guardrails.md", bytes: 1900, group: "org", title: "Guardrails" },
    // One roster does not ship, which is the case the hardcoded list could not show at all.
    { path: "org/pricing.md", bytes: 800, group: "org", title: "How Acme prices" },
    { path: "prompts/daily.md", bytes: 4000, group: "prompts", title: "" },
  ],
};

const DOC_HITS_FIXTURE = {
  hits: [
    {
      file: "agents.md",
      title: "Choosing a coding agent",
      score: 46,
      matches: [{ line: 12, text: "an agent is an install command and a run command" }],
    },
  ],
};

/** Put a DOM under the modules. Returns the handles the assertions poke at. */
function install(hash: string) {
  const asked: string[] = [];
  const saved: Array<[string, string]> = [];
  const pushes: string[] = [];
  const replaces: string[] = [];
  const byId: Record<string, any> = {};
  const navs: any[] = [];

  const document: any = {
    createElement: (t: string) => makeNode(t),
    createTextNode: (t: string) => Object.assign(makeNode("#text"), { textContent: String(t) }),
    querySelector(sel: string) {
      // Lazily creating the node on lookup is the shim's whole behaviour here.
      // biome-ignore lint/suspicious/noAssignInExpressions: a temporary would only spell it out longer
      if (sel.startsWith("#")) return (byId[sel.slice(1)] ??= makeNode("div"));
      return makeNode("div");
    },
    querySelectorAll: (sel: string) => (sel === ".nav" ? navs : []),
    documentElement: makeNode("html"),
    body: makeNode("body"),
    addEventListener() {},
  };

  const g = globalThis as any;
  g.document = document;
  g.fetch = async (u: string) => fixtureFetch(u);
  g.requestAnimationFrame = () => 0;
  g.confirm = () => true;
  /* No <dialog> in the shim, so askText falls back to prompt(). Recording what it was asked
     is how the pre-filled value gets checked. */
  g.prompt = (_title: string, value: string) => {
    asked.push(value ?? "");
    return "make it shorter";
  };
  g.open = () => null;
  g.addEventListener = () => {};
  // boot() starts a clock to keep the "data 4m ago" stamp honest. Left real, it holds the
  // event loop open and the test run never exits.
  g.setInterval = () => 0;
  g.devicePixelRatio = 1;
  g.getComputedStyle = () => ({ getPropertyValue: () => "#000" });
  g.localStorage = { getItem: () => null, setItem: (k: string, v: string) => saved.push([k, v]) };
  g.location = { hash };
  g.history = {
    pushState(_a: unknown, _b: unknown, url: string) {
      g.location.hash = url;
      pushes.push(url);
    },
    replaceState(_a: unknown, _b: unknown, url: string) {
      g.location.hash = url;
      replaces.push(url);
    },
  };
  return { document, byId, saved, pushes, replaces, asked };
}

/* The old harness put every top-level `var` on one sandbox object. The state now lives in
   `S`, and these are the names 900 lines of assertions already use for it. */
const ALIAS: Record<string, string> = {
  DATA: "data",
  STAFF_OPEN: "staffOpen",
  HOSTED: "hosted",
  ME: "me",
  READINESS: "readiness",
  INBOX: "inbox",
  LIVE: "live",
  RUNS: "runs",
  DOCS: "docs",
  view: "view",
  staffHandle: "staffHandle",
  openFile: "openFile",
  fileQuery: "fileQuery",
  changedQuery: "changedQuery",
  changedFilter: "changedFilter",
  inboxOpen: "inboxOpen",
  inboxFilter: "inboxFilter",
  inboxStaff: "inboxStaff",
  inboxState: "inboxState",
  query: "query",
  openDoc: "openDoc",
  docQuery: "docQuery",
  orgFiles: "orgFiles",
  openSurfaces: "openSurfaces",
  promptKind: "promptKind",
  promptOpen: "promptOpen",
  orgOpen: "orgOpen",
  moduleOpen: "moduleOpen",
  sync: "sync",
  loadedAt: "loadedAt",
  settled: "settled",
};

let mods: any = null;

async function load() {
  if (mods) return mods;
  const dir = "../templates/portal/js/";
  const [app, state, dom, md, inbox, changed, health, files, brain, refresh] = await Promise.all([
    import(dir + "app.js"),
    import(dir + "state.js"),
    import(dir + "dom.js"),
    import(dir + "md.js"),
    import(dir + "views/inbox.js"),
    import(dir + "views/changed.js"),
    import(dir + "views/health.js"),
    import(dir + "views/files.js"),
    import(dir + "views/brain.js"),
    import(dir + "refresh.js"),
  ]);
  mods = { app, state, dom, md, inbox, changed, health, files, brain, refresh };
  return mods;
}

/** Put every state field back to its declared default, so one test cannot leak into another. */
const DEFAULTS = {
  data: null,
  docs: null,
  inbox: null,
  settled: null,
  runs: null,
  sync: null,
  loadedAt: null,
  staffHandle: null,
  view: "inbox",
  query: "",
  openFile: null,
  fileQuery: "",
  openSurfaces: null,
  changedQuery: "",
  changedFilter: "",
  openDoc: null,
  docQuery: "",
  orgFiles: [],
  inboxFilter: "",
  inboxStaff: "",
  inboxOpen: null,
  applyingHash: false,
};

async function renderAll(hash = "", org: Record<string, unknown> | null = null) {
  orgOverride = org;
  const shim = install(hash);
  const m = await load();
  Object.assign(m.state.S, DEFAULTS);
  await m.app.boot();
  // boot() finishes synchronously after its one await, but a view may still have a fetch
  // in flight — the docs and the inbox both load themselves.
  await new Promise((r) => setTimeout(r, 30));
  orgOverride = null;

  const target: any = {
    render: m.app.render,
    refreshAll: m.refresh.refreshAll,
    refreshQuietly: m.refresh.refreshQuietly,
    mdlite: m.md.mdlite,
    inline: m.md.inline,
    markCurrent: m.dom.markCurrent,
    belongsTo: m.inbox.belongsTo,
    addressee: m.inbox.addressee,
    threadInto: m.inbox.threadInto,
    renderDiff: m.changed.renderDiff,
    cronText: m.health.cronText,
    askToFix: m.health.askToFix,
    show: m.files.showFile,
    document: shim.document,
    _state: m.state.S,
    _byId: shim.byId,
    _saved: shim.saved,
    _asked: shim.asked,
    _pushes: shim.pushes,
    _replaces: shim.replaces,
  };

  return new Proxy(target, {
    get(t, k: string) {
      if (k === "location" || k === "fetch") return (globalThis as any)[k];
      if (k in ALIAS) return m.state.S[ALIAS[k]!];
      return t[k];
    },
    set(t, k: string, v) {
      if (k === "fetch") {
        (globalThis as any).fetch = v;
        return true;
      }
      if (k in ALIAS) {
        m.state.S[ALIAS[k]!] = v;
        return true;
      }
      t[k] = v;
      return true;
    },
  });
}

test("boot renders without throwing and populates the sidebar", async () => {
  const s = await renderAll();
  // Two rows per staff member: the name, and the box of their four views under it. The old
  // shape was one <select> plus a separate view list you had to connect for yourself.
  assert.equal(
    s._byId.stafflist.children.length,
    ORG.staff.length * 2,
    "a row and a view box per staff member",
  );
  const [head, views] = s._byId.stafflist.children;
  assert.ok(String(head.className).includes("staffrow"));
  assert.equal(views.children.length, 5, "Brain, Prompt, Graph, What changed, Health");
  assert.equal(
    views.children.map((b: any) => b.dataset.view).join(" "),
    "brain prompt graph changed health",
  );
  // `sub` is the page-subtitle class and carries a 24px bottom margin. Naming the nested nav
  // rows "nav sub" inherited it as a gap four times the row height. The shim has no CSS, so
  // what is pinned here is the class name, which is what collided.
  assert.ok(
    views.children.every((b: any) => !String(b.className).split(/\s+/).includes("sub")),
    "a nav row must not borrow the page-subtitle class",
  );
  assert.equal(head.getAttribute("aria-expanded"), "true", "the selected staff member unfolds");
  assert.equal(s._byId.stafflist.children[3].hidden, true, "and everyone else stays folded away");
  assert.match(s._byId.orgname.textContent, /staff/);
});

test("the Staff heading folds the list away and says how many it is hiding", async () => {
  const s = await renderAll();
  const fold = s._byId.stafffold;
  const count = s._byId.staffcount;

  assert.equal(fold.getAttribute("aria-expanded"), "false", "the roster starts folded");
  assert.equal(s._byId.stafflist.hidden, true);
  // The whole point of the fold: hidden, the heading still has to say how much is behind it,
  // or a loaded org is indistinguishable from an empty one.
  assert.equal(count.hidden, false);
  assert.equal(count.textContent, `(${ORG.staff.length})`);

  fold.onclick();
  assert.equal(fold.getAttribute("aria-expanded"), "true");
  assert.equal(s._byId.stafflist.hidden, false, "and it unfolds");
  assert.equal(count.hidden, true, "a list you can see counts itself");
  assert.deepEqual(s._saved.at(-1), ["roster.staffopen", "1"], "and the choice is remembered");

  fold.onclick();
  assert.equal(s._byId.stafflist.hidden, true, "and folds away again");
  assert.equal(count.hidden, false);
  assert.deepEqual(s._saved.at(-1), ["roster.staffopen", "0"]);
});

test("every view renders and produces content", async () => {
  const s = await renderAll();
  for (const view of ["brain", "prompt", "graph", "changed", "health", "roster"]) {
    s.view = view;
    assert.doesNotThrow(() => s.render(), `${view} threw`);
    assert.equal(s.view, view, "the harness must actually be driving the page's state");
    assert.ok(s._byId.main.children.length > 0, `${view} rendered nothing`);
  }
});

test("every view renders for every staff member", async () => {
  const s = await renderAll();
  for (const staff of ORG.staff) {
    s.staffHandle = staff.handle;
    for (const view of ["brain", "prompt", "graph", "changed", "health"]) {
      s.view = view;
      assert.doesNotThrow(() => s.render(), `${staff.handle}/${view} threw`);
    }
  }
});

test("the theme toggle cycles system → light → dark and persists", async () => {
  const s = await renderAll();
  const root = s.document.documentElement;
  const btn = s._byId.theme;
  assert.equal(
    root.getAttribute("data-theme"),
    null,
    "system uses the media query, not an attribute",
  );
  btn.onclick();
  assert.equal(root.getAttribute("data-theme"), "light");
  btn.onclick();
  assert.equal(root.getAttribute("data-theme"), "dark");
  btn.onclick();
  assert.equal(root.getAttribute("data-theme"), null, "system must be reachable again");
  assert.deepEqual(s._saved, [
    ["roster.theme", "light"],
    ["roster.theme", "dark"],
    ["roster.theme", "system"],
  ]);
});

test("the URL carries the state, so a refresh lands where you were", async () => {
  const s = await renderAll();
  // The inbox is the default view, and the staff handle is recorded even on an org-wide screen
  // so that unfolding someone later lands on a person rather than on nobody.
  assert.match(s.location.hash, /^#\/[a-z]+\/inbox$/, "boot should record staff and view");

  s.view = "graph";
  s.render();
  assert.match(s.location.hash, /\/graph$/);
  assert.ok(s._pushes.length >= 2, "a view change belongs in history");
});

test("a hash restores staff, view and filter on load", async () => {
  const handle = (ORG.staff[1] ?? ORG.staff[0]).handle;
  const s = await renderAll("#/" + handle + "/changed?q=drills");
  assert.equal(s.staffHandle, handle);
  assert.equal(s.view, "changed");
  assert.equal(s.changedQuery, "drills");
});

test("an unknown handle in the hash does not strand the page", async () => {
  const s = await renderAll("#/nobody/memory");
  assert.equal(s.staffHandle, ORG.staff[0].handle, "should fall back to the first staff member");
  assert.ok(s._byId.main.children.length > 0, "and still render");
});

test("the inbox renders and holds every open item", async () => {
  const s = await renderAll("#/x/inbox");
  assert.equal(s.view, "inbox");
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(s._byId.main.children.length > 0, "inbox rendered nothing");
  assert.equal(s.INBOX.items.length, 6, "four open, one closed, one merged");
});

test("selecting a row deselects the previous one", async () => {
  // The screenshot bug: markCurrent cleared .tfile while the inbox rows are .irow, so every
  // row that had ever been clicked stayed highlighted.
  const s = await renderAll();
  const rows = [0, 1, 2].map(() => {
    const b = s.document.createElement("button");
    b.setAttribute("aria-current", "false");
    return b;
  });
  const list = {
    querySelectorAll: (sel: string) =>
      sel === '[aria-current="true"]'
        ? rows.filter((r) => r.getAttribute("aria-current") === "true")
        : [],
  };
  s.markCurrent(list, rows[0]);
  s.markCurrent(list, rows[1]);
  s.markCurrent(list, rows[2]);
  assert.deepEqual(
    rows.map((r) => r.getAttribute("aria-current")),
    ["false", "false", "true"],
  );
});

test("the inbox renders newest first", async () => {
  // The fixture is deliberately supplied oldest-first, so a list that just echoes the API
  // order would fail this.
  const s = await renderAll("#/x/inbox");
  await new Promise((r) => setTimeout(r, 20));

  const rows: string[] = [];
  const walk = (n: any) => {
    if (!n || typeof n !== "object") return;
    if (typeof n.innerHTML === "string" && n.innerHTML.includes('class="ititle"'))
      rows.push(n.innerHTML);
    for (const c of n.children ?? []) walk(c);
  };
  walk(s._byId.main);

  assert.equal(rows.length, 2, "expected both open issues to render");
  const [first, second] = rows as [string, string];
  assert.ok(first.includes("Needs a ruling"), "the newer item must come first");
  assert.ok(second.includes("A quiet question"));
  assert.ok(first.includes("brain"), "each row should name its project");
});

test("a thread opens from data already loaded, with no extra request", async () => {
  const s = await renderAll("#/x/inbox");
  await new Promise((r) => setTimeout(r, 20));
  let calls = 0;
  s.fetch = async () => {
    calls++;
    return { ok: true, json: async () => ({}), text: async () => "" };
  };

  // Rendering the whole view is what a click does; the point is that it costs no fetch.
  s.view = "inbox";
  s.inboxOpen = { repo: "acme/brain", number: 3, kind: "issue" };
  s.render();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls, 0, "opening a thread must not hit the network");

  const html = JSON.stringify(s._byId.main);
  assert.ok(html.includes("a reply"), "the comment should already be there");
});

test("refreshAll re-fetches and re-renders, so a run that lands is visible", async () => {
  const s = await renderAll();
  let calls = 0;
  const first = s.DATA;
  s.fetch = async (u: string) => {
    if (!String(u).startsWith("/api/org")) return fixtureFetch(u);
    calls++;
    return {
      ok: true,
      json: async () => ({ ...first, generatedAt: "2030-01-01T00:00:00Z" }),
      text: async () => "",
    };
  };
  const stale = { items: [], repos: [], errors: [] };
  s.INBOX = stale;
  await s.refreshAll(false);
  assert.equal(calls, 1, "org data must be re-fetched");
  assert.equal(s.DATA.generatedAt, "2030-01-01T00:00:00Z", "state must be replaced");
  /* It used to be dropped, and the next paint was placeholders for as long as GitHub took.
     Now the old one stays up until the new one has been read, and is then replaced by it. */
  assert.notEqual(s.INBOX, stale, "the inbox is read again");
  assert.ok(s.INBOX.items.length > 0, "and is never taken off the screen to do it");
  assert.ok(s._byId.main.children.length > 0, "and the view re-rendered");
});

test("coming back to the tab costs nothing when nothing has changed", async () => {
  /* Focus used to run a full refresh: sync, drop the inbox, repaint. The drop sent the next
     paint back to GitHub for every repo, and the repaint took whatever was on screen with it,
     including a half-written issue. Almost every focus finds nothing new. */
  const s = await renderAll();
  const first = s.DATA;
  const loaded = { items: [{ repo: "acme/brain" }], repos: [], errors: [] };
  s.INBOX = loaded;
  /* Only sync and the export are scripted here; the default view is the inbox, so the repaint
     this triggers asks for one and has to get an inbox back rather than the export again. */
  s.fetch = async (u: string) =>
    String(u).startsWith("/api/sync")
      ? { ok: true, json: async () => ({ results: [{ dir: "brain", pulled: false }] }) }
      : String(u).startsWith("/api/org")
        ? { ok: true, json: async () => ({ ...first, generatedAt: "2030-01-01T00:00:00Z" }) }
        : fixtureFetch(u);

  await s.refreshQuietly();
  assert.equal(s.INBOX, loaded, "the loaded inbox is kept, so nothing re-reads GitHub");

  // And when something did land, it is a full refresh again.
  s.fetch = async (u: string) =>
    String(u).startsWith("/api/sync")
      ? { ok: true, json: async () => ({ results: [{ dir: "brain", pulled: true }] }) }
      : String(u).startsWith("/api/org")
        ? { ok: true, json: async () => ({ ...first, generatedAt: "2030-01-02T00:00:00Z" }) }
        : fixtureFetch(u);
  await s.refreshQuietly();
  assert.equal(s.INBOX, loaded, "what is on screen stays there while it is read again");
  await new Promise((r) => setTimeout(r, 30));
  assert.notEqual(s.INBOX, loaded, "and a pull has it read again");
  assert.ok(s.INBOX.items.length > 1);
});

test("a change to the export repaints even when nothing was pulled", async () => {
  /* The working tree is the other way a run becomes visible: an agent that committed locally,
     or a file edited by hand. `generatedAt` alone is stamped per request and is not a change. */
  const s = await renderAll();
  const stale = { items: [], repos: [], errors: [] };
  s.INBOX = stale;
  s.fetch = async (u: string) =>
    String(u).startsWith("/api/sync")
      ? { ok: true, json: async () => ({ results: [] }) }
      : String(u).startsWith("/api/org")
        ? { ok: true, json: async () => ({ ...s.DATA, name: "A different name" }) }
        : fixtureFetch(u);
  await s.refreshQuietly();
  await new Promise((r) => setTimeout(r, 30));
  assert.notEqual(s.INBOX, stale, "something moved, so the inbox is read again too");
});

test("mdlite escapes before it formats", async () => {
  const s = await renderAll();
  const out = s.mdlite("<script>alert(1)</script> **b** `c` # Head\n- item");
  assert.ok(!out.includes("<script>"), "raw markup must not survive an issue body");
  assert.ok(out.includes("&lt;script&gt;"));
  assert.ok(out.includes("<b>b</b>") && out.includes("<code>c</code>"));
});

test("mdlite renders tables, which is most of what a status issue is", async () => {
  const s = await renderAll();
  // Without this the pinned issues render as a wall of pipes, which is what a screenshot
  // of the first version showed.
  const out = s.mdlite(
    [
      "| | The ask |",
      "|---|---|",
      "| [#113](https://example.invalid/113) | **Merge first.** The `fast-uri` pin. |",
      "| #114 | Merge. Second row. |",
    ].join("\n"),
  );
  assert.ok(out.includes("<table>"), "no table produced");
  assert.equal((out.match(/<tr>/g) ?? []).length, 3, "header plus two rows");
  assert.ok(out.includes("<b>Merge first.</b>"), "inline formatting inside a cell");
  assert.ok(out.includes("<code>fast-uri</code>"));
  assert.ok(out.includes('href="https://example.invalid/113"'));
  assert.ok(!/^\s*\|/m.test(out), "no raw pipes should survive");
});

test("mdlite handles the rest of an issue body without leaking pipes or markers", async () => {
  const s = await renderAll();
  const out = s.mdlite(
    [
      "## Heading",
      "",
      "> a quote",
      "",
      "- [ ] unticked",
      "- [x] ticked",
      "1. first",
      "",
      "```",
      "code | with | pipes",
      "```",
      "",
      "---",
      "",
      "a paragraph that",
      "wraps over two source lines",
    ].join("\n"),
  );
  assert.ok(out.includes("<h2>Heading</h2>"));
  assert.ok(out.includes("<blockquote>"));
  // The boxes are icons now, not characters, so what is asserted is that a ticked and an
  // unticked item render differently at all.
  assert.ok(out.includes('class="box"'), "task items get a box");
  assert.equal((out.match(/class="box"/g) ?? []).length, 2);
  const [unticked, ticked] = out.split('class="box"').slice(1, 3);
  assert.notEqual(unticked.slice(0, 200), ticked.slice(0, 200), "ticked must not look unticked");
  assert.ok(out.includes("<hr>"));
  assert.ok(out.includes("code | with | pipes"), "pipes inside a fence are content, not a table");
  assert.ok(out.includes("a paragraph that wraps over two source lines"), "hard wraps should join");
});

test("inline() escapes markup before formatting it", async () => {
  const s = await renderAll();
  const out = s.inline("<img src=x onerror=alert(1)> **bold** `code` [[a-slug]]");
  assert.ok(!out.includes("<img"), "raw HTML must not survive");
  assert.ok(out.includes("&lt;img"), "it should be escaped");
  assert.ok(out.includes("<b>bold</b>"));
  assert.ok(out.includes('data-goto="a-slug"'));
});

test("the graph collapses to a readable number of groups", async () => {
  // The complaint the hierarchy exists to fix: 100+ loose nodes is not a picture. Every
  // node must land in exactly one group, and bundling must genuinely reduce the edges.
  for (const s of ORG.staff as any[]) {
    const bySlug = new Map(s.facts.map((f: any) => [f.slug, f]));
    const groupOf = (id: string) => {
      const f: any = bySlug.get(id);
      if (f) return f.section || "Ungrouped";
      return id.startsWith("#") ? "Issues" : s.notes.includes(id) ? "Notes" : "Files";
    };
    const ids = new Set<string>(s.facts.map((f: any) => f.slug));
    for (const l of s.links) {
      ids.add(l.from);
      ids.add(l.to);
    }

    const groups = new Set([...ids].map(groupOf));
    /* A question about whether a worked memory collapses readably. The fixture in
       test/fixtures/memory is shaped like one rather than tuned to these thresholds; set
       ROSTER_TEST_WORKSPACE to ask it of a real org. */
    assert.ok(groups.size >= 3, `${s.handle}: too few groups to be useful`);
    assert.ok(groups.size <= 20, `${s.handle}: ${groups.size} groups is not a readable top level`);
    assert.ok(
      ids.size / groups.size > 4,
      `${s.handle}: groups are not actually collapsing anything`,
    );

    const bundled = new Set<string>();
    for (const l of s.links) {
      const [a, b] = [groupOf(l.from), groupOf(l.to)].sort();
      if (a !== b) bundled.add(a + " ~ " + b);
    }
    assert.ok(bundled.size < s.links.length, `${s.handle}: bundling reduced nothing`);
    for (const f of s.facts)
      assert.ok(groups.has(f.section || "Ungrouped"), "every fact needs a group");
  }
});

test("an opened group fans outwards, clear of every other group", () => {
  // The complaint this answers: opened members landing in among the other group nodes.
  // Mirrors the fan geometry in drawGraph, so the numbers here move if that does.
  for (const s of ORG.staff as any[]) {
    const bySlug = new Map(s.facts.map((f: any) => [f.slug, f]));
    const groupOf = (id: string) => {
      const f: any = bySlug.get(id);
      return f
        ? f.section || "Ungrouped"
        : id.startsWith("#")
          ? "Issues"
          : s.notes.includes(id)
            ? "Notes"
            : "Files";
    };
    const ids = new Set<string>(s.facts.map((f: any) => f.slug));
    for (const l of s.links) {
      ids.add(l.from);
      ids.add(l.to);
    }
    const members = new Map<string, string[]>();
    for (const id of ids) members.set(groupOf(id), [...(members.get(groupOf(id)) ?? []), id]);
    const groups = [...members.keys()].sort(
      (a, b) => members.get(b)!.length - members.get(a)!.length,
    );

    const RING = Math.max(340, groups.length * 84);
    const SECTOR = (Math.PI * 2) / groups.length;
    const gr = (n: number) => 16 + Math.sqrt(n) * 3.6;
    const gnode = new Map(
      groups.map((g, i) => {
        const angle = (i / groups.length) * Math.PI * 2 - Math.PI / 2;
        return [
          g,
          {
            angle,
            x: Math.cos(angle) * RING,
            y: Math.sin(angle) * RING,
            n: members.get(g)!.length,
          },
        ];
      }),
    );

    for (const g of groups) {
      const gn = gnode.get(g)!;
      const n = gn.n;
      const perShell = Math.max(4, Math.ceil(Math.sqrt(n) * 1.15));
      for (let i = 0; i < n; i++) {
        const shell = Math.floor(i / perShell),
          inShell = i % perShell;
        const count = Math.min(perShell, n - shell * perShell);
        const spread = SECTOR * 0.66;
        const t = count === 1 ? 0 : (inShell / (count - 1) - 0.5) * spread;
        const a = gn.angle + t,
          r = RING + gr(n) + 210 + shell * 96;
        const x = Math.cos(a) * r,
          y = Math.sin(a) * r;

        assert.ok(Math.hypot(x, y) > RING + 120, `${g}: a member did not clear the ring`);

        // The bug a screenshot caught: with 11 groups the slices are 33 degrees apart, and
        // the fan was up to 66 wide, so every fan swept across its neighbours. A fan must
        // stay inside its own slice.
        let off = Math.abs(a - gn.angle) % (Math.PI * 2);
        if (off > Math.PI) off = Math.PI * 2 - off;
        assert.ok(off <= SECTOR / 2, `${g}: fan reaches into the neighbouring slice`);

        for (const other of groups) {
          if (other === g) continue;
          const o = gnode.get(other)!;
          assert.ok(
            Math.hypot(x - o.x, y - o.y) - gr(o.n) > 120,
            `${g}: a member landed too close to "${other}"`,
          );
        }
      }
    }
  }
});

/* Everything below covers the amendments: a readable diff, real markdown, one brain view,
   a health screen you can act on, and an inbox you can scope to one staff member. */

/* A wrapper div's textContent is its children joined, so a search by text finds the row
   before the button inside it. Ask for the button. */
function button(root: any, label: string): any {
  const found = walkNodes(root).find(
    (n) => n.tagName === "BUTTON" && String(n.textContent).trim() === label,
  );
  if (!found) throw new Error(`no button called "${label}"`);
  return found;
}

function walkNodes(n: any, out: any[] = []): any[] {
  if (!n || typeof n !== "object") return out;
  out.push(n);
  for (const c of n.children ?? []) walkNodes(c, out);
  return out;
}

const DIFF = [
  "diff --git a/memory/INDEX.md b/memory/INDEX.md",
  "index 1111111..2222222 100644",
  "--- a/memory/INDEX.md",
  "+++ b/memory/INDEX.md",
  "@@ -10,3 +10,3 @@ Coaching",
  " context line",
  "-- **`old-fact`** · it went",
  "+- **`new-fact`** · it arrived",
].join("\n");

test("a diff renders as coloured rows with line numbers, not as raw git output", async () => {
  const s = await renderAll();
  const blocks = s.renderDiff(DIFF, "new-fact");
  assert.equal(blocks.length, 1, "one block per file");

  const nodes = walkNodes(blocks[0]);
  const cls = (c: string) =>
    nodes.filter((n) =>
      String(n.className ?? "")
        .split(/\s+/)
        .includes(c),
    );
  assert.equal(cls("dadd").length, 1, "the added line should be tagged as an addition");
  assert.equal(cls("ddel").length, 1, "and the removed line as a removal");
  assert.equal(cls("dhunk").length, 1);
  assert.equal(cls("dline").length, 4, "hunk, context, removal, addition");

  // The header lines git emits between files are noise once the filename is a heading.
  const text = nodes.map((n) => String(n._text ?? "")).join("\n");
  assert.ok(!text.includes("index 1111111"), "index lines should not survive");
  assert.ok(!text.includes("+++ b/memory"), "nor the +++/--- pair");
  const heading = nodes.filter((n) => String(n.className ?? "") === "dfile")[0];
  assert.ok(heading, "each file gets a heading");
  assert.ok(heading.innerHTML.includes("memory/INDEX.md"), "named after the file");
  assert.match(heading.innerHTML, /\+1/, "with what it added");
  assert.match(heading.innerHTML, /−1/, "and what it removed");

  const added = cls("dadd")[0];
  assert.deepEqual(
    added.children.map((c: any) => c.textContent),
    ["", "11", "- **`new-fact`** · it arrived"],
    "an addition numbers the new side only, and the leading + is the gutter's job",
  );
  assert.ok(String(added.className).includes("dfocus"), "the fact you clicked should be marked");
});

test("a diff that touches nothing says so rather than rendering an empty box", async () => {
  const s = await renderAll();
  const out = s.renderDiff("", null);
  assert.equal(out.length, 1);
  assert.match(out[0].textContent, /changed nothing/);
});

test("mdlite nests a sub-list inside the bullet it belongs to", async () => {
  const s = await renderAll();
  const out = s.mdlite(["- top", "  - under", "- second"].join("\n"));
  assert.ok(
    out.includes("<ul><li>top<ul><li>under</li></ul></li><li>second</li></ul>"),
    "a sub-point should be a nested list, not a div with a left margin: " + out,
  );
});

test("mdlite renders headings and fences as real elements", async () => {
  const s = await renderAll();
  const out = s.mdlite("## Heading\n\n```\ncode\n```\n\n1. one\n2. two");
  assert.ok(out.includes("<h2>Heading</h2>"));
  assert.ok(out.includes("<pre><code>code</code></pre>"));
  assert.ok(out.includes("<ol><li>one</li><li>two</li></ol>"));
});

test("issue and PR references become links you can click through to GitHub", async () => {
  const s = await renderAll();
  const out = s.mdlite("blocked by #113, and acme/acme-web#7", { repo: "acme/technology" });
  assert.ok(out.includes('href="https://github.com/acme/technology/issues/113"'), out);
  assert.ok(out.includes('href="https://github.com/acme/acme-web/issues/7"'), out);
  assert.equal((out.match(/class="ref"/g) ?? []).length, 2);
});

test("a short repo reference, like pip-web#172, links within the same org", async () => {
  const s = await renderAll();
  const out = s.mdlite("merge pip-web#172 first", { repo: "playpip/cmo" });
  assert.ok(out.includes('href="https://github.com/playpip/pip-web/issues/172"'), out);
  assert.ok(out.includes(">pip-web#172</a>"), out);
});

test("a bare github URL collapses to a chip that says which PR it is", async () => {
  const s = await renderAll();
  const out = s.mdlite("see https://github.com/acme/acme-web/pull/98", {
    repo: "acme/acme-web",
  });
  assert.ok(out.includes('class="ref pr"'), out);
  assert.ok(out.includes(">#98</a>"), "the repo is redundant when it is the one you are reading");
});

test("a reference inside a link does not become a link inside a link", async () => {
  // [#113](url) is how the status issues write these, and chipping the text first would
  // have produced an anchor nested in an anchor.
  const s = await renderAll();
  const out = s.mdlite("[#113](https://example.invalid/113)", { repo: "acme/technology" });
  assert.equal((out.match(/<a\s/g) ?? []).length, 1, out);
  assert.ok(out.includes('href="https://example.invalid/113"'));
});

test("a relative image in a brain file resolves against the file, not the repo root", async () => {
  const s = await renderAll();
  const out = s.mdlite("![shot](../assets/x.png)", {
    file: { dir: "drafts/", staffDir: "marketing" },
  });
  assert.ok(out.includes("assets%2Fx.png"), out);
  assert.ok(out.includes("marketing"), "and it must be fetched from that staff member's checkout");
});

test("a markdown file in the brain renders as a document rather than as source", async () => {
  const s = await renderAll();
  s.fetch = async () => ({
    ok: true,
    text: async () => "# Title\n\n- a\n  - b\n",
    json: async () => ({}),
  });
  const viewer = s.document.createElement("div");
  await s.show(
    viewer,
    { dir: "technology", brain: "acme/technology" },
    { path: "strategy/plan.md", ext: "md", bytes: 20, modified: new Date().toISOString() },
  );
  const html = viewer.children.map((c: any) => c.innerHTML ?? "").join("");
  assert.ok(html.includes("<h1>Title</h1>"), "the heading should be a heading: " + html);
  assert.ok(html.includes("<ul><li>a<ul><li>b</li></ul></li></ul>"));
});

test("the brain view lists memory beside the files and opens on memory", async () => {
  const s = await renderAll();
  s.view = "brain";
  s.openFile = null;
  s.fileQuery = "";
  s.render();

  const keys = walkNodes(s._byId.main)
    .filter((n) => n.dataset?.key)
    .map((n) => n.dataset.key);
  assert.ok(keys.includes("mem:*"), "memory should be in the tree: " + keys.slice(0, 8));
  assert.ok(
    keys.some((k: string) => k.startsWith("mem:") && k !== "mem:*"),
    "one row per section",
  );
  assert.ok(
    keys.some((k: string) => k.endsWith(".md")),
    "and the files are in the same tree",
  );
  assert.equal(s.openFile, "mem:*", "a brain opens on what it knows");
});

test("opening a fact shows its section with that fact lit", async () => {
  const s = await renderAll();
  const who = ORG.staff.find((x: any) => x.facts.length) ?? ORG.staff[0];
  const fact = who.facts[0];
  s.staffHandle = who.handle;
  s.view = "brain";
  s.fileQuery = "";
  s.openFile = "fact:" + fact.slug;
  s.render();

  const lit = walkNodes(s._byId.main).filter((n) =>
    String(n.className ?? "")
      .split(/\s+/)
      .includes("lit"),
  );
  assert.equal(lit.length, 1, "exactly one fact should be marked");
  assert.equal(lit[0].id, "fact-" + fact.slug);
});

test("searching the brain searches facts and files at once", async () => {
  const s = await renderAll();
  const who = ORG.staff.find((x: any) => x.facts.length) ?? ORG.staff[0];
  s.staffHandle = who.handle;
  s.view = "brain";
  s.openFile = "mem:*";
  s.fileQuery = who.facts[0].slug;
  s.render();

  const keys = walkNodes(s._byId.main)
    .filter((n) => n.dataset?.key)
    .map((n) => n.dataset.key);
  assert.ok(
    keys.includes("fact:" + who.facts[0].slug),
    "a matching fact should be offered directly",
  );
  assert.ok(!keys.includes("mem:*"), "the section list gives way to the matches");
});

test("an old #/handle/memory link still lands somewhere", async () => {
  const s = await renderAll("#/" + ORG.staff[0].handle + "/memory");
  assert.equal(s.view, "brain", "memory is a surface of the brain now");
  assert.ok(s._byId.main.children.length > 0);
});

test("the inbox can be scoped to one staff member", async () => {
  const s = await renderAll();
  const cto = {
    handle: "cto",
    brain: "acme/brain",
    soloBots: ["cto-app"],
    sharedBots: ["robot"],
    worksIn: ["acme/product"],
  };
  const item = (over: any) => ({
    repo: "acme/product",
    author: "someone",
    labels: [],
    assignees: [],
    ...over,
  });

  assert.equal(s.belongsTo(item({ repo: "acme/brain" }), cto), true, "their own brain");
  assert.equal(s.belongsTo(item({ author: "cto-app" }), cto), true, "anything their own app wrote");
  assert.equal(
    s.belongsTo(item({ labels: ["from-cto"] }), cto),
    true,
    "anything a peer addressed to them",
  );
  assert.equal(
    s.belongsTo(item({ assignees: ["cto-app"] }), cto),
    true,
    "anything assigned to them",
  );
  assert.equal(
    s.belongsTo(item({ author: "robot" }), cto),
    true,
    "the shared robot, in a repo they work in",
  );
  assert.equal(
    s.belongsTo(item({ author: "robot", repo: "acme/elsewhere" }), cto),
    false,
    "but not the shared robot somewhere they have no business",
  );
  assert.equal(s.belongsTo(item({}), cto), false, "and nothing else");
  assert.equal(s.belongsTo(item({}), null), true, "Everyone is not a filter");
});

test("a bot identity is matched however the manifest spells it", async () => {
  // staff.yaml says acme-cto[bot]; GitHub reports the author as acme-cto. Getting this wrong
  // silently disabled the whole author rule.
  for (const who of ORG.staff) {
    for (const b of who.bots)
      assert.ok(!b.endsWith("[bot]"), b + " should be normalised in the export");
  }
  const shared = ORG.staff.flatMap((x: any) => x.sharedBots);
  const solo = ORG.staff.flatMap((x: any) => x.soloBots);
  assert.ok(solo.length >= ORG.staff.length, "each staff member needs an identity of their own");
  for (const b of shared) assert.ok(!solo.includes(b), b + " cannot be both shared and exclusive");
});

test("a cron line is rendered in words", async () => {
  const s = await renderAll();
  assert.equal(s.cronText("0 7 * * 1-5"), "07:00 UTC · Mon–Fri");
  assert.equal(s.cronText("40 7 * * 0,6"), "07:40 UTC · Sun, Sat");
  assert.equal(s.cronText("*/5 * * * *"), "*/5 * * * *", "an unusual spec is shown as written");
  assert.equal(s.cronText(""), "no schedule");
});

test("health shows the rig, and every problem comes with a way to ask for a fix", async () => {
  const s = await renderAll();
  const who = ORG.staff.find((x: any) => x.problems.length) ?? ORG.staff[0];
  s.staffHandle = who.handle;
  s.view = "health";
  s.render();

  const nodes = walkNodes(s._byId.main);
  const all = nodes.map((n) => String(n.innerHTML ?? "") + String(n._text ?? "")).join(" ");
  for (const label of ["Runs", "Last commit", "Last thought", "Memory", "Charter"]) {
    assert.ok(all.includes(label), label + " should be on the health screen");
  }
  const asks = nodes.filter((n) => String(n.textContent ?? "").startsWith("Ask "));
  if (who.problems.length) {
    assert.ok(asks.length >= who.problems.length, "one ask per problem, plus a fix-all");
  }
});

test("asking an agent to fix lint opens one issue in its own repo", async () => {
  const s = await renderAll();
  const sent: any[] = [];
  s.fetch = async (u: string, init: any) => {
    sent.push({ u, body: JSON.parse(init.body) });
    return {
      ok: true,
      json: async () => ({ url: "https://github.com/acme/technology/issues/9" }),
    };
  };
  const btn = s.document.createElement("button");
  const status = s.document.createElement("span");
  await s.askToFix(
    { brain: "acme/technology", handle: "cto" },
    [
      {
        level: "warning",
        rule: "too-long",
        message: "`a-fact` is 550 characters.",
        line: 12,
        slug: "a-fact",
      },
      {
        level: "error",
        rule: "dangling-note",
        message: "`b` links notes/b.md, which does not exist.",
        line: 30,
      },
    ],
    btn,
    status,
  );

  assert.equal(sent.length, 1, "one issue, not one per problem");
  assert.equal(sent[0].u, "/api/act");
  assert.equal(sent[0].body.action, "create");
  assert.equal(sent[0].body.repo, "acme/technology", "it goes to their brain, not the ops repo");
  assert.match(sent[0].body.title, /2 problems/);
  assert.match(sent[0].body.body, /INDEX.md:12/);
  assert.match(sent[0].body.body, /dangling-note/);
});

test("a staff member with no brain repo cannot have an issue opened against nothing", async () => {
  const s = await renderAll();
  let called = false;
  s.fetch = async () => {
    called = true;
    return { ok: true, json: async () => ({}) };
  };
  const status = s.document.createElement("span");
  await s.askToFix(
    { handle: "cto" },
    [{ level: "error", rule: "x", message: "y" }],
    s.document.createElement("button"),
    status,
  );
  assert.equal(called, false);
  assert.match(status.textContent, /no brain repo/);
});

test("the docs render in the portal, and a link between pages stays inside it", async () => {
  /* The docs ship with the framework, so they are read where you already are rather than by
     remembering a path. A relative .md link has to navigate the portal, not 404 the browser. */
  const s = await renderAll("#/-/docs");
  assert.equal(s.view, "docs");
  await new Promise((r) => setTimeout(r, 30));

  const nodes = walkNodes(s._byId.main);
  const keys = nodes.filter((n) => n.dataset?.key).map((n) => n.dataset.key);
  assert.deepEqual(keys, ["README.md", "agents.md"], "one entry per page, in reading order");

  const html = nodes.map((n) => String(n.innerHTML ?? "")).join("");
  assert.ok(
    html.includes("<h1>Choosing a coding agent</h1>"),
    "the page should render as a document",
  );
  assert.match(
    html,
    /data-doc="manual-steps\.md"/,
    "a link to another page must be handled in the portal, not followed by the browser",
  );
  assert.ok(!html.includes('href="manual-steps.md"'), "and not left as a plain href");
});

test("searching the docs finds pages by what is in them, and shows why", async () => {
  /* A filter on titles cannot find "which page explains the mention gate", which is the
     question people actually have. The rows carry the lines that matched, with the words
     marked, or a result is a filename you have to go and check. */
  const s = await renderAll("#/-/docs");
  await new Promise((r) => setTimeout(r, 30));

  const box = walkNodes(s._byId.main).find((n: any) => n.type === "search");
  assert.ok(box, "the docs screen needs a search box");
  box.value = "install command";
  box.oninput();
  await new Promise((r) => setTimeout(r, 200));

  const keys = walkNodes(s._byId.main)
    .filter((n: any) => n.dataset?.key)
    .map((n: any) => n.dataset.key);
  assert.deepEqual(keys, ["agents.md"], "the list becomes the results");

  const lines = walkNodes(s._byId.main).filter((n: any) => String(n.className ?? "") === "hitline");
  assert.equal(lines.length, 1, "each result says where the words were found");
  assert.match(String(lines[0].innerHTML), /<em>install<\/em>/, "and marks them");

  // Typing is searching: the best answer opens without a second click.
  assert.equal(s.openDoc, "agents.md");
  assert.equal(s.docQuery, "install command", "and the query is in the state, so it is in the URL");
});

test("docs work without a staff member selected", async () => {
  // Every other view belongs to somebody; this one does not, and the URL must not demand one.
  const s = await renderAll("#/-/docs");
  assert.equal(s.view, "docs");
  assert.ok(s._byId.main.children.length > 0);
});

test("a doc page's frontmatter is metadata, not content", async () => {
  // The pages carry YAML frontmatter for the collective's docs site. Rendered, it would show
  // as a horizontal rule and a stray paragraph above the heading.
  const s = await renderAll("#/-/docs");
  s.fetch = async () => ({
    ok: true,
    text: async () =>
      '---\ntitle: "X"\ndescription: "Y"\nsidebar_order: 1\n---\n\n# Real heading\n',
    json: async () => [{ file: "a.md", title: "X" }],
  });
  s.DOCS = null;
  s.render();
  await new Promise((r) => setTimeout(r, 30));

  const html = walkNodes(s._byId.main)
    .map((n) => String(n.innerHTML ?? ""))
    .join("");
  assert.ok(html.includes("<h1>Real heading</h1>"), html.slice(0, 200));
  assert.ok(!html.includes("sidebar_order"), "frontmatter must not reach the page");
  assert.ok(!html.includes("<hr>"), "and it must not leave the rule behind");
});

/* ------------------------------------------------------------------------- *
 * The three amendments: a thread that shows its whole timeline, a brain
 * navigator that separates memory from files, and a focused fact you can let
 * go of again.
 * ------------------------------------------------------------------------- */

function openInbox(s: any) {
  s.view = "inbox";
  s.inboxOpen = { repo: "acme/brain", number: 3, kind: "issue" };
  s.render();
  return walkNodes(s._byId.main);
}

test("a thread shows references and commits, not just comments", async () => {
  /* The complaint: GitHub's own timeline carries "added a commit that references this" and
     "mentioned this in #55", and the portal showed neither, so a conversation read as if it
     had skipped a step. */
  const s = await renderAll("#/x/inbox");
  await new Promise((r) => setTimeout(r, 20));
  const nodes = openInbox(s);

  const cls = (c: string) =>
    nodes.filter((n) =>
      String(n.className ?? "")
        .split(/\s+/)
        .includes(c),
    );
  const text = nodes.map((n) => String(n.innerHTML ?? "") + String(n._text ?? "")).join(" ");

  assert.equal(cls("referenced").length, 1, "the referencing commit should be on the timeline");
  assert.equal(cls("cross-referenced").length, 1, "and so should the cross-reference");
  assert.ok(text.includes("added a commit that references this"));
  assert.ok(text.includes("ruling: it is a mode, not a kind"), "with the commit subject");
  assert.ok(text.includes("mentioned this in"));
  assert.equal(cls("xref").length, 1, "what it points at is a row you can open");
  assert.ok(text.includes("An older pull request"), "named by its title, not just its number");
});

test("bookkeeping folds away, and the events that matter do not", async () => {
  const s = await renderAll("#/x/inbox");
  await new Promise((r) => setTimeout(r, 20));
  const nodes = openInbox(s);

  const more = nodes.find((n) => String(n.className ?? "").includes("tevmore"));
  assert.ok(more, "a run of label/assign events should collapse behind a disclosure");
  assert.match(more.textContent, /2 more events/);
  assert.equal(more.getAttribute("aria-expanded"), "false", "and start closed");

  const quiet = nodes.find((n) => String(n.className ?? "").includes("tevquiet"));
  assert.equal(quiet.hidden, true, "the folded events are present but hidden");
  more.onclick();
  assert.equal(quiet.hidden, false, "and the disclosure opens them");
  assert.equal(more.getAttribute("aria-expanded"), "true");
});

test("the thread runs newest first, with the opening post at the bottom", async () => {
  /* GitHub's own order puts the answer you came for underneath a year of bookkeeping. What
     this screen is for is "what just happened", so the newest thing is the first thing, and
     the actions are in the header rather than under the last comment. */
  const s = await renderAll("#/x/inbox");
  await new Promise((r) => setTimeout(r, 20));
  openInbox(s);

  const viewer = walkNodes(s._byId.main).find((n) => String(n.className ?? "") === "viewer");
  const kinds = viewer.children.map((c: any) => String(c.className ?? "").split(" ")[0]);
  assert.equal(kinds[0], "thead", "the title block first");
  assert.equal(kinds[kinds.length - 1], "cmt", "and the opening post last, as the oldest thing");
  assert.ok(kinds.includes("tev"), "with the timeline above it");
  assert.ok(!kinds.includes("reply"), "no reply box to scroll to: it is a dialog now");

  // The newest event is a cross-reference; the oldest is a label. Newest first means the
  // cross-reference comes before the fold that holds the labels.
  const events = walkNodes(viewer).filter((n) => String(n.className ?? "").startsWith("tev "));
  assert.match(String(events[0].className), /^tev cross-referenced/, String(events[0].className));
});

test("an agent's 👀 is shown under the comment it is on", async () => {
  /* The acknowledgement an agent leaves when it picks something up. Without it a person posts
     a comment, sees nothing change, and has to open GitHub to find out it landed. */
  const s = await renderAll("#/x/inbox");
  await new Promise((r) => setTimeout(r, 20));
  const nodes = openInbox(s);

  const marks = nodes.filter((n) => String(n.className ?? "") === "react");
  assert.equal(marks.length, 1, "one chip per reaction that anyone actually used");
  assert.equal(marks[0].textContent, "👀 1");
  assert.equal(marks[0].title, "acme-cto", "and it says who");
});

test("a row says how much conversation is on it", async () => {
  const s = await renderAll("#/x/inbox");
  await new Promise((r) => setTimeout(r, 20));
  s.view = "inbox";
  s.render();

  const rows = walkNodes(s._byId.main).filter((n) => String(n.className ?? "").startsWith("irow"));
  const talked = rows.find((r: any) => /Needs a ruling/.test(r.innerHTML));
  assert.match(talked.innerHTML, /class="cc" title="1 comments"/, "the one with a reply says so");
  const quiet = rows.find((r: any) => /A quiet question/.test(r.innerHTML));
  assert.ok(!/class="cc"/.test(quiet.innerHTML), "and one with none says nothing at all");
});

test("the new issue form asks one question: who is it for", async () => {
  /* It used to ask two — a staff member and a repo — which made you know that an issue reaches
     an agent by landing in their brain *and* saying their handle, and let you set the pair to a
     combination that reaches nobody. The recipient comes off the org export, which is loaded at
     boot, so it is populated during the seconds the inbox spends asking GitHub. */
  const s = await renderAll("#/x/inbox");
  s.INBOX = null;
  s.view = "inbox";
  s.render();
  button(s._byId.main, "New issue").onclick();
  await new Promise((r) => setTimeout(r, 20));

  const handles = (ORG.staff as any[]).map((x) => x.handle);
  const who = walkNodes(s._byId.main).find(
    (n: any) => n.tagName === "SELECT" && n.children.every((o: any) => handles.includes(o.value)),
  );
  assert.ok(who, "there should be a recipient picker listing the staff");
  assert.deepEqual(
    who.children.map((o: any) => o.value),
    handles,
    "every staff member, and nothing else to get wrong",
  );

  // And the thing that actually wakes them is written in for you.
  const first: any = (ORG.staff as any[])[0];
  const ta = walkNodes(s._byId.main).find((n: any) => n.tagName === "TEXTAREA");
  assert.match(
    String(ta.value),
    new RegExp("^" + (first.mention ?? "@" + first.handle)),
    "the body is addressed to whoever is selected, or nothing wakes them",
  );
});

test("an issue you start writing survives the inbox landing under it", async () => {
  /* The waiting shapes go in the viewer, which is also where the form goes. Clearing them
     unconditionally when GitHub answered threw away whatever you had typed in the seconds it
     took — and those seconds are exactly when you click New issue rather than wait. */
  const s = await renderAll("#/x/inbox");
  s.INBOX = null;
  s.view = "inbox";
  s.render();
  button(s._byId.main, "New issue").onclick();
  const ta: any = walkNodes(s._byId.main).find((n: any) => n.tagName === "TEXTAREA");
  ta.value = "@cto ship it";
  await new Promise((r) => setTimeout(r, 30));

  const still = walkNodes(s._byId.main).find((n: any) => n.tagName === "TEXTAREA");
  assert.ok(still, "the form is gone: the arriving inbox wiped what was being written");
  assert.equal(still.value, "@cto ship it");
});

test("labels are the repo's own, offered as toggles rather than typed", async () => {
  /* A text box for labels is a spelling test: `from-cmo` and `from-CMO` are different labels
     and only one of them exists. */
  const s = await renderAll("#/x/inbox");
  await new Promise((r) => setTimeout(r, 20));
  s.view = "inbox";
  s.render();
  button(s._byId.main, "New issue").onclick();
  await new Promise((r) => setTimeout(r, 20));

  const chips = walkNodes(s._byId.main).filter((n) =>
    String(n.className ?? "").startsWith("chip pick"),
  );
  assert.deepEqual(
    chips.map((c: any) => c.textContent),
    ["decision", "build"],
  );
  assert.equal(chips[0].getAttribute("aria-pressed"), "false", "nothing is on to start with");

  chips[0].onclick();
  assert.equal(chips[0].getAttribute("aria-pressed"), "true", "clicking one turns it on");
  chips[0].onclick();
  assert.equal(
    chips[0].getAttribute("aria-pressed"),
    "false",
    "and clicking it again turns it off",
  );
});

test("a pull request opens onto its commits and its diff", async () => {
  /* Both are fetched when asked for rather than carried by the inbox: a diff is the biggest
     thing on this screen, and paying for every open PR's diff on every refresh to show one of
     them is the wrong trade. */
  const s = await renderAll("#/-/prs");
  await new Promise((r) => setTimeout(r, 20));
  s.view = "prs";
  s.inboxOpen = { repo: "acme/product", number: 7, kind: "pr" };
  s.render();

  const tabs = walkNodes(s._byId.main).filter((n) => String(n.className ?? "") === "tab");
  assert.deepEqual(
    tabs.map((t: any) => t.textContent),
    ["Conversation", "Commits", "Files"],
  );

  tabs[1].onclick();
  await new Promise((r) => setTimeout(r, 20));
  const commits = walkNodes(s._byId.main).filter((n) => String(n.className ?? "") === "prcommit");
  assert.equal(commits.length, 1);
  assert.match(commits[0].textContent, /ruling: it is a mode, not a kind/);

  tabs[2].onclick();
  await new Promise((r) => setTimeout(r, 20));
  const added = walkNodes(s._byId.main).filter((n) => String(n.className ?? "").includes("dadd"));
  assert.equal(added.length, 3, "the patch is rendered as a diff, not as text");
});

test("Pull requests is its own screen, and only lists pull requests", async () => {
  /* An inbox is what is waiting on you; a PR is work that is finished and waiting on a merge.
     Same machinery underneath — the threads, the tabs, the diff — but its own place to stand. */
  const s = await renderAll("#/-/prs");
  assert.equal(s.view, "prs");
  await new Promise((r) => setTimeout(r, 30));

  const nodes = walkNodes(s._byId.main);
  const titles = nodes
    .filter((n) => String(n.className ?? "").startsWith("irow"))
    .map((n: any) => String(n.innerHTML));
  assert.equal(titles.length, 2, "two open PRs in the fixture");
  assert.ok(titles.some((t) => t.includes("An older pull request")));
  assert.ok(
    !titles.some((t) => t.includes("Needs a ruling")),
    "an issue does not belong on this screen",
  );

  // Nothing here could open a pull request, so nothing here offers to.
  assert.throws(() => button(s._byId.main, "New issue"), /no button called/);

  // And the count under the title is about merging, not about who owes a reply.
  const sub = String(nodes.find((n) => String(n.className ?? "") === "sub")?._html ?? "");
  assert.match(sub, /2 open/);
  assert.match(sub, /with checks passing/);
});

test("a pull request that conflicts with its base says so before you open it", async () => {
  /* Both fixture PRs have green checks. Without this the conflicted one is indistinguishable
     from the mergeable one until you click Merge and GitHub refuses. */
  const s = await renderAll("#/-/prs");
  await new Promise((r) => setTimeout(r, 30));

  const rows = walkNodes(s._byId.main).filter((n) => String(n.className ?? "").startsWith("irow"));
  const bad = rows.find((r: any) => /no longer applies/.test(r.innerHTML));
  const good = rows.find((r: any) => /An older pull request/.test(r.innerHTML));
  assert.match(bad.innerHTML, /class="chip conflict"/, "the conflicted row is marked");
  assert.ok(!/chip conflict/.test(good.innerHTML), "and a mergeable one is not");

  // Opening it says the whole sentence, and takes the Merge button away: a conflicted branch
  // cannot be merged by anyone, so offering the click is offering a round trip to an error.
  s.inboxOpen = { repo: "acme/product", number: 8, kind: "pr" };
  s.render();
  await new Promise((r) => setTimeout(r, 20));
  const head = walkNodes(s._byId.main).find((n) => String(n.className ?? "") === "thead");
  assert.match(String(head._html), /conflicts with its base/);
  assert.equal(button(s._byId.main, "Merge").disabled, true);
});

test("a mergeable pull request still offers the Merge button", async () => {
  const s = await renderAll("#/-/prs");
  await new Promise((r) => setTimeout(r, 30));
  s.inboxOpen = { repo: "acme/product", number: 7, kind: "pr" };
  s.render();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!button(s._byId.main, "Merge").disabled, "nothing is wrong with this one");
});

test("a refused merge leaves its reason on screen", async () => {
  /* The error handler cleared the status line in the same breath as writing it, so a merge
     GitHub refused showed "merging…", then nothing, with the button back as if untouched. */
  const s = await renderAll("#/-/prs");
  await new Promise((r) => setTimeout(r, 30));
  s.inboxOpen = { repo: "acme/product", number: 7, kind: "pr" };
  s.render();
  await new Promise((r) => setTimeout(r, 20));

  const why = "Not merged: checks are still running (gate). Merge again once they pass.";
  s.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: why }) });
  const merge = button(s._byId.main, "Merge");
  merge.onclick();
  await new Promise((r) => setTimeout(r, 20));

  const shown = walkNodes(s._byId.main).find((n: any) => n.className === "meta err");
  assert.ok(shown, "an error is on screen");
  assert.equal(shown.textContent, why);
  assert.equal(merge.disabled, false, "and the button is back for when the checks pass");
});

test("a merge that lands after the inbox was re-read still shows as merged", async () => {
  /* The press changed the item it was drawn from. Re-reading the inbox under an open thread
     swaps every item for a fresh copy, so the thread redrew from one still open: "merging…",
     then "Merge" again, with nothing said. */
  const s = await renderAll("#/-/prs");
  await new Promise((r) => setTimeout(r, 30));
  // A copy, so merging it here does not merge the fixture for every test after this one.
  s.INBOX = JSON.parse(JSON.stringify(s.INBOX));
  s.inboxOpen = { repo: "acme/product", number: 7, kind: "pr" };
  s.render();
  await new Promise((r) => setTimeout(r, 20));

  s.INBOX = JSON.parse(JSON.stringify(s.INBOX));
  s.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, action: "merge" }),
  });
  button(s._byId.main, "Merge").onclick();
  await new Promise((r) => setTimeout(r, 20));

  assert.throws(() => button(s._byId.main, "Merge"), /no button called/, "nothing left to merge");
  const head = walkNodes(s._byId.main).find((n) => String(n.className ?? "") === "thead");
  assert.match(String(head._html), /MERGED/);
});

test("a thread drawn again mid-merge is busy, and the refusal lands on it", async () => {
  const s = await renderAll("#/-/prs");
  await new Promise((r) => setTimeout(r, 30));
  s.inboxOpen = { repo: "acme/product", number: 7, kind: "pr" };
  s.render();
  await new Promise((r) => setTimeout(r, 20));

  let answer: (v: unknown) => void = () => {};
  s.fetch = (u: string) =>
    String(u) === "/api/act"
      ? new Promise((r) => {
          answer = r;
        })
      : Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
  button(s._byId.main, "Merge").onclick();
  await new Promise((r) => setTimeout(r, 10));

  s.render();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(button(s._byId.main, "Merge").disabled, true, "the redrawn row is still merging");
  assert.ok(walkNodes(s._byId.main).some((n: any) => n.textContent === "merging…"));

  const why =
    "Not merged: the branch is behind its base, and the branch rules require it to be up to date.";
  answer({ ok: false, status: 400, json: async () => ({ error: why }) });
  await new Promise((r) => setTimeout(r, 20));
  const shown = walkNodes(s._byId.main).find((n: any) => n.className === "meta err");
  assert.equal(shown?.textContent, why, "said on the row you are looking at");
  assert.equal(button(s._byId.main, "Merge").disabled, false);
});

test("a refused merge on Home survives the next repaint", async () => {
  /* Home repaints every few seconds while a run is live, which wiped the reason a moment
     after it was written and left a Merge button that seemed to do nothing. */
  const s = await renderAll();
  const [a] = ORG.staff;
  s.INBOX = {
    items: [
      {
        repo: a.brain,
        number: 41,
        title: "Ready to land",
        labels: [],
        kind: "pr",
        state: "OPEN",
        author: a.handle,
        assignees: [],
        body: "",
        checks: "passing",
        mergeable: "MERGEABLE",
        createdAt: "2026-09-01T00:00:00Z",
        updatedAt: "2026-09-02T00:00:00Z",
        url: "",
        events: [],
        comments: [],
      },
    ],
    repos: [],
    errors: [],
  };
  s.LIVE = { staff: ORG.staff.map((x: any) => ({ handle: x.handle, running: [], finished: [] })) };
  s.view = "home";
  s.render();
  await new Promise((r) => setTimeout(r, 20));

  const why = "Not merged: checks failed (gate).";
  s.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: why }) });
  button(s._byId.main, "Merge").onclick();
  await new Promise((r) => setTimeout(r, 20));
  s.render();
  await new Promise((r) => setTimeout(r, 20));

  const shown = walkNodes(s._byId.main).find((n: any) => n.className === "meta err");
  assert.equal(shown?.textContent, why);
});

test("something dealt with on Home stays gone when the next read is from before the press", async () => {
  /* Merging took the row away, and then the inbox was read again. A read already on its way, or
     GitHub answering from a copy that had not caught up, still had the pull request open, and it
     came back to Needs you with its Merge button. */
  const s = await renderAll();
  const [a] = ORG.staff;
  const pr = {
    repo: a.brain,
    number: 41,
    title: "Ready to land",
    labels: [],
    kind: "pr",
    state: "OPEN",
    author: a.handle,
    assignees: [],
    body: "",
    checks: "passing",
    mergeable: "MERGEABLE",
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-09-02T00:00:00Z",
    url: "",
    events: [],
    comments: [],
  };
  s.INBOX = { items: [{ ...pr }], repos: [], errors: [] };
  s.LIVE = { staff: ORG.staff.map((x: any) => ({ handle: x.handle, running: [], finished: [] })) };
  s.view = "home";
  s.render();
  await new Promise((r) => setTimeout(r, 20));

  let answer: any = { items: [{ ...pr }], repos: [], errors: [] };
  s.fetch = async (u: string) => {
    const body = String(u).startsWith("/api/inbox")
      ? answer
      : String(u) === "/api/live"
        ? s.LIVE
        : { ok: true };
    return { ok: true, json: async () => body, text: async () => JSON.stringify(body) };
  };
  button(s._byId.main, "Merge").onclick();
  await new Promise((r) => setTimeout(r, 20));
  s.render();
  await new Promise((r) => setTimeout(r, 20));

  const text = () =>
    walkNodes(s._byId.main)
      .map((n) => String(n.textContent ?? ""))
      .join(" ");
  assert.throws(() => button(s._byId.main, "Merge"), /no button called/);
  assert.match(text(), /Nothing needs you\./);

  // Once GitHub shows the item has moved since, what it says stands: here, it was reopened.
  answer = { items: [{ ...pr, updatedAt: "2026-09-03T00:00:00Z" }], repos: [], errors: [] };
  s.INBOX = null;
  s.render();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(button(s._byId.main, "Merge"));
});

test("replying is a dialog on the header, not a box at the end of the thread", async () => {
  /* The reply box used to be under the last comment, so answering a long thread meant
     scrolling to the end of it. The actions are about the thread, not about its last message. */
  const s = await renderAll("#/x/inbox");
  await new Promise((r) => setTimeout(r, 20));
  openInbox(s);

  const head = walkNodes(s._byId.main).find((n) => String(n.className ?? "") === "thead");
  const acts = walkNodes(head).find((n) => String(n.className ?? "").includes("tacts"));
  assert.ok(acts, "the actions sit in the header");
  /* One composer. There were briefly two buttons here, Reply and "Ask a staff member", and
     nothing said which you wanted: Reply reaches whoever you name in it, so the second went. */
  assert.deepEqual(
    acts.children.filter((c: any) => c.tagName === "BUTTON").map((c: any) => c.textContent),
    ["Reply", "Mark as completed"],
  );

  let sent: any = null;
  s.fetch = async (u: string, init: any) => {
    if (String(u) === "/api/act") sent = JSON.parse(init.body);
    return { ok: true, json: async () => ({ ok: true }), text: async () => "" };
  };
  button(head, "Reply").onclick();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(s._asked.length, 1, "it asks in a dialog");
  assert.equal(sent?.action, "comment");
  assert.equal(sent?.repo, "acme/brain");
  assert.equal(sent?.number, 3);
  assert.equal(sent?.body, "make it shorter", "and posts what was typed into it");
});

/* ------------------------- handing a PR to somebody ------------------------ */

/**
 * The product-repo lane.
 *
 * A staff member's caller workflow lives in their own brain repo, so `@cto` on a pull request in
 * the product repo posts, renders as a chip, and wakes nobody. These three pin the only thing on
 * the page that knows the difference.
 */

test("there is one composer, not two", async () => {
  /* Two buttons that both post on the thread and both can open a request on somebody's tracker
     is two ways to do one thing, and the page never said which you wanted. */
  const s = await renderAll("#/-/prs");
  await new Promise((r) => setTimeout(r, 20));
  s.inboxOpen = { repo: "acme/product", number: 7, kind: "pr" };
  s.render();

  const head = walkNodes(s._byId.main).find((n: any) => String(n.className ?? "") === "thead");
  assert.ok(button(head, "Reply"), "the one that is left");
  assert.throws(() => button(head, "Ask a staff member"), /no button called/);
});

test("a reply that mentions somebody who is not listening reaches them anyway", async () => {
  /* The whole point of the product-repo lane. Typing `@cto` on a pull request posts a comment
     nobody is woken by, and the first version of this told you so and then asked you to go and
     press a different button. One press now does both. */
  const s = await renderAll("#/-/prs");
  await new Promise((r) => setTimeout(r, 20));
  s.inboxOpen = { repo: "acme/product", number: 7, kind: "pr" };
  s.render();

  let sent: any = null;
  s.fetch = async (u: string, init: any) => {
    if (String(u) === "/api/act") sent = JSON.parse(init.body);
    return { ok: true, json: async () => ({ ok: true, url: "u" }), text: async () => "" };
  };

  const cto = (ORG as any).staff[0];
  const g = globalThis as any;
  const was = g.prompt;
  g.prompt = () => `${cto.mention} the kicker comparison is wrong`;
  try {
    const head = walkNodes(s._byId.main).find((n: any) => String(n.className ?? "") === "thead");
    button(head, "Reply").onclick();
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    g.prompt = was;
  }

  assert.equal(sent?.action, "ask", "a plain comment would reach nobody");
  assert.equal(sent?.repo, cto.brain, "it goes to their tracker");
  assert.equal(sent?.ask?.pr?.repo, "acme/product", "and says which thread it came from");
  assert.equal(sent?.ask?.pr?.kind, "pr");
  assert.equal(sent?.alsoOnPr, true, "the thread it was asked in is told too");
  assert.match(sent?.ask?.body, /kicker comparison/, "carrying what was typed");
});

test("a reply on somebody's own tracker is just a comment", async () => {
  // `acme/brain` is nobody's tracker in this org, so point one staff member at it.
  const s = await renderAll("#/x/inbox", {
    ...ORG,
    staff: (ORG as any).staff.map((p: any, i: number) =>
      i === 0 ? { ...p, brain: "acme/brain" } : p,
    ),
  });
  await new Promise((r) => setTimeout(r, 20));
  openInbox(s);

  let sent: any = null;
  s.fetch = async (u: string, init: any) => {
    if (String(u) === "/api/act") sent = JSON.parse(init.body);
    return { ok: true, json: async () => ({ ok: true }), text: async () => "" };
  };

  const g = globalThis as any;
  const was = g.prompt;
  g.prompt = () => "@cto the kicker comparison is wrong";
  try {
    const head = walkNodes(s._byId.main).find((n: any) => String(n.className ?? "") === "thead");
    button(head, "Reply").onclick();
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    g.prompt = was;
  }

  assert.equal(sent?.action, "comment", "the mention already wakes them here");
});

test("the Reply button says it is replying, until the reply is on the thread", async () => {
  /* Posting goes out through `gh`, which is seconds on a cold connection. The button used to
     sit there saying "Reply" and taking clicks the whole time, so you could not tell a send in
     flight from one the page had ignored — and the cure for that is sending it twice. */
  const s = await renderAll("#/-/prs");
  await new Promise((r) => setTimeout(r, 20));
  s.inboxOpen = { repo: "acme/product", number: 7, kind: "pr" };
  s.render();

  const head = walkNodes(s._byId.main).find((n: any) => String(n.className ?? "") === "thead");
  const reply = button(head, "Reply");

  let labelDuringSend: string | null = null;
  let disabledDuringSend: boolean | null = null;
  s.fetch = async (u: string) => {
    if (String(u) === "/api/act") {
      labelDuringSend = String(reply.textContent);
      disabledDuringSend = reply.disabled === true;
    }
    return { ok: true, json: async () => ({ ok: true }), text: async () => "" };
  };

  const g = globalThis as any;
  const was = g.prompt;
  g.prompt = () => "looks right to me";
  try {
    reply.onclick();
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    g.prompt = was;
  }

  assert.equal(labelDuringSend, "Replying…", "while the request is in flight");
  assert.equal(disabledDuringSend, true, "and it does not take a second click");
});

test("a reply is on the thread the moment it is sent, and comes off if GitHub refuses it", async () => {
  /* Posting and then reading the thread back is two trips to GitHub. Until both were done the
     thread looked exactly as it had before you answered. */
  const s = await renderAll("#/-/prs");
  await new Promise((r) => setTimeout(r, 20));
  // A copy: the fixture is shared, and a reply that lands rewrites the thread it is on.
  s.INBOX = structuredClone(s.INBOX);
  s.inboxOpen = { repo: "acme/product", number: 7, kind: "pr" };
  s.render();
  const reply = () =>
    button(
      walkNodes(s._byId.main).find((n: any) => String(n.className ?? "") === "thead"),
      "Reply",
    );
  const pending = () => {
    const found = walkNodes(s._byId.main).filter((n: any) =>
      /^cmt .*\bpending\b/.test(String(n.className ?? "")),
    );
    return found;
  };

  let seenDuringSend = 0;
  let refuse = true;
  s.fetch = async (u: string) => {
    if (String(u) !== "/api/act") return fixtureFetch(u);
    seenDuringSend = pending().length;
    return refuse
      ? { ok: false, status: 400, json: async () => ({ error: "GitHub said no" }) }
      : { ok: true, json: async () => ({ ok: true }), text: async () => "" };
  };

  const g = globalThis as any;
  const was = g.prompt;
  g.prompt = () => "looks right to me";
  try {
    reply().onclick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(seenDuringSend, 1, "drawn as on its way while the request is out");
    assert.equal(pending().length, 0, "and taken off again when it was refused");
    assert.match(allText(s._byId.main), /GitHub said no/, "with the reason on the thread");

    refuse = false;
    seenDuringSend = 0;
    reply().onclick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(seenDuringSend, 1);
    assert.equal(pending().length, 0, "once GitHub has it, the thread is what GitHub says it is");
  } finally {
    g.prompt = was;
  }
});

test("a thread that moves on GitHub is brought up to date where it is", async () => {
  /* Nothing used to look. A reply sat on GitHub until a refresh, a run ending or coming back to
     the tab, and each of those emptied the screen to show it. Now the page asks what moved and
     puts those rows into the inbox it already holds. */
  const s = await renderAll();
  await new Promise((r) => setTimeout(r, 20));
  const m = await load();
  // A copy: the fixture is shared, and this test adds to the inbox it is given.
  const held = structuredClone(s.INBOX);
  s.INBOX = held;
  s.render();
  const item = held.items.find((i: any) => i.number === 3);
  const asked: string[] = [];
  s.fetch = async (u: string) => {
    if (!String(u).startsWith("/api/inbox/changes")) return fixtureFetch(u);
    asked.push(String(u));
    return {
      ok: true,
      json: async () => ({
        overflow: false,
        fetchedAt: "2026-07-01T00:00:05Z",
        items: [
          {
            ...item,
            title: "Needs a ruling, still",
            updatedAt: "2026-07-01T00:00:00Z",
            partial: true,
            events: [],
            comments: [],
          },
          {
            repo: "acme/brain",
            role: "brain",
            kind: "issue",
            number: 99,
            title: "Filed a moment ago",
            labels: [],
            assignees: [],
            author: "bot",
            state: "OPEN",
            url: "https://example.invalid/99",
            createdAt: "2026-07-01T00:00:01Z",
            updatedAt: "2026-07-01T00:00:01Z",
            body: "",
            comments: [],
            events: [],
            reactions: [],
            partial: true,
          },
        ],
      }),
    };
  };

  const heard: any[] = [];
  m.refresh.onInboxChange("test", (changed: Set<string> | null) => heard.push(changed));
  await m.refresh.lookNow();

  assert.equal(asked.length, 1, "one request, for what moved");
  assert.match(asked[0]!, /since=20/, "since the newest thing it holds");
  assert.equal(s.INBOX, held, "the inbox on screen is the same one, added to");
  assert.equal(
    held.items.find((i: any) => i.number === 3),
    item,
    "and the item is the same item",
  );
  assert.equal(item.title, "Needs a ruling, still");
  assert.equal(held.items[0].number, 99, "something new is on the list, newest first");
  assert.deepEqual([...heard[0]].sort(), ["acme/brain#3", "acme/brain#99"]);
  assert.ok(
    inboxTitles(s).some((t) => t.includes("Filed a moment ago")),
    "and the list shows it",
  );

  // The same rows again are not news, and nobody is told to repaint.
  await m.refresh.lookNow();
  assert.equal(heard.length, 1);
});

test("a cancelled reply leaves the button alone", async () => {
  // The box is open while you type, and you are not replying yet. Nothing should have moved.
  const s = await renderAll("#/-/prs");
  await new Promise((r) => setTimeout(r, 20));
  s.inboxOpen = { repo: "acme/product", number: 7, kind: "pr" };
  s.render();

  const head = walkNodes(s._byId.main).find((n: any) => String(n.className ?? "") === "thead");
  const reply = button(head, "Reply");

  const g = globalThis as any;
  const was = g.prompt;
  g.prompt = () => "";
  try {
    reply.onclick();
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    g.prompt = was;
  }

  assert.equal(String(reply.textContent), "Reply");
  assert.ok(!reply.disabled, "and it is still clickable");
});

test("a reply with no mention at all is just a comment, wherever it is", async () => {
  const s = await renderAll("#/-/prs");
  await new Promise((r) => setTimeout(r, 20));
  s.inboxOpen = { repo: "acme/product", number: 7, kind: "pr" };
  s.render();

  let sent: any = null;
  s.fetch = async (u: string, init: any) => {
    if (String(u) === "/api/act") sent = JSON.parse(init.body);
    return { ok: true, json: async () => ({ ok: true }), text: async () => "" };
  };
  const head = walkNodes(s._byId.main).find((n: any) => String(n.className ?? "") === "thead");
  button(head, "Reply").onclick();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(sent?.action, "comment", "nobody was named, so nobody is asked");
});

test("an issue is not offered a Merge button; an open pull request is", async () => {
  const s = await renderAll("#/x/inbox");
  await new Promise((r) => setTimeout(r, 20));
  openInbox(s);
  assert.throws(() => button(s._byId.main, "Merge"), /no button called/);

  // The other half of the org, on the screen that holds it.
  s.view = "prs";
  s.inboxOpen = { repo: "acme/product", number: 7, kind: "pr" };
  s.render();
  assert.ok(button(s._byId.main, "Merge"), "an open PR can be merged from here");
});

test("@cto in a comment is told apart from @a-stranger", async () => {
  const s = await renderAll();
  const handle = ORG.staff[0].handle;
  const out = s.mdlite("Go with your recommendation @" + handle + " and cc @a-stranger");
  assert.ok(out.includes('class="at you"'), "someone on this roster is marked: " + out);
  assert.ok(
    out.includes('<a class="at" href="https://github.com/a-stranger"'),
    "anyone else is still a link, just to GitHub",
  );
});

test("a mention inside a link does not become a link inside a link", async () => {
  const s = await renderAll();
  const out = s.mdlite("[ask @" + ORG.staff[0].handle + "](https://example.invalid/1)");
  assert.equal((out.match(/<a\s/g) ?? []).length, 1, out);
});

test("an email address is not four people being mentioned", async () => {
  const s = await renderAll();
  const out = s.mdlite("write to will@example.com about it");
  assert.ok(!out.includes('class="at'), "a bare @ after a word is not a mention: " + out);
});

test("the brain navigator separates what is known from what is held", async () => {
  const s = await renderAll();
  s.view = "brain";
  s.openFile = null;
  s.fileQuery = "";
  s.render();

  const nodes = walkNodes(s._byId.main);
  const heads = nodes
    .filter((n) => String(n.className ?? "") === "ghead")
    .map((n) => String(n._text ?? ""));
  assert.deepEqual(
    heads,
    ["What they know", "Identity", "Files"],
    "three named boxes: what it knows, who it is, what it holds. Got: " + heads,
  );

  const keys = nodes.filter((n) => n.dataset?.key).map((n) => n.dataset.key);
  assert.ok(keys.includes("mem:*"), "memory leads");
  assert.ok(
    keys.some((k: string) => k.startsWith("mem:") && k !== "mem:*"),
    "one row per section",
  );
});

test("a note and the raw index live under memory, not among the files", async () => {
  // They used to appear in both places: INDEX.md is literally what "All facts" renders, and
  // a note is the argument behind a fact. Two entries for one thing was most of the confusion.
  const s = await renderAll();
  const who = ORG.staff.find((x: any) => x.notes.length) ?? ORG.staff[0];
  s.staffHandle = who.handle;
  s.view = "brain";
  s.openFile = "mem:*";
  s.fileQuery = "";
  s.render();

  const nodes = walkNodes(s._byId.main);
  const groups = nodes.filter((n) => String(n.className ?? "") === "navgroup");
  const keysIn = (g: any) =>
    walkNodes(g)
      .filter((n) => n.dataset?.key)
      .map((n) => n.dataset.key);

  const [memory, , files] = groups;
  assert.ok(keysIn(memory).includes("memory/INDEX.md"), "the raw index is offered under memory");
  assert.ok(!keysIn(files ?? { children: [] }).includes("memory/INDEX.md"), "and only there");
  if (who.notes.length) {
    assert.ok(
      keysIn(memory).some((k: string) => k.startsWith("memory/notes/")),
      "notes belong to memory",
    );
    assert.ok(
      !keysIn(files ?? { children: [] }).some((k: string) => k.startsWith("memory/notes/")),
      "and not to files",
    );
  }
});

test("a surface folds, and a placeholder file is not offered as a file", async () => {
  const s = await renderAll();
  s.view = "brain";
  s.openFile = "mem:*";
  s.fileQuery = "";
  s.render();

  const nodes = walkNodes(s._byId.main);
  const folders = nodes.filter((n) => String(n.className ?? "").includes("tsurface"));
  assert.ok(folders.length, "surfaces are folders now");
  assert.ok(
    folders.every((f: any) => ["true", "false"].includes(String(f.getAttribute("aria-expanded")))),
    "each says whether it is open",
  );

  const keys = nodes.filter((n) => n.dataset?.key).map((n) => n.dataset.key);
  assert.ok(
    !keys.some((k: string) => k.endsWith(".gitkeep")),
    "a file that only holds a directory open is noise",
  );
});

test("a focused fact says where you are and offers a way out", async () => {
  /* Clicking a fact's name narrowed 111 cards to a dozen and lit one, with nothing saying so
     and no way back. That was the complaint. */
  const s = await renderAll();
  const who = ORG.staff.find((x: any) => x.facts.length) ?? ORG.staff[0];
  const fact = who.facts[0];
  s.staffHandle = who.handle;
  s.view = "brain";
  s.fileQuery = "";
  s.openFile = "fact:" + fact.slug;
  s.render();

  const nodes = walkNodes(s._byId.main);
  const bar = nodes.find((n) => String(n.className ?? "") === "focusbar");
  assert.ok(bar, "a focused fact needs a crumb saying so");
  assert.ok(bar.textContent.includes(fact.slug), "naming the fact");
  assert.ok(bar.textContent.includes(fact.section), "and the section it came from");

  const out = walkNodes(bar).find((n) => String(n.className ?? "") === "x");
  assert.ok(out, "and a way out");
  out.onclick();
  assert.equal(s.openFile, "mem:" + fact.section, "which widens to the whole section");

  // And from there, back to everything.
  s.render();
  const crumb = walkNodes(s._byId.main).filter((n) => String(n.className ?? "") === "crumb")[0];
  crumb.onclick();
  assert.equal(s.openFile, "mem:*");
});

test("the section holding a focused fact stays lit in the navigator", async () => {
  const s = await renderAll();
  const who = ORG.staff.find((x: any) => x.facts.length) ?? ORG.staff[0];
  const fact = who.facts[0];
  s.staffHandle = who.handle;
  s.view = "brain";
  s.fileQuery = "";
  s.openFile = "fact:" + fact.slug;
  s.render();

  const rows = walkNodes(s._byId.main).filter((n) => n.dataset?.key);
  const section = rows.find((n) => n.dataset.key === "mem:" + fact.section);
  assert.ok(section, "the section row should still be in the tree");
  assert.equal(section.dataset.within, "true", "and marked, so you do not lose your place");
});

test("a ?t= in the URL opens that thread, which it never used to", async () => {
  // The state was read out of the hash and then never acted on, because only the
  // already-loaded branch opened a thread and a cold load never is.
  const s = await renderAll("#/x/inbox?t=acme/brain%233:issue");
  await new Promise((r) => setTimeout(r, 30));
  const text = walkNodes(s._byId.main)
    .map((n) => String(n.innerHTML ?? "") + String(n._text ?? ""))
    .join(" ");
  assert.ok(
    text.includes("Needs a ruling"),
    "the linked thread should be open: " + text.slice(0, 200),
  );
});

/* --------------------------- the prompt screen --------------------------- */

test("the prompt screen shows the text, the layers, and which repo each came from", async () => {
  const s = await renderAll("#/cto/prompt");
  assert.equal(s.view, "prompt");
  await new Promise((r) => setTimeout(r, 30));

  const nodes = walkNodes(s._byId.main);
  const heads = nodes
    .filter((n) => String(n.className ?? "") === "ghead")
    .map((n) => String(n._text ?? ""));
  // No "Problems": what is wrong with a prompt is a health question, and Health asks it.
  assert.deepEqual(heads, ["The prompt", "Inlined, in order", "Named, not inlined"], String(heads));

  const keys = nodes.filter((n) => n.dataset?.key).map((n) => n.dataset.key);
  assert.ok(keys.includes("composed"), "the composed text is the first thing offered");
  assert.ok(keys.includes("roster-ops/org/voice.md"), "and every layer behind it");
  assert.ok(
    keys.includes("technology/CHARTER.md"),
    "including the files it names rather than contains",
  );

  // The repo is on the row because it is the difference between editing one agent and all
  // of them, and that is worth knowing before you click Edit.
  const repos = nodes
    .filter((n) => String(n.className ?? "") === "lrepo")
    .map((n) => n.textContent);
  assert.ok(repos.includes("roster-ops") && repos.includes("technology"), String(repos));
});

test("a missing optional layer is shown as absent rather than hidden", async () => {
  // `{{>? staff:prompts/boot.md}}` renders empty when the file is not there. Hiding the row
  // would leave you wondering whether the fragment exists at all.
  const s = await renderAll("#/cto/prompt");
  await new Promise((r) => setTimeout(r, 30));
  const row = walkNodes(s._byId.main).find((n) => n.dataset?.key === "technology/prompts/boot.md");
  assert.ok(row, "an absent optional layer still gets a row");
  assert.ok(String(row.className).includes("dim"));
  assert.match(row.textContent, /absent/);
});

test("the composed prompt is not a summary of itself", async () => {
  const s = await renderAll("#/cto/prompt");
  await new Promise((r) => setTimeout(r, 30));
  const html = walkNodes(s._byId.main)
    .map((n) => String(n.innerHTML ?? ""))
    .join("");
  assert.ok(html.includes("You are the CTO"), "the actual text belongs on the page");
});

test("a prompt that will not compose says so instead of rendering nothing", async () => {
  const s = await renderAll();
  s.fetch = async () => ({
    ok: true,
    json: async () => ({ staff: "cto", kind: "daily", error: 'unknown staff handle "cto"' }),
    text: async () => "",
  });
  s.view = "prompt";
  s.render();
  await new Promise((r) => setTimeout(r, 30));
  const text = walkNodes(s._byId.main)
    .map((n) => String(n.textContent ?? ""))
    .join(" ");
  assert.match(text, /does not compose/);
  assert.match(text, /unknown staff handle/, "and says what compose.mjs actually said");
});

/* ----------------------- open, closed, and the badge ---------------------- */

function inboxTitles(s: any): string[] {
  return walkNodes(s._byId.main)
    .filter((n) => String(n.innerHTML ?? "").includes('class="ititle"'))
    .map((n) => String(n.innerHTML));
}

test("the inbox lists open work by default, and closed only when asked", async () => {
  /* An inbox is what is waiting on somebody. Five months of finished work mixed into that is
     answering a different question, so closed items are fetched but not listed until you
     pick them. */
  const s = await renderAll("#/x/inbox");
  await new Promise((r) => setTimeout(r, 30));

  let titles = inboxTitles(s).join(" ");
  assert.ok(titles.includes("Needs a ruling"), "open work is listed");
  assert.ok(!titles.includes("Something already settled"), "a closed issue is not");
  // Pending work is the screen for these. Listing them here too said the same thing twice.
  assert.ok(!titles.includes("An older pull request"), "and an open PR is not either");

  s.inboxState = "closed";
  s.render();
  await new Promise((r) => setTimeout(r, 20));
  titles = inboxTitles(s).join(" ");
  assert.ok(titles.includes("Something already settled"), "closed shows the closed issue");
  assert.ok(!titles.includes("Needs a ruling"), "and nothing that is still open");
  // The state filter widens what is listed; it does not pull the other screen's half back in.
  assert.ok(!titles.includes("A pull request that landed"), "a merged PR is still not here");
});

test("a closed row is marked as closed rather than looking open", async () => {
  const s = await renderAll("#/x/inbox?x=closed");
  await new Promise((r) => setTimeout(r, 30));
  const rows = walkNodes(s._byId.main).filter((n) =>
    String(n.className ?? "")
      .split(/\s+/)
      .includes("irow"),
  );
  const shut = rows.filter((r) => String(r.className).includes("shut"));
  assert.equal(shut.length, 1, "the closed issue; the merged PR is on the other screen");
  assert.match(shut[0].innerHTML, /class="ist /, "with a state marker on the row");
  assert.equal(rows.length, 1, "and nothing open is listed under Closed");
});

test("the sidebar badge counts what is open, not what is loaded", async () => {
  // 135 in a badge when 34 things need you is worse than no badge.
  const s = await renderAll("#/x/inbox?x=all");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s.INBOX.items.length, 6, "the fixture holds open and closed");
  // Two open issues on Trackers. Home's badge counts what needs you, which is its own number.
  assert.equal(s._byId.inboxcount.textContent, "2", "but the badge counts the open ones");
  assert.match(s._byId.homecount.textContent, /^\d+$/, "and Home's badge is a count");
});

test("every state field is reachable through the harness", async () => {
  /* `inboxState` was added to the page and not to ALIAS, so a test that set it wrote to a
     dead object and passed for the wrong reason. That is the exact trap this suite has fallen
     into before, so it is checked rather than remembered. */
  const s = await renderAll();
  // ALIAS is keyed by the name the tests use and valued by the name the page uses, so it is
  // the values that say what is reachable.
  const reachable = new Set(Object.values(ALIAS));
  const missing = Object.keys(s._state).filter((k) => !reachable.has(k) && k !== "applyingHash");
  assert.deepEqual(
    missing,
    [],
    "these state fields cannot be driven from a test: " + missing.join(", "),
  );
});

/* ------------------- HTML in a comment, and where a mention goes ------------------ */

test("an HTML table in a comment renders as a table", async () => {
  /* Not every comment is markdown. The Cloudflare Pages bot posts its deploy status as raw
     `<table>` HTML, GitHub renders it, and this used to show you the tags. */
  const s = await renderAll();
  const out = s.mdlite(
    "Deploying\n\n<table><tr><td><strong>Status:</strong></td><td>&nbsp;Deploy successful!" +
      "</td></tr><tr><td><strong>URL:</strong></td><td><a href='https://x.pages.dev'>" +
      "https://x.pages.dev</a></td></tr></table>\n\n[View logs](https://example.invalid/l)",
  );
  assert.ok(out.includes("<table>"), "no table produced: " + out);
  assert.equal((out.match(/<tr>/g) ?? []).length, 2);
  assert.ok(out.includes("<b>Status:</b>"), "a cell keeps its emphasis");
  assert.ok(out.includes('href="https://x.pages.dev"'), "and its link");
  assert.ok(!out.includes("&lt;table"), "and no tags are left on the page");
  assert.ok(out.includes("Deploy successful!"), "&nbsp; is a space, not four characters");
  assert.ok(out.includes("<p>Deploying</p>"), "the markdown around it still renders");
  assert.ok(out.includes('href="https://example.invalid/l"'), "including after it");
});

test("a th row becomes a header, and a td-only table does not grow a blank one", async () => {
  const s = await renderAll();
  const withHead = s.mdlite(
    "<table><tr><th>Name</th><th>Value</th></tr><tr><td>a</td><td>b</td></tr></table>",
  );
  assert.ok(withHead.includes("<thead>") && withHead.includes("<th>Name</th>"));
  const without = s.mdlite("<table><tr><td>a</td><td>b</td></tr></table>");
  assert.ok(!without.includes("<thead>"), "a leading blank strip is worse than no header");
});

test("nothing in an HTML table escapes the escaping", async () => {
  /* acme-web is public, so an issue body is attacker-controlled. This path takes raw HTML
     apart rather than passing any of it through, and these are the ways that could go wrong. */
  const s = await renderAll();
  const attacks = [
    "<table><tr><td><script>alert(1)</script></td></tr></table>",
    "<table><tr><td><img src=x onerror=alert(1)></td></tr></table>",
    '<table><tr><td><a href="javascript:alert(1)">click</a></td></tr></table>',
    '<table><tr><td onmouseover="alert(1)">hover</td></tr></table>',
    "<table><tr><td><a href='https://ok.example' onclick='alert(1)'>x</a></td></tr></table>",
    '<table><tr><td><iframe src="https://evil.example"></iframe></td></tr></table>',
  ];
  for (const attack of attacks) {
    const out = s.mdlite(attack);
    assert.ok(!/<script/i.test(out), "script survived: " + out);
    assert.ok(!/<img/i.test(out), "img survived: " + out);
    assert.ok(!/<iframe/i.test(out), "iframe survived: " + out);
    assert.ok(!/\son\w+\s*=/i.test(out), "an event handler survived: " + out);
    assert.ok(!/href=["']javascript:/i.test(out), "a javascript: href survived: " + out);
  }
});

test("a mention of a staff member goes to their repo on GitHub", async () => {
  const s = await renderAll();
  const who = ORG.staff.find((x: any) => x.brain) ?? ORG.staff[0];
  const out = s.mdlite("Please look @" + who.handle);
  assert.ok(out.includes('class="at you"'), "someone on this roster is marked: " + out);
  assert.ok(
    out.includes('href="https://github.com/' + who.brain + '"'),
    "and goes to their repo, not to a screen in here: " + out,
  );
  assert.ok(out.includes('target="_blank"'), "in a new tab, so the thread you are reading stays");
});

test("inline HTML in a comment is reduced, and code spans are left alone", async () => {
  const s = await renderAll();
  const out = s.mdlite(
    '# Deploying with &nbsp;<a href="https://pages.dev"><img alt="Cloudflare" src="x.png"></a>\n\n' +
      'Both emit `<meta name="robots" content="noindex"/>` and nothing else.\n\n' +
      "```\n<div>a fenced block keeps its tags</div>\n```",
  );
  // A linked icon: the image resolves to its alt text first, so the anchor gets a label
  // rather than an empty one and a bare URL.
  assert.ok(out.includes('<a href="https://pages.dev"'), out);
  assert.ok(out.includes(">Cloudflare</a>"), "the alt text is the link label: " + out);
  assert.ok(!out.includes("&lt;img"), "no tags left on the page");

  // The thing this must not break.
  assert.ok(
    out.includes("<code>&lt;meta name=&quot;robots&quot; content=&quot;noindex&quot;/&gt;</code>"),
    "a code span is content, not markup: " + out,
  );
  assert.ok(
    out.includes("&lt;div&gt;a fenced block keeps its tags&lt;/div&gt;"),
    "and so is a fence: " + out,
  );
});

test("a prompt problem is rendered with the fix you can hand to an AI", async () => {
  /* Knowing there is a problem is the hard part. Every finding carries the sentence that goes
     into the amend brief, so the button beside it is the point of the finding.
     On Health, not on Prompt: "what is sent" and "is what is sent any good" are two questions,
     and only the second one is a health question. */
  const s = await renderAll("#/cto/health");
  await new Promise((r) => setTimeout(r, 30));

  const section = walkNodes(s._byId.main).find(
    (n) => String(n.className ?? "") === "hbody prompts",
  );
  const cards = walkNodes(section).filter((n) => String(n.className ?? "").startsWith("check "));
  assert.equal(cards.length, 2, "one row per finding, in the prompt section");
  assert.ok(String(cards[0].className).includes("fail"), "the worst one first");
  assert.match(cards[0].textContent, /business\.md is still the scaffold/);
  assert.match(cards[0].textContent, /Fix this with your AI/, "with the fix beside it");

  // A finding that names a file offers to open it; one about the whole prompt does not.
  assert.match(cards[0].textContent, /Open the file/);
  assert.ok(!/Open the file/.test(cards[1].textContent), "nothing to open for a whole-prompt one");
});

test("a prompt with nothing wrong shows no Problems box at all", async () => {
  const s = await renderAll();
  s.fetch = async () => ({
    ok: true,
    json: async () => ({ ...PROMPT_FIXTURE, problems: [] }),
    text: async () => "",
  });
  s.view = "prompt";
  s.render();
  await new Promise((r) => setTimeout(r, 30));
  const heads = walkNodes(s._byId.main)
    .filter((n) => String(n.className ?? "") === "ghead")
    .map((n) => String(n._text ?? ""));
  assert.ok(!heads.includes("Problems"), "an empty findings list is not a section: " + heads);
});

test("the prompt screen is the prompt, and says nothing about problems", async () => {
  /* Even the count is gone. The tree beside the prompt is the prompt's layers; what is wrong
     with them is asked and answered on Health. */
  const s = await renderAll("#/cto/prompt");
  await new Promise((r) => setTimeout(r, 30));

  const nodes = walkNodes(s._byId.main);
  assert.ok(
    !nodes.some((n) => String(n.className ?? "").startsWith("check ")),
    "no finding rows on this screen",
  );
  const heads = nodes
    .filter((n) => String(n.className ?? "") === "ghead")
    .map((n) => String(n._text ?? ""));
  assert.ok(!heads.includes("Problems"), "and no section for them either: " + heads);
});

test("asking for a change pre-fills what the finding already worked out", async () => {
  /* A finding carries the sentence that describes the fix. Skipping straight to the clipboard
     would be fewer clicks and worse: "and keep it in operating.md" is exactly the sort of
     thing you want to add before sending it. */
  const s = await renderAll("#/cto/health");
  await new Promise((r) => setTimeout(r, 30));

  const card = walkNodes(
    walkNodes(s._byId.main).find((n) => String(n.className ?? "") === "hbody prompts"),
  ).find((n) => String(n.className ?? "").startsWith("check "));
  // It opens a sheet rather than asking in a dialog, with the wording already in the box.
  const opened = button(card, "Fix this with your AI").onclick();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(s._asked.length, 0, "no dialog: the sheet is where you say what you want");
  assert.match(
    opened.want.value,
    /business\.md.*scaffold/,
    "pre-filled with the finding's own wording: " + opened.want.value,
  );
  const labels = walkNodes(opened.body)
    .map((n) => n.textContent ?? "")
    .join(" ");
  assert.match(labels, /Copy the prompt/);
  assert.match(labels, /Paste its reply/, "and somewhere to put the answer");
});

test("the general ask starts empty rather than guessing", async () => {
  const s = await renderAll("#/cto/prompt");
  await new Promise((r) => setTimeout(r, 30));
  const opened = button(s._byId.main, "Change this with your AI").onclick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(opened.want.value, "", "nothing to pre-fill when nothing found it");
});

/* ------------------------- staff, and the org layer ------------------------ */

/** The Staff screen, with a role picked. `fetch` records every URL asked for. */
async function pickRole(role: string, org: Record<string, unknown> | null = null) {
  const s = await renderAll("#/-/staff", org);
  if (!org || (org.staff as unknown[]).length) button(s._byId.main, "Hire someone").onclick();
  const card = walkNodes(s._byId.main).find((n) => n.dataset?.role === role);
  assert.ok(card, "no role card for " + role);
  const asked: string[] = [];
  const was = s.fetch;
  s.fetch = async (u: string, init?: any) => {
    asked.push(String(u));
    return was(u, init);
  };
  card.onclick();
  await new Promise((r) => setTimeout(r, 30));
  return { s, asked };
}

const field = (s: any, name: string) =>
  walkNodes(s._byId.main).find((n) => n.dataset?.field === name);

test("hiring asks for a time, not for cron", async () => {
  /* `0 9 * * 1-5` is nine on weekdays, and nobody hiring their first staff member knows that.
     The value that goes to the server is still cron, because that is what the workflow takes. */
  const { s, asked } = await pickRole("support");
  const nodes = walkNodes(s._byId.main);
  const time = nodes.find((n) => n.tagName === "INPUT" && n.type === "time");
  assert.ok(time, "a time picker, not a text box wanting five fields");
  const days = nodes.filter((n) => n.tagName === "OPTION").map((o: any) => o.textContent);
  assert.ok(days.includes("Weekdays"), "and the days in words: " + days.join(", "));
  // Empty, so the server picks a slot clear of everyone else.
  assert.ok(!asked.some((u) => u.includes("schedule=")), "no schedule until one is chosen");

  time.value = "07:30";
  time.onchange();
  await new Promise((r) => setTimeout(r, 20));
  // `+` rather than a space: URLSearchParams form-encodes, and decodeURIComponent leaves it.
  const plan = asked.filter((u) => u.startsWith("/api/staff/plan")).at(-1) ?? "";
  assert.match(plan, /schedule=30\+7\+\*\+\*\+1-5/, "the server still gets cron: " + plan);
});

test("a role already hired is not offered again", async () => {
  const s = await renderAll("#/-/staff");
  button(s._byId.main, "Hire someone").onclick();
  const roles = walkNodes(s._byId.main)
    .filter((n) => n.dataset?.role)
    .map((n) => n.dataset.role);
  // The fixture has hired cto and cmo.
  assert.deepEqual(roles, [
    "support",
    "pm",
    "designer",
    "qa",
    "devops",
    "writer",
    "analyst",
    "community",
    "other",
  ]);
  const support = walkNodes(s._byId.main).find((n) => n.dataset?.role === "support");
  assert.match(support.textContent, /Answers issues, writes help docs/);
});

test("a role fills in the hire, and the rest waits under Advanced", async () => {
  const { s, asked } = await pickRole("support");
  const plan = asked.find((u) => u.startsWith("/api/staff/plan")) ?? "";
  assert.match(plan, /handle=support/);
  assert.match(plan, /name=Head\+of\+Support/);
  assert.match(plan, /dir=support/);
  assert.equal(field(s, "handle").value, "support", "still editable, under Advanced");
  const advanced = walkNodes(s._byId.main).find((n) => String(n.className) === "hireadvanced");
  assert.equal(advanced.hidden, true, "folded until asked for");
  button(s._byId.main, "Advanced").onclick();
  assert.equal(advanced.hidden, false);
});

test("something else derives a handle from the role's name", async () => {
  const { s, asked } = await pickRole("other");
  field(s, "role name").value = "Head of Finance";
  field(s, "role about").value = "Tracks spending.";
  button(s._byId.main, "Continue").onclick();
  await new Promise((r) => setTimeout(r, 30));
  const plan = asked.find((u) => u.startsWith("/api/staff/plan")) ?? "";
  assert.match(plan, /handle=head-of-finance/, plan);
  assert.match(plan, /name=Head\+of\+Finance/, plan);
});

test("the staff screen lists everyone with somewhere to go", async () => {
  const s = await renderAll("#/-/staff");
  assert.equal(s.view, "staff");
  const nodes = walkNodes(s._byId.main);
  const cards = nodes.filter((n) => String(n.className ?? "").includes("staffcard"));
  assert.equal(cards.length, ORG.staff.length, "one card per staff member");
  assert.match(cards[0].innerHTML, /facts/, "with something about what they hold");
  assert.ok(
    nodes.some((n) => String(n.textContent) === "Hire someone"),
    "and a way to add one",
  );
});

test("a retire plan says what it keeps as loudly as what it stops", async () => {
  /* The promise of retiring rather than deleting is that the memory survives, and somebody
     has to believe that before they click. A plan that only lists what it breaks has not
     earned the click. */
  const s = await renderAll("#/-/staff");
  const card = walkNodes(s._byId.main).find((n) => String(n.className ?? "").includes("staffcard"));
  button(card, "Retire").onclick();
  await new Promise((r) => setTimeout(r, 30));

  const nodes = walkNodes(s._byId.main);
  const heads = nodes
    .filter((n) => String(n.className ?? "").startsWith("planhead"))
    .map((n) => String(n._text ?? ""));
  assert.deepEqual(heads, ["This would stop", "This would keep"], String(heads));

  const kept = nodes.filter((n) => String(n.className ?? "").includes("planline keep"));
  assert.ok(kept.length >= 2, "what survives has to be enumerated");
  assert.match(kept.map((k) => k.textContent).join(" "), /untouched/);
});

test("a picked role is a numbered list: a plain summary, then steps locked until the hire", async () => {
  const { s } = await pickRole("support");
  const main = s._byId.main;
  const text = walkNodes(main)
    .map((n) => String(n._text ?? ""))
    .join(" ");
  assert.match(
    text,
    /Creates a private repo acme\/finance, its workflows and a pinned status issue\. Runs weekdays at 09:00 UTC\./,
  );

  const todos = walkNodes(main).filter((n) =>
    String(n.className ?? "")
      .split(/\s+/)
      .includes("todo"),
  );
  const titles = walkNodes(main)
    .filter((n) => n.tagName === "H3" && todos.some((t) => walkNodes(t).includes(n)))
    .map((n) => n.textContent);
  assert.deepEqual(titles, [
    "Hire",
    "Create and install their GitHub App",
    "Write their charter",
    "Add your agent credential",
    "Run once now",
  ]);
  const pills = walkNodes(main)
    .filter((n) => String(n.className) === "todopill")
    .map((n) => n.textContent);
  assert.deepEqual(pills, ["To do", "Hire first", "Hire first", "Hire first", "Hire first"]);
  const bodies = walkNodes(main).filter((n) => String(n.className) === "todobody");
  assert.deepEqual(
    bodies.map((b) => b.hidden),
    [false, true, true, true, true],
    "a locked step shows nothing to press",
  );

  // The whole plan is still there, one click away.
  const details = walkNodes(main).find((n) => String(n.className) === "hiredetails");
  assert.ok(details?.hidden, "the plan is folded");
  button(main, "Show details").onclick();
  assert.equal(details.hidden, false);
  assert.match(details.textContent, /pinned status issue/);
  assert.ok(button(main, "Hire"), "and then the Hire button");
});

test("after Hire the list stays on the same person, now on step 2", async () => {
  const hired = {
    ...ORG.staff[0],
    handle: "support",
    name: "Head of Support",
    dir: "support",
    brain: "acme/support",
    rig: { ...ORG.staff[0].rig, charterStub: true },
  };
  const { s } = await pickRole("support");
  const posted: string[] = [];
  const was = s.fetch;
  s.fetch = async (u: string, init?: any) => {
    const url = String(u);
    if (init?.body) posted.push(url + " " + init.body);
    if (url.startsWith("/api/staff/apply")) {
      return { ok: true, json: async () => ({ ok: true, output: "created acme/support" }) };
    }
    if (url.startsWith("/api/org")) {
      return { ok: true, json: async () => ({ ...ORG, staff: [...ORG.staff, hired] }) };
    }
    if (url.startsWith("/api/staff/plan")) {
      // The shared fixture plans a cfo; this one plans what was picked.
      const plan = await (await was(u, init)).json();
      plan.plan.staff = { ...plan.plan.staff, handle: "support", brain: "acme/support" };
      return { ok: true, json: async () => plan };
    }
    return was(u, init);
  };
  field(s, "handle").onchange();
  await new Promise((r) => setTimeout(r, 20));
  button(s._byId.main, "Hire").onclick();
  await new Promise((r) => setTimeout(r, 60));

  assert.ok(
    posted.some((p) => p.startsWith("/api/staff/apply")),
    "it hired: " + posted,
  );
  const main = s._byId.main;
  const cards = walkNodes(main).filter((n) => String(n.className ?? "").includes("staffcard"));
  assert.equal(cards.length, ORG.staff.length + 1, "the new card is in the list");
  const pills = walkNodes(main)
    .filter((n) => String(n.className) === "todopill")
    .map((n) => n.textContent);
  assert.equal(pills[0], "Done", "step 1 is done, read from the export: " + pills);
  assert.ok(!pills.includes("Hire first"), "and nothing is locked: " + pills);
  assert.match(main.textContent, /Hired\. Their repo is acme\/support\./);
  assert.ok(!/Reading the plan/.test(main.textContent), "the plan is gone");
});

test("the charter step offers an interview, the template and the file", async () => {
  const s = await renderAll("#/-/staff");
  const card = walkNodes(s._byId.main).find((n) => String(n.className ?? "").includes("staffcard"));
  button(card, "Finish setting up").onclick();
  await new Promise((r) => setTimeout(r, 40));
  const tabs = () =>
    walkNodes(s._byId.main)
      .filter((n) => String(n.className ?? "").startsWith("mode"))
      .filter((n) => n.tagName === "BUTTON")
      .map((n) => n.textContent);
  assert.deepEqual(tabs(), ["Let an AI interview you", "Start from the template", "Edit the file"]);
  button(s._byId.main, "Start from the template").onclick();
  await new Promise((r) => setTimeout(r, 20));
  assert.match(s._byId.main.textContent, /Edit this so it fits your business before saving\./);
  const ta = walkNodes(s._byId.main).find(
    (n) => n.tagName === "TEXTAREA" && String(n.value).startsWith("# Charter"),
  );
  assert.ok(ta, "the example is in the editor");

  // No example matches: the interview only, and the file.
  const was = charterExampleFixture;
  charterExampleFixture = { kind: null, text: "" };
  try {
    const t = await renderAll("#/-/staff");
    const c = walkNodes(t._byId.main).find((n) => String(n.className ?? "").includes("staffcard"));
    button(c, "Finish setting up").onclick();
    await new Promise((r) => setTimeout(r, 40));
    const got = walkNodes(t._byId.main)
      .filter((n) => n.tagName === "BUTTON" && String(n.className ?? "").startsWith("mode"))
      .map((n) => n.textContent);
    assert.deepEqual(got, ["Let an AI interview you", "Edit the file"]);
  } finally {
    charterExampleFixture = was;
  }
});

test("a card says Finish setting up only while something is left", async () => {
  const stub = await renderAll("#/-/staff");
  const cards = walkNodes(stub._byId.main).filter((n) =>
    String(n.className ?? "").includes("staffcard"),
  );
  // One button on the card: Set up, which says Finish setting up while something is left.
  const finish = (c: any) =>
    walkNodes(c).find(
      (n) => n.tagName === "BUTTON" && /^(Set up|Finish setting up)$/.test(n.textContent),
    ).textContent;
  assert.equal(finish(cards[0]), "Finish setting up", "a stub charter is unfinished");

  // Charter written, App set, and a run has succeeded: nothing left.
  const done = ORG.staff.map((x: any) => ({ ...x, rig: { ...x.rig, charterStub: false } }));
  const was = progressFixture;
  progressFixture = { app: true, publicApp: true, ran: true };
  try {
    const s = await renderAll("#/-/staff", { ...ORG, staff: done });
    await new Promise((r) => setTimeout(r, 20));
    const c = walkNodes(s._byId.main).filter((n) =>
      String(n.className ?? "").includes("staffcard"),
    );
    assert.equal(finish(c[0]), "Set up");

    // Never run: unfinished again, from GitHub rather than disk.
    progressFixture = { app: true, publicApp: true, ran: false };
    const r = await renderAll("#/-/staff", { ...ORG, staff: done });
    await new Promise((r) => setTimeout(r, 20));
    const rc = walkNodes(r._byId.main).filter((n) =>
      String(n.className ?? "").includes("staffcard"),
    );
    assert.equal(finish(rc[0]), "Finish setting up");
  } finally {
    progressFixture = was;
  }
});

test("the org screen offers every file the whole roster inherits", async () => {
  /* Off disk, not out of the page. A hardcoded list could not open a file a tenant had added
     and sent you to "not found" for one it had not written yet. */
  const s = await renderAll("#/-/org");
  assert.equal(s.view, "org");
  await new Promise((r) => setTimeout(r, 20));

  const keys = walkNodes(s._byId.main)
    .filter((n) => n.dataset?.key)
    .map((n) => n.dataset.key);
  assert.deepEqual(
    keys,
    ORG_LAYER_FIXTURE.files.map((f) => f.path),
  );

  // A filename tells you nothing about which to open, so each says what it is for — including
  // the one roster does not ship, which falls back to the heading in the file.
  const notes = walkNodes(s._byId.main).filter((n) => String(n.className ?? "") === "lrepo");
  assert.equal(notes.length, ORG_LAYER_FIXTURE.files.length);
  assert.ok(
    notes.some((n) => String(n.textContent) === "How Acme prices"),
    "a tenant's own file should be described by its own heading",
  );

  // And the way in is a tab beside Read, not a word in a row of grey text.
  const edit = walkNodes(s._byId.main).find(
    (n) => n.tagName === "BUTTON" && n.textContent === "Edit the file",
  );
  assert.ok(edit, "the file being read should offer Edit the file");
});

test("a portal left running across an upgrade says so instead of rendering undefined", async () => {
  /* Assets are read per request; the server is loaded once. So a long-running portal serves
     new modules against an old API, and the first sign of it was an Org screen asking for
     `undefined/org.yaml`. */
  const s = await renderAll();
  s.fetch = async (u: string) =>
    String(u).startsWith("/api/org")
      ? {
          ok: true,
          // An export from before opsName existed.
          json: async () => ({ org: "acme", name: "Acme", human: {}, staff: ORG.staff }),
          text: async () => "",
        }
      : { ok: true, json: async () => ({}), text: async () => "" };

  await s.refreshAll(false);
  const text = String(s._byId.main.textContent) + String(s._byId.main.children[0]?.innerHTML ?? "");
  assert.match(text, /newer than the portal serving it/, "it has to say what is wrong");
  assert.match(text, /start it again/, "and what to do");
  assert.match(text, /opsName/, "and which field is missing");
});

/* ----------------------------------- setup mode ----------------------------------- */

test("with no tenant the page becomes the thing that creates one", async () => {
  /* The portal can now start in an empty directory, which means boot has a second path that a
     browser is the only other way to exercise. A throw here used to be a blank page. */
  const s = await renderAll("", { mode: "setup" });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(s.document.body.dataset.setup, "1", "setup mode should mark the page");
  assert.match(s._byId.orgname.textContent, /no org/i);

  const text = s._byId.main.textContent;
  assert.match(text, /Set up your org/);
  assert.match(text, /organisation/i, "it should ask which org");
  assert.match(text, /Which coding agent/, "and which agent runs a session");
  assert.match(text, /Show me the plan/, "and it should plan before it creates");

  // The orgs gh can see are offered rather than typed from memory.
  const options = walkNodes(s._byId.main).filter((n) => n.tagName === "OPTION");
  assert.ok(
    options.some((o: any) => o.value === "acme"),
    "the orgs from /api/setup/status should be pickable",
  );
});

test("a setup page with no gh stops at gh, and says how to fix it", async () => {
  const saved = SETUP_FIXTURE.gh;
  (SETUP_FIXTURE as any).gh = { ok: false, error: "gh is not authenticated" };
  try {
    const s = await renderAll("", { mode: "setup" });
    await new Promise((r) => setTimeout(r, 30));
    const text = s._byId.main.textContent;
    assert.match(text, /gh auth login/, "it should print the command");
    assert.ok(!/Which coding agent/.test(text), "nothing past gh is answerable yet");
  } finally {
    (SETUP_FIXTURE as any).gh = saved;
  }
});

test("a staff card offers both things hire deliberately does not do", async () => {
  /* `hire` writes the scaffold and stops: the charter is the personality and the App cannot be
     created without a human in a browser. Both used to be CLI-only, and neither was reachable
     from the screen that lists the person they belong to. */
  // Both are steps in the one setup list the card opens.
  const s = await renderAll("#/cto/staff");
  const setup = walkNodes(s._byId.main).find(
    (n) => n.tagName === "BUTTON" && /^(Set up|Finish setting up)$/.test(n.textContent),
  );
  setup.onclick();
  const text = s._byId.main.textContent;
  assert.match(text, /Write their charter/);
  assert.match(text, /Create and install their GitHub App/);
});

test("the repo picker offers what org.yaml does not already list", async () => {
  const saved = SETUP_FIXTURE.tenant;
  (SETUP_FIXTURE as any).tenant = { found: true, org: "acme", opsDir: "/x", repos: ["roster-ops"] };
  try {
    const s = await renderAll("", { mode: "setup" });
    await new Promise((r) => setTimeout(r, 40));
    const text = s._byId.main.textContent;
    assert.match(text, /Choose the repos your staff work on/);
    assert.match(text, /acme-web/, "a repo gh can see and org.yaml lacks should be offered");
  } finally {
    (SETUP_FIXTURE as any).tenant = saved;
  }
});

/* ------------------------------ after the tenant exists ----------------------------- */

/** The status once a tenant is on disk, with nobody hired and priorities.md still the stub. */
const AFTER_SETUP = {
  found: true,
  org: "acme",
  opsDir: "/x/roster-ops",
  repos: ["roster-ops"],
  left: ["hire", "priorities"],
};

async function gettingStarted(hash = "") {
  const saved = SETUP_FIXTURE.tenant;
  (SETUP_FIXTURE as any).tenant = AFTER_SETUP;
  try {
    const s = await renderAll(hash, { ...ORG, staff: [], unfinished: ["hire", "priorities"] });
    await new Promise((r) => setTimeout(r, 40));
    return s;
  } finally {
    (SETUP_FIXTURE as any).tenant = saved;
  }
}

test("an org nobody has been hired into opens on what is left, not an empty inbox", async () => {
  /* The reload after creating an org used to land on Inbox, with the repo picker, the
     credential and both files unreachable. */
  const s = await gettingStarted();
  assert.equal(s.view, "setup");
  assert.equal(s._byId.setupnav.hidden, false, "and the sidebar offers it");

  const text = s._byId.main.textContent;
  assert.match(text, /Getting started/);
  assert.match(text, /Hire your first staff member/);
  assert.match(text, /Choose the repos your staff work on/, "the repo picker is back");
  assert.match(text, /credential/, "and the credential box");
  assert.match(text, /Describe the business/);
  assert.match(text, /Set this month's priorities/, "and the step Health flags as priorities.stub");
  assert.match(text, /To do/, "an unfinished step says so");
  button(s._byId.main, "Hire someone").onclick();
  assert.equal(s.view, "staff", "Hire someone goes where hiring is");
});

test("a link still wins over the default, and a finished org has no Getting started", async () => {
  const linked = await gettingStarted("#/-/org");
  assert.equal(linked.view, "org", "somebody who asked for Org gets Org");
  assert.equal(linked._byId.setupnav.hidden, false, "with the way back still offered");

  // Finished means every staff member can run too: charters written, nothing left on GitHub.
  const ready = ORG.staff.map((x: any) => ({ ...x, rig: { ...x.rig, charterStub: false } }));
  const was = progressFixture;
  try {
    progressFixture = { app: true, installed: true, credential: true, ran: true };
    const done = await renderAll("", { ...ORG, staff: ready, unfinished: [] });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(done.view, "inbox");
    assert.equal(done._byId.setupnav.hidden, true, "nothing left, nothing offered");

    // A hire that cannot run yet keeps it offered, which is what went missing.
    progressFixture = { app: true, installed: false, credential: false, ran: false };
    const notYet = await renderAll("", { ...ORG, staff: ready, unfinished: [] });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      notYet._byId.setupnav.hidden,
      false,
      "a staff member who cannot run keeps Getting started",
    );
  } finally {
    progressFixture = was;
  }
});

test("saving priorities.md re-runs the check rather than leaving Health stale", async () => {
  /* business.stub stayed on the setup screen after business.md was saved, until somebody
     pressed Check again. Every save on this screen asks the world again. */
  const s = await gettingStarted();
  const asked: string[] = [];
  s.fetch = async (u: string, init?: any) => {
    asked.push(String(u) + (init?.body ? " " + init.body : ""));
    return {
      ok: true,
      json: async () =>
        String(u).startsWith("/api/save") ? { pushed: true, sha: "abc" } : fixtureFetch(u).json(),
      text: async () => "",
    };
  };
  const nodes = walkNodes(s._byId.main);
  const first = nodes.find(
    (n) => n.tagName === "INPUT" && String(n.placeholder ?? "").startsWith("e.g."),
  );
  first.value = "Ship the course";
  // business.md's form has a Save of its own, and comes first.
  const saves = nodes.filter((n) => n.tagName === "BUTTON" && n.textContent === "Save");
  saves[1].onclick();
  await new Promise((r) => setTimeout(r, 30));

  const save = asked.findIndex((a) => a.startsWith("/api/save"));
  assert.ok(save >= 0, "it saves: " + asked.join(", "));
  assert.match(asked[save]!, /roster-ops\/org\/priorities\.md/);
  assert.ok(
    asked.slice(save + 1).some((a) => a.startsWith("/api/doctor")),
    "and checks again after: " + asked.slice(save).join(", "),
  );
});

test("with nobody hired the picker is already open, and the App names are filled in", async () => {
  /* The plan used to say "pass --app" and "pass --public-app" on a page with no such flags. */
  const empty = await renderAll("#/-/staff", { ...ORG, staff: [] });
  assert.match(empty._byId.main.textContent, /No staff yet\. Pick a role to hire your first\./);
  const roles = walkNodes(empty._byId.main)
    .filter((n) => n.dataset?.role)
    .map((n) => n.dataset.role);
  assert.deepEqual(roles, [
    "cto",
    "cmo",
    "support",
    "pm",
    "designer",
    "qa",
    "devops",
    "writer",
    "analyst",
    "community",
    "other",
  ]);

  const { s, asked } = await pickRole("cto", { ...ORG, staff: [] });
  assert.equal(field(s, "app").value, "acme-cto");
  assert.equal(field(s, "public app").value, "acme-robot");
  const plan = asked.find((u) => u.startsWith("/api/staff/plan")) ?? "";
  assert.match(plan, /app=acme-cto/);
  assert.match(plan, /publicApp=acme-robot/);

  const later = await pickRole("support");
  assert.ok(
    !field(later.s, "app"),
    "a later hire copies them from a peer, so the form stays short",
  );
});

test("a product repo can be marked from the Org screen, long after setup", async () => {
  const s = await renderAll("#/-/org");
  await new Promise((r) => setTimeout(r, 20));
  const posted: string[] = [];
  const was = s.fetch;
  s.fetch = async (u: string, init?: any) => {
    if (init?.body) posted.push(String(u) + " " + init.body);
    return was(u);
  };
  button(s._byId.main, "Add a product repo").onclick();
  await new Promise((r) => setTimeout(r, 20));
  assert.match(s._byId.main.textContent, /acme-web/, "what gh can see and org.yaml lacks");

  button(s._byId.main, "Add").onclick();
  await new Promise((r) => setTimeout(r, 20));
  const add = posted.find((p) => p.startsWith("/api/setup/add-repo"));
  assert.ok(add, "it writes through the server: " + posted.join(", "));
  // What gh said, not "private" regardless: hire only asks for a public identity for these.
  assert.match(add!, /"visibility":"PUBLIC"/);
});

test("a click on the sidebar before the org has loaded is not lost", async () => {
  /* The sidebar is markup and on screen at once; its handlers used to be bound only once
     /api/org answered, so the first click on Staff after a load did nothing. */
  orgOverride = null;
  const shim = install("");
  const m = await load();
  Object.assign(m.state.S, DEFAULTS);
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  (globalThis as any).fetch = async (u: string) => {
    if (String(u).startsWith("/api/org")) await gate;
    return fixtureFetch(u);
  };
  const booting = m.app.boot();
  await new Promise((r) => setTimeout(r, 5));
  shim.byId.staffnav.onclick();
  release();
  await booting;
  assert.equal(m.state.S.view, "staff");
});

test("no screen reaches for the browser's own confirm()", () => {
  /* It looked like the browser rather than the page, and it blocks the tab, which froze
     browser automation. askYes in dialog.js is the one way to ask. */
  const dir = join(ROOT, "templates", "portal", "js", "views");
  for (const f of readdirSync(dir)) {
    const code = readFileSync(join(dir, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.ok(!/(^|[^.\w])confirm\(/m.test(code), f + " calls confirm()");
  }
});

/* ------------------------------ nothing is one tenant's ----------------------------- */

/**
 * roster is a framework: an org has whatever staff its `org.yaml` names, and whatever human
 * markers it chose. The portal had two places that quietly disagreed — a provenance tag styled
 * by the literal word `will`, and a label tone keyed on the same — so every org but the one
 * this was written in lost the colour that says "a person decided this". Neither failed
 * loudly, which is why they are held here rather than remembered.
 */

test("a fact's provenance is coloured by what kind it is, not by whose name it is", async () => {
  const { provenanceKind } = (await import(
    new URL("../templates/portal/js/views/memory.js", import.meta.url).href
  )) as { provenanceKind(p: string): string };

  assert.equal(provenanceKind("measured"), "measured");
  assert.equal(provenanceKind("derived"), "derived");
  // Any marker at all is a human ruling, and the stylesheet has one class for that.
  for (const marker of ["will", "ada", "grace", "j-lo"]) {
    assert.equal(provenanceKind(marker), "ruled", marker + " is a person ruling on something");
  }
});

test("no stylesheet is keyed on one tenant's names", () => {
  /* A selector like `.tag.will` works for exactly one org and silently does nothing for every
     other one. Colour has to come from what a thing *is*. */
  const css = readdirSync(join(ROOT, "templates", "portal", "css"))
    .map((f) => readFileSync(join(ROOT, "templates", "portal", "css", f), "utf8"))
    .join("\n")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const org = ORG as any;
  const names = [
    ...(org.humans ?? []).flatMap((h: any) => [h.marker, h.github, h.name]),
    ...org.staff.map((s: any) => s.handle),
  ].filter((n) => n && String(n).length > 2);

  for (const name of names) {
    assert.ok(
      !new RegExp("[.#-]" + String(name).toLowerCase() + "\\b").test(css.toLowerCase()),
      `a stylesheet is keyed on "${name}", which is this tenant's and nobody else's`,
    );
  }
});

/** Everything in the tree, as text: the table cells are innerHTML and the rest is textContent. */
function allText(node: any): string {
  if (typeof node === "string") return node;
  return (node._text ?? "") + (node._html ?? "") + (node.children ?? []).map(allText).join("");
}

test("Runs lists each staff member's runs with outcome, cost and a link to the log", async () => {
  runsFixture = RUNS_ONLINE;
  const s = await renderAll("#/-/runs");
  assert.equal(s.view, "runs", "the hash lands on the screen, which is org-wide");
  // The first paint asks; the answer lands and repaints.
  await new Promise((r) => setTimeout(r, 30));
  const text = allText(s._byId.main);
  assert.match(text, /\$61\.50/, "the 30-day total");
  assert.match(text, /cost known for 2 of 3 runs/, "a total says how many runs it could price");
  assert.match(text, /\$40\.25/);
  assert.match(text, /setup-failure/, "the record's word wins over the run's conclusion");
  assert.match(text, /actions\/runs\/3/, "every row links to its log");
  const tiles = (s._byId.main.children as any[]).find((n) =>
    String(n.className).includes("runsum"),
  );
  assert.ok(
    tiles.children.some((t: any) => t.className === "kv bad"),
    "spend past the org budget is marked",
  );
});

test("Runs offline says where runs live, rather than drawing an empty table", async () => {
  runsFixture = { online: false, error: "gh is not installed, or not on PATH", staff: [] };
  try {
    const s = await renderAll("#/-/runs");
    s.RUNS = null;
    s.render();
    await new Promise((r) => setTimeout(r, 30));
    const text = allText(s._byId.main);
    assert.match(text, /could not be reached/);
    assert.match(text, /not on PATH/);
    assert.doesNotMatch(text, /runtable/);
  } finally {
    runsFixture = RUNS_ONLINE;
  }
});

test("a staff member's inbox link lists their tracker, not every issue that names them", async () => {
  /* An issue the CMO filed on the CTO's tracker, labelled from-cmo, stayed at the top of the
     inbox under every staff member, because the link matched on who filed it too. */
  const s = await renderAll("#/-/inbox");
  // Let the fixture inbox finish loading first, or it lands on top of the one set below.
  await new Promise((r) => setTimeout(r, 30));
  const [a, b] = ORG.staff;
  const item = (repo: string, number: number, title: string, labels: string[]) => ({
    repo,
    number,
    title,
    labels,
    kind: "issue",
    state: "OPEN",
    author: "x",
    assignees: [],
    body: "",
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-09-02T00:00:00Z",
    url: "",
    events: [],
    comments: [],
  });
  s.INBOX = {
    items: [
      item(a.brain, 1, "Filed by the other one", ["from-" + b.handle]),
      item(b.brain, 2, "Their own", []),
    ],
    repos: [],
    errors: [],
  };
  s.inboxStaff = b.handle;
  s.inboxState = "";
  s.query = "";
  s.render();
  await new Promise((r) => setTimeout(r, 20));
  const titles = inboxTitles(s).join(" ");
  assert.ok(titles.includes("Their own"));
  assert.ok(!titles.includes("Filed by the other one"), "it belongs to the tracker it is on");
});

test("unread threads are highlighted, and Unread lists only those", async () => {
  const s = await renderAll("#/-/inbox");
  await new Promise((r) => setTimeout(r, 30));
  const [a] = ORG.staff;
  const item = (number: number, title: string, unread: unknown) => ({
    repo: a.brain,
    number,
    title,
    labels: [],
    kind: "issue",
    state: "OPEN",
    author: "x",
    assignees: [],
    body: "",
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-09-02T00:00:00Z",
    url: "",
    events: [],
    comments: [],
    unread,
  });
  s.INBOX = {
    items: [
      item(1, "Something new", { thread: "9", reason: "comment" }),
      item(2, "Already read", null),
    ],
    repos: [],
    errors: [],
  };
  s.inboxState = "";
  s.query = "";
  s.inboxStaff = "";
  s.render();
  await new Promise((r) => setTimeout(r, 20));
  const rows = walkNodes(s._byId.main).filter((n) =>
    String(n.className ?? "")
      .split(/\s+/)
      .includes("irow"),
  );
  assert.equal(
    rows.filter((r) => String(r.className).includes("unread")).length,
    1,
    "one row is marked unread",
  );

  s.inboxStaff = "@unread";
  s.render();
  await new Promise((r) => setTimeout(r, 20));
  const titles = inboxTitles(s).join(" ");
  assert.ok(titles.includes("Something new"));
  assert.ok(!titles.includes("Already read"));
});

test("a reply starts with an @mention of whoever the issue is with", async () => {
  // Staff are only woken by an @mention, so a reply without one reached nobody.
  const s = await renderAll();
  const [a] = ORG.staff;
  const want = (a.mention || "@" + a.handle) + " ";
  assert.equal(s.addressee({ repo: a.brain, author: "someone" }), want, "on their tracker");
  assert.equal(
    s.addressee({ repo: "acme/elsewhere", author: (a.soloBots ?? [])[0] ?? "nope" }),
    (a.soloBots ?? []).length ? want : "",
  );
  assert.equal(s.addressee({ repo: "acme/elsewhere", author: "a-human" }), "", "nobody to address");
});

test("a thread from the list is read when it is opened, and kept until it changes", async () => {
  /* The list used to carry every timeline, which cost most of an hour's GitHub allowance per
     load. Now a thread is fetched on opening, once. */
  const s = await renderAll("#/-/inbox");
  await new Promise((r) => setTimeout(r, 30));
  const [a] = ORG.staff;
  const light = {
    repo: a.brain,
    number: 41,
    title: "From the list",
    labels: [],
    kind: "issue",
    state: "OPEN",
    author: "x",
    assignees: [],
    body: "",
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-09-02T00:00:00Z",
    url: "",
    events: [],
    comments: [],
    commentCount: 2,
    partial: true,
  };
  s.INBOX = { items: [light], repos: [], errors: [] };
  s.inboxState = "";
  s.query = "";
  s.inboxStaff = "";
  let asked = 0;
  s.fetch = async (u: string) => {
    if (String(u).startsWith("/api/thread")) {
      asked++;
      return {
        ok: true,
        json: async () => ({
          ...light,
          partial: false,
          body: "The whole body",
          events: [
            {
              type: "comment",
              actor: "someone",
              createdAt: "2026-09-02T00:00:00Z",
              body: "A reply",
            },
          ],
        }),
        text: async () => "",
      };
    }
    return fixtureFetch(u);
  };
  s.inboxOpen = { repo: a.brain, number: 41, kind: "issue" };
  s.render();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(asked, 1, "read once on opening");
  assert.ok(
    walkNodes(s._byId.main).some((n) => String(n.innerHTML ?? "").includes("A reply")),
    "and the conversation is drawn",
  );

  s.render();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(asked, 1, "and not again while it has not changed");
});

/* ---------------------------- a hosted portal ---------------------------- */

test("hosted, the screens that need your machine say so instead of offering it", async () => {
  const s = await renderAll();
  s.HOSTED = { login: "someone", hosted: true };
  s.view = "staff";
  s.render();
  await new Promise((r) => setTimeout(r, 20));
  const text = walkNodes(s._byId.main)
    .map((n) => String(n.textContent ?? ""))
    .join(" ");
  assert.ok(!text.includes("Hire someone"), "no hiring from a hosted page");
  assert.ok(!text.includes("Retire"), "and no retiring");
  assert.match(text, /Hire, retire and finish setting up in roster portal on your machine/);

  s.view = "health";
  s.render();
  await new Promise((r) => setTimeout(r, 30));
  const health = walkNodes(s._byId.main)
    .map((n) => String(n.textContent ?? ""))
    .join(" ");
  assert.match(health, /Run roster doctor in your workspace/);
  assert.ok(!health.includes("Everything doctor checks is clean"), "never clean by default");
});

test("a thread that is not in the inbox still opens on its own", async () => {
  /* A chip in a report is as likely to be a closed issue as an open one. The sheet reads it
     by itself, and it never turns up as a row on Trackers. */
  const s = await renderAll("#/-/inbox");
  await new Promise((r) => setTimeout(r, 30));
  const [a] = ORG.staff;
  s.INBOX = { items: [], repos: [], errors: [] };
  let asked = "";
  s.fetch = async (u: string) => {
    if (String(u).startsWith("/api/thread")) {
      asked = String(u);
      return {
        ok: true,
        json: async () => ({
          repo: a.brain,
          number: 175,
          kind: "issue",
          title: "Funnel events",
          state: "CLOSED",
          labels: [],
          author: "x",
          assignees: [],
          body: "Every event is live.",
          createdAt: "2026-09-01T00:00:00Z",
          updatedAt: "2026-09-02T00:00:00Z",
          url: "",
          events: [],
          comments: [],
          commentCount: 0,
          partial: false,
        }),
        text: async () => "",
      };
    }
    return fixtureFetch(u);
  };
  const host = s.document.createElement("div");
  s.threadInto(host, { repo: a.brain, number: 175 });
  await new Promise((r) => setTimeout(r, 40));
  assert.match(asked, /number=175/);
  const html = walkNodes(host)
    .map((n: any) => String(n.innerHTML ?? n.textContent ?? ""))
    .join(" ");
  assert.ok(html.includes("Funnel events"), "the title is drawn");
  assert.ok(html.includes("Every event is live."), "and the body");
  assert.equal(s.INBOX.items.length, 0, "and the inbox is left as it was");
});

/* ------------------------------ setup on Home ----------------------------- */

test("Home says setup is not finished, and hosted, gives the command for each step", async () => {
  /* Staff said the CMO could not run; Home said "Free", offered to ask them something, and
     nothing on it said setup was unfinished. */
  const s = await renderAll();
  const [a] = ORG.staff;
  s.HOSTED = { login: "someone", hosted: true };
  s.INBOX = { items: [], repos: [], errors: [] };
  s.LIVE = { staff: ORG.staff.map((x: any) => ({ handle: x.handle, running: [], finished: [] })) };
  s.READINESS = Object.fromEntries(ORG.staff.map((x: any) => [x.handle, []]));
  s.READINESS[a.handle] = ["write the charter", "add the agent credential", "run once"];
  s.view = "home";
  s.render();
  await new Promise((r) => setTimeout(r, 20));
  const text = walkNodes(s._byId.main)
    .map((n) => String(n.textContent ?? ""))
    .join(" ");
  assert.match(text, /Setup is not finished/);
  assert.match(text, /Not set up yet/);
  // Writing is done here, with the AI interview; only wiring is a command.
  assert.ok(
    !text.includes(`brief charter ${a.handle}`),
    "the charter is written here, not briefed",
  );
  assert.match(text, /Write it here/);
  assert.match(text, /npx @nanocollective\/roster@latest credential --apply/);
  assert.match(
    text,
    /npx @nanocollective\/roster@latest portal --org /,
    "the portal on your machine, first",
  );
  // The first run is a button here, not a command.
  assert.match(text, /Run once now/);
  if (a.statusIssue) {
    // The status issue still holds hire's scaffold, and nobody can be asked for a report yet.
    assert.match(text, /No report yet: the first comes with their first run/);
    const row = walkNodes(s._byId.main).find(
      (n) =>
        String(n.className ?? "")
          .split(" ")
          .includes("homereport") && walkNodes(n).some((x) => x.textContent === a.name),
    );
    assert.ok(row, "a Progress row for them");
    assert.ok(!walkNodes(row).some((x) => x.textContent === "Ask for an update"));
  }

  // Ready, the panel goes and the card is the usual one.
  s.READINESS[a.handle] = [];
  s.DATA.unfinished = [];
  s.render();
  await new Promise((r) => setTimeout(r, 20));
  const after = walkNodes(s._byId.main)
    .map((n) => String(n.textContent ?? ""))
    .join(" ");
  assert.ok(!after.includes("Setup is not finished"));
  assert.ok(!after.includes("Not set up yet"));
});

test("with nobody hired, a staff member's screen lands on Home instead of a blank page", async () => {
  for (const view of ["brain", "prompt", "graph", "changed", "health"]) {
    const s = await renderAll(`#/-/${view}`, { ...ORG, staff: [], unfinished: ["hire"] });
    s.INBOX = { items: [], repos: [], errors: [] };
    s.render();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.view, "home", `#/-/${view} with nobody hired`);
    const text = walkNodes(s._byId.main)
      .map((n) => String(n.textContent ?? ""))
      .join(" ");
    assert.match(text, /Setup is not finished/);
  }
});

test("hosted, Staff with nobody hired gives the command rather than a hire that cannot work", async () => {
  const s = await renderAll("", { ...ORG, staff: [], unfinished: ["hire"] });
  s.HOSTED = { login: "someone", hosted: true };
  s.view = "staff";
  s.render();
  await new Promise((r) => setTimeout(r, 20));
  const text = walkNodes(s._byId.main)
    .map((n) => String(n.textContent ?? ""))
    .join(" ");
  assert.match(text, /npx @nanocollective\/roster@latest hire cto --apply/);
  assert.ok(!text.includes("Pick a role"), "no picker hosted");
});

test("Health offers Run once now only when the first run is all that is left", async () => {
  const s = await renderAll();
  const [a] = ORG.staff;
  s.staffHandle = a.handle;
  s.READINESS = { [a.handle]: ["add the agent credential", "run once"] };
  s.view = "health";
  s.render();
  await new Promise((r) => setTimeout(r, 20));
  let text = walkNodes(s._byId.main)
    .map((n) => String(n.textContent ?? ""))
    .join(" ");
  assert.match(text, /is not set up yet, so nothing will start them/);
  assert.ok(!/Run once now/.test(text));

  s.READINESS = { [a.handle]: ["run once"] };
  s.render();
  await new Promise((r) => setTimeout(r, 20));
  text = walkNodes(s._byId.main)
    .map((n) => String(n.textContent ?? ""))
    .join(" ");
  assert.ok(!text.includes("is not set up yet"));
});

test("hosted, a charter not yet written is written from the Staff card, not a terminal", async () => {
  const s = await renderAll();
  const [a] = ORG.staff;
  s.HOSTED = { login: "someone", hosted: true };
  s.READINESS = { [a.handle]: ["write the charter", "add the agent credential", "run once"] };
  progressFixture = { app: true, installed: true, credential: false, ran: false };
  s.view = "staff";
  s.render();
  await new Promise((r) => setTimeout(r, 30));
  const nodes = walkNodes(s._byId.main);
  const write = nodes.find((n) => n.tagName === "BUTTON" && n.textContent === "Write the charter");
  assert.ok(write, "a Write the charter button");
  const text = nodes.map((n) => String(n.textContent ?? "")).join(" ");
  assert.match(text, /credential --apply/, "wiring is still a command");
  assert.ok(!text.includes(`brief charter ${a.handle}`));

  write.onclick();
  await new Promise((r) => setTimeout(r, 30));
  const after = walkNodes(s._byId.main)
    .map((n) => String(n.textContent ?? ""))
    .join(" ");
  assert.match(after, /Let an AI interview you/);
  progressFixture = { app: true, publicApp: true, ran: false };
});

test("hosted, a first run is the one step left and it is a button, not a trip to your machine", async () => {
  const s = await renderAll();
  const [a] = ORG.staff;
  s.HOSTED = { login: "someone", hosted: true };
  s.INBOX = { items: [], repos: [], errors: [] };
  s.LIVE = { staff: ORG.staff.map((x: any) => ({ handle: x.handle, running: [], finished: [] })) };
  s.READINESS = Object.fromEntries(ORG.staff.map((x: any) => [x.handle, []]));
  s.READINESS[a.handle] = ["run once"];
  s.DATA.unfinished = [];
  s.view = "home";
  s.render();
  await new Promise((r) => setTimeout(r, 20));
  const text = walkNodes(s._byId.main)
    .map((n) => String(n.textContent ?? ""))
    .join(" ");
  assert.match(text, /Run once now/);
  assert.match(text, /each can be done here/);
  assert.ok(!text.includes("your own machine"));
  assert.ok(!text.includes(`run ${a.handle} --apply`));
});
