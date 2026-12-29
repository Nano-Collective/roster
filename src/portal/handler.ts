import { join, relative, resolve, sep } from "node:path";
// @ts-expect-error: vendored plain JS, with no types on purpose
import * as frameworkComposer from "../../templates/ops/compose.mjs";
import { type ActRequest, act, wouldWake } from "../lib/act.js";
import { amendBrief } from "../lib/amend.js";
import { attachPath, MAX_UPLOAD } from "../lib/attach.js";
import { auditPrompt } from "../lib/audit.js";
import {
  CATALOGUE,
  catalogueView,
  checkKey,
  declared,
  deleteSecret,
  secretName,
  secretsOn,
  serviceEntries,
  setConnector,
  storeSecret,
  wrongValue,
} from "../lib/connectors.js";
import { docAsset, docPages, docsDir, searchDocs } from "../lib/docs.js";
import { CHARTER_EXAMPLES, charterStarter, matchExample } from "../lib/examples.js";
import { buildExport, readManifest } from "../lib/export.js";
import type { GitHub } from "../lib/github.js";
import {
  isViewOnly,
  type PersonInput,
  readHumans,
  tidyPeople,
  writeHumans,
} from "../lib/humans.js";
import { fetchChanges, fetchInbox, fetchThread } from "../lib/inbox.js";
import { liveFor } from "../lib/live.js";
import { lastRuns, readPage } from "../lib/modulepages.js";
import { builtinIds, enabledModules, MODULE_ID, readModules, setModule } from "../lib/modules.js";
import { callerChanges } from "../lib/modulesplan.js";
import { markRead, unreadFor } from "../lib/notifications.js";
import { parsePaste } from "../lib/paste.js";
import { inside, posix } from "../lib/paths.js";
import { isWritable, KINDS, promptView, validateOrgYaml } from "../lib/prompt.js";
import { orgTokens, specFromManifest, tokensFor } from "../lib/render.js";
import { planSchedule, readSchedule, type Schedule } from "../lib/routineplan.js";
import { describeCron, ROUTINE_ID, routineId } from "../lib/routines.js";
import { dailyWorkflow, dispatch, findDispatched, runState } from "../lib/runonce.js";
import { budgetOf, spend, staffRuns } from "../lib/runs.js";
import { unfinished } from "../lib/setup.js";
import { existsSync, mount, readdirSync, readFileSync, statSync } from "../lib/vfs.js";
import { readOrg, type Workspace } from "../lib/workspace.js";
import { buildPasteBrief, orgSpec, workspaceRoots } from "./brief.js";
import {
  challenge,
  discover,
  dropGrant,
  exchange,
  clientFor as oauthClientFor,
  readGrant,
  verifier,
  writeGrant,
} from "./grants.js";
import { type BrainHistory, loadedHistory, loadHistory } from "./history.js";
import type { KeyValue } from "./kv.js";
import { openJson, sealJson } from "./session.js";
import { type Report, Snapshots } from "./snapshot.js";

/**
 * The portal, as a function from a request to a response.
 *
 * Everything here runs the same on your machine and on a Worker: it reads the org through
 * snapshots of its repositories on GitHub (`snapshot.ts`), mounted where a checkout would be,
 * and it acts through a GitHub client holding the person's own token. No `gh`, no `git`, no disk.
 *
 * What it does not do is anything that needs a checkout to exist: standing up a tenant, hiring,
 * retiring, the GitHub App hand-off, doctor. Those stay in the local server (`node.ts`), which
 * calls this first and handles only what this declines.
 */

const compose = frameworkComposer.compose as import("../lib/prompt.js").Compose;
const parseYaml = frameworkComposer.parseYaml as (t: string, f?: string) => Record<string, any>;

/** One org's portal: where its snapshots are mounted, and what is cached across requests. */
export interface Portal {
  org: string;
  /** The ops repository's name, which is also its directory in the workspace. */
  opsName: string;
  ws: Workspace;
  snapshots: Snapshots;
  kv: KeyValue;
  /**
   * Signed-in connectors, on a hosted portal with somewhere durable to keep them: the store,
   * the key their grants are sealed under, and the portal's own address, which is where a
   * service sends the person back to and where a run collects a token. Absent on your machine.
   */
  grants?: { store: KeyValue; secret: string; base: string };
  /** How a command is spelled back to the person: `roster`, or the npx form. */
  bin: string;
  /** Short-lived answers, so switching views does not ask GitHub again. Per person where it differs. */
  caches: {
    inbox: Map<string, { at: number; body: string }>;
    /** When each person last wrote, so an inbox read from before it is never kept. */
    wrote: Map<string, number>;
    /** Repos that would not answer a look for changes, and until when they are left out of it. */
    deaf: Map<string, number>;
    labels: Map<string, { at: number; labels: unknown[] }>;
    runs: { at: number; body: unknown } | null;
    progress: Map<string, { at: number; body: unknown }>;
    files: Map<string, Uint8Array>;
  };
}

/** Who is asking, and whether this request may write. Decided by whichever server calls this. */
export interface Actor {
  gh: GitHub;
  /** What per-person caches are keyed by: a login hosted, "local" on your own machine. */
  id: string;
  /** True only for a request that has passed the server's own write guard. */
  canWrite: boolean;
  /** Where work that outlives the response goes. A Worker passes its waitUntil. */
  background?: (work: Promise<unknown>) => void;
}

const TTL = 45_000;
const LABEL_TTL = 300_000;
/** How long a repo that would not answer a look for changes is left out of the next ones. */
const DEAF_FOR = 600_000;

export function createPortal(opts: {
  org: string;
  opsName: string;
  kv: KeyValue;
  bin?: string;
  /** Where the snapshots are mounted. One org per prefix. */
  root?: string;
  /** False on a Worker: see Snapshots. */
  shareInflight?: boolean;
  grants?: Portal["grants"];
}): Portal {
  const root = opts.root ?? `/@roster/${opts.org}`;
  const snapshots = new Snapshots(opts.kv, undefined, opts.shareInflight ?? true);
  mount(
    root,
    snapshots.tree((repo) => repo.slice(repo.indexOf("/") + 1)),
  );
  return {
    org: opts.org,
    opsName: opts.opsName,
    ws: { root, opsDir: join(root, opts.opsName), opsName: opts.opsName },
    snapshots,
    kv: opts.kv,
    grants: opts.grants,
    bin: opts.bin ?? "roster",
    caches: {
      inbox: new Map(),
      wrote: new Map(),
      deaf: new Map(),
      labels: new Map(),
      runs: null,
      progress: new Map(),
      files: new Map(),
    },
  };
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Answer one request, or return undefined when it is not one this handles, so the caller can
 * try its own routes.
 */
export async function handlePortal(
  req: Request,
  portal: Portal | null,
  actor: Actor,
): Promise<Response | undefined> {
  const url = new URL(req.url);
  const p = url.pathname;
  try {
    const route = ROUTES[p];
    if (!route) return undefined;
    /* Without an org there is nothing to read but the docs. The page knows this answer: it is
       the one that sends it to the setup screen. */
    if (!portal && !DOCS.has(p)) {
      return json({ mode: "setup", error: "there is no tenant here yet" }, 409);
    }
    return await route({ req, url, portal: portal!, actor });
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, err.status);
    return json({ error: String((err as Error)?.message ?? err) }, 500);
  }
}

interface Ctx {
  req: Request;
  url: URL;
  portal: Portal;
  actor: Actor;
}

type Route = (c: Ctx) => Promise<Response>;

/* ------------------------------------------------------------------------------------------ */
/* Bringing the snapshots up to date                                                           */
/* ------------------------------------------------------------------------------------------ */

/**
 * The ops repository and every brain, current as of a few seconds ago.
 *
 * Every route that reads the org calls this first. It costs a conditional request per repo at
 * most every few seconds, and those are free when nothing moved.
 */
async function ready(c: Ctx, opts: { force?: boolean; products?: boolean; report?: Report } = {}) {
  const { portal, actor } = c;
  const report = opts.report;
  const ops = await portal.snapshots.refresh(actor.gh, `${portal.org}/${portal.opsName}`, {
    force: opts.force,
    report,
  });
  if (!ops.ok) {
    throw new HttpError(
      ops.status === 404 || ops.status === 401 ? ops.status : 502,
      `could not read ${portal.org}/${portal.opsName}: ${ops.error}`,
    );
  }
  report?.(`${portal.org}/${portal.opsName}`, "ready");
  const org = readOrg(portal.ws.opsDir, parseYaml) as any;
  const brains = (org.staff ?? []).map((s: any) => String(s.dir ?? s.handle));
  const products = opts.products
    ? (org.repos ?? [])
        .map((r: any) => String(r.name))
        .filter((n: string) => n !== portal.opsName && !brains.includes(n))
    : [];
  const results = await Promise.all([
    ...brains.map((d: string) =>
      portal.snapshots
        .refresh(actor.gh, `${portal.org}/${d}`, { force: opts.force, report })
        .then((r) => ({ dir: d, ...r })),
    ),
    ...products.map((d: string) =>
      portal.snapshots
        .refresh(actor.gh, `${portal.org}/${d}`, { force: opts.force, pathsOnly: true })
        .then((r) => ({ dir: d, ...r })),
    ),
  ]);
  return { org, brains, results: [{ dir: portal.opsName, ...ops }, ...results] };
}

/**
 * org.yaml, read with somebody's own token, or null when they cannot read the ops repository.
 * For deciding whether a GitHub login may use a hosted portal at all.
 */
/**
 * Whether a login is one of the org's humans, read with their own token: yes, no, or unknown.
 *
 * Unknown is GitHub not answering (a timeout, a 5xx, the hour's limit), and it is not a no. It
 * used to be: any failed read of org.yaml signed the person out of the portal and made every
 * MCP client sign in again, so a slow minute at GitHub logged everybody out. A no is only
 * GitHub refusing the token (401), the ops repo not being there for them (404), or org.yaml
 * read and their login not in it.
 */
export type Verdict = "yes" | "no" | "unknown";

export async function humanVerdict(portal: Portal, gh: GitHub, login: string): Promise<Verdict> {
  const ops = await portal.snapshots.refresh(gh, `${portal.org}/${portal.opsName}`, {
    force: true,
  });
  if (!ops.ok) return ops.status === 401 || ops.status === 404 ? "no" : "unknown";
  const org = readOrg(portal.ws.opsDir, parseYaml) as Record<string, any>;
  return readHumans(org).some((h) => h.github?.toLowerCase() === login.toLowerCase())
    ? "yes"
    : "no";
}

/* ------------------------------------------------------------------------------------------ */
/* Routes                                                                                      */
/* ------------------------------------------------------------------------------------------ */

const DOCS = new Set(["/api/docs", "/api/docsearch", "/api/doc", "/api/docasset"]);

/** Whether a path is one this handler answers, for a server deciding where to send it. */
export function isPortalRoute(path: string): boolean {
  return Object.hasOwn(ROUTES, path);
}

/** Who the local portal is signed in as, read once: the login behind your own `gh`. */
let localLogin: Promise<string> | null = null;

