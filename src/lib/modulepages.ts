import { type Enabled, enabledModules, type Module } from "./modules.js";

/**
 * A module's page, as the portal sends it to the browser: the blocks to draw and the data files
 * they read, or a custom page's HTML and every data file it may read.
 *
 * Data is read on the server and sent with the page, never fetched by the page itself, so a
 * custom page in its sandbox gets the files and nothing else: no token, no session, no API.
 */

type Read = (dir: string, path: string) => string | undefined;
type List = (dir: string, path: string) => string[];

export const BLOCKS = ["stat", "line", "bar", "table", "note", "files"] as const;

export interface Block {
  type: (typeof BLOCKS)[number];
  title?: string;
  file?: string;
  [k: string]: unknown;
}

export interface PageOut {
  module: string;
  id: string;
  title: string;
  kind: "blocks" | "html";
  blocks?: Block[];
  html?: string;
  /** By the name the page uses: `series.csv`, or `umami:series.csv` for a module it uses. */
  files: Record<string, string>;
  /** What a block could not find or did not understand, for the page to say. */
  problems: string[];
  /** Files its blocks read that nothing has written yet: normal before a job's first run. */
  missing: string[];
  /** The module's button jobs, so a `files` block can offer one per file. */
  buttons: Array<{ job: string; label: string }>;
}

/** Most a page is sent, all files together. A page of a few CSVs is a few KiB. */
const MAX_FILES = 2 * 1024 * 1024;

function dirOf(org: any, handle: string | null): string | null {
  const s = (org?.staff ?? []).find((x: any) => x.handle === handle);
  return s ? String(s.dir ?? s.handle) : null;
}

/** Where one module's data is: the owner's brain folder and the path inside it. */
function home(org: any, e: Enabled | undefined): { dir: string; data: string } | null {
  if (!e?.module?.data) return null;
  const dir = dirOf(org, e.owner);
  return dir ? { dir, data: e.module.data } : null;
}

/** A name a page may use for a file: inside the data folder, one level of module prefix. */
function safeName(name: string): boolean {
  return (
    /^([a-z][a-z0-9-]*:)?[^:]+$/.test(name) &&
    !name.split(/[/:]/).includes("..") &&
    !name.startsWith("/")
  );
}

export function readPage(
  org: any,
  mods: Module[],
  /** The ops repo's folder, as `read` names it. */
  opsDir: string,
  moduleId: string,
  pageId: string,
  read: Read,
  list: List,
  parseYaml: (t: string, f?: string) => unknown,
): PageOut | { error: string } {
  const all = enabledModules(org, mods);
  const e = all.find((x) => x.id === moduleId);
  if (!e?.module) return { error: `${moduleId} is not turned on` };
  const page = e.module.pages.find((p) => p.id === pageId);
  if (!page) return { error: `${e.name} has no page ${pageId}` };
  const source = read(opsDir, `modules/${e.id}/${page.file}`);
  if (source === undefined) return { error: `modules/${e.id}/${page.file} could not be read` };

  const out: PageOut = {
    module: e.id,
    id: page.id,
    title: page.title,
    kind: page.file.endsWith("index.html") ? "html" : "blocks",
    files: {},
    problems: [],
    missing: [],
    buttons: e.module.jobs.filter((j) => j.button).map((j) => ({ job: j.id, label: j.button })),
  };
  let size = 0;
  const homes = new Map<string, { dir: string; data: string } | null>();
  homes.set("", home(org, e));
  for (const u of e.module.uses)
    homes.set(
      u,
      home(
        org,
        all.find((x) => x.id === u),
      ),
    );

  const tried = new Set<string>();
  const take = (name: string) => {
    // Once per file, however many blocks read it, so a missing file is said once.
    if (tried.has(name)) return;
    tried.add(name);
    if (!safeName(name)) return out.problems.push(`${name} is not a file this page can read`);
    const [prefix, rest] = name.includes(":") ? name.split(":", 2) : ["", name];
    if (!homes.has(prefix!)) {
      return out.problems.push(`${name}: ${e.name} does not use ${prefix}, so it cannot read it`);
    }
    const where = homes.get(prefix!);
    if (!where) return out.problems.push(`${name}: that module keeps no data yet`);
    const text = read(where.dir, `${where.data}${rest}`);
    if (text === undefined) return out.missing.push(name);
    size += text.length;
    if (size > MAX_FILES) return out.problems.push(`${name} was left out: the page is too big`);
    out.files[name] = text;
  };

  if (out.kind === "html") {
    out.html = source;
    for (const [prefix, where] of homes) {
      if (!where) continue;
      for (const f of list(where.dir, where.data)) take(prefix ? `${prefix}:${f}` : f);
    }
    return out;
  }

  let spec: any;
  try {
    spec = parseYaml(source, `modules/${e.id}/${page.file}`);
  } catch (err) {
    return { error: (err as Error).message };
  }
  const blocks: Block[] = Array.isArray(spec?.blocks) ? spec.blocks : [];
  if (!blocks.length) out.problems.push(`${page.file} has no blocks:`);
  if (typeof spec?.title === "string") out.title = spec.title;
  out.blocks = [];
  for (const [i, b] of blocks.entries()) {
    if (!b || !BLOCKS.includes(b.type as never)) {
      out.problems.push(`block ${i + 1} should have a type: one of ${BLOCKS.join(", ")}`);
      continue;
    }
    if (b.type === "files") {
      const folder = String(b.folder ?? "");
      const where = homes.get("");
      if (where && safeName(folder || "x")) {
        b.items = list(where.dir, `${where.data}${folder}`)
          .filter((f) => !f.startsWith("_"))
          .map((f) => `${folder}${f}`);
        for (const f of b.items as string[]) take(f);
      }
    } else if (b.type !== "note") {
      if (!b.file) out.problems.push(`block ${i + 1} (${b.type}) needs a file`);
      else take(String(b.file));
    }
    out.blocks.push(b);
  }
  return out;
}

/** The last runs of each job, from `_runs.json` in each module's data, newest first. */
export function lastRuns(
  org: any,
  e: Enabled,
  read: Read,
): Array<{ job: string; at: string; ok: boolean; note?: string; trigger?: string }> {
  const where = home(org, e);
  if (!where) return [];
  try {
    const runs = JSON.parse(read(where.dir, `${where.data}_runs.json`) ?? "[]");
    return Array.isArray(runs) ? runs.slice(0, 10) : [];
  } catch {
    return [];
  }
}
