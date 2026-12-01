import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { askKinds, OWNED_LABELS } from "../lib/asks.js";
import { accessLink } from "../lib/callable.js";
import { declared } from "../lib/connectors.js";
import { api, ghJson, ghReady, graphql } from "../lib/gh.js";
import { humanLogins, readHumans, staffHumans } from "../lib/humans.js";
import { localGitHub } from "../lib/localtoken.js";
import { parseMemory } from "../lib/memory.js";
import { enabledModules, readModules } from "../lib/modules.js";
import { CALLER_MARK } from "../lib/modulesplan.js";
import { gateOn, judgeGate, readGate } from "../lib/reviewgate.js";
import { budgetOf, type Spend, spend, staffRuns } from "../lib/runs.js";
import { looksUnwritten } from "../lib/stub.js";
import { opsTemplateDir } from "../lib/templates.js";
import { findWorkspace, loadComposer, readOrg, type Workspace } from "../lib/workspace.js";
import { planAll } from "./upgrade.js";

export const doctorHelp = `
roster doctor [handle] [--offline] [--json]

  Check that this org is actually wired up: manifests, prompts, callers, secrets, labels,
  pinned issues, Actions access, and whether the agents have in fact been running.

  What it will not do is tell you an app is installed because the API says the app exists.
  GitHub reports an app's *declaration* separately from an installation's *grant*, and the
  two disagree in exactly the case you care about. The only thing that proves the whole
  chain — app installed, granted, secrets right, workflow reachable — is a run that
  finished. So a window of recent runs is read for every workflow, and one that has never
  run is reported as unproven rather than as fine.

  Two things it reads that GitHub does not say plainly: a skipped run is the job's own
  condition gating it out, not a failure, and a job killed by timeout-minutes is reported
  as "cancelled" — recognised here by its duration and named as the timeout it was.

  Everything goes through your own gh, so it sees what you see.

  --offline   skip every check that needs the network
  --json      machine-readable findings
  --ops <dir> ops repo directory (default: found by walking up)

  Exit code is 1 if anything failed, 0 otherwise. Warnings do not fail.
`;

type Level = "ok" | "warn" | "fail";

interface Finding {
  scope: string;
  level: Level;
  id: string;
  title: string;
  fix?: string;
}

export interface Report {
  org: OrgFile;
  findings: Finding[];
  online: boolean;
}

/**
 * Every check, with nothing printed. Kept separate from the command so the findings can be
 * asserted on directly — capturing stdout to test them fights the test runner for the stream.
 */
export async function collect(opts: Flags & { only?: string }): Promise<Report | null> {
  const ws = findWorkspace(opts.ops);
  const composer = await loadComposer(ws.opsDir);
  const org = readOrg(ws.opsDir, composer.parseYaml) as OrgFile;

  /* A named staff member who is not there is an error. *No* staff members is a brand new
     tenant, and every workspace check still means something: whether the agent resolves,
     whether business.md has been written, whether Actions can see the ops repo. Refusing to
     run at all was how `roster init` handed somebody a doctor that answered
     "no staff member undefined". */
  const staff = (org.staff ?? []).filter((s) => !opts.only || s.handle === opts.only);
  if (opts.only && !staff.length) return null;

  const findings: Finding[] = [];
  const online = !opts.offline && (await gate(findings));

  findings.push(...checkWorkspace(ws, org));
  findings.push(...checkBusiness(ws));
  findings.push(...checkPriorities(ws));
  findings.push(...(await checkAgent(ws, org)));
  findings.push(...checkConnectors(org));
  findings.push(...checkModules(ws, org, composer.parseYaml));
  if (online) findings.push(...(await checkOrgOnline(ws, org)));
  if (online) findings.push(...(await checkReviewGates(ws, org, composer)));

  // Staff members are independent, so they are checked at the same time rather than in turn.
  const perStaff = await Promise.all(staff.map((s) => checkStaff(ws, org, s, composer, online)));
  for (const f of perStaff) findings.push(...f);
  if (online) findings.push(...(await checkBudgets(org, staff, !opts.only)));

  return { org, findings, online };
}

export async function doctorCommand(argv: string[]): Promise<number> {
  const only = argv[0] && !argv[0].startsWith("-") ? argv[0] : undefined;
  const opts = parseFlags(argv.slice(only ? 1 : 0));

  const result = await collect({ ...opts, only });
  if (!result) {
    process.stderr.write(`roster: no staff member "${only}" in org.yaml\n`);
    return 2;
  }

  if (opts.json) {
    process.stdout.write(
      JSON.stringify({ org: result.org.org, findings: result.findings }, null, 2) + "\n",
    );
  } else {
    report(result.org, result.findings, result.online, opts.offline === true);
  }
  return result.findings.some((f) => f.level === "fail") ? 1 : 0;
}

async function gate(found: Finding[]): Promise<boolean> {
  const who = await ghReady();
  if (!who.ok) {
    found.push({
      scope: "workspace",
      level: "warn",
      id: "gh",
      title: who.error ?? "gh is unavailable",
      fix: "Everything needing the network was skipped. Re-run with --offline to hide this.",
    });
    return false;
  }
  found.push({
    scope: "workspace",
    level: "ok",
    id: "gh",
    title: `gh authenticated as ${who.data!.login}`,
  });
  return true;
}

/* ------------------------------- offline ------------------------------ */

interface OrgFile {
  org: string;
  name: string;
  staff?: Array<{
    handle: string;
    dir?: string;
    name?: string;
    schedule?: string;
    budget?: unknown;
  }>;
  budget?: unknown;
  review_gate?: unknown;
  repos?: Array<{ name: string; role?: string; visibility?: string }>;
  human?: { github?: string };
  humans?: Array<{ github?: string; name?: string; marker?: string; view_only?: boolean }>;
}

