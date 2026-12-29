import { untargz } from "../lib/archive.js";
import type { GitHub } from "../lib/github.js";
import type { VirtualFile, VirtualTree } from "../lib/vfs.js";
import type { KeyValue } from "./kv.js";

/**
 * A repository, as it is on GitHub right now, held in memory.
 *
 * This is what the portal reads instead of a checkout. The parsing is unchanged — it is the
 * same `readFileSync` over the same paths, through `vfs.ts` — so the only new thing is keeping
 * the copy current, and the rule for that is cheap enough to run on every request:
 *
 * 1. Ask GitHub for the default branch's head, conditionally. Unchanged is a 304, and a 304
 *    does not count against the hour's allowance. Most requests stop here.
 * 2. When it moved, read the new tree: every path, its size and its blob sha, in one call.
 * 3. Fetch the bodies of the text files whose blob sha has not been seen before. A commit that
 *    changed three files fetches three blobs. A first load, with nothing seen, takes the whole
 *    repository as one tarball instead of hundreds of blobs, or, when the repository is mostly
 *    images and video, its text files alone, a hundred to a request.
 *
 * The bodies are kept in a `KeyValue` as one record per commit, so a restarted portal (or a fresh
 * Worker) is warm again after the one head check and one read. One record, not one per file: on a
 * Worker every cache read and write counts against the request's subrequests, which is 50 on the
 * free plan, and a repo of 44 files read and written a file at a time is 88 of them on its own.
 * Large and binary files are listed with their size and fetched only when someone opens one.
 */

/** Bigger than this, or not text, and the body is not held. A brain's notes are a few KiB each. */
const MAX_TEXT = 512 * 1024;
/** More missing bodies than this and one tarball beats that many requests. */
const TARBALL_OVER = 25;
/**
 * More bytes than this that nobody wants, and the tarball is the wrong way in: it carries every
 * image and video, and a Worker has 128 MB to hold and unpack it in. Past that the Worker is
 * killed mid-answer, with no error to show.
 */
const DEAD_WEIGHT = 8 * 1024 * 1024;
/** Blobs, and bytes of them, per GraphQL query when text is fetched without the tarball. */
const BLOBS_PER_QUERY = 100;
const BYTES_PER_QUERY = 1024 * 1024;
/** GraphQL aliases per file-date query. */
const DATES_PER_QUERY = 80;

const BINARY =
  /\.(png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|zip|gz|tgz|tar|7z|mp[34]|m4[av]|mov|webm|ogv|oga|wav|flac|woff2?|ttf|otf|eot|psd|sketch|fig|heic|avif|wasm)$/i;

export function isTextPath(path: string, size: number): boolean {
  return size <= MAX_TEXT && !BINARY.test(path);
}

interface Entry {
  size: number;
  sha: string;
  text?: string;
  mtime?: string;
}

export interface RepoSnapshot {
  repo: string;
  /** The commit this is a picture of. */
  sha: string;
  /** When that commit was made, which is the date of anything with no date of its own. */
  date: string;
  files: Map<string, Entry>;
  dirs: Map<string, Set<string>>;
  /** True when only the paths were read, never the bodies: a product repo, for "does it exist". */
  pathsOnly: boolean;
}

/** What a refresh is doing right now, said plainly: "downloading the repository". */
export type Report = (repo: string, step: string) => void;

type Say = (step: string) => void;

export interface RefreshResult {
  ok: boolean;
  /** The head moved and the snapshot was rebuilt. */
  changed: boolean;
  error?: string;
  status?: number;
}

export class Snapshots {
  private repos = new Map<string, RepoSnapshot>();
  private inflight = new Map<string, Promise<RefreshResult>>();
  private checked = new Map<string, number>();
  /** Who wants to hear how a refresh in flight is going. Every caller that joined it. */
  private listeners = new Map<string, Set<Report>>();

  constructor(
    private kv: KeyValue,
    /** How long a head check is trusted before it is asked again. */
    private freshMs = 4_000,
    /**
     * Whether a request may wait on a refresh another request started. True under Node. False on
     * a Worker, where a request that waits on another request's fetch hangs for good: what has
     * been read is shared, a read still in flight is not.
     */
    private shareInflight = true,
  ) {}

  get(repo: string): RepoSnapshot | undefined {
    return this.repos.get(repo);
  }

