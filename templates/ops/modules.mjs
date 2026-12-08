#!/usr/bin/env node
/**
 * Modules: the one way to give an org a capability it does not have yet.
 *
 * VENDORED into every tenant's ops repo, for the same reason connectors.mjs is: what a run reads
 * must not depend on npm or on an org the tenant does not control.
 *
 * A module is a folder under the ops repo's `modules/`, described by its `module.yaml`:
 *
 *   id: umami
 *   name: Umami Analytics
 *   summary: Weekly traffic and events from Umami.
 *   roster: 1                          the contract it was written against
 *   suggest: [cmo]                     who usually gets it; the first is the usual owner
 *   config:                            settings the org fills in, kept in org.yaml
 *     - { id: site, label: Website ID }
 *   credentials:                       keys, kept as GitHub secrets, never in a file
 *     - { id: token, label: API key }
 *   uses: [search-console]             modules this one builds on
 *   jobs:                              work with no agent in it, each started one way
 *     - { id: weekly, run: jobs/weekly.mjs, schedule: "0 6 * * 1" }
 *     - { id: post, run: jobs/post.mjs, button: Post }
 *     - { id: join, run: jobs/join.mjs, after: search-console.weekly }
 *     - { id: check, run: check.mjs, schedule: "30 6 * * *", alert: The site is down }
 *                                      `alert`: a failure files an issue on the owner's tracker,
 *                                      under that title, and the next good run closes it
 *   data: data/umami/                  where its jobs write, in the owner's brain repo
 *   mcp:                               a service its staff can call in their runs
 *     url: https://mcp.example.com/mcp
 *     headers:
 *       Authorization: Bearer ${token}
 *   pages:
 *     - { id: traffic, title: Traffic, file: pages/traffic.yaml }
 *   setup:                             the portal's walkthrough, one step at a time
 *     - say: Open Umami, then Settings, then API keys.
 *       link: https://cloud.umami.is/settings/api-keys
 *     - { ask: token }
 *     - { run: weekly }
 *
 * Beside it, `README.md` says what the module is for, and `STAFF.md`, when there is one, is what
 * the staff it is given to are told about it.
 *
 * A connector from the catalogue is a module too, one that only gives staff a service. Those are
 * described by connectors.mjs, and turned on in the same `modules:` block.
 *
 * org.yaml says which modules this org has turned on, whose they are, and their settings:
 *
 *   modules:
 *     umami:
 *       owner: cmo
 *       staff: [cmo, cto]
 *       site: 1b2c3d
 *
 * Every function here reports problems rather than throwing, so doctor, the CLI and the portal
 * can say which module is wrong while the others still work. The YAML parser is passed in rather
 * than imported, because compose.mjs reaches this file through connectors.mjs at load time, and
 * importing it back would be a cycle through a top-level await.
 */

import * as nodeFs from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { CATALOGUE, isService } from "./connectors.mjs";

/** The contract this copy understands. A module that asks for more needs a newer roster. */
export const CONTRACT = 1;

export const MODULE_ID = /^[a-z][a-z0-9-]{0,30}$/;
const PART_ID = /^[a-z][a-z0-9-]{0,30}$/;
/* A setting or key may use _ as well: `api_key` is how services spell them. */
const FIELD_ID = /^[a-z][a-z0-9_-]{0,30}$/;

/** Keys under a module in org.yaml that are roster's, so a module cannot name a setting one. */
const RESERVED = new Set(["owner", "staff"]);

/** The GitHub secret a module's credential is stored as. Secret names are upper case and `_`. */
export function moduleSecretName(id, field) {
  return `MODULE_${id}_${field}`.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
}

/* ------------------------------------------------------------------------------------------ */
/* Reading the modules folder                                                                 */
/* ------------------------------------------------------------------------------------------ */

/**
 * Every module in `<opsDir>/modules/`, described and checked, in name order. A folder without a
 * module.yaml is skipped, since a module half-way through being written is not yet one.
 */
export function readModules(opsDir, parse, fs = nodeFs) {
  const root = join(opsDir, "modules");
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const name of fs.readdirSync(root).sort()) {
    const dir = join(root, name);
    if (!fs.statSync(dir).isDirectory()) continue;
    const file = join(dir, "module.yaml");
    if (!fs.existsSync(file)) continue;
    const has = (rel) => fs.existsSync(join(dir, rel));
    let raw;
    try {
      raw = parse(fs.readFileSync(file, "utf8"), `modules/${name}/module.yaml`);
    } catch (err) {
      out.push(broken(name, err.message));
      continue;
    }
    out.push(describeModule(name, raw, has));
  }
  return checkTogether(out);
}