function checkWorkspace(ws: Workspace, org: OrgFile): Finding[] {
  const out: Finding[] = [];
  const scope = "workspace";

  out.push({
    scope,
    level: "ok",
    id: "org.yaml",
    title: `org.yaml names ${org.repos?.length ?? 0} repos and ${org.staff?.length ?? 0} staff`,
  });

  const humans = readHumans(org);
  if (!staffHumans(org).some((h) => h.github)) {
    out.push({
      scope,
      level: "fail",
      id: "human",
      title: "org.yaml names no human with a github login who is not view-only",
      fix:
        "The mention callers gate on these logins. Without one nothing can wake an agent. " +
        "Write `human: { github: you }`, or a `humans:` list for more than one.",
    });
  } else if (humans.some((h) => !h.github)) {
    /* A human with a name and no login reads as somebody the staff answer to, and is not: they
       cannot wake anybody, and nothing in a generated workflow will ever match them. */
    out.push({
      scope,
      level: "warn",
      id: "human.login",
      title: `${humans
        .filter((h) => !h.github)
        .map((h) => h.name)
        .join(", ")} has no github login`,
      fix: "Give them one, or the mention gate silently ignores everything they write.",
    });
  }

  // The tenant drifting from the framework is the failure that cost a lost fix, so it is a
  // first-class check rather than something you have to remember to run separately.
  try {
    const plans = planAll(opsTemplateDir(), join(ws.opsDir, ".roster", "seed"), ws.opsDir);
    const edited = plans.filter((p) => p.verdict === "edited-managed");
    const stale = plans.filter((p) => p.next !== undefined);
    const unmergeable = plans.filter((p) => p.verdict === "conflict" || p.verdict === "no-base");

    for (const p of edited) {
      out.push({
        scope,
        level: "fail",
        id: "upgrade.owned",
        title: `${p.rel} is the framework's file but was edited here`,
        fix: "Move the change into roster's templates/ops, or the next upgrade reverts it.",
      });
    }
    if (stale.length) {
      out.push({
        scope,
        level: "warn",
        id: "upgrade.stale",
        title: `${stale.length} generated file${stale.length === 1 ? " is" : "s are"} behind the framework`,
        fix: "roster upgrade --apply",
      });
    }
    for (const p of unmergeable) {
      out.push({
        scope,
        level: "warn",
        id: "upgrade.blocked",
        title: `${p.rel} cannot be merged: ${p.note}`,
        fix:
          p.verdict === "no-base"
            ? "roster upgrade --baseline <git-ref>"
            : "Resolve the .roster-merge beside it.",
      });
    }
    if (!edited.length && !stale.length && !unmergeable.length) {
      out.push({ scope, level: "ok", id: "upgrade", title: "in sync with the framework" });
    }
  } catch (err) {
    out.push({
      scope,
      level: "warn",
      id: "upgrade",
      title: `could not compare against the framework: ${firstLine(err)}`,
      fix: "roster upgrade",
    });
  }

  return out;
}

/**
 * The agent, and whatever it cannot run without.
 *
 * Asked of the tenant's own agents.mjs, so the answer is the one the runner will get rather
 * than one this command believes. A preset that declares a config file declares it because the
 * failure without it is invisible until 07:00: the agent installs, starts, finds nothing to
 * call, and exits.
 */
async function checkAgent(ws: Workspace, org: OrgFile): Promise<Finding[]> {
  const scope = "workspace";
  let agent: { id: string; config?: { path: string } | null };
  try {
    const { resolveAgent } = (await import(pathToFileURL(join(ws.opsDir, "agents.mjs")).href)) as {
      resolveAgent: (o: unknown, s: unknown) => typeof agent;
    };
    agent = resolveAgent(org, {});
  } catch (err) {
    return [
      {
        scope,
        level: "fail",
        id: "agent",
        title: `no runner resolves: ${firstLine(err)}`,
        fix: "Nothing can run until org.yaml names an agent this tenant's agents.mjs knows.",
      },
    ];
  }

  const out: Finding[] = [{ scope, level: "ok", id: "agent", title: `runs on ${agent.id}` }];

  /* A blank roster wrote and nobody filled in. It scaffolds these deliberately rather than
     inventing a value, so finding one later is the check that closes the loop. */
  const orgFile = join(ws.opsDir, "org.yaml");
  if (existsSync(orgFile) && /FILL IN/.test(readFileSync(orgFile, "utf8"))) {
    out.push({
      scope,
      level: "fail",
      id: "agent.config",
      title: "org.yaml still has a blank in it",
      fix: "Fill in the FILL IN. A run cannot pick a model from a placeholder.",
    });
  }
  if (!agent.config) return out;

  const path = join(ws.opsDir, agent.config.path);
  if (!existsSync(path)) {
    out.push({
      scope,
      level: "fail",
      id: "agent.config",
      title: `${agent.id} needs ${agent.config.path} and there is none`,
      fix: "roster init writes it for a new tenant. See docs/agents.md for what goes in it.",
    });
    return out;
  }
  if (/FILL IN/.test(readFileSync(path, "utf8"))) {
    out.push({
      scope,
      level: "fail",
      id: "agent.config",
      title: `${agent.config.path} still has a blank in it`,
      fix: `Fill in the FILL IN. ${agent.id} cannot pick a model without it.`,
    });
  }
  return out;
}

/** The one file nothing can generate, and the one whose absence never errors. */
function checkBusiness(ws: Workspace): Finding[] {
  const path = join(ws.opsDir, "org", "business.md");
  if (!existsSync(path)) {
    return [
      {
        scope: "workspace",
        level: "fail",
        id: "business",
        title: "no org/business.md",
        fix: "Every prompt is composed on top of it. roster brief discover.",
      },
    ];
  }
  if (looksUnwritten(readFileSync(path, "utf8"))) {
    return [
      {
        scope: "workspace",
        level: "warn",
        id: "business.stub",
        title: "org/business.md is still the questions it shipped with",
        fix: "roster brief discover, or the setup screen in the portal. Every prompt sits on top of this.",
      },
    ];
  }
  return [{ scope: "workspace", level: "ok", id: "business", title: "org/business.md is written" }];
}

/**
 * The shared direction. A warning, never a failure: an org without one still runs, it just
 * runs as several staff members each choosing their own "one piece of work".
 */
function checkPriorities(ws: Workspace): Finding[] {
  const path = join(ws.opsDir, "org", "priorities.md");
  if (!existsSync(path)) {
    return [
      {
        scope: "workspace",
        level: "warn",
        id: "priorities",
        title: "no org/priorities.md, so each staff member sets its own direction",
        fix: "Write org/priorities.md: what matters this month, ranked, and what is out of scope. Every daily run reads it.",
      },
    ];
  }
  if (looksUnwritten(readFileSync(path, "utf8"))) {
    return [
      {
        scope: "workspace",
        level: "warn",
        id: "priorities.stub",
        title: "org/priorities.md is still the stub it shipped as",
        fix: "Replace it with what matters this month, ranked. Until then the staff choose from their charters.",
      },
    ];
  }
  return [
    { scope: "workspace", level: "ok", id: "priorities", title: "org/priorities.md is written" },
  ];
}

interface Manifest {
  handle?: string;
  name?: string;
  brain?: string;
  mention?: string;
  status_issue?: number;
  identities?: Array<{ secret_prefix?: string }>;
  peers?: Array<{ handle: string; brain?: string; label?: string }>;
  surfaces?: Array<{ path: string }>;
  labels?: Record<string, string[]>;
}