  /**
   * Bring one repository up to date with GitHub, as whoever `gh` is.
   *
   * Concurrent calls for the same repository share one refresh. `force` skips the few seconds a
   * head check is trusted for, which is what a refresh button and a write both want.
   */
  refresh(
    gh: GitHub,
    repo: string,
    opts: { force?: boolean; pathsOnly?: boolean; report?: Report } = {},
  ): Promise<RefreshResult> {
    const last = this.checked.get(repo) ?? 0;
    if (!opts.force && this.repos.has(repo) && Date.now() - last < this.freshMs) {
      return Promise.resolve({ ok: true, changed: false });
    }
    const pathsOnly = opts.pathsOnly === true;
    // Unshared, a refresh is this caller's alone, and so is everything it reports.
    if (!this.shareInflight) {
      return this.load(gh, repo, pathsOnly, (step) => opts.report?.(repo, step));
    }
    if (opts.report) {
      if (!this.listeners.has(repo)) this.listeners.set(repo, new Set());
      this.listeners.get(repo)!.add(opts.report);
    }
    const running = this.inflight.get(repo);
    if (running) return running;
    const say: Say = (step) => {
      for (const report of this.listeners.get(repo) ?? []) report(repo, step);
    };
    const work = this.load(gh, repo, pathsOnly, say).finally(() => {
      this.inflight.delete(repo);
      this.listeners.delete(repo);
    });
    this.inflight.set(repo, work);
    return work;
  }

  /**
   * After a write the portal made itself: the file is in the new commit, so patching it in
   * saves fetching what we already know. The next head check confirms the sha.
   */
  patch(repo: string, path: string, text: string, sha: string, commit?: string): void {
    const snap = this.repos.get(repo);
    if (!snap) return;
    snap.files.set(path, {
      size: new TextEncoder().encode(text).length,
      sha,
      text,
      mtime: new Date().toISOString(),
    });
    addDirs(snap.dirs, path);
    if (commit) snap.sha = commit;
  }

  private async load(
    gh: GitHub,
    repo: string,
    pathsOnly: boolean,
    say: Say,
  ): Promise<RefreshResult> {
    say("checking for changes");
    const head = await gh.request<string>("GET", `repos/${repo}/commits/HEAD`, {
      accept: "application/vnd.github.sha",
      as: "text",
    });
    if (!head.ok || !head.data) {
      return { ok: false, changed: false, error: head.error, status: head.status };
    }
    this.checked.set(repo, Date.now());
    const sha = head.data.trim();
    const before = this.repos.get(repo);
    if (before && before.sha === sha && before.pathsOnly === pathsOnly) {
      say("up to date");
      return { ok: true, changed: false };
    }
    say("reading the file list");

    const next = await this.build(gh, repo, sha, pathsOnly, say, before);
    if (!next.ok) return { ok: false, changed: false, error: next.error, status: next.status };
    this.repos.set(repo, next.snap);
    return { ok: true, changed: true };
  }