function broken(id, problem) {
  return {
    id,
    name: id,
    summary: "",
    contract: null,
    suggest: [],
    config: [],
    credentials: [],
    uses: [],
    jobs: [],
    data: null,
    mcp: null,
    pages: [],
    setup: [],
    problems: [problem],
  };
}

/**
 * One module, from its parsed module.yaml. `folder` is the folder it sits in, which its id must
 * match; `has(path)` says whether a file exists in that folder.
 */
export function describeModule(folder, raw, has = () => true) {
  const m = broken(folder, "");
  m.problems = [];
  const p = (msg) => m.problems.push(msg);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    p("module.yaml is not a map of fields");
    return m;
  }

  m.id = str(raw.id) || folder;
  if (!MODULE_ID.test(m.id)) p(`"${m.id}" is not a usable id: lower case letters, digits and -, starting with a letter`);
  if (CATALOGUE[m.id]) p(`${m.id} is a connector roster ships, so a module cannot have that id`);
  if (m.id !== folder) p(`its id is ${m.id} but its folder is modules/${folder}/`);
  m.name = str(raw.name) || m.id;
  m.summary = str(raw.summary);
  if (!raw.name) p("it has no name");
  if (!m.summary) p("it has no summary: one sentence saying what it gives the org");

  m.contract = typeof raw.roster === "number" ? raw.roster : null;
  if (m.contract === null) p(`it does not say which contract it was written for (roster: ${CONTRACT})`);
  else if (m.contract > CONTRACT) p(`it needs roster contract ${m.contract}, and this roster reads ${CONTRACT}. Run roster upgrade`);

  m.suggest = list(raw.suggest).map(String);

  const fields = new Set();
  const field = (kind, f, i) => {
    if (!f || typeof f !== "object") {
      p(`${kind} ${i + 1} is not a { id, label } map`);
      return null;
    }
    const id = str(f.id);
    if (!FIELD_ID.test(id)) p(`${kind} ${i + 1} needs an id: lower case letters, digits, - and _`);
    else if (RESERVED.has(id)) p(`${kind} ${id} is a name roster keeps for itself`);
    else if (fields.has(id)) p(`${id} is named twice across config and credentials`);
    fields.add(id);
    if (f.pattern) {
      try {
        new RegExp(String(f.pattern));
      } catch {
        p(`${kind} ${id}'s pattern is not a regular expression`);
      }
    }
    return { id, label: str(f.label) || id, pattern: f.pattern ? String(f.pattern) : "", multiline: f.multiline === true };
  };
  m.config = list(raw.config)
    .map((f, i) => {
      const out = field("config", f, i);
      return out && { ...out, required: f.required !== false };
    })
    .filter(Boolean);
  m.credentials = list(raw.credentials)
    .map((f, i) => field("credential", f, i))
    .filter(Boolean)
    .map((f) => ({ ...f, secret: moduleSecretName(m.id, f.id) }));

  m.uses = list(raw.uses).map(String);
  if (m.uses.includes(m.id)) p("it uses itself");

  const jobIds = new Set();
  m.jobs = list(raw.jobs).map((j, i) => {
    const id = str(j?.id);
    const job = { id, run: str(j?.run), schedule: str(j?.schedule), button: str(j?.button), after: str(j?.after), alert: str(j?.alert) };
    if (!PART_ID.test(id)) p(`job ${i + 1} needs an id: lower case letters, digits and -`);
    else if (jobIds.has(id)) p(`job ${id} is named twice`);
    jobIds.add(id);
    if (!job.run) p(`job ${id} has no run: the script it runs, such as jobs/${id || "weekly"}.mjs`);
    else if (!inside(job.run)) p(`job ${id} runs ${job.run}, which is outside the module`);
    else if (!has(job.run)) p(`job ${id} runs ${job.run}, which is not in the module`);
    const starts = [job.schedule, job.button, job.after].filter(Boolean).length;
    if (starts !== 1) p(`job ${id} needs exactly one of schedule, button or after`);
    if (job.schedule && !validCron(job.schedule)) p(`job ${id}'s schedule "${job.schedule}" is not a five-field cron in numbers`);
    if (job.after && !/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/.test(job.after)) {
      p(`job ${id} runs after "${job.after}", which should be <module>.<job>`);
    }
    return job;
  });

  m.data = raw.data === undefined || raw.data === null ? null : str(raw.data).replace(/\/*$/, "/");
  if (m.data !== null && (!inside(m.data) || !m.data.startsWith("data/"))) {
    p(`its data goes to ${m.data}, which should be a folder under data/`);
  }
  if (m.jobs.length && m.data === null) m.data = `data/${m.id}/`;

  if (raw.mcp !== undefined && raw.mcp !== null) {
    const x = raw.mcp;
    if (typeof x !== "object" || Array.isArray(x)) p("mcp should be a map with a url or a command");
    else {
      const strs = (v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([k, w]) => [k, str(w)])) : {});
      m.mcp = { url: str(x.url), command: str(x.command), headers: strs(x.headers), env: strs(x.env) };
      if (Boolean(m.mcp.url) === Boolean(m.mcp.command)) p("mcp needs exactly one of url or command");
      if (m.mcp.url && !/^https:\/\//.test(m.mcp.url)) p("mcp's url should start with https://");
      const filled = [m.mcp.url, m.mcp.command, ...Object.values(m.mcp.headers), ...Object.values(m.mcp.env)];
      for (const t of filled) {
        for (const [, k] of t.matchAll(/\$\{([A-Za-z0-9_-]+)\}/g)) {
          if (!fields.has(k)) p(`mcp fills in \${${k}}, which is not a config or credential`);
        }
      }
    }
  }

  const pageIds = new Set();
  m.pages = list(raw.pages).map((g, i) => {
    const page = { id: str(g?.id), title: str(g?.title), file: str(g?.file) };
    if (!PART_ID.test(page.id)) p(`page ${i + 1} needs an id: lower case letters, digits and -`);
    else if (pageIds.has(page.id)) p(`page ${page.id} is named twice`);
    pageIds.add(page.id);
    if (!page.title) page.title = m.name;
    if (!/\.ya?ml$|\/index\.html$/.test(page.file)) {
      p(`page ${page.id}'s file should be a .yaml page or a folder's index.html`);
    } else if (!inside(page.file)) p(`page ${page.id} is ${page.file}, which is outside the module`);
    else if (!has(page.file)) p(`page ${page.id} is ${page.file}, which is not in the module`);
    return page;
  });

  m.setup = list(raw.setup).map((s, i) => {
    const step = { say: str(s?.say), link: str(s?.link), ask: str(s?.ask), run: str(s?.run) };
    const kinds = [step.say, step.ask, step.run].filter(Boolean).length;
    if (kinds !== 1) p(`setup step ${i + 1} needs exactly one of say, ask or run`);
    if (step.ask && !fields.has(step.ask)) p(`setup step ${i + 1} asks for ${step.ask}, which is not a config or credential`);
    if (step.run && !jobIds.has(step.run)) p(`setup step ${i + 1} runs ${step.run}, which is not one of its jobs`);
    if (step.link && !/^https:\/\//.test(step.link)) p(`setup step ${i + 1}'s link should start with https://`);
    return step;
  });
  for (const f of [...m.config.filter((c) => c.required), ...m.credentials]) {
    if (m.setup.length && !m.setup.some((s) => s.ask === f.id)) {
      p(`its setup never asks for ${f.id}, so nobody would be walked through filling it in`);
    }
  }

  if (!has("README.md")) p("it has no README.md saying what it is for");
  return m;
}

/** The checks that need every module at once: what `uses` and `after` point at, and loops. */
function checkTogether(mods) {
  const byId = new Map(mods.map((m) => [m.id, m]));
  for (const m of mods) {
    for (const u of m.uses) if (!byId.has(u)) m.problems.push(`it uses ${u}, and there is no module ${u}`);
    for (const j of m.jobs) {
      if (!j.after) continue;
      const [mod, job] = j.after.split(".");
      const other = byId.get(mod);
      if (!other) m.problems.push(`job ${j.id} runs after ${j.after}, and there is no module ${mod}`);
      else if (!other.jobs.some((x) => x.id === job)) m.problems.push(`job ${j.id} runs after ${j.after}, and ${mod} has no job ${job}`);
      else if (mod !== m.id && !m.uses.includes(mod)) m.problems.push(`job ${j.id} runs after ${j.after}, so it should list ${mod} under uses`);
    }
  }
  const loop = usesLoop(mods);
  if (loop) for (const id of loop) byId.get(id)?.problems.push(`uses goes round in a loop: ${loop.join(" -> ")}`);
  return mods;
}

function usesLoop(mods) {
  const byId = new Map(mods.map((m) => [m.id, m]));
  const state = new Map();
  let found = null;
  const visit = (id, path) => {
    if (found) return;
    if (state.get(id) === "open") {
      found = [...path.slice(path.indexOf(id)), id];
      return;
    }
    if (state.get(id) === "done") return;
    state.set(id, "open");
    for (const u of byId.get(id)?.uses ?? []) if (byId.has(u)) visit(u, [...path, id]);
    state.set(id, "done");
  };
  for (const m of mods) visit(m.id, []);
  return found ? [...new Set(found)] : null;
}

/* ------------------------------------------------------------------------------------------ */
/* What this org has turned on                                                                */
/* ------------------------------------------------------------------------------------------ */

/**
 * Every module org.yaml turns on, with its owner, its staff, its settings and the secrets it
 * needs, plus whatever is wrong with it in this org.
 */
export function enabledModules(org, mods) {
  const raw = org?.modules;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const handles = new Set((org.staff ?? []).map((s) => s.handle));
  const on = new Set(Object.keys(raw));
  return Object.entries(raw)
    .filter(([id, entry]) => !isService(id, entry ?? {}))
    .map(([id, entry]) => {
    entry = entry ?? {};
    const mod = mods.find((m) => m.id === id) ?? null;
    const staff = list(entry.staff).map(String);
    const out = {
      id,
      name: mod?.name ?? id,
      module: mod,
      owner: entry.owner ? String(entry.owner) : null,
      staff,
      settings: {},
      secrets: (mod?.credentials ?? []).map((c) => ({ field: c.id, label: c.label, name: c.secret })),
      problems: [],
    };
    const p = (msg) => out.problems.push(msg);
    if (!mod) {
      p(`org.yaml turns on ${id}, and there is no modules/${id}/`);
      return out;
    }
    if (mod.problems.length) p(`modules/${id}/ has ${mod.problems.length === 1 ? "a problem" : `${mod.problems.length} problems`}; run roster module validate ${id}`);
    const needsOwner = mod.jobs.length > 0 || mod.data !== null;
    if (needsOwner && !out.owner) p(`${mod.name} keeps data, so it needs an owner: whose brain repo it lives in`);
    if (out.owner && !handles.has(out.owner)) p(`its owner ${out.owner} is not a staff member in org.yaml`);
    for (const h of staff) if (!handles.has(h)) p(`${h} is not a staff member in org.yaml`);
    for (const c of mod.config) {
      const v = entry[c.id];
      if (v === undefined || v === null || v === "") {
        if (c.required) p(`${mod.name} needs ${c.id} in org.yaml`);
        continue;
      }
      out.settings[c.id] = String(v);
      if (c.pattern && !new RegExp(c.pattern).test(String(v))) p(`${c.id} does not look like a ${c.label.toLowerCase()}`);
    }
    for (const u of mod.uses) if (!on.has(u)) p(`${mod.name} uses ${u}, which this org has not turned on`);
    if (mod.mcp && !out.owner && !staff.length) p(`${mod.name} gives staff a service, and nobody is given it`);
    for (const j of mod.jobs.filter((x) => x.after)) {
      const [other] = j.after.split(".");
      const theirs = raw[other];
      if (other !== id && theirs && String(theirs.owner ?? "") !== String(out.owner ?? "")) {
        p(`job ${j.id} runs after ${j.after}, so ${mod.name} and ${other} need the same owner`);
      }
    }
    return out;
  });
}

/**
 * Turned-on modules with an `mcp:` part, as connectors.mjs describes a service, so a run wires
 * them up beside the catalogue's. The owner and the staff both get it. Settings are filled in
 * here; keys are filled in by the run, which is the only place they exist.
 */
export function mcpServices(org, mods) {
  return enabledModules(org, mods)
    .filter((e) => e.module?.mcp)
    .map((e) => {
      const fill = (t) => t.replace(/\$\{([A-Za-z0-9_-]+)\}/g, (all, k) => (k in e.settings ? e.settings[k] : `\${${k}}`));
      const x = e.module.mcp;
      const filled = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fill(v)]));
      return {
        id: e.id,
        name: e.name,
        known: false,
        catalogue: null,
        staff: [...new Set([e.owner, ...e.staff].filter(Boolean))],
        readOnly: false,
        auth: "key",
        portal: null,
        settings: e.settings,
        secrets: e.secrets,
        problem: e.problems[0] ?? null,
        entry: x.url ? { url: fill(x.url), headers: filled(x.headers) } : { command: fill(x.command), env: filled(x.env) },
      };
    });
}

