import { join } from "node:path";
// @ts-expect-error: vendored plain JS, with no types on purpose
import * as framework from "../../templates/ops/modules.mjs";
import { opsTemplateDir } from "./templates.js";
import { existsSync, readdirSync } from "./vfs.js";

/**
 * Modules, from the CLI's and the portal's side. What a module is, and every check on one, is
 * modules.mjs, so the CLI, the portal and a run agree about what is wrong.
 *
 * The functions here are the framework's copy. A run reads the tenant's vendored copy, which
 * `roster upgrade` brings up to date.
 */

export interface ModuleField {
  id: string;
  label: string;
  pattern: string;
  /** A paste of several lines, such as a service account's JSON. */
  multiline: boolean;
}

export interface Module {
  id: string;
  name: string;
  summary: string;
  contract: number | null;
  suggest: string[];
  config: Array<ModuleField & { required: boolean }>;
  credentials: Array<ModuleField & { secret: string }>;
  uses: string[];
  jobs: Array<{
    id: string;
    run: string;
    schedule: string;
    button: string;
    after: string;
    /** The title of the issue a failure files on the owner's tracker, when there is one. */
    alert: string;
  }>;
  data: string | null;
  /** A service its staff can call in their runs: a URL or a command, with headers or env. */
  mcp: { url: string; command: string; headers: string[]; env: string[] } | null;
  pages: Array<{ id: string; title: string; file: string }>;
  setup: Array<{ say: string; link: string; ask: string; run: string }>;
  problems: string[];
}

export interface Enabled {
  id: string;
  name: string;
  module: Module | null;
  owner: string | null;
  staff: string[];
  settings: Record<string, string>;
  secrets: Array<{ field: string; label: string; name: string }>;
  problems: string[];
}

type Parse = (text: string, file?: string) => unknown;

export const CONTRACT = framework.CONTRACT as number;
export const MODULE_ID = framework.MODULE_ID as RegExp;
export const readModules = framework.readModules as (
  opsDir: string,
  parse: Parse,
  fs?: unknown,
) => Module[];
export const enabledModules = framework.enabledModules as (
  org: unknown,
  mods: Module[],
) => Enabled[];
export const withBlock = framework.withBlock as (
  text: string,
  key: string,
  entries: Record<string, Record<string, unknown>>,
) => string;
export const withModules = framework.withModules as (
  text: string,
  entries: Record<string, Record<string, unknown>>,
) => string;

/** The modules roster ships, by id. Any other folder in a tenant's modules/ is the org's own. */
export function builtinIds(): Set<string> {
  const root = join(opsTemplateDir(), "modules");
  if (!existsSync(root)) return new Set();
  return new Set(readdirSync(root).filter((name) => existsSync(join(root, name, "module.yaml"))));
}

/**
 * org.yaml with one module set, as `entry` would have it, or taken out with `null`. Anything
 * already under the module that `entry` does not mention is kept, so a hand-written setting
 * survives.
 */
export function setModule(
  text: string,
  org: { modules?: Record<string, Record<string, unknown>> | null },
  id: string,
  entry: Record<string, unknown> | null,
): string {
  const current = { ...(org.modules ?? {}) };
  if (entry === null) delete current[id];
  else current[id] = { ...(current[id] ?? {}), ...entry };
  for (const [k, v] of Object.entries(current[id] ?? {})) {
    if (v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length)) {
      delete current[id]![k];
    }
  }
  return withModules(text, current);
}

/**
 * The files a new module starts with. It is valid as written, and does nothing yet: the
 * comments in module.yaml say what each part is for, so it can be filled in from there.
 */
export function newModuleFiles(id: string, name: string, summary: string): Record<string, string> {
  return {
    "module.yaml": `# ${name}. Every part below is optional except id, name, summary and roster.
# The format is in roster's docs, under Modules.

id: ${id}
name: ${name}
summary: ${summary}
roster: ${CONTRACT}

# Who usually gets it. The first is its usual owner: the staff member whose repo holds its data.
# suggest: [cmo]

# Settings the org fills in (kept in org.yaml) and keys (kept as GitHub secrets).
# config:
#   - { id: site, label: Website ID }
# credentials:
#   - { id: token, label: API key }

# Other modules this one builds on.
# uses: [umami]

# Work with no agent in it. Each job has exactly one of schedule, button or after.
# jobs:
#   - { id: weekly, run: jobs/weekly.mjs, schedule: "0 6 * * 1" }
# data: data/${id}/

# Pages in the portal: a .yaml page of blocks, or a folder with an index.html.
# pages:
#   - { id: overview, title: Overview, file: pages/overview.yaml }

# The portal's walkthrough for turning it on, one step at a time.
# setup:
#   - { say: "Open the service, then Settings, then API keys.", link: "https://example.com" }
#   - { ask: token }
#   - { run: weekly }
`,
    "README.md": `# ${name}\n\n${summary}\n`,
  };
}
