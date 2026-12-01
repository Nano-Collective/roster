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
 *   data: data/umami/                  where its jobs write, in the owner's brain repo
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
import { join } from "node:path";

/** The contract this copy understands. A module that asks for more needs a newer roster. */
export const CONTRACT = 1;

export const MODULE_ID = /^[a-z][a-z0-9-]{0,30}$/;
const PART_ID = /^[a-z][a-z0-9-]{0,30}$/;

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
    if (!PART_ID.test(id)) p(`${kind} ${i + 1} needs an id: lower case letters, digits and -`);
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
    return { id, label: str(f.label) || id, pattern: f.pattern ? String(f.pattern) : "" };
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
    const job = { id, run: str(j?.run), schedule: str(j?.schedule), button: str(j?.button), after: str(j?.after) };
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
  return Object.entries(raw).map(([id, entry]) => {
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
    return out;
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