async function checkStaff(
  ws: Workspace,
  org: OrgFile,
  entry: { handle: string; dir?: string; name?: string },
  composer: Awaited<ReturnType<typeof loadComposer>>,
  online: boolean,
): Promise<Finding[]> {
  const scope = entry.handle;
  const out: Finding[] = [];
  const dir = entry.dir ?? entry.handle;
  const root = join(ws.root, dir);

  if (!existsSync(root)) {
    return [
      {
        scope,
        level: "fail",
        id: "checkout",
        title: `${dir}/ is not checked out beside the ops repo`,
        fix: `git clone the brain repo into ${ws.root}`,
      },
    ];
  }

  const manifestPath = join(root, "staff.yaml");
  let manifest: Manifest = {};
  if (!existsSync(manifestPath)) {
    out.push({
      scope,
      level: "fail",
      id: "manifest",
      title: "no staff.yaml",
      fix: "The manifest is the machine-readable half of the charter.",
    });
  } else {
    try {
      manifest = composer.parseYaml(readFileSync(manifestPath, "utf8"), "staff.yaml") as Manifest;
      if (manifest.handle !== entry.handle) {
        out.push({
          scope,
          level: "fail",
          id: "manifest.handle",
          title: `staff.yaml says handle "${manifest.handle}", org.yaml says "${entry.handle}"`,
          fix: "The composer looks the staff member up by the org.yaml handle; a mismatch composes the wrong brain.",
        });
      }
      if (!manifest.brain) {
        out.push({
          scope,
          level: "fail",
          id: "manifest.brain",
          title: "staff.yaml has no brain repo",
          fix: "Nothing can find their tracker without it: no secrets check, no labels, no runs.",
        });
      }
    } catch (err) {
      out.push({
        scope,
        level: "fail",
        id: "manifest",
        title: `staff.yaml does not parse: ${firstLine(err)}`,
        fix: "compose.mjs parses a small strict YAML subset; a manifest needing more has outgrown being one.",
      });
    }
  }

  const charterPath = join(root, "CHARTER.md");
  out.push(
    existsSync(charterPath)
      ? { scope, level: "ok", id: "charter", title: "CHARTER.md present" }
      : {
          scope,
          level: "fail",
          id: "charter",
          title: "no CHARTER.md",
          fix: "The charter is the personality; nothing else supplies it.",
        },
  );

  /* `charter` above checks the file exists, which a stub does. This checks somebody answered
     it. Nothing errors when they have not: the run works and the output is generic, which is
     worse than a failure because it takes longer to notice. */
  if (existsSync(charterPath) && looksUnwritten(readFileSync(charterPath, "utf8"))) {
    out.push({
      scope,
      level: "warn",
      id: "charter.stub",
      title: "CHARTER.md is still the scaffold",
      fix: `roster brief charter ${entry.handle}, or "Write the charter" on the portal's Staff screen`,
    });
  }

  // Memory
  const memDir = join(root, "memory");
  if (!existsSync(join(memDir, "INDEX.md"))) {
    out.push({
      scope,
      level: "fail",
      id: "memory",
      title: "no memory/INDEX.md",
      fix: "This is the file read at every boot. Without it the agent starts each day blank.",
    });
  } else {
    try {
      const doc = parseMemory(memDir);
      out.push({
        scope,
        level: "ok",
        id: "memory",
        title: `memory reads: ${doc.facts.length} facts, ${doc.notes.length} notes`,
      });
    } catch (err) {
      out.push({
        scope,
        level: "fail",
        id: "memory",
        title: `memory/INDEX.md does not parse: ${firstLine(err)}`,
        fix: "roster lint",
      });
    }
  }

  /* The prompt is what actually runs, so a template that throws is a run that dies at 07:00.
     `mention` is written for the comment that woke it and refuses to compose without one,
     which is correct — so it is given a stand-in, exactly as the workflow supplies the real
     thing. Composing it with no context proves nothing except that it is strict. */
  const CONTEXT = JSON.stringify({
    issue_number: "1",
    comment_id: "1",
    repo: `${org.org}/example`,
  });
  const before = process.env.ROSTER_CONTEXT;
  for (const kind of ["daily", "mention"]) {
    try {
      if (kind === "daily") delete process.env.ROSTER_CONTEXT;
      else process.env.ROSTER_CONTEXT = CONTEXT;
      const text = composer.compose({
        opsDir: ws.opsDir,
        brainsDir: ws.root,
        staff: entry.handle,
        kind,
      });
      if (!text.trim()) throw new Error("composed to nothing");
    } catch (err) {
      out.push({
        scope,
        level: "fail",
        id: `compose.${kind}`,
        title: `the ${kind} prompt does not compose: ${firstLine(err)}`,
        fix: `roster prompt ${entry.handle} --kind ${kind}`,
      });
    }
  }
  if (before === undefined) delete process.env.ROSTER_CONTEXT;
  else process.env.ROSTER_CONTEXT = before;
  if (!out.some((f) => f.id.startsWith("compose."))) {
    out.push({
      scope,
      level: "ok",
      id: "compose",
      title: "prompts compose for daily and mention",
    });
  }

  // Callers, and whether they point at a reusable workflow that exists.
  const callers = readCallers(root, entry.handle);
  if (callers.length !== 2) {
    out.push({
      scope,
      level: callers.length ? "warn" : "fail",
      id: "callers",
      title: `${callers.length} caller workflow${callers.length === 1 ? "" : "s"}, expected 2 (daily, mention)`,
      fix: "A missing caller is a route that silently never fires. Compare against roster's templates/brain.",
    });
  }
  const opsRepo = `${org.org}/${ws.opsName}`;
  for (const c of callers) {
    const used = /uses:\s*([^\s@]+)@(\S+)/.exec(c.text);
    if (!used) {
      out.push({
        scope,
        level: "fail",
        id: "callers.uses",
        title: `${c.name} calls no reusable workflow`,
        fix: "A caller with no `uses:` does nothing at all.",
      });
      continue;
    }
    const [, ref, at] = used;
    if (!ref!.startsWith(opsRepo + "/")) {
      out.push({
        scope,
        level: "fail",
        id: "callers.uses",
        title: `${c.name} calls ${ref}, but this org's ops repo is ${opsRepo}`,
        fix: "A private reusable workflow is only callable inside its own org, so this can never resolve.",
      });
    }
    const local = join(ws.opsDir, ref!.slice(opsRepo.length + 1));
    if (!existsSync(local)) {
      out.push({
        scope,
        level: "fail",
        id: "callers.target",
        title: `${c.name} calls ${ref}@${at}, which does not exist in the ops repo`,
        fix: 'This fails at run time as a confusing "workflow not found".',
      });
    }
  }
  if (callers.length === 2 && !out.some((f) => f.id.startsWith("callers"))) {
    out.push({
      scope,
      level: "ok",
      id: "callers",
      title: `2 callers, both pointing at ${opsRepo}`,
    });
  }

  // Surfaces the portal and the agent both expect to be able to open.
  const missing = (manifest.surfaces ?? [])
    .map((s) => s.path)
    .filter((p) => p && !existsSync(join(root, p)));
  if (missing.length) {
    out.push({
      scope,
      level: "warn",
      id: "surfaces",
      title: `declared but not on disk: ${missing.join(", ")}`,
      fix: "Create them or drop them from staff.yaml; the portal renders nothing for a missing surface.",
    });
  }

  if (online && manifest.brain) {
    const logins = humanLogins(org);
    const keys = declared(org)
      .filter((c) => c.staff.includes(entry.handle) && !c.problem && c.auth === "key")
      .map((c) => ({ name: c.name, secrets: c.secrets.map((x) => x.name) }));
    const markers = staffHumans(org)
      .map((h) => h.marker)
      .filter(Boolean);
    out.push(...(await checkStaffOnline(scope, manifest, callers, logins, keys, markers)));
  }

  return out;
}

interface Caller {
  name: string;
  text: string;
}