const ROUTES: Record<string, Route> = {
  /* A hosted portal answers this before it gets here. On your own machine it is whoever your
     `gh` is signed in as, so Home can show you what is yours. */
  "/api/session": async ({ actor }) => {
    localLogin ??= actor.gh
      .graphql<{ viewer: { login: string } }>("query { viewer { login } }")
      .then((r) => (r.ok ? (r.data?.viewer?.login ?? "") : ""))
      .catch(() => "");
    const login = await localLogin;
    if (!login) localLogin = null;
    return json({ login, hosted: false });
  },

  /* The docs ship with the framework, so they are served from there rather than the tenant. */
  "/api/docs": async () => json(docPages()),

  "/api/docsearch": async ({ url }) => json({ hits: searchDocs(url.searchParams.get("q") ?? "") }),

  "/api/doc": async ({ url }) => {
    const page = url.searchParams.get("page") ?? "";
    // Only a page the listing offered: the name is attacker-controlled.
    if (!docPages().some((d) => d.file === page)) return notFound();
    return text(readFileSync(join(docsDir(), page), "utf8"), "text/plain; charset=utf-8");
  },

  "/api/docasset": async ({ url }) => {
    const asset = docAsset(url.searchParams.get("path") ?? "");
    if (!asset) return notFound();
    return new Response(new Uint8Array(readFileSync(asset.path)), {
      headers: { "content-type": asset.type, "cache-control": "public, max-age=86400" },
    });
  },

  /* The whole org. With ?progress=1 it is a stream instead: a line per step as it is read from
     GitHub, then the org, so a first load can say what it is doing rather than "Loading…". */
  "/api/org": async (c) => {
    if (c.url.searchParams.get("progress") !== "1") return json(await orgExport(c));
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const out = writable.getWriter();
    // Nobody left to read it is not a failure: the read carries on, for the next request.
    const send = (text: string) => out.write(new TextEncoder().encode(text)).catch(() => {});
    const line = (o: unknown) => send(`${JSON.stringify(o)}\n`);
    const report: Report = (repo, step) => {
      void line({ repo: repo.slice(repo.indexOf("/") + 1), step });
    };
    const work = orgExport(c, report)
      .then((org) => line({ org }))
      .catch((err) =>
        line({ error: String((err as Error)?.message ?? err), status: (err as HttpError).status }),
      )
      .finally(() => out.close().catch(() => {}));
    // On a Worker, a page closed part way through must not lose what a cold start has read.
    c.actor.background?.(work);
    return new Response(readable, {
      headers: {
        "content-type": "application/x-ndjson; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  },

  /* Every file in the org layer the portal may write: isWritable's allowlist, nothing more. */
  "/api/orglayer": async (c) => {
    const { portal } = c;
    const { brains } = await ready(c);
    const ws = portal.ws;
    const listMd = (dir: string, prefix: string) => {
      const names = portal.snapshots.get(`${portal.org}/${portal.opsName}`)?.dirs.get(dir);
      return [...(names ?? [])]
        .filter((f) => f.endsWith(".md"))
        .sort()
        .map((f) => prefix + f);
    };
    const files = ["org.yaml", ...listMd("org", "org/"), ...listMd("prompts", "prompts/")]
      .filter((rel) => isWritable(ws, `${ws.opsName}/${rel}`, brains))
      .map((rel) => {
        const full = join(ws.opsDir, rel);
        const body = readFileSync(full, "utf8");
        return {
          path: rel,
          bytes: statSync(full).size,
          group: rel.startsWith("prompts/") ? "prompts" : "org",
          title: rel.endsWith(".md")
            ? (body
                .split("\n")
                .find((l) => l.startsWith("# "))
                ?.slice(2)
                .trim() ?? "")
            : "",
        };
      });
    return json({ files, opsName: ws.opsName });
  },

  /* What a staff member is actually sent, and the files it was made of. */
  "/api/prompt": async (c) => {
    const { url, portal } = c;
    const { org } = await ready(c, { products: true });
    const handle = url.searchParams.get("staff") ?? "";
    const kind = url.searchParams.get("kind") ?? "daily";
    const entry = (org.staff ?? []).find((s: any) => s.handle === handle);
    if (!entry || !(KINDS as readonly string[]).includes(kind)) return bad();
    const brainDir = join(portal.ws.root, entry.dir ?? entry.handle);
    try {
      const view = promptView(portal.ws, compose, handle, brainDir, kind);
      view.problems = auditPrompt(portal.ws, view, workspaceRoots(org));
      return json(view);
    } catch (err) {
      // A prompt that will not compose is the most useful thing this screen can show.
      return json({ staff: handle, kind, error: String((err as Error).message) });
    }
  },

  "/api/promptaudit": async (c) => {
    const { url, portal } = c;
    const { org } = await ready(c, { products: true });
    const handle = url.searchParams.get("staff") ?? "";
    const entry = (org.staff ?? []).find((s: any) => s.handle === handle);
    if (!entry) return bad();
    const brainDir = join(portal.ws.root, entry.dir ?? entry.handle);
    const roots = workspaceRoots(org);
    const found = new Map<string, any>();
    const errors: Array<{ kind: string; error: string }> = [];
    for (const kind of KINDS) {
      try {
        const view = promptView(portal.ws, compose, handle, brainDir, kind);
        for (const p of auditPrompt(portal.ws, view, roots)) {
          // The same stub is a finding on every prompt. One row, and it says which.
          const key = `${p.id}|${p.path ?? ""}|${p.title}`;
          const seen = found.get(key);
          if (seen) seen.kinds.push(kind);
          else found.set(key, { ...p, kind, kinds: [kind] });
        }
      } catch (err) {
        errors.push({ kind, error: String((err as Error).message) });
      }
    }
    return json({ staff: handle, problems: [...found.values()], errors });
  },

  "/api/charter-example": async (c) => {
    const { url } = c;
    const { org } = await ready(c);
    const handle = url.searchParams.get("staff") ?? "";
    const entry = (org.staff ?? []).find((s: any) => s.handle === handle);
    const asked = url.searchParams.get("kind") ?? matchExample(handle, entry?.name ?? "");
    if (!asked || !(CHARTER_EXAMPLES as readonly string[]).includes(asked)) {
      return json({ kind: null, text: "" });
    }
    return json({ kind: asked, text: charterStarter(asked, String(org.name ?? org.org)) });
  },

  /* What only GitHub knows about a staff member's setup. Cached for a minute. */
  "/api/staff/progress": async (c) => {
    const { url, portal, actor } = c;
    const handle = url.searchParams.get("staff") ?? "";
    const hit = portal.caches.progress.get(handle);
    if (url.searchParams.get("fresh") !== "1" && hit && Date.now() - hit.at < 60_000) {
      return json(hit.body);
    }
    const { org } = await ready(c);
    const entry = (org.staff ?? []).find((s: any) => s.handle === handle);
    if (!entry) return json({ error: `no staff member "${handle}"` }, 400);
    const dir = entry.dir ?? entry.handle;
    const spec = specFromManifest(readManifest(join(portal.ws.root, dir), parseYaml) as any, dir);
    try {
      const body = await staffProgress(actor.gh, org.org, spec, dailyWorkflow(entry.handle));
      portal.caches.progress.set(handle, { at: Date.now(), body });
      return json(body);
    } catch {
      return json({ app: null, publicApp: null, installed: null, credential: null, ran: null });
    }
  },

  /* One daily run, now, or one routine. The repo and the workflow come from the manifest, never
     the request; a routine is only ever an id the manifest lists. */
  "/api/run/start": async (c) => {
    const { req, portal, actor } = c;
    if (!actor.canWrite) return refuse();
    const payload = (await body(req)) as { staff?: string; routine?: string };
    const brain = await brainOf(c, payload.staff ?? "");
    const workflow = dailyWorkflow(payload.staff ?? "");
    let inputs: Record<string, string> | undefined;
    if (payload.routine) {
      const known = (await schedules(c)).find((s) => s.handle === payload.staff);
      if (!known?.routines.some((r) => r.id === payload.routine)) {
        return json({ error: `${payload.staff} has no routine "${payload.routine}"` }, 400);
      }
      inputs = { trigger: "manual", routine: payload.routine };
    }
    const since = Date.now();
    const started = await dispatch(actor.gh, brain, workflow, inputs);
    if (!started.ok) return json({ error: `could not start ${workflow}: ${started.error}` }, 400);
    const run = await findDispatched(actor.gh, brain, workflow, since);
    portal.caches.runs = null;
    return json({
      ok: true,
      id: run?.databaseId,
      url: run?.url ?? `https://github.com/${brain}/actions/workflows/${workflow}`,
    });
  },

  /* Every staff member's daily round and routines, for the Routines screen. */
  "/api/routines": async (c) => json({ staff: await schedules(c, { force: true }) }),

  /* One staff member's schedule, saved whole: staff.yaml, each routines/<id>.md and the daily
     caller, in one commit as the person. A new routine arrives without an id and gets one. */
  "/api/routines/save": async (c) => {
    const { req, portal, actor } = c;
    if (!actor.canWrite) return refuse();
    const { org } = await ready(c, { force: true });
    const payload = (await body(req)) as {
      staff?: string;
      daily?: string;
      routines?: Array<{ id?: string; title?: string; body?: string; schedule?: string }>;
    };
    const entry = (org.staff ?? []).find((x: any) => x.handle === payload.staff);
    if (!entry) return json({ error: `no staff member "${payload.staff}"` }, 400);
    const dir = String(entry.dir ?? entry.handle);
    const root = join(portal.ws.root, dir);
    const current = (rel: string) =>
      existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : undefined;
    const manifest = current("staff.yaml");
    if (manifest === undefined) return json({ error: `${dir} has no staff.yaml` }, 400);

    const taken: string[] = [];
    const next: Schedule = {
      daily: String(payload.daily ?? ""),
      routines: (payload.routines ?? []).map((r) => {
        const title = String(r.title ?? "").trim();
        const id = r.id && ROUTINE_ID.test(r.id) ? r.id : routineId(title, taken);
        taken.push(id);
        return { id, title, body: String(r.body ?? ""), schedule: String(r.schedule ?? "") };
      }),
    };
    const opsSession = join(portal.ws.opsDir, ".github", "workflows", "session.yaml");
    const plan = planSchedule({
      manifest,
      parseYaml,
      dir,
      org: orgSpec(org, portal.ws),
      next,
      current,
      session: existsSync(opsSession) ? readFileSync(opsSession, "utf8") : "",
    });
    if (plan.errors.length) return json({ error: plan.errors.join(". ") }, 400);
    if (!plan.changes.length) return json({ ok: true, note: "no change" });
    const done = await commitFiles(
      actor.gh,
      `${portal.org}/${dir}`,
      plan.changes,
      `portal: ${payload.staff}'s routines`,
    );
    await portal.snapshots.refresh(actor.gh, `${portal.org}/${dir}`, { force: true });
    return json({ ok: true, ...done });
  },

  "/api/run/state": async (c) => {
    const { url, actor } = c;
    const brain = await brainOf(c, url.searchParams.get("staff") ?? "");
    return json(await runState(actor.gh, brain, Number(url.searchParams.get("id"))));
  },

  /* The copy-a-prompt half of authoring, with every file it refers to inlined. */
  "/api/brief": async (c) => {
    const { url, portal } = c;
    await ready(c);
    const kind = url.searchParams.get("kind") ?? "";
    try {
      const brief = buildPasteBrief(
        portal.ws,
        parseYaml,
        kind,
        url.searchParams.get("staff") ?? "",
        url.searchParams.get("example") ?? undefined,
        url.searchParams.get("about") ?? undefined,
      );
      return json({
        kind,
        text: brief.text,
        targets: brief.targets.map((t) => t.path),
        example: brief.example,
        examples: kind === "charter" ? [...CHARTER_EXAMPLES, "none"] : undefined,
      });
    } catch (err) {
      return json({ error: String((err as Error).message) }, 400);
    }
  },

  /* The paste-back half. Parses, never writes: saving is a second click through /api/save. */
  "/api/paste": async (c) => {
    const { req, portal } = c;
    if (req.method !== "POST") return new Response("POST only", { status: 405 });
    const { brains } = await ready(c);
    const payload = (await body(req)) as { kind?: string; staff?: string; answer?: string };
    try {
      const brief = buildPasteBrief(portal.ws, parseYaml, payload.kind ?? "", payload.staff ?? "");
      const result = parsePaste(payload.answer ?? "", brief.targets);
      const before = new Map(brief.targets.map((t) => [t.path, t.before]));
      return json({
        ...result,
        files: result.files.map((f) => ({
          ...f,
          before: before.get(f.path) ?? "",
          writable: isWritable(portal.ws, f.path, brains),
        })),
      });
    } catch (err) {
      return json({ error: String((err as Error).message) }, 400);
    }
  },

  "/api/amend": async (c) => {
    const { url, portal } = c;
    const { org, brains } = await ready(c);
    const handle = url.searchParams.get("staff") ?? "";
    const kind = url.searchParams.get("kind") ?? "daily";
    const entry = (org.staff ?? []).find((s: any) => s.handle === handle);
    if (!entry || !(KINDS as readonly string[]).includes(kind)) return bad();
    const dir = entry.dir ?? entry.handle;
    const view = promptView(portal.ws, compose, handle, join(portal.ws.root, dir), kind);
    const manifest = join(portal.ws.root, dir, "staff.yaml");
    const tokens = existsSync(manifest)
      ? tokensFor(
          orgSpec(org, portal.ws),
          specFromManifest(parseYaml(readFileSync(manifest, "utf8"), "staff.yaml") as any, dir),
        )
      : orgTokens(orgSpec(org, portal.ws));
    const want = url.searchParams.get("want") ?? "";
    return text(
      amendBrief(portal.ws, view, tokens, want, amendTargets(portal.ws, view, brains)),
      "text/plain; charset=utf-8",
    );
  },

  "/api/amend/check": async (c) => {
    const { req, portal } = c;
    if (req.method !== "POST") return new Response("POST only", { status: 405 });
    const { org, brains } = await ready(c);
    const payload = (await body(req)) as { staff?: string; kind?: string; answer?: string };
    const entry = (org.staff ?? []).find((s: any) => s.handle === payload.staff);
    const kind = payload.kind ?? "daily";
    if (!entry || !(KINDS as readonly string[]).includes(kind))
      return json({ error: "bad request" }, 400);
    const dir = entry.dir ?? entry.handle;
    const view = promptView(portal.ws, compose, entry.handle, join(portal.ws.root, dir), kind);
    const targets = amendTargets(portal.ws, view, brains).map((path) => ({
      path,
      before: existsSync(join(portal.ws.root, path))
        ? readFileSync(join(portal.ws.root, path), "utf8")
        : "",
    }));
    const result = parsePaste(payload.answer ?? "", targets);
    const before = new Map(targets.map((t) => [t.path, t.before]));
    return json({
      ...result,
      files: result.files.map((f) => ({
        ...f,
        before: before.get(f.path) ?? "",
        writable: isWritable(portal.ws, f.path, brains),
      })),
    });
  },

  /* Editing a prompt layer or a charter: one commit, as the person, straight to GitHub. */
  "/api/save": async (c) => {
    const { req, portal, actor } = c;
    if (!actor.canWrite) return refuse();
    const { brains } = await ready(c, { force: true });
    const payload = (await body(req)) as {
      path?: string;
      text?: string;
      message?: string;
      base?: string;
    };
    if (!payload.path || typeof payload.text !== "string") {
      return json({ error: "path and text are required" }, 400);
    }
    if (!isWritable(portal.ws, payload.path, brains)) {
      return json({ error: `${payload.path} is not a file the portal may write` }, 400);
    }
    if (payload.path.endsWith("org.yaml")) {
      const wrong = validateOrgYaml(payload.text, parseYaml);
      if (wrong) return json({ error: wrong }, 400);
    }
    const [dir, ...rest] = payload.path.split("/");
    const message = payload.message || `portal: edit ${payload.path.split("/").slice(1).join("/")}`;
    const base = typeof payload.base === "string" ? payload.base : undefined;
    return json(
      await commitFile(portal, actor.gh, dir!, rest.join("/"), payload.text, message, base),
    );
  },

  /* Who the staff answer to, from the Org screen. One commit to org.yaml, then each person's
     label on every tracker (an ask is sent by labelling it for someone, and GitHub refuses a
     label that does not exist) and the ROSTER_HUMANS variable the mention callers gate on, so
     somebody added here can wake a staff member straight away rather than after an upgrade. */
  "/api/people": async (c) => {
    const { req, portal, actor } = c;
    if (!actor.canWrite) return refuse();
    const { org, brains } = await ready(c, { force: true });
    if (isViewOnly(org, actor.id))
      return json({ error: "Read-only people cannot change this." }, 403);
    const payload = (await body(req)) as { people?: PersonInput[]; base?: string };
    const { people, error } = tidyPeople(Array.isArray(payload.people) ? payload.people : []);
    if (error) return json({ error }, 400);
    const text = portal.snapshots
      .get(`${portal.org}/${portal.opsName}`)
      ?.files.get("org.yaml")?.text;
    if (text === undefined) return json({ error: "could not read org.yaml" }, 502);
    const next = writeHumans(text, people);
    const wrong = validateOrgYaml(next, parseYaml);
    if (wrong) return json({ error: wrong }, 400);
    const saved = await commitFile(
      portal,
      actor.gh,
      portal.opsName,
      "org.yaml",
      next,
      "portal: who the staff answer to",
      payload.base,
    );

    const warnings: string[] = [];
    const logins = JSON.stringify(people.filter((h) => !h.viewOnly).map((h) => h.github));
    await Promise.all(
      brains.map(async (dir: string) => {
        const repo = `${portal.org}/${dir}`;
        for (const h of people) {
          const made = await actor.gh.request("POST", `repos/${repo}/labels`, {
            body: { name: h.marker, color: "1d76db", description: `An ask for ${h.name}` },
          });
          // 422 is "already exists", which is the point.
          if (!made.ok && made.status !== 422)
            warnings.push(`label "${h.marker}" on ${dir}: ${made.error}`);
        }
        const v = { name: "ROSTER_HUMANS", value: logins };
        let set = await actor.gh.request("PATCH", `repos/${repo}/actions/variables/ROSTER_HUMANS`, {
          body: v,
        });
        if (!set.ok && set.status === 404) {
          set = await actor.gh.request("POST", `repos/${repo}/actions/variables`, { body: v });
        }
        if (!set.ok) warnings.push(`who can wake ${dir}: ${set.error}`);
      }),
    );
    return json({ ...saved, warnings });
  },

  /* Modules: every one in the ops repo, which are on, whose, their keys and their last runs. */
  "/api/modules": async (c) => {
    const { portal, actor } = c;
    const { org } = await ready(c);
    const mods = modulesIn(portal);
    const on = enabledModules(org, mods);
    const brains = (org.staff ?? []).map((s: any) => `${portal.org}/${s.dir ?? s.handle}`);
    const stored = await secretsOn(actor.gh, brains);
    const builtin = builtinIds();
    const read = reader(portal);
    const dirOf = new Map<string, string>(
      (org.staff ?? []).map((s: any) => [String(s.handle), String(s.dir ?? s.handle)]),
    );
    return json({
      modules: mods.map((m) => {
        const e = on.find((x) => x.id === m.id);
        const names = m.credentials.map((k) => k.secret);
        // A module's keys are used where its jobs run, which is its owner's repo, and by its
        // staff too when it gives them a service. A key kept off the other brains is not missing.
        const users = e ? [e.owner, ...(m.mcp ? e.staff : [])].filter(Boolean) : [];
        const repos: string[] = users.length
          ? users.map((h) => `${portal.org}/${dirOf.get(h as string) ?? h}`)
          : brains;
        const readable = repos
          .map((r) => stored.get(r) ?? null)
          .filter((v): v is Set<string> => v !== null);
        const keys = !names.length
          ? null
          : !readable.length
            ? "unknown"
            : readable.every((set) => names.every((n) => set.has(n)))
              ? "stored"
              : "missing";
        return {
          ...m,
          builtin: builtin.has(m.id),
          on: Boolean(e),
          owner: e?.owner ?? null,
          staff: e?.staff ?? [],
          settings: e?.settings ?? {},
          orgProblems: (e?.problems ?? []).filter((p) => !p.startsWith(`modules/${m.id}/ has`)),
          keys,
          runs: e ? lastRuns(org, e, read) : [],
        };
      }),
      missing: on.filter((e) => !e.module).map((e) => ({ id: e.id, problems: e.problems })),
      staff: (org.staff ?? []).map((s: any) => ({
        handle: String(s.handle),
        name: String(s.name ?? s.handle),
      })),
      canWrite: !isViewOnly(org, actor.id),
    });
  },

  /* Turn a module on, or change it: its keys to GitHub secrets, org.yaml, then the workflow in
     each brain that runs its jobs. */
  "/api/modules/save": async (c) => {
    const { portal, actor } = c;
    if (!actor.canWrite) return refuse();
    const { org } = await ready(c, { force: true });
    const p = (await body(c.req)) as {
      id?: string;
      owner?: string;
      staff?: string[];
      settings?: Record<string, string>;
      values?: Record<string, string>;
    };
    const id = String(p.id ?? "");
    const mods = modulesIn(portal);
    const mod = mods.find((m) => m.id === id);
    if (!mod) return json({ error: `there is no module ${id}` }, 400);
    if (mod.problems.length) return json({ error: `${mod.name}: ${mod.problems[0]}` }, 400);
    const existing = org.modules?.[id] as Record<string, unknown> | undefined;
    const entry: Record<string, unknown> = {
      owner: String(p.owner ?? "").trim() || undefined,
      staff: (p.staff ?? []).map(String),
    };
    for (const f of mod.config) entry[f.id] = String(p.settings?.[f.id] ?? "").trim() || undefined;
    const next = { ...org, modules: { ...(org.modules ?? {}), [id]: { ...existing, ...entry } } };
    for (const f of mod.config) if (entry[f.id] === undefined) delete next.modules[id][f.id];
    const after = enabledModules(next, mods).find((e) => e.id === id)!;
    if (after.problems.length) return json({ error: after.problems[0] }, 400);

    const values = Object.fromEntries(
      Object.entries(p.values ?? {}).map(([k, v]) => [k, String(v ?? "").trim()]),
    );
    for (const k of mod.credentials) {
      const v = values[k.id];
      if (!v) {
        if (!existing) return json({ error: `${k.label} is empty` }, 400);
        continue;
      }
      if (k.pattern && !new RegExp(k.pattern).test(v)) {
        return json(
          { error: `That does not look like a ${mod.name} ${k.label.toLowerCase()}` },
          400,
        );
      }
    }
    const brains = (org.staff ?? []).map((s: any) => `${portal.org}/${s.dir ?? s.handle}`);
    const stored = [];
    for (const k of mod.credentials) {
      if (!values[k.id]) continue;
      stored.push({
        name: k.secret,
        ...(await storeSecret(actor.gh, portal.org, k.secret, values[k.id]!, brains)),
      });
    }

    const before = opsText(portal, "org.yaml");
    const text = setModule(before, org, id, entry);
    const wrong = validateOrgYaml(text, parseYaml);
    if (wrong) return json({ error: wrong }, 400);
    const committed = await commitFile(
      portal,
      actor.gh,
      portal.opsName,
      "org.yaml",
      text,
      existing ? `portal: change ${mod.name}` : `portal: turn on ${mod.name}`,
      before,
    );
    const callers = await writeCallers(c, parseYaml(text, "org.yaml"), mods);
    return json({ ok: true, stored, committed, callers });
  },

  /* Turn a module off: its keys, its entry in org.yaml, and its jobs. Its data stays. */
  "/api/modules/remove": async (c) => {
    const { portal, actor } = c;
    if (!actor.canWrite) return refuse();
    const { org } = await ready(c, { force: true });
    const id = String(((await body(c.req)) as { id?: string }).id ?? "");
    const mods = modulesIn(portal);
    const on = enabledModules(org, mods);
    const e = on.find((x) => x.id === id);
    if (!e) return json({ error: `${id} is not turned on` }, 400);
    const users = on.filter((x) => x.module?.uses.includes(id));
    if (users.length) {
      return json(
        { error: `${users.map((u) => u.name).join(", ")} uses ${e.name}. Turn that off first.` },
        400,
      );
    }
    const brains = (org.staff ?? []).map((s: any) => `${portal.org}/${s.dir ?? s.handle}`);
    for (const s of e.secrets) await deleteSecret(actor.gh, portal.org, s.name, brains);
    const before = opsText(portal, "org.yaml");
    const text = setModule(before, org, id, null);
    const committed = await commitFile(
      portal,
      actor.gh,
      portal.opsName,
      "org.yaml",
      text,
      `portal: turn off ${e.name}`,
      before,
    );
    const callers = await writeCallers(c, parseYaml(text, "org.yaml"), mods);
    return json({ ok: true, committed, callers });
  },

  /* Run one job now, in its owner's brain: Run now, or a module's button with what it passes. */
  "/api/modules/run": async (c) => {
    const { portal, actor } = c;
    if (!actor.canWrite) return refuse();
    const { org } = await ready(c);
    const p = (await body(c.req)) as { id?: string; job?: string; input?: string };
    const e = enabledModules(org, modulesIn(portal)).find((x) => x.id === p.id);
    if (!e?.module) return json({ error: `${p.id} is not turned on` }, 400);
    if (e.problems.length) return json({ error: e.problems[0] }, 400);
    const job = e.module.jobs.find((j) => j.id === p.job);
    if (!job) return json({ error: `${e.name} has no job ${p.job}` }, 400);
    if (!e.owner) return json({ error: `${e.name} has no owner to run it` }, 400);
    const brain = await brainOf(c, e.owner);
    const workflow = `${e.owner}-modules.yaml`;
    const since = Date.now();
    const started = await dispatch(actor.gh, brain, workflow, {
      module: e.id,
      job: job.id,
      input: String(p.input ?? "").slice(0, 1000),
    });
    if (!started.ok) {
      // Turned on by hand in org.yaml, before an upgrade wrote the workflow: write it now.
      const dir = String((org.staff ?? []).find((s: any) => s.handle === e.owner)?.dir ?? e.owner);
      if (reader(portal)(dir, `.github/workflows/${workflow}`) === undefined) {
        const callers = await writeCallers(c, org, modulesIn(portal));
        if (callers.some((x) => x.ok && x.path.endsWith(workflow)))
          return json(
            {
              error: `${workflow} was not in ${brain} yet, so it has been written now. Press again in a minute, once GitHub has picked it up.`,
            },
            409,
          );
      }
      return json({ error: `could not start ${workflow}: ${started.error}` }, 400);
    }
    const run = await findDispatched(actor.gh, brain, workflow, since);
    return json({
      ok: true,
      url: run?.url ?? `https://github.com/${brain}/actions/workflows/${workflow}`,
    });
  },

  /* A new module, or a change to one, proposed as a pull request on the ops repo: what a staff
     member or a connected agent makes. It is checked first, as `roster module validate` would,
     and nothing runs until somebody merges it and turns it on. */
  "/api/modules/propose": async (c) => {
    const { portal, actor } = c;
    if (!actor.canWrite) return refuse();
    await ready(c, { force: true });
    const p = (await body(c.req)) as { id?: string; files?: Record<string, unknown>; why?: string };
    const id = String(p.id ?? "");
    const files = proposedFiles(id, p.files);
    const mods = readModules(portal.ws.opsDir, parseYaml, overlay(portal.ws.opsDir, id, files));
    const mod = mods.find((m) => m.id === id);
    if (!mod) throw new HttpError(400, "module.yaml did not read as a module");
    if (mod.problems.length) {
      throw new HttpError(400, `${id} has problems:\n- ${mod.problems.join("\n- ")}`);
    }
    const existed = modulesIn(portal).some((m) => m.id === id);
    const why = String(p.why ?? "").trim();
    const pr = await proposeFiles(
      actor.gh,
      `${portal.org}/${portal.opsName}`,
      `module/${id}-${Date.now().toString(36)}`,
      [
        ...Object.entries(files).map(([rel, text]) => ({ path: `modules/${id}/${rel}`, text })),
        // A change sends the whole folder: a file it leaves out goes.
        ...filesIn(join(portal.ws.opsDir, "modules", id))
          .filter((rel) => !(rel in files))
          .map((rel) => ({ path: `modules/${id}/${rel}`, text: null })),
      ],
      `${existed ? "Module: change" : "Module: add"} ${mod.name}`,
      [
        why || `${existed ? "A change to" : "A new module,"} ${mod.name}: ${mod.summary}`,
        "",
        `Files: ${Object.keys(files)
          .map((f) => `\`${f}\``)
          .join(", ")}.`,
        `Jobs: ${mod.jobs.map((j) => j.id).join(", ") || "none"}. Keys it asks for: ${mod.credentials.map((k) => k.id).join(", ") || "none"}.`,
        "",
        "Checked as `roster module validate` would. Its jobs run code with the keys it is given, so read it before merging.",
        existed
          ? ""
          : "Once merged, turn it on from the Modules page of the portal, which asks for any keys.",
      ].join("\n"),
    );
    return json({ ok: true, url: pr.url, number: pr.number, existed });
  },

  /* One module page: its blocks and the data they read, or a custom page and its files. */
  "/api/modules/page": async (c) => {
    const { portal, url } = c;
    const { org } = await ready(c);
    const read = reader(portal);
    const out = readPage(
      org,
      modulesIn(portal),
      portal.opsName,
      url.searchParams.get("m") ?? "",
      url.searchParams.get("p") ?? "",
      read,
      (dir, path) => {
        const full = join(portal.ws.root, dir, path);
        if (!existsSync(full)) return [];
        return readdirSync(full).filter((n) => !statSync(join(full, n)).isDirectory());
      },
      parseYaml,
    );
    return "error" in out ? json(out, 400) : json(out);
  },

  /* Connectors: what is offered, what this org has, and whether each one's keys are stored. */
  "/api/connectors": async (c) => {
    const { portal, actor } = c;
    const { org } = await ready(c);
    const brains = (org.staff ?? []).map((s: any) => `${portal.org}/${s.dir ?? s.handle}`);
    const stored = await secretsOn(actor.gh, brains);
    const readable = [...stored.values()].filter((v): v is Set<string> => v !== null);
    const connectors = await Promise.all(
      declared(org).map(async (x) => {
        let keys: "stored" | "missing" | "partial" | "unknown" | null = null;
        let signedIn: { by: string; at: string } | null = null;
        if (x.auth === "key" && x.secrets.length) {
          if (!readable.length) keys = "unknown";
          else {
            const on = readable.filter((set) => x.secrets.every((s) => set.has(s.name))).length;
            keys = on === readable.length ? "stored" : on === 0 ? "missing" : "partial";
          }
        }
        if (x.auth === "oauth" && portal.grants) {
          const g = await readGrant(portal.grants.store, portal.grants.secret, x.id);
          if (g) signedIn = { by: g.by, at: g.at };
        }
        const { entry, ...rest } = x;
        const url = x.known ? null : ((entry as { url?: string }).url ?? null);
        return { ...rest, url, keys, signedIn };
      }),
    );
    return json({
      catalogue: catalogueView(),
      connectors,
      staff: (org.staff ?? []).map((s: any) => ({
        handle: String(s.handle),
        name: String(s.name ?? s.handle),
      })),
      signIn: Boolean(portal.grants),
      canWrite: !isViewOnly(org, actor.id),
    });
  },

  /* Whether a key works, before it is stored. The key goes to the service and nowhere else. */
  "/api/connectors/check": async (c) => {
    if (!c.actor.canWrite) return refuse();
    const p = (await body(c.req)) as { id?: string; values?: Record<string, string> };
    const id = String(p.id ?? "");
    if (!CATALOGUE[id]) return json({ error: `roster does not know ${id}` }, 400);
    const values = p.values ?? {};
    const wrong = wrongValue(id, values);
    if (wrong) return json({ state: "rejected", note: wrong });
    return json(await checkKey(id, values));
  },

  /* Add a connector, or change who has it: the keys to GitHub secrets, then org.yaml. */
  "/api/connectors/save": async (c) => {
    const { portal, actor } = c;
    if (!actor.canWrite) return refuse();
    const { org } = await ready(c, { force: true });
    const p = (await body(c.req)) as {
      id?: string;
      staff?: string[];
      readOnly?: boolean;
      settings?: Record<string, string>;
      values?: Record<string, string>;
      custom?: { url?: string; header?: string };
    };
    const id = String(p.id ?? "");
    const known = CATALOGUE[id];
    const existing = serviceEntries(org)[id];
    const handles = new Set((org.staff ?? []).map((s: any) => String(s.handle)));
    const staff = (p.staff ?? []).map(String).filter((h) => handles.has(h));
    if (p.custom || (existing && !known)) {
      if (!staff.length) return json({ error: "Pick at least one staff member." }, 400);
      return saveCustom(c, org, id, staff, p.custom ?? null, String(p.values?.token ?? "").trim());
    }
    if (!known && !existing) return json({ error: `roster does not know ${id}` }, 400);
    if (!staff.length) return json({ error: "Pick at least one staff member." }, 400);

    const entry: Record<string, unknown> = { staff, read_only: p.readOnly === true };
    for (const f of known?.fields ?? []) {
      if (!f.secret) entry[f.id] = (p.settings?.[f.id] ?? "").trim() || undefined;
    }
    if (known?.auth === "oauth") entry.portal = portal.grants?.base;
    const values = Object.fromEntries(
      Object.entries(p.values ?? {}).map(([k, v]) => [k, String(v ?? "").trim()]),
    );
    const giving = Object.values(values).some(Boolean);
    if (known && known.auth !== "oauth") {
      const wrong = wrongValue(
        id,
        { ...p.settings, ...values },
        { keepKeys: Boolean(existing) && !giving },
      );
      if (wrong) return json({ error: wrong }, 400);
    }
    if (giving && known) {
      const checked = await checkKey(id, { ...p.settings, ...values });
      if (checked.state === "rejected") return json({ error: checked.note }, 400);
    }

    const brains = (org.staff ?? []).map((s: any) => `${portal.org}/${s.dir ?? s.handle}`);
    const stored = [];
    for (const f of (known?.fields ?? []).filter((x) => x.secret)) {
      const v = values[f.id];
      if (!v) continue;
      const name = secretName(id, f.id);
      stored.push({ name, ...(await storeSecret(actor.gh, portal.org, name, v, brains)) });
    }

    const opsFile = portal.snapshots.get(`${portal.org}/${portal.opsName}`)?.files.get("org.yaml");
    const before = opsFile?.text ?? "";
    const after = setConnector(before, org, id, entry);
    const wrong = validateOrgYaml(after, parseYaml);
    if (wrong) return json({ error: wrong }, 400);
    const name = known?.name ?? id;
    const committed = await commitFile(
      portal,
      actor.gh,
      portal.opsName,
      "org.yaml",
      after,
      existing ? `portal: change who has ${name}` : `portal: connect ${name}`,
      before,
    );
    return json({ ok: true, stored, committed });
  },

  /* Take a connector away: its keys, its sign-in, and its entry in org.yaml. */
  "/api/connectors/remove": async (c) => {
    const { portal, actor } = c;
    if (!actor.canWrite) return refuse();
    const { org } = await ready(c, { force: true });
    const id = String(((await body(c.req)) as { id?: string }).id ?? "");
    const x = declared(org).find((d) => d.id === id);
    if (!x) return json({ error: `org.yaml has no connector ${id}` }, 400);
    const brains = (org.staff ?? []).map((s: any) => `${portal.org}/${s.dir ?? s.handle}`);
    for (const s of x.secrets) await deleteSecret(actor.gh, portal.org, s.name, brains);
    if (x.auth === "oauth" && portal.grants) await dropGrant(portal.grants.store, id);
    const before =
      portal.snapshots.get(`${portal.org}/${portal.opsName}`)?.files.get("org.yaml")?.text ?? "";
    const committed = await commitFile(
      portal,
      actor.gh,
      portal.opsName,
      "org.yaml",
      setConnector(before, org, id, null),
      `portal: disconnect ${x.name}`,
      before,
    );
    return json({ ok: true, committed });
  },

  /* The start of a sign-in: where to send the person, and a sealed note of what they asked for. */
  "/api/connectors/signin": async (c) => {
    const { portal, actor } = c;
    if (!actor.canWrite) return refuse();
    if (!portal.grants) {
      return json(
        { error: "Signing in to a service needs the hosted portal, with a store for sign-ins." },
        400,
      );
    }
    const p = (await body(c.req)) as {
      id?: string;
      staff?: string[];
      readOnly?: boolean;
      custom?: { url?: string };
    };
    const id = String(p.id ?? "");
    const known = CATALOGUE[id];
    const { org } = await ready(c);
    const existing = serviceEntries(org)[id] as { url?: string; auth?: string } | undefined;
    let resource = known?.oauth?.resource;
    if (!known && (p.custom || existing?.auth === "oauth")) {
      const wrong = customWrong(org, id, p.custom ? String(p.custom.url ?? "") : existing?.url, {
        isNew: Boolean(p.custom),
      });
      if (wrong) return json({ error: wrong }, 400);
      resource = String(p.custom?.url ?? existing?.url).trim();
    }
    if (!resource) return json({ error: `${id} does not sign in` }, 400);
    const handles = new Set((org.staff ?? []).map((s: any) => String(s.handle)));
    const staff = (p.staff ?? []).map(String).filter((h) => handles.has(h));
    if (!staff.length) return json({ error: "Pick at least one staff member." }, 400);

    const redirect = `${portal.grants.base}/connectors/callback`;
    // Any server can be asked, so one that cannot be signed in to is said, not thrown.
    let meta: Awaited<ReturnType<typeof discover>>;
    let client: Awaited<ReturnType<typeof oauthClientFor>>;
    try {
      meta = await discover(resource);
      client = await oauthClientFor(meta, redirect, `Roster (${portal.org})`, portal.grants.store);
    } catch (err) {
      return json({ error: (err as Error).message }, 400);
    }
    const v = verifier();
    const state = verifier();
    const pending = await sealJson(
      {
        kind: "connector",
        id,
        staff,
        readOnly: p.readOnly === true,
        verifier: v,
        state,
        resource,
        tokenEndpoint: meta.token_endpoint,
        ...client,
        exp: Date.now() + 600_000,
      },
      portal.grants.secret,
    );
    const go = new URL(meta.authorization_endpoint);
    for (const [k, val] of Object.entries({
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: redirect,
      code_challenge: await challenge(v),
      code_challenge_method: "S256",
      state,
      resource,
    })) {
      go.searchParams.set(k, val);
    }
    return new Response(JSON.stringify({ url: go.toString() }), {
      headers: {
        "content-type": JSON_TYPE,
        "cache-control": "no-store",
        "set-cookie": `roster_connector=${pending}; Path=/connectors/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
      },
    });
  },

  /* Where the service sends the person back. The sealed note from the start is the write guard:
     only a sign-in this page began, for this person, in the last ten minutes, lands. */
  "/connectors/callback": async (c) => {
    const { portal, actor, req, url } = c;
    if (!portal.grants) return notFound();
    const back = (msg: string) =>
      new Response(null, {
        status: 302,
        headers: {
          location: `/#/-/connectors${msg ? `?e=${encodeURIComponent(msg)}` : ""}`,
          "set-cookie": "roster_connector=; Path=/connectors/callback; Max-Age=0",
        },
      });
    const raw = /(?:^|;\s*)roster_connector=([^;]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
    const pending = raw
      ? await openJson<{
          kind: string;
          id: string;
          staff: string[];
          readOnly: boolean;
          verifier: string;
          state: string;
          resource: string;
          tokenEndpoint: string;
          clientId: string;
          clientSecret?: string;
          exp: number;
        }>(raw, portal.grants.secret)
      : null;
    if (pending?.kind !== "connector" || pending.exp < Date.now()) {
      return back("The sign-in took too long. Try again.");
    }
    if (url.searchParams.get("state") !== pending.state)
      return back("The sign-in did not match. Try again.");
    const code = url.searchParams.get("code");
    if (!code)
      return back(url.searchParams.get("error_description") ?? "The sign-in was cancelled.");
    const known = CATALOGUE[pending.id];
    if (known && !known.oauth) return back("That service is not one roster signs in to.");
    try {
      const grant = await exchange({
        connector: pending.id,
        resource: pending.resource,
        tokenEndpoint: pending.tokenEndpoint,
        clientId: pending.clientId,
        clientSecret: pending.clientSecret,
        code,
        verifier: pending.verifier,
        redirectUri: `${portal.grants.base}/connectors/callback`,
        by: actor.id,
      });
      await writeGrant(portal.grants.store, portal.grants.secret, grant);
      const { org } = await ready(c, { force: true });
      const before =
        portal.snapshots.get(`${portal.org}/${portal.opsName}`)?.files.get("org.yaml")?.text ?? "";
      const after = setConnector(before, org, pending.id, {
        staff: pending.staff,
        read_only: pending.readOnly,
        // Written out longhand when roster has no entry for it: the server, and that it signs in.
        ...(known ? {} : { url: pending.resource, auth: "oauth" }),
        portal: portal.grants.base,
      });
      await commitFile(
        portal,
        actor.gh,
        portal.opsName,
        "org.yaml",
        after,
        `portal: connect ${known?.name ?? pending.id}`,
        before,
      );
    } catch (err) {
      return back((err as Error).message);
    }
    return back("");
  },

  /* Acting on GitHub as the person: reply, close, reopen, open, approve, merge, ask. */
  "/api/act": async (c) => {
    const { req, portal, actor } = c;
    if (!actor.canWrite) return refuse();
    const { org } = await ready(c);
    const payload = (await body(req)) as ActRequest;
    const known = (org.repos ?? []).map((r: any) => `${org.org}/${r.name}`);
    if (!known.includes(payload.repo)) {
      return json({ error: `${payload.repo} is not a repo in org.yaml` }, 400);
    }
    // An ask touches two repositories, and the second is checked by the same rule.
    if (payload.action === "ask" && !known.includes(payload.ask?.pr?.repo ?? "")) {
      return json({ error: `${payload.ask?.pr?.repo ?? ""} is not a repo in org.yaml` }, 400);
    }
    const handles = (org.staff ?? []).map((s: any) => String(s.handle));
    if (isViewOnly(org, actor.id) && wouldWake(payload, handles)) {
      return json(
        {
          error:
            "You are view-only in org.yaml, so this would not reach the staff. Nothing was posted.",
        },
        403,
      );
    }
    try {
      const result = await act(actor.gh, payload);
      portal.caches.inbox.delete(actor.id); // the inbox is now wrong
      portal.caches.wrote.set(actor.id, Date.now());
      return json(result);
    } catch (err) {
      return json({ error: String((err as Error)?.message ?? err) }, 400);
    }
  },

  /* A file dropped onto an issue, committed into the repo the issue lives in. */
  "/api/upload": async (c) => {
    const { req, portal, actor } = c;
    if (!actor.canWrite) return refuse();
    const length = Number(req.headers.get("content-length") ?? 0);
    // Base64 costs a third on top, and the cap is on the file rather than the envelope.
    if (length > Math.ceil(MAX_UPLOAD * 1.4)) return json({ error: "body too large" }, 400);
    await ready(c);
    const payload = (await body(req)) as { repo?: string; name?: string; data?: string };
    const repo = payload.repo ?? "";
    const known = knownRepos(portal).find((r) => `${r.owner}/${r.name}` === repo);
    if (!known) return json({ error: `${repo} is not a repo in org.yaml` }, 400);
    if (!payload.name) return json({ error: "a file needs a name" }, 400);
    try {
      return json(await upload(actor.gh, repo, payload.name, payload.data ?? ""));
    } catch (err) {
      return json({ error: String((err as Error).message) }, 400);
    }
  },

  /* There is nothing to pull: this is "look again now", for the refresh button. */
  "/api/sync": async (c) => {
    const { results } = await ready(c, { force: true });
    return json({
      results: results.map((r: any) => ({
        dir: r.dir,
        behind: 0,
        ahead: 0,
        dirty: false,
        pulled: Boolean(r.changed),
        ...(r.ok ? {} : { error: r.error }),
      })),
    });
  },

  "/api/repos": async (c) => {
    await ready(c);
    return json({ repos: knownRepos(c.portal) });
  },

  "/api/labels": async (c) => {
    const { url, portal, actor } = c;
    await ready(c);
    const repo = url.searchParams.get("repo") ?? "";
    if (!knownRepos(portal).some((r) => `${r.owner}/${r.name}` === repo)) return bad();
    const hit = portal.caches.labels.get(repo);
    if (hit && Date.now() - hit.at < LABEL_TTL) return json({ labels: hit.labels });
    const res = await actor.gh.request<Array<{ name: string; color: string; description: string }>>(
      "GET",
      `repos/${repo}/labels?per_page=100`,
    );
    if (!res.ok) return json({ labels: [], error: res.error });
    const labels = (res.data ?? []).map((l) => ({
      name: l.name,
      color: l.color,
      description: l.description ?? "",
    }));
    portal.caches.labels.set(repo, { at: Date.now(), labels });
    return json({ labels });
  },

  /* Opening a thread marks it read on GitHub; the cached inbox is updated in place. */
  "/api/notifications/read": async (c) => {
    const { req, portal, actor } = c;
    if (req.method !== "POST") return notFound();
    if (!actor.canWrite) return refuse();
    const payload = (await body(req)) as { thread?: string; ref?: string };
    const ok = await markRead(actor.gh, String(payload.thread ?? ""));
    const cache = portal.caches.inbox.get(actor.id);
    if (ok && cache && payload.ref) {
      const data = JSON.parse(cache.body);
      for (const i of data.items ?? [])
        if (`${i.repo}#${i.number}` === payload.ref) i.unread = null;
      portal.caches.inbox.set(actor.id, { at: cache.at, body: JSON.stringify(data) });
    }
    return json({ ok });
  },

  "/api/inbox": async (c) => {
    const { url, portal, actor } = c;
    const fresh = url.searchParams.get("refresh") === "1";
    const cache = portal.caches.inbox.get(actor.id);
    if (!fresh && cache && Date.now() - cache.at < TTL) return text(cache.body, JSON_TYPE);
    const { org } = await ready(c);
    const repos = knownRepos(portal);
    const began = Date.now();
    const [data, unread] = await Promise.all([
      fetchInbox(actor.gh, repos),
      unreadFor(actor.gh, org.org).catch(() => new Map()),
    ]);
    const out = JSON.stringify({
      ...data,
      // Marked from GitHub's notifications, so unread here is unread there.
      items: data.items.map((i) => ({ ...i, unread: unread.get(`${i.repo}#${i.number}`) ?? null })),
      repos,
      fetchedAt: new Date().toISOString(),
    });
    /* A read that was out while they wrote may predate the write. It still answers this
       request, but it is not kept: it would be served again as the inbox for the next 45s. */
    if ((portal.caches.wrote.get(actor.id) ?? 0) < began) {
      portal.caches.inbox.set(actor.id, { at: Date.now(), body: out });
    }
    return text(out, JSON_TYPE);
  },

  /* What moved since the page last looked. Asked every few seconds while a tab is open, so it
     reads org.yaml as the portal already holds it rather than checking every brain first. */
  "/api/inbox/changes": async (c) => {
    const { url, portal, actor } = c;
    const since = Date.parse(url.searchParams.get("since") ?? "");
    if (Number.isNaN(since)) return bad();
    if (!portal.snapshots.get(`${portal.org}/${portal.opsName}`)) await ready(c);
    const now = Date.now();
    const repos = knownRepos(portal).filter(
      (r) => (portal.caches.deaf.get(`${r.owner}/${r.name}`) ?? 0) < now,
    );
    try {
      const data = await fetchChanges(actor.gh, repos, new Date(since).toISOString());
      for (const repo of data.failed) portal.caches.deaf.set(repo, now + DEAF_FOR);
      let items: unknown[] = data.items;
      if (data.items.length) {
        // The inbox kept here is from before these, and whoever wrote them may want you.
        portal.caches.inbox.delete(actor.id);
        const unread = await unreadFor(actor.gh, portal.org, 1).catch(() => new Map());
        items = data.items.map((i) => ({
          ...i,
          unread: unread.get(`${i.repo}#${i.number}`) ?? null,
        }));
      }
      return json({ items, overflow: data.overflow, fetchedAt: new Date().toISOString() });
    } catch (err) {
      return json({ error: String((err as Error)?.message ?? err) }, 502);
    }
  },

  /* Who is running right now. Polled every few seconds, never cached here: the run lists are
     conditional requests, so a poll that finds nothing new costs nothing. */
  "/api/live": async (c) => {
    const { portal, actor } = c;
    const { org } = await ready(c);
    const staff = (org.staff ?? []).map((s: any) => {
      const dir = s.dir ?? s.handle;
      let m: Record<string, any> = {};
      try {
        m = readManifest(join(portal.ws.root, dir), parseYaml) as Record<string, any>;
      } catch {
        // A manifest that does not parse is a doctor finding; this still lists the brain.
      }
      return {
        handle: String(s.handle),
        brain: String(m.brain ?? `${org.org}/${dir}`),
        limit: Number(m.max_runs_per_day ?? 6),
      };
    });
    try {
      return json({ fetchedAt: new Date().toISOString(), staff: await liveFor(actor.gh, staff) });
    } catch (err) {
      return json({ error: String((err as Error)?.message ?? err), staff: [] });
    }
  },

  /* Every staff member's recent runs, and what the last 30 days cost. */
  "/api/runs": async (c) => {
    const { url, portal, actor } = c;
    const fresh = url.searchParams.get("refresh") === "1";
    const kept = portal.caches.runs;
    if (!fresh && kept && Date.now() - kept.at < TTL) return json(kept.body);
    const { org } = await ready(c);
    const staff = await Promise.all(
      (org.staff ?? []).map(async (s: any) => {
        const brain = `${org.org}/${s.dir ?? s.handle}`;
        // At once, with the costs already known; the rest arrive in the background.
        const { runs, errors, pending } = await staffRuns(actor.gh, brain, s.handle, 30, {
          wait: false,
          background: actor.background,
        });
        return {
          handle: s.handle,
          name: s.name ?? s.handle,
          brain,
          budget: budgetOf(s.budget),
          spend: spend(runs),
          runs,
          errors,
          pending,
        };
      }),
    );
    const total = { usd: 0, known: 0, runs: 0 };
    for (const s of staff) {
      total.usd = Math.round((total.usd + s.spend.usd) * 100) / 100;
      total.known += s.spend.known;
      total.runs += s.spend.runs;
    }
    const pending = staff.reduce((n: number, s: { pending: number }) => n + s.pending, 0);
    const out = {
      online: true,
      fetchedAt: new Date().toISOString(),
      budget: budgetOf(org.budget),
      spend: total,
      staff,
      // Costs still being read. The screen asks again until this is 0.
      pending,
    };
    // Only a complete answer is kept: a partial one would hide the costs as they arrive.
    if (!pending) portal.caches.runs = { at: Date.now(), body: out };
    return json(out);
  },

  /* One pull request in the detail the inbox does not carry: its commits and patches. */
  "/api/pr": async (c) => {
    const { url, portal, actor } = c;
    await ready(c);
    const repo = url.searchParams.get("repo") ?? "";
    const number = Number(url.searchParams.get("number"));
    const allowed = knownRepos(portal).some((r) => `${r.owner}/${r.name}` === repo);
    if (!allowed || !Number.isInteger(number) || number <= 0) return bad();
    const [pr, commits, files] = await Promise.all([
      actor.gh.request<any>("GET", `repos/${repo}/pulls/${number}`),
      actor.gh.request<any[]>("GET", `repos/${repo}/pulls/${number}/commits?per_page=100`),
      actor.gh.request<any[]>("GET", `repos/${repo}/pulls/${number}/files?per_page=100`),
    ]);
    if (!pr.ok) return json({ error: pr.error });
    return json({
      base: pr.data.base?.ref,
      head: pr.data.head?.ref,
      draft: !!pr.data.draft,
      // Passed through as null rather than flattened to false, which would read as a conflict.
      mergeable: pr.data.mergeable,
      mergeState: pr.data.mergeable_state,
      additions: pr.data.additions,
      deletions: pr.data.deletions,
      changedFiles: pr.data.changed_files,
      commits: (commits.data ?? []).map((x: any) => ({
        sha: String(x.sha).slice(0, 7),
        subject: String(x.commit?.message ?? "").split("\n")[0],
        author: x.author?.login ?? x.commit?.author?.name ?? "",
        date: x.commit?.author?.date,
        url: x.html_url,
      })),
      files: (files.data ?? []).map((f: any) => ({
        path: f.filename,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        patch: f.patch ?? "",
      })),
      errors: [commits, files].filter((r) => !r.ok).map((r) => r.error),
    });
  },

  "/api/thread": async (c) => {
    const { url, portal, actor } = c;
    await ready(c);
    const repo = url.searchParams.get("repo") ?? "";
    const number = Number(url.searchParams.get("number"));
    const kind = url.searchParams.get("kind") === "pr" ? "pr" : "issue";
    const allowed = knownRepos(portal).some((r) => `${r.owner}/${r.name}` === repo);
    if (!allowed || !Number.isInteger(number) || number <= 0) return bad();
    try {
      const thread = await fetchThread(actor.gh, repo, number, kind);
      portal.caches.inbox.delete(actor.id);
      return json(thread);
    } catch (err) {
      return json({ error: String((err as Error)?.message ?? err) }, 502);
    }
  },

  /* One commit's diff of one file in a brain, in the shape `git show` gave the page. */
  "/api/diff": async (c) => {
    const { url, portal, actor } = c;
    const { brains } = await ready(c);
    const dir = url.searchParams.get("dir") ?? "";
    const sha = url.searchParams.get("sha") ?? "";
    const path = url.searchParams.get("path") ?? "memory/INDEX.md";
    if (!brains.includes(dir) || !/^[0-9a-f]{7,40}$/i.test(sha)) return bad();
    const res = await actor.gh.request<any>("GET", `repos/${portal.org}/${dir}/commits/${sha}`);
    if (!res.ok) return json({ error: res.error }, 502);
    const author = res.data.commit?.author ?? {};
    const subject = String(res.data.commit?.message ?? "").split("\n")[0];
    const file = (res.data.files ?? []).find((f: any) => f.filename === path);
    const diff = file?.patch
      ? `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${file.patch}\n`
      : "";
    return text(
      `${author.name ?? ""}\x1f${author.date ?? ""}\x1f${subject}\n\n${diff}`,
      "text/plain; charset=utf-8",
    );
  },

  /* Any file in the org, as it is on GitHub. Media can be asked for by byte range. */
  "/api/file": async (c) => {
    const { req, url, portal, actor } = c;
    await ready(c, { products: true });
    const rel = url.searchParams.get("path") ?? "";
    const full = resolve(portal.ws.root, rel);
    if (!inside(resolve(portal.ws.root), full) || !existsSync(full)) return notFound();
    const st = statSync(full);
    if (st.isDirectory()) return notFound();
    // Named with forward slashes, which is how a snapshot keys it, whatever the platform.
    const within = posix(relative(resolve(portal.ws.root), full));
    const dir = within.slice(0, within.indexOf("/"));
    const path = within.slice(dir.length + 1);
    const type = MIME[extOf(path)] ?? "application/octet-stream";

    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(readFileSync(full));
    } catch {
      // Not held in memory, being binary or large: fetched from GitHub when it is opened.
      const snap = portal.snapshots.get(`${portal.org}/${dir}`);
      const key = `${dir}@${snap?.sha}:${path}`;
      let got = portal.caches.files.get(key);
      if (!got) {
        const res = await actor.gh.request<Uint8Array>(
          "GET",
          `repos/${portal.org}/${dir}/contents/${encodePath(path)}?ref=${snap?.sha ?? "HEAD"}`,
          { accept: "application/vnd.github.raw", as: "bytes" },
        );
        if (!res.ok || !res.data) return json({ error: res.error }, 502);
        got = res.data;
        remember(portal.caches.files, key, got);
      }
      bytes = got;
    }

    // A <video> that cannot ask for a byte range cannot seek, and Safari will not play it.
    if (SEEKABLE.test(type)) {
      const size = bytes.length;
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") ?? "");
      if (range) {
        const start = range[1] ? Number(range[1]) : 0;
        const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        if (!(start <= end && start < size)) {
          return new Response(null, {
            status: 416,
            headers: { "content-range": `bytes */${size}` },
          });
        }
        return new Response(bytes.slice(start, end + 1), {
          status: 206,
          headers: {
            "content-type": type,
            "content-range": `bytes ${start}-${end}/${size}`,
            "accept-ranges": "bytes",
            "cache-control": "no-store",
          },
        });
      }
      return new Response(bytes, {
        headers: { "content-type": type, "accept-ranges": "bytes", "cache-control": "no-store" },
      });
    }
    return new Response(bytes, { headers: { "content-type": type, "cache-control": "no-store" } });
  },
};

/** The org export the page is built from, with the step it is on reported as it goes. */
async function orgExport(c: Ctx, report?: Report) {
  const { portal, actor } = c;
  const { org, brains } = await ready(c, { report });
  // History is per head commit and kept, so this asks GitHub only after an agent has pushed.
  const byRoot = new Map<string, BrainHistory>();
  await Promise.all(
    brains.map(async (dir: string) => {
      const repo = `${portal.org}/${dir}`;
      const snap = portal.snapshots.get(repo);
      if (!snap) return;
      report?.(repo, "reading recent history");
      byRoot.set(join(portal.ws.root, dir), await loadHistory(actor.gh, portal.kv, repo, snap.sha));
      report?.(repo, "ready");
    }),
  );
  const data = buildExport(portal.ws, org, parseYaml, { history: loadedHistory(byRoot) });
  const left = unfinished(portal.ws.opsDir, (org.staff ?? []).length);
  return { ...data, unfinished: left };
}

/* ------------------------------------------------------------------------------------------ */
/* Helpers                                                                                     */
/* ------------------------------------------------------------------------------------------ */

function knownRepos(portal: Portal) {
  const org = readOrg(portal.ws.opsDir, parseYaml) as any;
  return (org.repos ?? []).map((r: any) => ({
    name: String(r.name),
    owner: String(org.org),
    role: String(r.role ?? "repo"),
    // As org.yaml has it. Absent on a hand-written entry, which hire treats as public.
    visibility: r.visibility,
  })) as Array<{ name: string; owner: string; role: string; visibility?: string }>;
}

/** A staff member's brain repo, from their own manifest, never from the request. */
/** The modules in the ops repo, read through the snapshot the portal holds. */
function modulesIn(portal: Portal) {
  return readModules(portal.ws.opsDir, parseYaml, {
    existsSync,
    readFileSync,
    readdirSync,
    statSync,
  });
}

/** A file in one of the org's repos, by its folder in the workspace, or undefined. */
function reader(portal: Portal) {
  return (dir: string, path: string) => {
    const full = join(portal.ws.root, dir, path);
    return existsSync(full) && !statSync(full).isDirectory()
      ? readFileSync(full, "utf8")
      : undefined;
  };
}

function opsText(portal: Portal, path: string): string {
  return portal.snapshots.get(`${portal.org}/${portal.opsName}`)?.files.get(path)?.text ?? "";
}

/**
 * Write each brain's modules workflow to match org.yaml as it now is. A brain this person cannot
 * write to is reported, not fatal: org.yaml is already saved, and `roster upgrade` catches it up.
 */
async function writeCallers(c: Ctx, org: any, mods: ReturnType<typeof modulesIn>) {
  const { portal, actor } = c;
  const read = reader(portal);
  const staff = (org.staff ?? []).flatMap((s: any) => {
    const dir = String(s.dir ?? s.handle);
    const manifest = read(dir, "staff.yaml");
    if (manifest === undefined) return [];
    const spec = specFromManifest(parseYaml(manifest, "staff.yaml") as any, dir);
    return [{ handle: String(s.handle), dir, secretPrefix: spec.secretPrefix }];
  });
  const changes = callerChanges(org, mods, staff, `${portal.org}/${portal.opsName}`, read);
  const out: Array<{ path: string; ok: boolean; note?: string }> = [];
  for (const ch of changes) {
    try {
      await commitFiles(actor.gh, `${portal.org}/${ch.dir}`, [ch], "portal: the modules workflow");
      await portal.snapshots.refresh(actor.gh, `${portal.org}/${ch.dir}`, { force: true });
      out.push({ path: `${ch.dir}/${ch.path}`, ok: true });
    } catch (err) {
      out.push({ path: `${ch.dir}/${ch.path}`, ok: false, note: (err as Error).message });
    }
  }
  return out;
}

async function brainOf(c: Ctx, handle: string): Promise<string> {
  const { org } = await ready(c);
  const entry = (org.staff ?? []).find((x: any) => x.handle === handle);
  if (!entry) throw new HttpError(400, `no staff member "${handle}"`);
  const dir = entry.dir ?? entry.handle;
  return specFromManifest(readManifest(join(c.portal.ws.root, dir), parseYaml) as any, dir).brain;
}

/** The files a prompt fix may write: every layer of that prompt the portal is allowed to save. */
function amendTargets(
  ws: Workspace,
  view: { layers: Array<{ path: string; missing?: boolean }> },
  brains: string[],
): string[] {
  return [
    ...new Set(
      view.layers.filter((l) => !l.missing && isWritable(ws, l.path, brains)).map((l) => l.path),
    ),
  ];
}

/** What the Routines screen shows: each staff member's daily round and routines, in words too. */
interface StaffSchedule extends Schedule {
  handle: string;
  name: string;
  dailyWhen: string;
  routines: Array<Schedule["routines"][number] & { when: string }>;
}

async function schedules(c: Ctx, opts: { force?: boolean } = {}): Promise<StaffSchedule[]> {
  const { org } = await ready(c, opts);
  return (org.staff ?? []).map((s: any) => {
    const dir = String(s.dir ?? s.handle);
    const root = join(c.portal.ws.root, dir);
    const path = join(root, "staff.yaml");
    const manifest = existsSync(path) ? parseYaml(readFileSync(path, "utf8"), "staff.yaml") : {};
    const schedule = readSchedule(manifest as any, (rel) =>
      existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : undefined,
    );
    return {
      handle: String(s.handle),
      name: String(s.name ?? s.handle),
      daily: schedule.daily,
      dailyWhen: describeCron(schedule.daily),
      routines: schedule.routines.map((r) => ({ ...r, when: describeCron(r.schedule) })),
    };
  });
}

/**
 * Several files in one commit, as the person, through the Git Data API: a routine's time, its
 * words and the caller that fires it land together or not at all. The branch only moves if it
 * is still where it was read, so a newer push is never overwritten.
 */
async function commitFiles(
  gh: GitHub,
  repo: string,
  changes: Array<{ path: string; text: string | null }>,
  message: string,
) {
  const fail = (what: string, error?: string) => {
    if (/workflow/i.test(error ?? "")) {
      throw new HttpError(
        403,
        "GitHub refused to change the workflow that runs routines. Sign out of the portal and sign in again to grant it.",
      );
    }
    throw new HttpError(400, `${what} failed: ${error}`);
  };
  const info = await gh.request<{ default_branch: string }>("GET", `repos/${repo}`);
  if (!info.ok) fail("reading the repo", info.error);
  const branch = info.data!.default_branch;
  const ref = await gh.request<{ object: { sha: string } }>(
    "GET",
    `repos/${repo}/git/ref/heads/${encodePath(branch)}`,
  );
  if (!ref.ok) fail("reading the branch", ref.error);
  const parent = ref.data!.object.sha;
  const head = await gh.request<{ tree: { sha: string } }>(
    "GET",
    `repos/${repo}/git/commits/${parent}`,
  );
  if (!head.ok) fail("reading the commit", head.error);
  const tree = await gh.request<{ sha: string }>("POST", `repos/${repo}/git/trees`, {
    body: {
      base_tree: head.data!.tree.sha,
      tree: changes.map((c) =>
        c.text === null
          ? { path: c.path, mode: "100644", type: "blob", sha: null }
          : { path: c.path, mode: "100644", type: "blob", content: c.text },
      ),
    },
  });
  if (!tree.ok) fail("writing the files", tree.error);
  const commit = await gh.request<{ sha: string }>("POST", `repos/${repo}/git/commits`, {
    body: { message, tree: tree.data!.sha, parents: [parent] },
  });
  if (!commit.ok) fail("making the commit", commit.error);
  const moved = await gh.request("PATCH", `repos/${repo}/git/refs/heads/${encodePath(branch)}`, {
    body: { sha: commit.data!.sha, force: false },
  });
  if (!moved.ok) {
    if (moved.status === 422 && !/workflow/i.test(moved.error ?? "")) {
      throw new HttpError(
        409,
        `${repo} changed on GitHub since this page read it. Reload, then save again.`,
      );
    }
    fail("moving the branch", moved.error);
  }
  return {
    committed: true,
    pushed: true,
    sha: commit.data!.sha.slice(0, 7),
    files: changes.length,
  };
}

/** Most a proposed module may hold: files, and all of them together. */
const MODULE_FILES = 60;
const MODULE_BYTES = 512 * 1024;

/** A proposed module's files, by their path inside its folder, checked for shape and size. */
function proposedFiles(id: string, given: unknown): Record<string, string> {
  if (!MODULE_ID.test(id)) {
    throw new HttpError(
      400,
      `"${id}" is not a usable id: lower case letters, digits and -, starting with a letter`,
    );
  }
  if (!given || typeof given !== "object") throw new HttpError(400, "files is empty");
  const out: Record<string, string> = {};
  let size = 0;
  for (const [rel, text] of Object.entries(given as Record<string, unknown>)) {
    if (!rel || rel.includes("\\") || rel.split("/").some((x) => !x || x === ".." || x === ".")) {
      throw new HttpError(400, `${rel} is not a path inside the module's folder`);
    }
    if (typeof text !== "string") throw new HttpError(400, `${rel} should be text`);
    size += text.length;
    out[rel] = text;
  }
  if (!out["module.yaml"]) throw new HttpError(400, "files needs module.yaml");
  if (Object.keys(out).length > MODULE_FILES)
    throw new HttpError(400, `at most ${MODULE_FILES} files`);
  if (size > MODULE_BYTES)
    throw new HttpError(400, "the files are too big together: keep data out of the module");
  return out;
}

/** Every file under a folder, by its path inside it, or none when there is no folder. */
function filesIn(dir: string, at = ""): string[] {
  const here = at ? join(dir, at) : dir;
  if (!existsSync(here) || !statSync(here).isDirectory()) return [];
  return (readdirSync(here) as string[]).flatMap((name) => {
    const rel = at ? `${at}/${name}` : name;
    return statSync(join(dir, rel)).isDirectory() ? filesIn(dir, rel) : [rel];
  });
}

/** The ops folder as it would be with one module's folder replaced by these files. */
function overlay(opsDir: string, id: string, files: Record<string, string>) {
  /* Resolved on both sides of every comparison. A path with no drive, which is what a hosted
     portal's workspace is, gains one from `resolve` on Windows and not from `join`. */
  const all = resolve(opsDir, "modules");
  const root = resolve(all, id);
  const rel = (p: string) => relative(root, resolve(p)).split("\\").join("/");
  // `sep`, not "/": on Windows these paths have backslashes, and no file was ever "mine".
  const mine = (p: string) => resolve(p) === root || resolve(p).startsWith(root + sep);
  const dirs = new Set([""]);
  for (const f of Object.keys(files)) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return {
    existsSync: (p: string) =>
      mine(p) ? rel(p) in files || dirs.has(rel(p)) : resolve(p) === all || existsSync(p),
    readFileSync: (p: string, enc?: BufferEncoding) => {
      if (!mine(p)) return readFileSync(p, enc ?? "utf8");
      const text = files[rel(p)];
      if (text === undefined) throw new Error(`${p} is not there`);
      return text;
    },
    readdirSync: (p: string) => {
      const base = existsSync(p) ? (readdirSync(p) as string[]) : [];
      return resolve(p) === all && !base.includes(id) ? [...base, id] : base;
    },
    statSync: (p: string) => (mine(p) ? { isDirectory: () => dirs.has(rel(p)) } : statSync(p)),
  };
}

/**
 * Files committed to a new branch off the default one, then a pull request for it, as the
 * person. Used for what somebody should read before it lands, such as a module's code.
 */
async function proposeFiles(
  gh: GitHub,
  repo: string,
  branch: string,
  changes: Array<{ path: string; text: string | null }>,
  title: string,
  text: string,
): Promise<{ url: string; number: number }> {
  const fail = (what: string, error?: string): never => {
    throw new HttpError(400, `${what} failed: ${error}`);
  };
  const info = await gh.request<{ default_branch: string }>("GET", `repos/${repo}`);
  if (!info.ok) fail("reading the repo", info.error);
  const base = info.data!.default_branch;
  const ref = await gh.request<{ object: { sha: string } }>(
    "GET",
    `repos/${repo}/git/ref/heads/${encodePath(base)}`,
  );
  if (!ref.ok) fail("reading the branch", ref.error);
  const parent = ref.data!.object.sha;
  const head = await gh.request<{ tree: { sha: string } }>(
    "GET",
    `repos/${repo}/git/commits/${parent}`,
  );
  if (!head.ok) fail("reading the commit", head.error);
  const tree = await gh.request<{ sha: string }>("POST", `repos/${repo}/git/trees`, {
    body: {
      base_tree: head.data!.tree.sha,
      tree: changes.map((c) =>
        c.text === null
          ? { path: c.path, mode: "100644", type: "blob", sha: null }
          : { path: c.path, mode: "100644", type: "blob", content: c.text },
      ),
    },
  });
  if (!tree.ok) fail("writing the files", tree.error);
  const commit = await gh.request<{ sha: string }>("POST", `repos/${repo}/git/commits`, {
    body: { message: title, tree: tree.data!.sha, parents: [parent] },
  });
  if (!commit.ok) fail("making the commit", commit.error);
  const made = await gh.request("POST", `repos/${repo}/git/refs`, {
    body: { ref: `refs/heads/${branch}`, sha: commit.data!.sha },
  });
  if (!made.ok) fail("making the branch", made.error);
  const pr = await gh.request<{ html_url: string; number: number }>("POST", `repos/${repo}/pulls`, {
    body: { title, head: branch, base, body: text },
  });
  if (!pr.ok) fail("opening the pull request", pr.error);
  return { url: pr.data!.html_url, number: pr.data!.number };
}

/**
 * One file, committed to GitHub as the person, in the shape `saveFile` returned.
 *
 * GitHub refuses the write when the file has moved on since it was read, which is the same
 * protection a rejected push gave: somebody's newer edit is not silently overwritten.
 */
async function commitFile(
  portal: Portal,
  gh: GitHub,
  dir: string,
  path: string,
  body: string,
  message: string,
  base?: string,
) {
  const repo = `${portal.org}/${dir}`;
  const snap = portal.snapshots.get(repo);
  const current = snap?.files.get(path);
  const moved = () =>
    new HttpError(
      409,
      `${dir}/${path} changed on GitHub since this page read it. Reload, then make the edit again.`,
    );
  if (current?.text === body)
    return {
      path: `${dir}/${path}`,
      repo: dir,
      committed: false,
      pushed: false,
      note: "no change",
    };
  // The page says what it started from; GitHub, read just now, says what is there.
  if (base !== undefined && (current?.text ?? "") !== base) throw moved();
  const res = await gh.request<{ commit: { sha: string }; content: { sha: string } }>(
    "PUT",
    `repos/${repo}/contents/${encodePath(path)}`,
    {
      body: {
        message,
        content: base64(new TextEncoder().encode(body)),
        ...(current ? { sha: current.sha } : {}),
      },
    },
  );
  if (!res.ok) {
    if (res.status === 409 || /does not match/i.test(res.error ?? "")) throw moved();
    throw new HttpError(400, `commit failed: ${res.error}`);
  }
  portal.snapshots.patch(repo, path, body, res.data!.content.sha, res.data!.commit.sha);
  return {
    path: `${dir}/${path}`,
    repo: dir,
    committed: true,
    pushed: true,
    sha: res.data!.commit.sha.slice(0, 7),
  };
}

/** A dropped file, committed under attachments/, with a name nobody else has used today. */
async function upload(gh: GitHub, repo: string, name: string, data: string) {
  const bytes = fromBase64(data);
  const today = new Date().toISOString().slice(0, 10);
  const listing = await gh.request<Array<{ name: string }>>(
    "GET",
    `repos/${repo}/contents/attachments`,
  );
  const taken = new Set(
    (listing.ok ? (listing.data ?? []) : []).map((f) => `attachments/${f.name}`),
  );
  const rel = attachPath(name, bytes.length, today, (p) => taken.has(p));
  const res = await gh.request<{ content: { html_url: string } }>(
    "PUT",
    `repos/${repo}/contents/${encodePath(rel)}`,
    { body: { message: `portal: attach ${rel}`, content: base64(bytes) } },
  );
  if (!res.ok) throw new Error(`commit failed: ${res.error}`);
  return { path: rel, url: res.data!.content.html_url, bytes: bytes.length, pushed: true };
}

/** How far a staff member's setup has got, from GitHub. `null` for anything unreadable. */
async function staffProgress(
  gh: GitHub,
  org: string,
  spec: {
    brain: string;
    app?: string;
    publicApp?: string;
    secretPrefix: string;
    publicSecretPrefix: string;
    agentSecret: string;
  },
  workflow: string,
) {
  const [repo, shared, runs, installs] = await Promise.all([
    gh.request<{ secrets: Array<{ name: string }> }>("GET", `repos/${spec.brain}/actions/secrets`),
    gh.request<{ secrets: Array<{ name: string }> }>(
      "GET",
      `repos/${spec.brain}/actions/organization-secrets`,
    ),
    gh.request<{ total_count: number }>(
      "GET",
      `repos/${spec.brain}/actions/workflows/${workflow}/runs?status=success&per_page=1`,
    ),
    gh.request<{ installations: Array<{ app_slug: string; repository_selection: string }> }>(
      "GET",
      `orgs/${org}/installations`,
    ),
  ]);
  const names = repo.ok
    ? new Set([
        ...repo.data!.secrets.map((x) => x.name),
        ...(shared.ok ? shared.data!.secrets.map((x) => x.name) : []),
      ])
    : null;
  const install = (slug?: string) => {
    if (!installs.ok || !slug) return null;
    return (
      installs.data!.installations.find((i) => i.app_slug.toLowerCase() === slug.toLowerCase()) ??
      false
    );
  };
  const priv = install(spec.app);
  const pub = install(spec.publicApp);
  return {
    app: names ? names.has(`${spec.secretPrefix}_APP_ID`) : null,
    publicApp: names ? names.has(`${spec.publicSecretPrefix}_APP_ID`) : null,
    installed: priv === null ? null : Boolean(priv),
    // "selected" means only chosen repos, which has to include the ops repo for a run to start.
    installSelection: priv ? priv.repository_selection : null,
    publicInstalled: pub === null ? null : Boolean(pub),
    credential: names ? names.has(spec.agentSecret) : null,
    ran: runs.ok ? (runs.data?.total_count ?? 0) > 0 : null,
  };
}

/**
 * What is wrong with a server roster has no entry for, as the portal adds it, or null. Only an
 * https URL: a run reaches it from GitHub's runners, and a key should not cross in the clear.
 */
function customWrong(
  org: any,
  id: string,
  url: string | undefined,
  { isNew }: { isNew: boolean },
): string | null {
  if (CATALOGUE[id]) return `${CATALOGUE[id]!.name} is in the list: add it from there.`;
  if (isNew && (serviceEntries(org)[id] || org.modules?.[id])) {
    return `There is already a connector or module called ${id}.`;
  }
  const problem = declared({ connectors: { [id]: { url: url || undefined } } })[0]?.problem;
  if (problem) return problem;
  let parsed: URL;
  try {
    parsed = new URL(String(url).trim());
  } catch {
    return "The server's URL is not a URL.";
  }
  if (parsed.protocol !== "https:") return "The server's URL has to start with https://.";
  return null;
}

/**
 * Add a server roster has no entry for, or change who has one. Its key, if it takes one, is one
 * secret sent as a header; anything more is written out in org.yaml by hand.
 */
async function saveCustom(
  c: Ctx,
  org: any,
  id: string,
  staff: string[],
  custom: { url?: string; header?: string } | null,
  token: string,
): Promise<Response> {
  const { portal, actor } = c;
  const existing = serviceEntries(org)[id] as Record<string, unknown> | undefined;
  const entry: Record<string, unknown> = { staff };
  let secret: string | null = null;
  if (custom) {
    const wrong = customWrong(org, id, custom.url, { isNew: true });
    if (wrong) return json({ error: wrong }, 400);
    entry.url = String(custom.url).trim();
    if (token) {
      const header = String(custom.header ?? "").trim() || "Authorization";
      if (!/^[A-Za-z0-9-]+$/.test(header))
        return json({ error: `"${header}" is not a header name.` }, 400);
      entry.secrets = ["TOKEN"];
      // biome-ignore lint/suspicious/noTemplateCurlyInString: org.yaml's placeholder
      entry.headers = { [header]: "${TOKEN}" };
      secret = secretName(id, "TOKEN");
    }
  } else if (token) {
    // A new key for a server that takes exactly one; one with several is changed by hand.
    const names = declared(org).find((d) => d.id === id)?.secrets ?? [];
    if (names.length !== 1)
      return json(
        { error: `${id} takes ${names.length} keys: change them with roster connector.` },
        400,
      );
    secret = names[0]!.name;
  }

  const stored = [];
  if (secret) {
    const brains = (org.staff ?? []).map((s: any) => `${portal.org}/${s.dir ?? s.handle}`);
    stored.push({
      name: secret,
      ...(await storeSecret(actor.gh, portal.org, secret, token, brains)),
    });
  }
  const before =
    portal.snapshots.get(`${portal.org}/${portal.opsName}`)?.files.get("org.yaml")?.text ?? "";
  const after = setConnector(before, org, id, entry);
  const wrong = validateOrgYaml(after, parseYaml);
  if (wrong) return json({ error: wrong }, 400);
  const committed = await commitFile(
    portal,
    actor.gh,
    portal.opsName,
    "org.yaml",
    after,
    existing ? `portal: change who has ${id}` : `portal: connect ${id}`,
    before,
  );
  return json({ ok: true, stored, committed });
}

const JSON_TYPE = "application/json; charset=utf-8";

function json(data: unknown, status = 200): Response {
  return text(JSON.stringify(data), JSON_TYPE, status);
}

function text(body: string, type: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": type, "cache-control": "no-store" },
  });
}