/** The modules one staff member is given: the ones they own, and the ones they are listed on. */
export function modulesOf(org, mods, handle) {
  return enabledModules(org, mods).filter((e) => e.owner === handle || e.staff.includes(handle));
}

/* ------------------------------------------------------------------------------------------ */
/* Writing org.yaml                                                                           */
/* ------------------------------------------------------------------------------------------ */

/**
 * org.yaml with its `modules:` block replaced, everything else as it was.
 *
 * Written as text rather than re-serialised, because org.yaml is a file people edit and comment,
 * and a round trip through a parser would throw their comments away. `entries` maps an id to
 * what goes under it; an empty map removes the block.
 */
export function withModules(text, entries) {
  return withBlock(text, "modules", entries);
}

export function withBlock(text, key, entries) {
  const lines = text.split("\n");
  const head = new RegExp(`^${key}:\\s*(#.*)?$`);
  const start = lines.findIndex((l) => head.test(l));
  let end = start;
  if (start !== -1) {
    end = start + 1;
    while (end < lines.length && (lines[end] === "" || /^\s/.test(lines[end]) || /^#/.test(lines[end]))) {
      if (/^#/.test(lines[end])) {
        // A comment at the margin belongs to whatever follows it, unless the block goes on after.
        let next = end + 1;
        while (next < lines.length && /^#/.test(lines[next])) next++;
        if (next >= lines.length || !/^\s/.test(lines[next])) break;
      }
      end++;
    }
    while (end > start + 1 && lines[end - 1] === "") end--;
  }
  const block = renderBlock(key, entries);
  if (start === -1) {
    if (!block.length) return text;
    const body = text.replace(/\n+$/, "");
    return `${body}\n\n${block.join("\n")}\n`;
  }
  const out = [...lines.slice(0, start), ...block, ...lines.slice(end)];
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

function renderBlock(key, entries) {
  const ids = Object.keys(entries ?? {});
  if (!ids.length) return [];
  const out = [`${key}:`];
  for (const id of ids) {
    out.push(`  ${id}:`);
    for (const [k, v] of Object.entries(entries[id] ?? {})) {
      if (v === undefined || v === null || v === "") continue;
      out.push(...renderValue(k, v, 4));
    }
  }
  return out;
}

function renderValue(key, v, indent) {
  const pad = " ".repeat(indent);
  if (Array.isArray(v)) return [`${pad}${key}: [${v.map(scalar).join(", ")}]`];
  if (v && typeof v === "object") {
    const keys = Object.keys(v);
    if (!keys.length) return [];
    return [`${pad}${key}:`, ...keys.flatMap((k) => renderValue(k, v[k], indent + 2))];
  }
  return [`${pad}${key}: ${scalar(v)}`];
}

function scalar(v) {
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  const s = String(v);
  return /^[A-Za-z0-9_./@:-]+$/.test(s) && !/^(true|false|null|~|-?\d+)$/.test(s) && !s.includes(": ")
    ? s
    : JSON.stringify(s);
}

/* ------------------------------------------------------------------------------------------ */

function str(v) {
  return v === undefined || v === null ? "" : String(v).trim();
}

function list(v) {
  if (Array.isArray(v)) return v;
  return v === undefined || v === null || v === "" ? [] : [v];
}

/** A path that stays inside the folder it is relative to. */
function inside(rel) {
  return !rel.startsWith("/") && !rel.split("/").includes("..");
}

/**
 * A cron GitHub will accept, in the five numeric fields it reads, the same rule routines use, so
 * one spelling lets two schedules be compared.
 */
export function validCron(cron) {
  const fields = cron.trim().split(/\s+/);
  return (
    fields.length === 5 &&
    fields.every((f) => /^(\*|\d+(-\d+)?)(\/\d+)?(,(\d+(-\d+)?)(\/\d+)?)*$/.test(f))
  );
}

/* ------------------------------------------------------------------------------------------ */
/* Running jobs                                                                               */
/* ------------------------------------------------------------------------------------------ */

/**
 * The jobs one run of a staff member's modules workflow should do, in order.
 *
 * A scheduled run names the cron that fired, and every scheduled job owned by this staff member
 * on that cron runs. A run from the portal names one module and job, which runs whatever starts
 * it, so "Run now" works on a scheduled job too. Either way, each job that finishes is followed
 * by the jobs that run `after` it, once each.
 */
export function jobsToRun(org, mods, { owner, schedule = "", module = "", job = "" }) {
  const mine = enabledModules(org, mods).filter((e) => e.owner === owner && e.module && !e.problems.length);
  const first = module
    ? mine.filter((e) => e.id === module).flatMap((e) => e.module.jobs.filter((j) => j.id === job).map((j) => ({ entry: e, job: j })))
    : mine.flatMap((e) => e.module.jobs.filter((j) => j.schedule && norm(j.schedule) === norm(schedule)).map((j) => ({ entry: e, job: j })));
  return first;
}

/** The jobs that run straight after one, among the same owner's modules. */
export function jobsAfter(org, mods, owner, moduleId, jobId) {
  return enabledModules(org, mods)
    .filter((e) => e.owner === owner && e.module && !e.problems.length)
    .flatMap((e) => e.module.jobs.filter((j) => j.after === `${moduleId}.${jobId}`).map((j) => ({ entry: e, job: j })));
}

function norm(cron) {
  return String(cron).trim().split(/\s+/).join(" ");
}

/** What a job may read, and nothing else: no token, no other module's keys. */
export function jobEnv(entry, job, { secrets = {}, brainDir, uses = {}, input = "", org = "" }) {
  const credentials = {};
  for (const s of entry.secrets) if (secrets[s.name]) credentials[s.field] = secrets[s.name];
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    LANG: process.env.LANG ?? "C.UTF-8",
    TZ: "UTC",
    ROSTER_ORG: org,
    ROSTER_MODULE: entry.id,
    ROSTER_JOB: job.id,
    ROSTER_CONFIG: JSON.stringify(entry.settings),
    ROSTER_CREDENTIALS: JSON.stringify(credentials),
    ROSTER_INPUT: input,
    ROSTER_DATA: join(brainDir, entry.module.data ?? `data/${entry.id}/`),
    ROSTER_USES: JSON.stringify(uses),
  };
}

/** Paths a job changed in the brain, from `git status`, so writes outside its data are undone. */
function changedPaths(git, brainDir) {
  const out = git(["status", "--porcelain", "-uall", "-z"], brainDir);
  const paths = [];
  const parts = out.split("\0").filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    paths.push(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C") i++; // a rename names its old path next
  }
  return paths;
}

const RUNS_FILE = "_runs.json";
const KEEP_RUNS = 30;

/**
 * Run the jobs, in the owner's brain checkout. Returns what ran and the paths to commit.
 *
 * `exec(script, env, cwd)` runs one job and returns { ok, note }; `git(args, cwd)` returns
 * stdout; `clone(owner)` returns the path of another staff member's brain, for a job that uses
 * a module they own. All three are passed in, so a test can run the whole thing without a
 * runner.
 */
export async function runJobs({ org, mods, opsDir, brainDir, owner, schedule, module, job, input, secrets, exec, git, clone, now = () => new Date() }) {
  const first = module ? null : "schedule";
  const queue = jobsToRun(org, mods, { owner, schedule, module, job }).map((x) => ({
    ...x,
    via: first ?? (x.job.button ? "button" : "manual"),
  }));
  const done = new Set();
  const results = [];
  const keep = new Set();
  const all = enabledModules(org, mods);
  while (queue.length) {
    const { entry, job: j, via } = queue.shift();
    const key = `${entry.id}.${j.id}`;
    if (done.has(key)) continue;
    done.add(key);
    const data = entry.module.data ?? `data/${entry.id}/`;
    nodeFs.mkdirSync(join(brainDir, data), { recursive: true });

    const uses = {};
    for (const u of entry.module.uses) {
      const other = all.find((x) => x.id === u);
      if (!other?.module?.data) continue;
      const where = other.owner === owner ? brainDir : await clone(other.owner);
      if (where) uses[u] = join(where, other.module.data);
    }

    const started = now();
    const before = new Set(changedPaths(git, brainDir));
    const script = join(opsDir, "modules", entry.id, j.run);
    let res;
    try {
      res = await exec(script, jobEnv(entry, j, { secrets, brainDir, uses, input: module ? input : "", org: org.org ?? "" }), brainDir);
    } catch (err) {
      res = { ok: false, note: err.message };
    }

    // Anything it wrote outside its own data is put back. A module owns one folder.
    const stray = changedPaths(git, brainDir).filter((p) => !before.has(p) && !p.startsWith(data));
    for (const p of stray) {
      try {
        git(["checkout", "--", p], brainDir);
      } catch {
        nodeFs.rmSync(join(brainDir, p), { force: true, recursive: true });
      }
    }
    if (stray.length && res.ok) res = { ok: false, note: `wrote outside ${data}: ${stray.slice(0, 3).join(", ")}` };

    const record = {
      job: j.id,
      at: started.toISOString(),
      seconds: Math.round((now().getTime() - started.getTime()) / 1000),
      ok: res.ok,
      trigger: via,
      ...(res.note ? { note: String(res.note).slice(0, 300) } : {}),
    };
    const runsPath = join(brainDir, data, RUNS_FILE);
    let runs = [];
    try {
      runs = JSON.parse(nodeFs.readFileSync(runsPath, "utf8"));
      if (!Array.isArray(runs)) runs = [];
    } catch {
      /* the first run */
    }
    nodeFs.writeFileSync(runsPath, `${JSON.stringify([record, ...runs].slice(0, KEEP_RUNS), null, 2)}\n`);
    keep.add(data);
    results.push({ module: entry.id, ...record, alert: j.alert, output: res.output ?? "" });

    if (res.ok) queue.push(...jobsAfter(org, mods, owner, entry.id, j.id).map((x) => ({ ...x, via: "after" })));
  }
  return { results, paths: [...keep] };
}

/* ------------------------------------------------------------------------------------------ */
/* The runner                                                                                 */
/* ------------------------------------------------------------------------------------------ */

/**
 * What a failed job said last, for its row in _runs.json: Node's `Error: ...` line if there is
 * one, or else its last line. The file is committed, so every key the job was given is cut out
 * of it first, whatever the job printed.
 */
export function errorLine(output, credentials) {
  const lines = String(output ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("at ") && !/^Node\.js v\d/.test(l) && l !== "^");
  let line = [...lines].reverse().find((l) => /^[A-Za-z]*Error\b.*:/.test(l)) ?? lines.at(-1) ?? "";
  let keys = [];
  try {
    keys = Object.values(JSON.parse(credentials || "{}")).map(String);
  } catch {}
  for (const k of keys) {
    for (const v of [k, k.trim(), ...k.split("\n").map((x) => x.trim())]) {
      if (v.length >= 8) line = line.split(v).join("[key]");
    }
  }
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

async function main(argv) {
  const at = (flag) => {
    const i = argv.indexOf(flag);
    return i === -1 ? "" : (argv[i + 1] ?? "");
  };
  if (argv[0] === "alert") return raiseAlerts(at);
  if (argv[0] !== "run") throw new Error("usage: modules.mjs run --staff <handle> --ops <dir> --brain <dir>");
  const { execFileSync, spawn } = await import("node:child_process");
  const { parseYaml } = await import("./compose.mjs");
  const opsDir = resolvePath(at("--ops") || "roster-ops");
  const brainDir = resolvePath(at("--brain") || "brain");
  const owner = at("--staff");
  const org = parseYaml(nodeFs.readFileSync(join(opsDir, "org.yaml"), "utf8"), "org.yaml");
  const mods = readModules(opsDir, parseYaml);
  let secrets = {};
  try {
    secrets = JSON.parse(process.env.ROSTER_SECRETS || "{}");
  } catch {
    process.stderr.write("::warning::the caller's secrets did not arrive as JSON\n");
  }
  const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const exec = (script, env, cwd) =>
    new Promise((done) => {
      const child = spawn(process.execPath, [script], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      // Shown in the log as it comes, and the end of it kept for an alert.
      let output = "";
      const keep = (chunk, to) => {
        to.write(chunk);
        output = (output + chunk.toString()).slice(-4000);
      };
      child.stdout.on("data", (c) => keep(c, process.stderr));
      child.stderr.on("data", (c) => keep(c, process.stderr));
      const timer = setTimeout(() => child.kill("SIGTERM"), 20 * 60 * 1000);
      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        const why = signal ? `stopped (${signal})` : `exited with ${code}`;
        const said = errorLine(output, env.ROSTER_CREDENTIALS);
        const note = said ? `${why}: ${said}` : why;
        done(code === 0 ? { ok: true, output } : { ok: false, note, output });
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        done({ ok: false, note: err.message });
      });
    });
  const clones = new Map();
  const clone = async (handle) => {
    if (clones.has(handle)) return clones.get(handle);
    const entry = (org.staff ?? []).find((s) => s.handle === handle);
    const token = process.env.GH_TOKEN;
    let where = null;
    if (entry && token) {
      where = join(process.env.RUNNER_TEMP ?? opsDir, `brain-${handle}`);
      try {
        execFileSync("git", ["clone", "--quiet", "--depth", "1", `https://x-access-token:${token}@github.com/${org.org}/${entry.dir ?? entry.handle}.git`, where]);
        // The token was in the address for the clone only: not left where a job could read it.
        execFileSync("git", ["-C", where, "remote", "set-url", "origin", `https://github.com/${org.org}/${entry.dir ?? entry.handle}.git`]);
      } catch {
        process.stderr.write(`::warning::could not read ${handle}'s brain for a module it owns\n`);
        where = null;
      }
    }
    clones.set(handle, where);
    return where;
  };

  const { results, paths } = await runJobs({
    org,
    mods,
    opsDir,
    brainDir,
    owner,
    schedule: at("--schedule"),
    module: at("--module"),
    job: at("--job"),
    input: process.env.ROSTER_INPUT ?? "",
    secrets,
    exec,
    git,
    clone,
  });

  const lines = results.map((r) => `- ${r.ok ? "ok" : "failed"}: ${r.module}.${r.job} (${r.seconds}s)${r.note ? `, ${r.note}` : ""}`);
  if (!results.length) lines.push("- nothing to run");
  if (process.env.GITHUB_STEP_SUMMARY) nodeFs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Module jobs\n\n${lines.join("\n")}\n`);
  process.stderr.write(`${lines.join("\n")}\n`);
  const alerts = results.filter((r) => r.alert).map((r) => ({ title: r.alert, ok: r.ok, module: r.module, job: r.job, output: r.output }));
  if (alerts.length) nodeFs.writeFileSync(join(process.env.RUNNER_TEMP ?? opsDir, "roster-alerts.json"), JSON.stringify(alerts));
  process.stdout.write(`paths=${paths.join(" ")}\nlabel=${results.map((r) => `${r.module}.${r.job}`).join(", ")}\nalerts=${alerts.length ? "true" : ""}\n`);
  for (const r of results) if (!r.ok) process.stderr.write(`::error::${r.module}.${r.job}: ${r.note ?? "failed"}\n`);
  if (results.some((r) => !r.ok)) process.exitCode = 1;
}

/**
 * The issues a run's alerting jobs leave: one per title on the owner's tracker, opened or added
 * to when the job failed, closed with a note when it passed. Uses the App's token, read from
 * GH_TOKEN, because a job itself never holds one.
 */
export async function alertActions(alerts, open) {
  const out = [];
  for (const a of alerts) {
    const issue = open.find((i) => i.title === a.title);
    if (!a.ok) out.push(issue ? { kind: "comment", number: issue.number, alert: a } : { kind: "open", alert: a });
    else if (issue) out.push({ kind: "close", number: issue.number, alert: a });
  }
  return out;
}

async function raiseAlerts(at) {
  const { parseYaml } = await import("./compose.mjs");
  const opsDir = resolvePath(at("--ops") || "roster-ops");
  const file = join(process.env.RUNNER_TEMP ?? opsDir, "roster-alerts.json");
  if (!nodeFs.existsSync(file)) return;
  const alerts = JSON.parse(nodeFs.readFileSync(file, "utf8"));
  const org = parseYaml(nodeFs.readFileSync(join(opsDir, "org.yaml"), "utf8"), "org.yaml");
  const people = (Array.isArray(org.humans) ? org.humans : org.human ? [org.human] : []).filter((h) => h?.github && !h.view_only);
  const repo = process.env.GITHUB_REPOSITORY;
  const log = `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID ?? ""}`;
  const api = async (method, path, body) => {
    const res = await fetch(`https://api.github.com/${path}`, {
      method,
      headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "roster" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`${res.status} from GitHub ${path}`);
    return res.json();
  };
  const open = await api("GET", `repos/${repo}/issues?state=open&per_page=100`);
  const when = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
  const body = (a) => {
    const who = people.length ? `${people.map((h) => `@${h.github}`).join(" ")} ` : "";
    return `${who}${a.module}.${a.job} failed as of ${when}.

\`\`\`
${a.output.trim().slice(-3500)}
\`\`\`

Log: ${log}`;
  };
  for (const act of await alertActions(alerts, open.filter((i) => !i.pull_request))) {
    const a = act.alert;
    if (act.kind === "open") {
      await api("POST", `repos/${repo}/issues`, { title: a.title, body: body(a), assignees: people[0] ? [people[0].github] : [] });
    } else if (act.kind === "comment") {
      await api("POST", `repos/${repo}/issues/${act.number}/comments`, { body: body(a) });
    } else {
      await api("POST", `repos/${repo}/issues/${act.number}/comments`, { body: `Recovered: ${a.module}.${a.job} passed at ${when}.` });
      await api("PATCH", `repos/${repo}/issues/${act.number}`, { state: "closed" });
    }
    process.stderr.write(`${act.kind}: ${a.title}\n`);
  }
}

const self = import.meta.url ? fileURLToPath(import.meta.url) : "";
if (process.argv[1] && self.endsWith("modules.mjs") && resolvePath(process.argv[1]) === resolvePath(self)) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`::error::modules: ${err.message}\n`);
    process.exit(1);
  });
}