export interface Run {
  conclusion: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

/** The ceiling the caller hands to the reusable workflow; session.yaml defaults to 90. */
export function timeoutOf(callerText: string): number {
  const m = /timeout_minutes:\s*(\d+)/.exec(callerText);
  return m ? Number(m[1]) : 90;
}

export function runMinutes(run: Run): number {
  return (new Date(run.updatedAt).getTime() - new Date(run.createdAt).getTime()) / 60000;
}

/** GitHub reports a job killed by `timeout-minutes` as "cancelled", so it is recognised by
 *  running for as long as it was allowed to. One minute of slack for scheduling overhead. */
export function isTimeout(run: Run, timeout: number): boolean {
  if (run.conclusion !== "cancelled") return false;
  return runMinutes(run) >= timeout - 1;
}

/**
 * The ceiling those runs were actually stopped at, read from the runs themselves.
 *
 * Needed because the caller's current timeout says nothing about a run from last week. Raising
 * the CTO's ceiling from 60 to 90 immediately reclassified five genuine timeouts as ordinary
 * cancellations — the exact confusion the timeout detection exists to remove. Several
 * cancelled runs stopping at the same minute is a ceiling whether or not it is today's.
 */
export function inferredCeiling(cancelled: Run[]): number | null {
  const counts = new Map<number, number>();
  for (const r of cancelled) {
    const m = Math.round(runMinutes(r));
    counts.set(m, (counts.get(m) ?? 0) + 1);
  }
  let best: number | null = null;
  let most = 1;
  for (const [minutes, n] of counts) {
    if (n > most || (n === most && best !== null && minutes > best)) {
      best = minutes;
      most = n;
    }
  }
  return most >= 2 ? best : null;
}

/**
 * The two workflows roster generates for a staff member, and nothing else.
 *
 * `.github/workflows/` is not roster's to own. A staff member may write their own workflows and
 * one of ours did: a CTO's Supabase canary sat beside the callers, and because every yaml in the
 * directory was read as a caller, its first step's `uses:` was checked as though it were a
 * reusable workflow in the ops repo. `actions/create-github-app-token@v2` is an action, so it
 * failed twice, on a file that was working perfectly.
 *
 * Matched by the name `roster hire` gives them, which is also the name `roster upgrade` keys
 * off. The failure this check exists to catch (a caller pointing at the wrong repo) happens
 * inside a file that is still called `cto-daily.yaml`, so nothing is lost by naming them.
 */
function readCallers(root: string, handle: string): Caller[] {
  const dir = join(root, ".github", "workflows");
  if (!existsSync(dir)) return [];
  const mine = new RegExp(`^${handle}-(daily|mention)\\.ya?ml$`);
  return readdirSync(dir)
    .filter((f) => mine.test(f))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
}

/* ------------------------------- online ------------------------------- */

async function checkOrgOnline(ws: Workspace, org: OrgFile): Promise<Finding[]> {
  const out: Finding[] = [];
  const scope = "workspace";

  const repos = org.repos ?? [];
  const seen = await Promise.all(
    repos.map((r) => api<{ full_name: string; visibility: string }>(`repos/${org.org}/${r.name}`)),
  );
  seen.forEach((res, i) => {
    const r = repos[i]!;
    if (!res.ok) {
      out.push({
        scope,
        level: "fail",
        id: "repo",
        title: `${org.org}/${r.name} is unreachable: ${res.error}`,
        fix: "Either it does not exist, or your gh cannot see it.",
      });
      return;
    }
    if (r.visibility && res.data!.visibility !== r.visibility) {
      out.push({
        scope,
        level: "warn",
        id: "repo.visibility",
        title: `${r.name} is ${res.data!.visibility}, org.yaml says ${r.visibility}`,
        fix: "Correct org.yaml, or the visibility posture it records is fiction.",
      });
    }
  });
  if (!out.some((f) => f.id.startsWith("repo"))) {
    out.push({ scope, level: "ok", id: "repo", title: `all ${repos.length} repos reachable` });
  }

  /* The failure mode this prevents is a caller reporting "workflow not found", which reads
     like a typo and is actually a permission. Worth an explicit check for that reason alone. */
  const access = await api<{ access_level: string }>(
    `repos/${org.org}/${ws.opsName}/actions/permissions/access`,
  );
  if (!access.ok) {
    out.push({
      scope,
      level: "warn",
      id: "actions-access",
      title: `could not read Actions access on ${ws.opsName}: ${access.error}`,
      fix: 'This needs admin on the ops repo. Until it is read, "workflow not found" stays unexplained.',
    });
  } else if (access.data!.access_level !== "organization") {
    out.push({
      scope,
      level: "fail",
      id: "actions-access",
      title: `${ws.opsName} Actions access is "${access.data!.access_level}", not "organization"`,
      fix:
        `Until this is set every caller fails with "workflow not found". The setup screen's ` +
        `button sets it, or run: gh api -X PUT repos/${org.org}/${ws.opsName}/actions/permissions/access ` +
        `-f access_level=organization. Refused? ${accessLink(org.org, ws.opsName)} → Access → ` +
        `accessible from repositories in the organisation.`,
    });
  } else {
    out.push({
      scope,
      level: "ok",
      id: "actions-access",
      title: `${ws.opsName} is callable from the whole org`,
    });
  }

  out.push(...(await checkWorkflows(scope, `${org.org}/${ws.opsName}`, new Set())));

  return out;
}

/**
 * The mechanical half of "nothing goes out unread": every repo the staff open PRs on needs a
 * reviewed PR to merge, and no staff App may skip that. Read from GitHub rather than trusted
 * from org.yaml, because the setting is the thing and the manifest is only a claim about it.
 */
async function checkReviewGates(
  ws: Workspace,
  org: OrgFile,
  composer: Awaited<ReturnType<typeof loadComposer>>,
): Promise<Finding[]> {
  if (!gateOn(org)) {
    return [
      {
        scope: "workspace",
        id: "review-gate",
        level: "ok",
        title:
          "review gate is off: staff are told to leave merging to you, and GitHub does not enforce it",
      },
    ];
  }
  const repos = new Set(
    (org.repos ?? []).filter((r) => r.role === "product").map((r) => `${org.org}/${r.name}`),
  );
  const apps = new Set<string>();
  for (const s of org.staff ?? []) {
    const path = join(ws.root, s.dir ?? s.handle, "staff.yaml");
    if (!existsSync(path)) continue;
    try {
      const m = composer.parseYaml(readFileSync(path, "utf8"), "staff.yaml") as {
        works_in?: Array<{ repo?: string }>;
        identities?: Array<{ app?: string }>;
      };
      for (const w of m.works_in ?? []) if (w?.repo) repos.add(String(w.repo));
      for (const i of m.identities ?? []) if (i?.app) apps.add(String(i.app));
    } catch {
      // A manifest that does not parse is already a finding of its own.
    }
  }
  const readings = await Promise.all([...repos].map((r) => readGate(r, [...apps])));
  return readings.map((r) => ({ scope: "workspace", id: "review-gate", ...judgeGate(r) }));
}

async function checkStaffOnline(
  scope: string,
  manifest: Manifest,
  callers: Caller[],
  humans: string[] = [],
  connectors: Array<{ name: string; secrets: string[] }> = [],
  markers: string[] = [],
): Promise<Finding[]> {
  const out: Finding[] = [];
  const repo = manifest.brain!;

  // What the callers actually reference, rather than a list someone has to keep updated.
  const needed = new Set<string>();
  for (const c of callers) {
    for (const m of c.text.matchAll(/secrets\.([A-Z0-9_]+)/g)) needed.add(m[1]!);
    for (const name of inheritedSecrets(c.text)) needed.add(name);
  }

  const [secrets, orgSecrets, labels, runs, pinned, workflows, open] = await Promise.all([
    api<{ secrets: Array<{ name: string }> }>(`repos/${repo}/actions/secrets`),
    /* An agent credential kept once for the org, and shared with this repo, is as good as one
       on the repo: Actions resolves `secrets.X` from either. Read separately because the two
       live behind different endpoints, and a repo with no org secrets is the common case. */
    api<{ secrets: Array<{ name: string }> }>(`repos/${repo}/actions/organization-secrets`),
    api<Array<{ name: string }>>(`repos/${repo}/labels?per_page=100`),
    Promise.all(
      callers.map((c) =>
        ghJson<Run[]>([
          "run",
          "list",
          "--repo",
          repo,
          "--workflow",
          c.name,
          "--limit",
          "10",
          "--json",
          "conclusion,status,createdAt,updatedAt",
        ]).then((r) => ({ name: c.name, res: r })),
      ),
    ),
    manifest.status_issue
      ? graphql<{
          data: { repository: { pinnedIssues: { nodes: Array<{ issue: { number: number } }> } } };
        }>(
          "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){" +
            "pinnedIssues(first:3){nodes{issue{number state}}}}}",
          { owner: repo.split("/")[0]!, name: repo.split("/")[1]! },
        )
      : Promise.resolve(null),
    // The callers are read in detail below, so only everything else in the repo is looked at.
    checkWorkflows(scope, repo, new Set(callers.map((c) => c.name))),
    api<Array<OpenIssue>>(`repos/${repo}/issues?state=open&per_page=100`),
  ]);
  out.push(...workflows);

  if (!secrets.ok) {
    out.push({
      scope,
      level: "warn",
      id: "secrets",
      title: `cannot read secrets on ${repo}: ${secrets.error}`,
      fix: "Secrets need admin on the repo; without it this check cannot run.",
    });
  } else {
    const have = new Set(secrets.data!.secrets.map((s) => s.name));
    const shared = new Set(orgSecrets.ok ? orgSecrets.data!.secrets.map((s) => s.name) : []);
    const gone = [...needed].filter((n) => !have.has(n) && !shared.has(n));
    const fromOrg = [...needed].filter((n) => !have.has(n) && shared.has(n));
    out.push(
      gone.length
        ? {
            scope,
            level: "fail",
            id: "secrets",
            title: `missing on ${repo}: ${gone.join(", ")}`,
            fix:
              "The callers reference these by name; a run dies at the token step without them. " +
              "An App's pair comes from roster app; the agent credential from roster credential.",
          }
        : {
            scope,
            level: "ok",
            id: "secrets",
            title:
              `all ${needed.size} referenced secrets present` +
              (fromOrg.length ? `, ${fromOrg.join(", ")} shared from the org` : ""),
          },
    );
    for (const c of connectors) {
      const gone = c.secrets.filter((n) => !have.has(n) && !shared.has(n));
      if (!gone.length) continue;
      out.push({
        scope,
        level: "warn",
        id: "connector.key",
        title: `${c.name} has no key on ${repo}: ${gone.join(", ")}`,
        fix:
          "Runs go ahead without it. Store the key from the portal's Connectors page, or " +
          "roster connector add with --apply.",
      });
    }
  }

  if (connectors.length && callers.some((c) => !/^\s*secrets:\s*inherit\s*$/m.test(c.text))) {
    out.push({
      scope,
      level: "warn",
      id: "connector.caller",
      title: "the callers predate connectors, so no connector's key reaches a run",
      fix: "roster upgrade --apply regenerates them to pass their secrets on.",
    });
  }

  if (!labels.ok) {
    out.push({
      scope,
      level: "warn",
      id: "labels",
      title: `cannot read labels on ${repo}: ${labels.error}`,
      fix: "Check your access to the repo.",
    });
  } else {
    const have = new Set(labels.data!.map((l) => l.name));
    const declared = Object.values(manifest.labels ?? {}).flat();
    const gone = [...new Set(declared)].filter((l) => !have.has(l));
    out.push(
      gone.length
        ? {
            scope,
            level: "warn",
            id: "labels",
            title: `declared in staff.yaml but not on ${repo}: ${gone.join(", ")}`,
            fix: "An agent applying a label that does not exist gets an API error mid-run.",
          }
        : { scope, level: "ok", id: "labels", title: "every declared label exists" },
    );
    out.push(ownedLabels(scope, repo, have));
    out.push(personLabels(scope, repo, have, markers));
  }

  if (open.ok) out.push(...unkindedAsks(scope, repo, open.data!, humans));

  /* The portal's People form sets ROSTER_HUMANS, and the mention callers prefer it to the list
     baked in at generation. Once set, an org.yaml edited by hand and upgraded leaves it behind,
     and then a new person's mention wakes nobody, with nothing anywhere saying so. */
  const variable = await api<{ value: string }>(`repos/${repo}/actions/variables/ROSTER_HUMANS`);
  if (variable.ok) out.push(humansVariable(scope, repo, variable.data!.value, humans));

  /* A peer label lives on the *peer's* tracker, not here: `from-cto` is how the CTO marks an
     ask it files on the CMO's board. Checking it against the wrong repo reports both of a
     correctly wired pair as missing, which is worse than not checking at all. */
  const peers = (manifest.peers ?? []).filter((p) => p.label && p.brain);
  const peerLabels = await Promise.all(
    peers.map((p) =>
      api<Array<{ name: string }>>(`repos/${p.brain}/labels?per_page=100`).then((res) => ({
        peer: p,
        res,
      })),
    ),
  );
  for (const { peer, res } of peerLabels) {
    if (!res.ok) {
      out.push({
        scope,
        level: "warn",
        id: "peer-labels",
        title: `cannot read labels on ${peer.brain}: ${res.error}`,
        fix: "Check your access to the peer repo.",
      });
      continue;
    }
    const has = res.data!.some((l) => l.name === peer.label);
    out.push(
      has
        ? {
            scope,
            level: "ok",
            id: "peer-labels",
            title: `"${peer.label}" exists on ${peer.brain}`,
          }
        : {
            scope,
            level: "warn",
            id: "peer-labels",
            title: `"${peer.label}" is missing from ${peer.brain}`,
            fix: `${scope} labels its asks to ${peer.handle} with this; without it the write fails mid-run.`,
          },
    );
  }

  if (manifest.status_issue) {
    const nodes =
      (pinned as { ok: boolean; data?: any } | null)?.data?.data?.repository?.pinnedIssues?.nodes ??
      [];
    const isPinned = nodes.some((n: any) => n?.issue?.number === manifest.status_issue);
    out.push(
      isPinned
        ? { scope, level: "ok", id: "status-issue", title: `#${manifest.status_issue} is pinned` }
        : {
            scope,
            level: "warn",
            id: "status-issue",
            title: `#${manifest.status_issue} is declared as the status issue but is not pinned on ${repo}`,
            fix: "Pin it, or the one place the human looks is not the one the agent maintains.",
          },
    );
  }

  /* The headline. Nothing else here proves the app is installed *and* granted — that pair is
     only observable from a run that finished, so a window of recent runs is read rather than
     just the last one. One bad run is noise; four in ten is the thing you wanted to know.

     What the grant belongs to is the repository, not the workflow, so one finished run in this
     repo proves it for all of them. That matters for a mention workflow, whose normal state is
     a wall of skipped runs: every comment on the tracker fires it and the gate drops all but
     the real ones. Reporting each of those as "nothing has proved the app grant" was true only
     of the workflow in isolation, and false about the thing a person would go and check. */
  const proven = runs.some(({ res }) =>
    (res.data ?? []).some((r) => r.status === "completed" && r.conclusion === "success"),
  );

  for (const { name, res } of runs) {
    if (!res.ok) {
      out.push({
        scope,
        level: "warn",
        id: "runs",
        title: `cannot read runs for ${name}: ${res.error}`,
        fix: "Without run history nothing here proves the app grant.",
      });
      continue;
    }
    const all = res.data ?? [];
    // A skipped run is the job-level `if` doing its job: every comment that is not a mention
    // produces one. Counting those as failures would bury the real ones.
    const real = all.filter((r) => r.status === "completed" && r.conclusion !== "skipped");

    if (!all.length) {
      out.push({
        scope,
        level: "warn",
        id: "runs",
        title: `${name} has never run, so nothing has proved its app grant or secrets`,
        fix: name.endsWith("-daily.yaml")
          ? `Run it once before trusting it: roster run ${scope} --apply, or Run once now on the staff card.`
          : "Run the daily workflow once; a finished run in this repo proves the grant for both.",
      });
      continue;
    }
    if (!real.length) {
      out.push(
        proven
          ? {
              scope,
              level: "ok",
              id: "runs",
              title: `${name}: ${all.length} recent triggers, all gated out, which is its normal state`,
            }
          : {
              scope,
              level: "warn",
              id: "runs",
              title: `${name}: ${all.length} recent triggers, all gated out before doing anything`,
              fix:
                "Nothing in this repo has exercised the app grant. A skipped run proves only " +
                `the trigger. Run it once before trusting any of them: roster run ${scope} --apply.`,
            },
      );
      continue;
    }

    const timeout = timeoutOf(callers.find((c) => c.name === name)?.text ?? "");
    // A ceiling in force when those runs happened, which may not be the one set today.
    const past = inferredCeiling(real.filter((r) => r.conclusion === "cancelled"));
    const killed = (r: Run) =>
      isTimeout(r, timeout) ||
      (past !== null && r.conclusion === "cancelled" && Math.abs(runMinutes(r) - past) < 1);

    const timedOut = real.filter(killed);
    const failed = real.filter(
      (r) => !killed(r) && r.conclusion !== "success" && r.conclusion !== "cancelled",
    );
    const cancelled = real.filter((r) => !killed(r) && r.conclusion === "cancelled");
    const ok = real.filter((r) => r.conclusion === "success");
    const ceiling = timedOut.length ? Math.round(runMinutes(timedOut[0]!)) : timeout;

    /* A job killed by `timeout-minutes` is reported by GitHub as "cancelled", which reads like
       somebody pressed a button. Recognising it by its duration is the difference between
       "cancelled, no idea why" and "the session no longer fits in its hour". */
    /* A raised ceiling with a clean run after the last kill is history, not a problem: the
       fix was made and the next run proved it. Reported as `ok` rather than dropped, because
       "those runs were killed and this is why they are not a finding" is worth being able to
       read. It used to stay red until ten more runs had pushed the old ones out of the window,
       which is a week of a screen saying something is wrong when nothing is. */
    const provedSince = ceiling !== timeout && ok.some((r) => r.createdAt > timedOut[0]!.createdAt);
    if (timedOut.length && provedSince) {
      out.push({
        scope,
        level: "ok",
        id: "runs.timeout",
        title:
          `${name}: the ${ceiling}m ceiling that killed ${timedOut.length} of the last ` +
          `${real.length} was raised to ${timeout}m, and a run has finished since`,
      });
    } else if (timedOut.length) {
      out.push({
        scope,
        level: "fail",
        id: "runs.timeout",
        title:
          `${name}: ${timedOut.length} of the last ${real.length} ran to a ${ceiling}m ceiling ` +
          `and were killed (most recent ${ago(timedOut[0]!.createdAt)})` +
          (ceiling !== timeout ? `; the caller now allows ${timeout}m` : ""),
        fix:
          ceiling !== timeout
            ? `Already raised to ${timeout}m — check the next scheduled run actually finishes.`
            : "Those runs produced nothing. Raise timeout_minutes in the manifest, or shorten the work.",
      });
    }
    if (failed.length) {
      out.push({
        scope,
        level: "fail",
        id: "runs",
        title:
          `${name}: ${failed.length} of the last ${real.length} ${failed.length === 1 ? "run" : "runs"} failed ` +
          `(most recent ${ago(failed[0]!.createdAt)})`,
        fix: `gh run list --repo ${repo} --workflow ${name}`,
      });
    }
    if (cancelled.length) {
      out.push({
        scope,
        level: "warn",
        id: "runs.cancelled",
        title:
          `${name}: ${cancelled.length} of the last ${real.length} were cancelled ` +
          `(${cancelled.map((r) => Math.round(runMinutes(r)) + "m").join(", ")})`,
        fix: `gh run list --repo ${repo} --workflow ${name}`,
      });
    }
    if (!timedOut.length && !failed.length && !cancelled.length) {
      out.push({
        scope,
        level: "ok",
        id: "runs",
        title: `${name}: ${ok.length}/${real.length} recent runs succeeded, last ${ago(real[0]!.createdAt)}`,
      });
    }
  }

  return out;
}

/**
 * Every other workflow in a repo that has been failing run after run.
 *
 * A staff member's own canary sat red for twelve days because the only thing that would have
 * said so used the token that had broken. Nothing roster generated was involved, so nothing
 * roster checked noticed. This reads each workflow's recent runs and names the ones whose last
 * few have all failed, with the day it started.
 */
async function checkWorkflows(scope: string, repo: string, skip: Set<string>): Promise<Finding[]> {
  const list = await api<{
    workflows: Array<{ id: number; name: string; path: string; state: string }>;
  }>(`repos/${repo}/actions/workflows?per_page=100`);
  if (!list.ok) {
    return [
      {
        scope,
        level: "warn",
        id: "workflows",
        title: `cannot read the workflows on ${repo}: ${list.error}`,
        fix: "Check your access to the repo; a failing workflow there would go unseen.",
      },
    ];
  }
  const mine = (list.data?.workflows ?? []).filter(
    (w) => w.state === "active" && !skip.has(w.path.split("/").pop() ?? ""),
  );
  const streaks = await Promise.all(
    mine.map(async (w) => {
      const res = await api<{ workflow_runs: Array<Record<string, any>> }>(
        `repos/${repo}/actions/workflows/${w.id}/runs?per_page=10&exclude_pull_requests=true`,
      );
      const runs = (res.data?.workflow_runs ?? []).map((r) => ({
        conclusion: r.conclusion ?? null,
        status: String(r.status ?? ""),
        createdAt: String(r.created_at ?? ""),
      }));
      return { w, streak: failingStreak(runs) };
    }),
  );

  const out: Finding[] = [];
  for (const { w, streak } of streaks) {
    if (!streak) continue;
    const file = w.path.split("/").pop();
    out.push({
      scope,
      level: "fail",
      id: "workflows.failing",
      title:
        `${repo}: "${w.name}" has failed its last ${streak.count} runs, ` +
        `${streak.whole ? "since at least" : "since"} ${streak.since.slice(0, 10)} (${ago(streak.since)})`,
      fix: `gh run list --repo ${repo} --workflow ${file}`,
    });
  }
  if (!out.length && mine.length) {
    out.push({
      scope,
      level: "ok",
      id: "workflows",
      title: `no other workflow on ${repo} is failing`,
    });
  }
  return out;
}

/**
 * The run of failures a workflow is currently in, newest first, or null when it is not in one.
 *
 * Skipped and cancelled runs are stepped over rather than counted either way: a skip is a gate
 * doing its job, and a cancel is usually a newer run superseding it. One failure is noise; two
 * in a row with nothing green between is a workflow that has stopped working.
 */
export function failingStreak(
  runs: Array<{ conclusion: string | null; status: string; createdAt: string }>,
  window = 10,
): { count: number; since: string; whole: boolean } | null {
  const real = runs.filter(
    (r) => r.status === "completed" && r.conclusion !== "skipped" && r.conclusion !== "cancelled",
  );
  const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
  let count = 0;
  while (count < real.length && FAILED.has(real[count]!.conclusion ?? "")) count++;
  if (count < 2) return null;
  // "Since at least": every run in a full window failed, so the start is further back.
  const whole = count === real.length && runs.length >= window;
  return { count, since: real[count - 1]!.createdAt, whole };
}

/**
 * Trailing 30-day spend against the budgets in org.yaml, when there are any.
 *
 * Only read when a budget is set: it downloads a record per run, and an org that has not asked
 * the question should not pay for the answer. A warning and never a failure, and nothing stops
 * a run mid-way. Capping a session fails it after the work is done, which is a false red rather
 * than a saved penny; see the note on --max-turns in session.yaml.
 */
async function checkBudgets(
  org: OrgFile,
  staff: NonNullable<OrgFile["staff"]>,
  whole: boolean,
): Promise<Finding[]> {
  const orgBudget = whole ? budgetOf(org.budget) : null;
  const who = orgBudget !== null ? staff : staff.filter((s) => budgetOf(s.budget) !== null);
  if (!who.length) return [];

  const local = await localGitHub();
  if (!local.ok) return [];
  const spent = await Promise.all(
    who.map(async (s) => {
      const { runs, errors } = await staffRuns(
        local.gh,
        `${org.org}/${s.dir ?? s.handle}`,
        s.handle,
      );
      return { s, spend: spend(runs), errors };
    }),
  );

  const out: Finding[] = [];
  const verdict = (scope: string, what: string, used: Spend, budget: number): Finding => {
    const known =
      used.known < used.runs ? ` (cost known for ${used.known} of ${used.runs} runs)` : "";
    return used.usd > budget
      ? {
          scope,
          level: "warn",
          id: "budget",
          title: `${what} spent $${used.usd.toFixed(2)} over the last 30 days, past its $${budget} budget${known}`,
          fix: "Nothing stops a run over budget. The portal's Runs screen shows which runs cost most; docs/cost.md has the levers.",
        }
      : {
          scope,
          level: "ok",
          id: "budget",
          title: `${what} spent $${used.usd.toFixed(2)} of its $${budget} budget over the last 30 days${known}`,
        };
  };

  for (const { s, spend: used, errors } of spent) {
    for (const e of errors) {
      out.push({
        scope: s.handle,
        level: "warn",
        id: "budget",
        title: `cannot read runs to check spend: ${e}`,
        fix: "Without the runs nothing here can say what was spent.",
      });
    }
    const budget = budgetOf(s.budget);
    if (budget !== null) out.push(verdict(s.handle, s.name ?? s.handle, used, budget));
  }
  if (orgBudget !== null) {
    const total: Spend = { usd: 0, known: 0, runs: 0 };
    for (const { spend: used } of spent) {
      total.usd = Math.round((total.usd + used.usd) * 100) / 100;
      total.known += used.known;
      total.runs += used.runs;
    }
    out.push(verdict("workspace", "the org", total, orgBudget));
  }
  return out;
}

/* ------------------------------- output ------------------------------- */

const GLYPH: Record<Level, string> = { ok: "✓", warn: "!", fail: "✗" };

function report(org: OrgFile, found: Finding[], online: boolean, asked: boolean) {
  process.stdout.write(`\n  roster doctor — ${org.name} (${org.org})\n`);
  if (!online) {
    process.stdout.write(asked ? "  offline: local checks only\n" : "  network checks skipped\n");
  }

  const scopes = [...new Set(found.map((f) => f.scope))];
  for (const scope of scopes) {
    const mine = found.filter((f) => f.scope === scope);
    const who = org.staff?.find((s) => s.handle === scope);
    process.stdout.write(`\n  ${who ? `${scope} — ${who.name ?? scope}` : scope}\n`);
    for (const f of mine) {
      process.stdout.write(`    ${GLYPH[f.level]} ${f.title}\n`);
      if (f.fix && f.level !== "ok") process.stdout.write(`        ${f.fix}\n`);
    }
  }

  const fails = found.filter((f) => f.level === "fail").length;
  const warns = found.filter((f) => f.level === "warn").length;
  process.stdout.write(`\n  ${fails} failing, ${warns} to look at\n\n`);
}

/** Multi-line errors wreck a one-line-per-finding report; the first line is the finding. */
function firstLine(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.split("\n")[0]!.trim();
}

function ago(iso: string): string {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 172800) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export interface Flags {
  ops?: string;
  offline?: boolean;
  json?: boolean;
}

function parseFlags(argv: string[]): Flags {
  const out: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--offline") out.offline = true;
    else if (argv[i] === "--json") out.json = true;
    else if (argv[i] === "--ops") out.ops = argv[++i];
    else throw new Error(`unknown flag ${argv[i]}`);
  }
  return out;
}