  private async build(
    gh: GitHub,
    repo: string,
    sha: string,
    pathsOnly: boolean,
    say: Say,
    before?: RepoSnapshot,
  ): Promise<{ ok: true; snap: RepoSnapshot } | { ok: false; error?: string; status?: number }> {
    const [tree, commit] = await Promise.all([
      gh.request<{ tree: Array<{ path: string; type: string; size?: number; sha: string }> }>(
        "GET",
        `repos/${repo}/git/trees/${sha}?recursive=1`,
      ),
      gh.request<{ commit: { committer?: { date?: string } } }>(
        "GET",
        `repos/${repo}/commits/${sha}`,
      ),
    ]);
    if (!tree.ok) return { ok: false, error: tree.error, status: tree.status };
    const date = commit.data?.commit?.committer?.date ?? new Date().toISOString();

    const snap: RepoSnapshot = {
      repo,
      sha,
      date,
      files: new Map(),
      dirs: new Map([["", new Set()]]),
      pathsOnly,
    };
    for (const t of tree.data?.tree ?? []) {
      if (t.type === "tree") {
        addDirs(snap.dirs, `${t.path}/`);
        continue;
      }
      if (t.type !== "blob") continue; // a submodule is a pointer, not a file
      snap.files.set(t.path, { size: t.size ?? 0, sha: t.sha });
      addDirs(snap.dirs, t.path);
    }
    if (pathsOnly) return { ok: true, snap };

    // Bodies: what this process already holds, then this commit's record, then GitHub.
    const known = new Map<string, string>();
    for (const [, e] of before?.files ?? []) if (e.text !== undefined) known.set(e.sha, e.text);
    const wanted = [...snap.files].filter(([path, e]) => isTextPath(path, e.size));
    for (const [, e] of wanted) e.text = known.get(e.sha);
    let missing = wanted.filter(([, e]) => e.text === undefined);

    const key = `bodies:${repo}@${sha}`;
    if (missing.length) {
      const kept = await this.kv.get(key);
      if (kept) {
        const bodies = JSON.parse(kept) as Record<string, string>;
        for (const [, e] of missing) e.text = bodies[e.sha];
        missing = missing.filter(([, e]) => e.text === undefined);
      }
    }
    const fetched = missing.length > 0;

    let total = 0;
    for (const [, e] of snap.files) total += e.size;
    for (const [, e] of missing) total -= e.size;

    if (missing.length > TARBALL_OVER && total > DEAD_WEIGHT) {
      say(`fetching ${missing.length} files`);
      const failed = await this.texts(
        gh,
        repo,
        missing.map(([, e]) => e),
      );
      if (failed) return { ok: false, error: failed.error, status: failed.status };
    } else if (missing.length > TARBALL_OVER) {
      say("downloading the repository");
      const tgz = await gh.request<Uint8Array>("GET", `repos/${repo}/tarball/${sha}`, {
        as: "bytes",
      });
      if (!tgz.ok || !tgz.data) return { ok: false, error: tgz.error, status: tgz.status };
      const need = new Set(missing.map(([p]) => p));
      for (const t of await untargz(tgz.data, (p) => need.has(p))) {
        const e = snap.files.get(t.path);
        if (!e || !t.data) continue;
        const text = decode(t.data);
        if (text !== undefined) e.text = text;
      }
    } else if (missing.length) {
      say(`fetching ${missing.length} changed file${missing.length === 1 ? "" : "s"}`);
      await pool(missing, 8, async ([, e]) => {
        const res = await gh.request<Uint8Array>("GET", `repos/${repo}/git/blobs/${e.sha}`, {
          accept: "application/vnd.github.raw",
          as: "bytes",
        });
        if (!res.ok || !res.data) return;
        const text = decode(res.data);
        if (text !== undefined) e.text = text;
      });
    }

    // Kept only when GitHub was asked: a record read from the cache is already there. Waited for,
    // because a Worker drops a write still in flight when its request ends.
    let keeping: Promise<void> | undefined;
    if (fetched) {
      const bodies: Record<string, string> = {};
      for (const [, e] of wanted) if (e.text !== undefined) bodies[e.sha] = e.text;
      keeping = this.keep(key, bodies);
    }

    await this.dates(gh, repo, snap, say, before);
    await keeping;
    return { ok: true, snap };
  }

  /** Fill in many files' text by blob sha, in batches. Answers with the failure, if there was one. */
  private async texts(
    gh: GitHub,
    repo: string,
    entries: Entry[],
  ): Promise<{ error?: string; status?: number } | undefined> {
    const bySha = new Map<string, Entry[]>();
    for (const e of entries) bySha.set(e.sha, [...(bySha.get(e.sha) ?? []), e]);

    const batches: string[][] = [];
    let bytes = Number.POSITIVE_INFINITY;
    for (const [sha, [e]] of bySha) {
      if (bytes + e!.size > BYTES_PER_QUERY || batches.at(-1)!.length >= BLOBS_PER_QUERY) {
        batches.push([]);
        bytes = 0;
      }
      batches.at(-1)!.push(sha);
      bytes += e!.size;
    }

    type Blob = { text: string | null; isTruncated: boolean; isBinary: boolean | null } | null;
    const [owner, name] = repo.split("/");
    let failed: { error?: string; status?: number } | undefined;
    await pool(batches, 4, async (batch) => {
      if (failed) return;
      const fields = batch
        .map(
          (sha, n) => `f${n}: object(oid:"${sha}") { ... on Blob { text isTruncated isBinary } }`,
        )
        .join("\n");
      const res = await gh.graphql<{ repository: Record<string, Blob> }>(
        `query($owner:String!, $name:String!) { repository(owner:$owner, name:$name) { ${fields} } }`,
        { owner, name },
      );
      if (!res.ok) {
        failed = { error: res.error, status: res.status };
        return;
      }
      for (const [n, sha] of batch.entries()) {
        const blob = res.data?.repository?.[`f${n}`];
        if (blob?.isBinary) continue;
        let text = blob?.text ?? undefined;
        if (text === undefined || blob?.isTruncated) {
          const whole = await gh.request<Uint8Array>("GET", `repos/${repo}/git/blobs/${sha}`, {
            accept: "application/vnd.github.raw",
            as: "bytes",
          });
          text = whole.ok && whole.data ? decode(whole.data) : undefined;
        }
        if (text !== undefined) for (const e of bySha.get(sha)!) e.text = text;
      }
    });
    return failed;
  }

