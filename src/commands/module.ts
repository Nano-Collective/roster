import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commitAndPush } from "../lib/commit.js";
import { CATALOGUE, declared, deleteSecret, storeSecret } from "../lib/connectors.js";
import { localGitHub } from "../lib/localtoken.js";
import {
  builtinIds,
  enabledModules,
  MODULE_ID,
  newModuleFiles,
  readModules,
  setModule,
} from "../lib/modules.js";
import { callerChanges } from "../lib/modulesplan.js";
import { specFromManifest } from "../lib/render.js";
import { findWorkspace, loadComposer, readOrg, type Workspace } from "../lib/workspace.js";
import { connectorCommand } from "./connector.js";
import { readSecret } from "./credential.js";

export const moduleHelp = `
roster module [list]
roster module new <id> [--name <name>] [--summary <sentence>] [--apply]
roster module validate [<id>]
roster module enable <id> [--owner <handle>] [--staff <handles>] [--set <field=value>] [--apply]
roster module disable <id> [--apply]

  Modules are how an org gains a capability: a data source, a page in the portal, a job that
  runs on a schedule, an outside service. Each is a folder in the ops repo's modules/.

  list      every module, which are turned on, whose they are, and what is wrong with any
  new       start a module in modules/<id>/, valid but empty, with the format in comments
  validate  check every module, or one, and what org.yaml says about it. Fails if anything
            is wrong, so it can gate a pull request
  enable    turn one on in org.yaml. With --apply it asks for its keys, stores them as GitHub
            secrets every brain can read, and commits org.yaml
  disable   turn one off, and delete its keys

  --name <name>        what a new module is called (default: from its id)
  --summary <text>     one sentence saying what a new module gives the org
  --owner <handle>     whose brain repo holds its data and runs its jobs
                       (default: the first staff member it suggests)
  --staff <handles>    who else it is given to, comma separated
  --set <field=value>  a setting it needs, such as --set site=1b2c3d
  --keep-key           change who has it without asking for its keys again
  --apply              do it
  --ops <dir>          ops repo directory (default: found by walking up)
`;

export async function moduleCommand(argv: string[]): Promise<number> {
  const [sub = "list", id, ...rest] = argv[0]?.startsWith("-") ? ["list", ...argv] : argv;
  const opts = parseFlags(id?.startsWith("-") ? [id, ...rest] : rest);
  const name = id?.startsWith("-") ? undefined : id;
  try {
    if (sub === "list") return await list(opts);
    if (sub === "validate") return await validate(name, opts);
    if (!name) throw new Error(`roster module ${sub} needs an id. See roster module list`);
    if (sub === "new") return await create(name, opts);
    // A connector is a module that only gives staff a service, and keeps its own steps.
    if ((sub === "enable" || sub === "disable") && CATALOGUE[name]) {
      return await connectorCommand([sub === "enable" ? "add" : "remove", name, ...rest]);
    }
    if (sub === "enable") return await enable(name, opts);
    if (sub === "disable") return await disable(name, opts);
    throw new Error(`unknown subcommand ${sub}. One of: list, new, validate, enable, disable`);
  } catch (err) {
    process.stderr.write(`roster: ${(err as Error).message}\n`);
    return 1;
  }
}

interface Org {
  org: string;
  staff?: Array<{ handle: string; dir?: string }>;
  modules?: Record<string, Record<string, unknown>>;
}

async function load(opts: Flags) {
  const ws = findWorkspace(opts.ops);
  const { parseYaml } = await loadComposer(ws.opsDir);
  const org = readOrg(ws.opsDir, parseYaml) as Org;
  const file = join(ws.opsDir, "org.yaml");
  const brains = (org.staff ?? []).map((s) => `${org.org}/${s.dir ?? s.handle}`);
  const mods = readModules(ws.opsDir, parseYaml);
  return { ws, org, file, text: readFileSync(file, "utf8"), brains, mods };
}