type OpenIssue = {
  number: number;
  title: string;
  pull_request?: unknown;
  labels: Array<{ name: string }>;
  assignees?: Array<{ login: string }>;
};

/**
 * The labels roster's own prompts apply: the three ask kinds and `keep-open`. Checked whatever
 * staff.yaml declares, because a brain hired before they existed declares none of them, and
 * the first agent to apply one would get an API error mid-run.
 */
export function ownedLabels(scope: string, repo: string, have: Set<string>): Finding {
  const gone = OWNED_LABELS.filter((l) => !have.has(l));
  return gone.length
    ? {
        scope,
        level: "warn",
        id: "owned-labels",
        title: `roster's labels are missing from ${repo}: ${gone.join(", ")}`,
        fix: gone.map((l) => `gh label create ${l} --repo ${repo} --force`).join("\n"),
      }
    : { scope, level: "ok", id: "owned-labels", title: "roster's own labels exist" };
}

/** Whether the ROSTER_HUMANS variable on a tracker names the same people as org.yaml. */
export function humansVariable(
  scope: string,
  repo: string,
  value: string,
  humans: string[],
): Finding {
  let set: string[] = [];
  try {
    set = (JSON.parse(value) as unknown[]).map((x) => String(x).toLowerCase());
  } catch {
    /* unreadable is as wrong as different */
  }
  const want = humans.map((h) => h.toLowerCase());
  const same = set.length === want.length && want.every((h) => set.includes(h));
  return same
    ? { scope, level: "ok", id: "humans-variable", title: "ROSTER_HUMANS matches org.yaml" }
    : {
        scope,
        level: "fail",
        id: "humans-variable",
        title: `ROSTER_HUMANS on ${repo} is ${value}, but org.yaml says ${JSON.stringify(humans)}`,
        fix: `gh variable set ROSTER_HUMANS --repo ${repo} --body '${JSON.stringify(humans)}'`,
      };
}