  /**
   * When each file last changed, which a tree does not say.
   *
   * Carried over from the last snapshot for every file whose blob is the same, and asked of
   * GitHub, in batches, only for the ones that are new or changed. Kept by commit, so a warm
   * start never asks at all.
   */
  private async dates(
    gh: GitHub,
    repo: string,
    snap: RepoSnapshot,
    say: Say,
    before?: RepoSnapshot,
  ) {
    const key = `dates:${repo}@${snap.sha}`;
    const kept = await this.kv.get(key);
    if (kept) {
      const map = JSON.parse(kept) as Record<string, string>;
      for (const [path, e] of snap.files) e.mtime = map[path];
      return;
    }

    const ask: string[] = [];
    for (const [path, e] of snap.files) {
      const prior = before?.files.get(path);
      if (prior && prior.sha === e.sha && prior.mtime) e.mtime = prior.mtime;
      else ask.push(path);
    }

    const [owner, name] = repo.split("/");
    if (ask.length) say("reading file dates");
    const batches: string[][] = [];
    for (let i = 0; i < ask.length; i += DATES_PER_QUERY) {
      batches.push(ask.slice(i, i + DATES_PER_QUERY));
    }
    await pool(batches, 4, async (batch) => {
      const fields = batch
        .map(
          (p, n) =>
            `f${n}: history(first:1, path:${JSON.stringify(p)}) { nodes { committedDate } }`,
        )
        .join("\n");
      const res = await gh.graphql<{ repository: { object: Record<string, any> } }>(
        `query($owner:String!, $name:String!, $sha:GitObjectID!) {
          repository(owner:$owner, name:$name) { object(oid:$sha) { ... on Commit { ${fields} } } }
        }`,
        { owner, name, sha: snap.sha },
      );
      const obj = res.ok ? res.data?.repository?.object : null;
      batch.forEach((path, n) => {
        const date = obj?.[`f${n}`]?.nodes?.[0]?.committedDate;
        if (date) snap.files.get(path)!.mtime = date;
      });
    });

    const map: Record<string, string> = {};
    for (const [path, e] of snap.files) if (e.mtime) map[path] = e.mtime;
    await this.keep(key, map);
  }

  /** Put a record in the cache. A cache that will not take it costs a slower start, no more. */
  private async keep(key: string, record: Record<string, string>): Promise<void> {
    await this.kv.put(key, JSON.stringify(record)).catch(() => {});
  }

  /** Every snapshot held, as one directory with a folder per repository, as a workspace has. */
  tree(dirOf: (repo: string) => string): VirtualTree {
    const byDir = () => {
      const out = new Map<string, RepoSnapshot>();
      for (const snap of this.repos.values()) out.set(dirOf(snap.repo), snap);
      return out;
    };
    return {
      file: (rel) => {
        const slash = rel.indexOf("/");
        if (slash < 0) return undefined;
        const snap = byDir().get(rel.slice(0, slash));
        const e = snap?.files.get(rel.slice(slash + 1));
        if (!snap || !e) return undefined;
        const file: VirtualFile = { size: e.size, mtime: new Date(e.mtime ?? snap.date) };
        if (e.text !== undefined) file.text = e.text;
        return file;
      },
      dir: (rel) => {
        const dirs = byDir();
        if (!rel) return [...dirs.keys()];
        const slash = rel.indexOf("/");
        const snap = dirs.get(slash < 0 ? rel : rel.slice(0, slash));
        const names = snap?.dirs.get(slash < 0 ? "" : rel.slice(slash + 1));
        return names ? [...names] : undefined;
      },
    };
  }
}

/** Register every directory on the way to `path`, and the leaf in its parent. */
function addDirs(dirs: Map<string, Set<string>>, path: string): void {
  const parts = path.split("/");
  let dir = "";
  for (let i = 0; i < parts.length; i++) {
    const name = parts[i]!;
    if (!name) break;
    if (!dirs.has(dir)) dirs.set(dir, new Set());
    dirs.get(dir)!.add(name);
    dir = dir ? `${dir}/${name}` : name;
    if (i < parts.length - 1 && !dirs.has(dir)) dirs.set(dir, new Set());
  }
}

/** UTF-8, or undefined for something that is not text after all. */
function decode(bytes: Uint8Array): string | undefined {
  if (bytes.subarray(0, 8000).includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

async function pool<T>(items: T[], size: number, work: (item: T) => Promise<void>) {
  let next = 0;
  const lanes = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await work(items[next++]!);
  });
  await Promise.all(lanes);
}