function bad(): Response {
  return new Response("bad request", { status: 400 });
}

function notFound(): Response {
  return new Response("not found", { status: 404 });
}

function refuse(): Response {
  return json({ error: "write actions need a POST from the portal itself" }, 403);
}

async function body(req: Request): Promise<Record<string, any>> {
  const raw = await req.text();
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new HttpError(400, "the request body is not JSON");
  }
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function fromBase64(data: string): Uint8Array {
  const s = atob(data);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** A small, bounded memory of opened media, so scrubbing through a video is one download. */
function remember(map: Map<string, Uint8Array>, key: string, bytes: Uint8Array) {
  map.set(key, bytes);
  let total = 0;
  for (const v of map.values()) total += v.length;
  for (const k of map.keys()) {
    if (total <= 64 * 1024 * 1024) break;
    total -= map.get(k)!.length;
    map.delete(k);
  }
}

function extOf(path: string): string {
  const dot = path.lastIndexOf(".");
  return dot < 0 ? "" : path.slice(dot).toLowerCase();
}

const SEEKABLE = /^(video|audio)\//;

const MIME: Record<string, string> = {
  ".md": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".yaml": "text/plain; charset=utf-8",
  ".yml": "text/plain; charset=utf-8",
  ".csv": "text/plain; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".js": "text/plain; charset=utf-8",
  ".mjs": "text/plain; charset=utf-8",
  ".sql": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".oga": "audio/ogg",
};