/**
 * Each person's label, on every tracker. Staff send an ask to whoever's area it is by labelling
 * it for them, and `gh issue create --label` fails outright on a label that does not exist, so a
 * person added to org.yaml after hiring is a person nobody can send anything to.
 */
export function personLabels(
  scope: string,
  repo: string,
  have: Set<string>,
  markers: string[],
): Finding {
  const gone = [...new Set(markers)].filter((l) => !have.has(l));
  return gone.length
    ? {
        scope,
        level: "warn",
        id: "person-labels",
        title: `a person's label is missing from ${repo}: ${gone.join(", ")}`,
        fix: gone.map((l) => `gh label create ${l} --repo ${repo} --force`).join("\n"),
      }
    : { scope, level: "ok", id: "person-labels", title: "every person's label exists" };
}

/**
 * An open ask on a human with no kind, or more than one. The portal sorts what needs a person by
 * kind, so an ask without one is an ask that lands nowhere.
 */
export function unkindedAsks(
  scope: string,
  repo: string,
  issues: OpenIssue[],
  humans: string[],
): Finding[] {
  const on = new Set(humans.map((h) => h.toLowerCase()));
  const bad = issues.filter(
    (i) =>
      !i.pull_request &&
      (i.assignees ?? []).some((a) => on.has(a.login.toLowerCase())) &&
      askKinds(i.labels.map((l) => l.name)).length !== 1,
  );
  if (!bad.length) return [];
  return [
    {
      scope,
      level: "warn",
      id: "ask-kind",
      title: `${bad.length} open ask${bad.length === 1 ? "" : "s"} on ${repo} without exactly one of decision, review or chore: ${bad.map((i) => "#" + i.number).join(", ")}`,
      fix: "Label each with one kind. The next daily sweep does this too.",
    },
  ];
}