async function list(opts: Flags): Promise<number> {
  const { org, mods } = await load(opts);
  const on = enabledModules(org, mods);
  const builtin = builtinIds();
  const out: string[] = ["", "  Turned on"];
  if (!on.length) out.push("    none yet");
  for (const e of on) {
    const who = [
      e.owner ? `owned by ${e.owner}` : "",
      e.staff.length ? `for ${e.staff.join(", ")}` : "",
    ]
      .filter(Boolean)
      .join(", ");
    out.push(`    ${e.id.padEnd(20)} ${e.name.padEnd(26)} ${who}`);
    for (const p of e.problems) out.push(`      ! ${p}`);
  }
  const off = mods.filter((m) => !on.some((e) => e.id === m.id));
  out.push("", "  Available");
  if (!off.length) out.push("    none");
  for (const m of off) {
    const whose = builtin.has(m.id) ? "roster" : "this org";
    out.push(`    ${m.id.padEnd(20)} ${m.name.padEnd(26)} ${m.summary} (${whose})`);
    if (m.problems.length)
      out.push(`      ! ${m.problems.length} problem(s): roster module validate ${m.id}`);
  }
  const services = declared(org);
  out.push("", "  Services for staff (connectors)");
  for (const c of services) {
    out.push(`    ${c.id.padEnd(20)} ${c.name.padEnd(26)} for ${c.staff.join(", ") || "nobody"}`);
    if (c.problem) out.push(`      ! ${c.problem}`);
  }
  const more = Object.keys(CATALOGUE).filter((cid) => !services.some((c) => c.catalogue === cid));
  out.push(`    ${services.length ? "also" : "available"}: ${more.join(", ")}`);
  out.push(
    "",
    "  roster module enable <id> to turn one on, roster module new <id> to start one.",
    "",
  );
  process.stdout.write(`${out.join("\n")}\n`);
  return 0;
}

async function validate(id: string | undefined, opts: Flags): Promise<number> {
  const { org, mods } = await load(opts);
  const on = enabledModules(org, mods);
  if (id && !mods.some((m) => m.id === id) && !on.some((e) => e.id === id)) {
    throw new Error(`there is no module ${id} in modules/ or org.yaml`);
  }
  let wrong = 0;
  const out: string[] = [""];
  for (const m of mods.filter((x) => !id || x.id === id)) {
    const problems = [...m.problems];
    const e = on.find((x) => x.id === m.id);
    // The org's problems, less the one that only points back at the module's own.
    for (const p of e?.problems ?? []) if (!p.startsWith(`modules/${m.id}/ has`)) problems.push(p);
    out.push(`  ${problems.length ? "x" : "ok"} ${m.id}${e ? "" : " (not turned on)"}`);
    for (const p of problems) out.push(`      ${p}`);
    wrong += problems.length;
  }
  for (const e of on.filter((x) => !x.module && (!id || x.id === id))) {
    out.push(`  x ${e.id}`, ...e.problems.map((p) => `      ${p}`));
    wrong += e.problems.length;
  }
  if (out.length === 1) out.push("  no modules yet");
  out.push("", wrong ? `  ${wrong} problem(s).` : "  Everything checks out.", "");
  process.stdout.write(`${out.join("\n")}\n`);
  return wrong ? 1 : 0;
}

async function create(id: string, opts: Flags): Promise<number> {
  const { ws, mods } = await load(opts);
  if (!MODULE_ID.test(id)) {
    throw new Error(
      `"${id}" is not a usable id: lower case letters, digits and -, starting with a letter`,
    );
  }
  if (builtinIds().has(id)) throw new Error(`${id} is a module roster ships. Pick another id`);
  const dir = join(ws.opsDir, "modules", id);
  if (mods.some((m) => m.id === id) || existsSync(dir))
    throw new Error(`modules/${id}/ already exists`);
  const name = opts.name ?? id.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase());
  const summary = opts.summary ?? `What ${name} gives the org, in one sentence.`;
  const files = newModuleFiles(id, name, summary);

  process.stdout.write(`\n  roster module new ${id}\n\n`);
  for (const f of Object.keys(files)) process.stdout.write(`    + modules/${id}/${f}\n`);
  process.stdout.write("\n");
  if (!opts.apply) {
    process.stdout.write("  Nothing was changed. Re-run with --apply.\n\n");
    return 0;
  }
  mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  process.stdout.write(
    `  Written, not committed. Fill in modules/${id}/module.yaml, then roster module validate ${id}.\n\n`,
  );
  return 0;
}