/**
 * The secrets a caller that inherits will be read by. It names no `secrets.X`, only the
 * prefixes session.yaml reads them under, so the names are spelled the way session.yaml does.
 */
export function inheritedSecrets(callerText: string): string[] {
  if (!/^\s*secrets:\s*inherit\s*$/m.test(callerText)) return [];
  const input = (name: string) =>
    callerText.match(new RegExp(`^\\s*${name}:\\s*([A-Z0-9_]+)\\s*$`, "m"))?.[1];
  const out: string[] = [];
  for (const prefix of [input("secret_prefix"), input("public_secret_prefix")]) {
    if (prefix) out.push(`${prefix}_APP_ID`, `${prefix}_APP_PRIVATE_KEY`);
  }
  const agent = input("agent_secret");
  if (agent) out.push(agent);
  return [...new Set(out)];
}

/**
 * Modules: every folder well formed, every one org.yaml turns on set up, and no workflow in a
 * brain repo that roster did not write. A hand-written workflow is work the portal cannot see
 * and nobody else can reuse, which is what modules are for.
 */
function checkModules(
  ws: ReturnType<typeof findWorkspace>,
  org: OrgFile,
  parseYaml: (t: string, f?: string) => Record<string, unknown>,
): Finding[] {
  const scope = "workspace";
  const out: Finding[] = [];
  let mods: ReturnType<typeof readModules> = [];
  try {
    mods = readModules(ws.opsDir, parseYaml);
  } catch (err) {
    return [
      {
        scope,
        level: "warn",
        id: "module",
        title: `modules/ could not be read: ${(err as Error).message}`,
      },
    ];
  }
  for (const m of mods) {
    for (const p of m.problems) {
      out.push({
        scope,
        level: "warn",
        id: "module",
        title: `modules/${m.id}: ${p}`,
        fix: `roster module validate ${m.id}`,
      });
    }
  }
  const on = enabledModules(org, mods);
  for (const e of on) {
    for (const p of e.problems.filter((x) => !x.startsWith(`modules/${e.id}/ has`))) {
      out.push({
        scope,
        level: "warn",
        id: "module.org",
        title: `${e.name}: ${p}`,
        fix: "Its jobs do not run until this is fixed. Set it up again from the Modules screen.",
      });
    }
  }
  for (const s of org.staff ?? []) {
    const dir = join(ws.root, s.dir ?? s.handle, ".github", "workflows");
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
      const text = readFileSync(join(dir, name), "utf8");
      if (/\.github\/workflows\/session\.yaml@/.test(text) || text.includes(CALLER_MARK)) continue;
      out.push({
        scope,
        level: "warn",
        id: "module.workflow",
        title: `${s.dir ?? s.handle}/.github/workflows/${name} was written by hand, so the portal cannot see it`,
        fix: "Make it a module: see docs/modules.md. Or say in its pull request why it cannot be one.",
      });
    }
  }
  if (!out.length && (mods.length || on.length)) {
    out.push({
      scope,
      level: "ok",
      id: "module",
      title: `${mods.length} module${mods.length === 1 ? "" : "s"}, ${on.length} turned on`,
    });
  }
  return out;
}

/** What org.yaml says about connectors, without the network: each one usable, and its staff real. */
function checkConnectors(org: OrgFile): Finding[] {
  const all = declared(org);
  if (!all.length) return [];
  const scope = "workspace";
  const out: Finding[] = [];
  const handles = new Set((org.staff ?? []).map((s) => s.handle));
  for (const c of all) {
    if (c.problem) {
      out.push({
        scope,
        level: "warn",
        id: "connector",
        title: c.problem,
        fix: "Runs leave it out until this is fixed. See docs/connectors.md.",
      });
    }
    const strangers = c.staff.filter((h) => !handles.has(h));
    if (strangers.length) {
      out.push({
        scope,
        level: "warn",
        id: "connector.staff",
        title: `${c.name} is given to ${strangers.join(", ")}, who is not in org.yaml's staff`,
        fix: "A handle there has to match a staff member's handle exactly.",
      });
    }
  }
  if (!out.length) {
    out.push({
      scope,
      level: "ok",
      id: "connector",
      title: `${all.length} connector${all.length === 1 ? "" : "s"}: ${all.map((c) => c.name).join(", ")}`,
    });
  }
  return out;
}