async function enable(id: string, opts: Flags): Promise<number> {
  const { ws, org, file, text, brains, mods } = await load(opts);
  const mod = mods.find((m) => m.id === id);
  if (!mod) throw new Error(`there is no module ${id}. See roster module list`);
  if (mod.problems.length) {
    throw new Error(`${mod.name} has problems to fix first. See roster module validate ${id}`);
  }

  const handles = new Set((org.staff ?? []).map((s) => s.handle));
  const existing = org.modules?.[id];
  const owner =
    opts.owner ??
    (existing?.owner as string | undefined) ??
    mod.suggest.find((h) => handles.has(h)) ??
    undefined;
  const staff = opts.staff ?? (existing?.staff as string[] | undefined) ?? [];
  const entry: Record<string, unknown> = { owner, staff, ...opts.set };

  const after = enabledModules(
    { ...org, modules: { ...(org.modules ?? {}), [id]: { ...(existing ?? {}), ...entry } } },
    mods,
  ).find((e) => e.id === id)!;
  if (after.problems.length) throw new Error(after.problems.join("; "));
  const next = setModule(text, org, id, entry);

  process.stdout.write(`\n  roster module enable ${id}\n\n`);
  const who = [
    after.owner ? `owned by ${after.owner}` : "",
    after.staff.length ? `for ${after.staff.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  process.stdout.write(`    ${mod.name}${who ? `, ${who}` : ""}\n`);
  if (!opts.keepKey) {
    for (const s of after.secrets)
      process.stdout.write(`    + secret ${s.name} on ${brains.length} brain repos\n`);
  }
  process.stdout.write(`    ~ org.yaml, committed and pushed\n\n`);
  for (const step of mod.setup.filter((s) => s.say)) {
    process.stdout.write(`    ${step.say}\n`);
    if (step.link) process.stdout.write(`    ${step.link}\n`);
  }
  if (mod.setup.some((s) => s.say)) process.stdout.write("\n");
  if (!opts.apply) {
    process.stdout.write("  Nothing was changed. Re-run with --apply.\n\n");
    return 0;
  }

  if (!opts.keepKey && after.secrets.length) {
    const gh = await localGitHub();
    if (!gh.ok) throw new Error(gh.error);
    for (const s of after.secrets) {
      const field = mod.credentials.find((c) => c.id === s.field)!;
      const value = await readSecret(`  ${s.label} (it is not shown): `);
      if (field.pattern && !new RegExp(field.pattern).test(value.trim())) {
        throw new Error(
          `That does not look like a ${mod.name} ${s.label.toLowerCase()}. Nothing was stored.`,
        );
      }
      const done = await storeSecret(gh.gh, org.org, s.name, value, brains);
      if (done.fellBack) process.stdout.write(`  the org secret was refused: ${done.fellBack}\n`);
      process.stdout.write(
        done.mode === "org"
          ? `  stored ${s.name} once for ${org.org}\n`
          : `  stored ${s.name} on ${done.repos.join(", ")}\n`,
      );
    }
  }

  writeFileSync(file, next);
  report(commitAndPush(ws.opsDir, ["org.yaml"], `roster: turn on ${mod.name}`));
  await syncCallers(ws, opts);
  return 0;
}

async function disable(id: string, opts: Flags): Promise<number> {
  const { ws, org, file, text, brains, mods } = await load(opts);
  const e = enabledModules(org, mods).find((x) => x.id === id);
  if (!e) throw new Error(`org.yaml does not turn on ${id}`);
  const users = enabledModules(org, mods).filter((x) => x.module?.uses.includes(id));
  if (users.length) {
    throw new Error(`${users.map((u) => u.name).join(", ")} uses ${e.name}. Turn that off first`);
  }
  process.stdout.write(`\n  roster module disable ${id}\n\n`);
  process.stdout.write(`    - ${e.name}\n`);
  for (const s of e.secrets) process.stdout.write(`    - secret ${s.name}\n`);
  process.stdout.write(`    ~ org.yaml, committed and pushed\n`);
  if (e.module?.data && e.owner) {
    process.stdout.write(`\n    Its data stays in ${e.owner}'s ${e.module.data}\n`);
  }
  process.stdout.write("\n");
  if (!opts.apply) {
    process.stdout.write("  Nothing was changed. Re-run with --apply.\n\n");
    return 0;
  }
  if (e.secrets.length) {
    const gh = await localGitHub();
    if (!gh.ok) throw new Error(gh.error);
    for (const s of e.secrets) await deleteSecret(gh.gh, org.org, s.name, brains);
  }
  writeFileSync(file, setModule(text, org, id, null));
  report(commitAndPush(ws.opsDir, ["org.yaml"], `roster: turn off ${e.name}`));
  await syncCallers(ws, opts);
  return 0;
}

function report(done: ReturnType<typeof commitAndPush>) {
  process.stdout.write(
    done.pushed
      ? `  committed and pushed org.yaml (${done.sha})\n\n`
      : done.committed
        ? `  committed org.yaml but could not push: ${done.note}. Push it yourself.\n\n`
        : `  org.yaml left uncommitted: ${done.note}\n\n`,
  );
}

interface Flags {
  ops?: string;
  apply?: boolean;
  keepKey?: boolean;
  name?: string;
  summary?: string;
  owner?: string;
  staff?: string[];
  set: Record<string, string>;
}

function parseFlags(argv: string[]): Flags {
  const out: Flags = { set: {} };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${flag} needs a value`);
      return v;
    };
    if (flag === "--apply") out.apply = true;
    else if (flag === "--keep-key") out.keepKey = true;
    else if (flag === "--ops") out.ops = value();
    else if (flag === "--name") out.name = value();
    else if (flag === "--summary") out.summary = value();
    else if (flag === "--owner") out.owner = value();
    else if (flag === "--staff")
      out.staff = value()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    else if (flag === "--set") {
      const [k, ...v] = value().split("=");
      if (!k || !v.length) throw new Error("--set takes field=value");
      out.set[k] = v.join("=");
    } else throw new Error(`unknown flag ${flag}`);
  }
  return out;
}

/**
 * Write each brain's modules workflow to match org.yaml as it now is, and commit it there. A
 * brain not checked out here is named, so the person knows `roster upgrade` will catch it up.
 */
async function syncCallers(ws: Workspace, opts: Flags): Promise<void> {
  const { org, mods } = await load(opts);
  const { parseYaml } = await loadComposer(ws.opsDir);
  const staff = (org.staff ?? []).flatMap((s) => {
    const dir = s.dir ?? s.handle;
    const manifest = join(ws.root, dir, "staff.yaml");
    if (!existsSync(manifest)) return [];
    const spec = specFromManifest(parseYaml(readFileSync(manifest, "utf8"), "staff.yaml"), dir);
    return [{ handle: s.handle, dir, secretPrefix: spec.secretPrefix }];
  });
  const changes = callerChanges(org, mods, staff, `${org.org}/${ws.opsName}`, (dir, path) => {
    const full = join(ws.root, dir, path);
    return existsSync(full) ? readFileSync(full, "utf8") : undefined;
  });
  for (const c of changes) {
    const full = join(ws.root, c.dir, c.path);
    if (c.text === null) rmSync(full, { force: true });
    else {
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, c.text);
    }
    const done = commitAndPush(join(ws.root, c.dir), [c.path], "roster: the modules workflow");
    process.stdout.write(
      done.pushed
        ? `  ${c.text === null ? "removed" : "wrote"} ${c.dir}/${c.path} (${done.sha})\n`
        : `  ${c.dir}/${c.path}: ${done.note}\n`,
    );
  }
  const missing = (org.staff ?? []).filter((s) => !staff.some((x) => x.handle === s.handle));
  if (missing.length) {
    process.stdout.write(
      `  ${missing.map((s) => s.handle).join(", ")} not checked out here: roster upgrade --apply there writes their modules workflow.\n`,
    );
  }
}
