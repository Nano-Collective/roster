/* Everything the page asks the local server for, in one place. */

const json = async (url) => {
  const res = await fetch(url, { cache: "no-store" });
  // A hosted portal whose sign-in has lapsed: the page itself is the sign-in screen.
  if (res.status === 401) location.reload();
  return res.json();
};

/** Who is signed in to a hosted portal, or null on your own machine, where nobody signs in. */
export const getSession = () =>
  fetch("/api/session", { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);

export const getOrg = () => json("/api/org");

/**
 * The org, for the first load, saying what it is doing as it goes: `onStep(repo, step)` for each
 * line the server streams, then the org itself. Anything that is not a stream (the setup answer,
 * an older server) is read as plain JSON, so this is never worse than getOrg.
 *
 * A hosted portal can be cut off part way through a cold start, and the stream then stops with
 * neither the org nor an error. What it had read by then is kept, so asking again gets further:
 * it is what pressing reload did. An error the server did send is an answer, and is not retried.
 */
export async function getOrgWithProgress(onStep) {
  for (let attempt = 0; attempt < ORG_ATTEMPTS; attempt++) {
    const org = await streamOrg(onStep);
    if (org) return org;
  }
  throw new Error("The org did not arrive. Reload to try again.");
}

const ORG_ATTEMPTS = 3;

/** One go at the stream: the org, or null when it was cut off before the org came. */
async function streamOrg(onStep) {
  const res = await fetch("/api/org?progress=1", { cache: "no-store" });
  if (res.status === 401) location.reload();
  const type = String(res.headers?.get?.("content-type") ?? "");
  if (!type.includes("ndjson") || !res.body?.pipeThrough) return res.json();
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    // A dropped connection either ends the stream or fails the read. Both are a cut-off.
    const { done, value } = await reader.read().catch(() => ({ done: true }));
    if (done) return null;
    buf += value;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.org) return msg.org;
      if (msg.error) throw new Error(msg.error);
      onStep(msg.repo, msg.step);
    }
  }
}

export const getDocs = () => json("/api/docs");

/** Connectors: the catalogue, what this org has, and whether each one's key is stored. */
export const getConnectors = () => json("/api/connectors");

/** Modules: every one in the ops repo, which are on, whose, and how their jobs last went. */
export const getModules = () => json("/api/modules");
/** One module's page: its blocks and the data files they read, or a custom page and its files. */
export const getModulePage = (mod, page) =>
  json("/api/modules/page?m=" + encodeURIComponent(mod) + "&p=" + encodeURIComponent(page));
export const getInbox = (force) => json("/api/inbox" + (force ? "?refresh=1" : ""));
/** The rows that moved after `since`, or `overflow` when too much did to list. */
export const getInboxChanges = (since) =>
  json("/api/inbox/changes?since=" + encodeURIComponent(since));
export const getSync = () => json("/api/sync").catch(() => null);

/** Every staff member's recent runs and 30-day spend. Online only; offline it says so. */
export const getRuns = (force) => json("/api/runs" + (force ? "?refresh=1" : ""));

/** Who is running now, what started it, and what finished in the last few hours. Never cached. */
export const getLive = () => json("/api/live");

/** The repos org.yaml lists. Off disk, so the new-issue form does not wait on the inbox. */
export const getRepos = () => json("/api/repos");

/** What one repo's labels actually are, so they can be offered rather than typed. */
export const getLabels = (repo) => json("/api/labels?repo=" + encodeURIComponent(repo));

/** Full-text across the docs. Titles are not enough: what you want is usually a paragraph. */
export const searchDocs = (q) => json("/api/docsearch?q=" + encodeURIComponent(q));

/** Every file in the org layer that the portal may write, off disk rather than hardcoded. */
export const getOrgLayer = () => json("/api/orglayer");

export const getDoc = (page) =>
  fetch("/api/doc?page=" + encodeURIComponent(page), { cache: "no-store" }).then((r) => r.text());

export const fileUrl = (path) => "/api/file?path=" + encodeURIComponent(path);
export const getFile = (path) => fetch(fileUrl(path)).then((r) => r.text());

export const getThread = (repo, number, kind) =>
  json(
    "/api/thread?repo=" + encodeURIComponent(repo) + "&number=" + number + "&kind=" + kind,
  );

/** A pull request's commits and its diff. Asked for on the Files or Commits tab, not before. */
export const getPr = (repo, number) =>
  json("/api/pr?repo=" + encodeURIComponent(repo) + "&number=" + number);

export const diffUrl = (dir, sha, path) =>
  "/api/diff?dir=" + encodeURIComponent(dir) + "&sha=" + encodeURIComponent(sha) +
  (path ? "&path=" + encodeURIComponent(path) : "");

/* Writes need a POST with a custom header, which is what stops a random page in the
   browser from reaching this server. */
export async function post(payload, url = "/api/act") {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-roster": "1" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    // The body travels with the error: a refusal often carries the next step, like a link.
    const err = new Error(data.error || "failed with " + res.status);
    err.data = data;
    throw err;
  }
  return data;
}

/**
 * Put a file in the repo an issue lives in, and get back the path and the link.
 *
 * Read here rather than posted as a form because everything else on this server speaks JSON,
 * and a file small enough to belong in a repo is small enough to base64.
 */
export async function upload(repo, file) {
  const data = await new Promise((ok, no) => {
    const r = new FileReader();
    r.onerror = () => no(new Error("could not read " + file.name));
    // A data URL is "data:<type>;base64,<payload>"; only the payload travels.
    r.onload = () => ok(String(r.result).split(",")[1] ?? "");
    r.readAsDataURL(file);
  });
  return post({ repo, name: file.name, data }, "/api/upload");
}

/* ------------------------------- setup and authoring ------------------------------- */

export const getSetup = () => json("/api/setup/status");

export const planTenant = (params) =>
  json("/api/setup/plan?" + new URLSearchParams(params).toString());

export const createTenant = (params) => post(params, "/api/setup/apply");

/** The copyable prompt, with every file it refers to carried inside it. */
export const getBrief = (kind, staff, example, about) =>
  json(
    "/api/brief?kind=" + encodeURIComponent(kind) +
      (staff ? "&staff=" + encodeURIComponent(staff) : "") +
      (example ? "&example=" + encodeURIComponent(example) : "") +
      (about ? "&about=" + encodeURIComponent(about) : ""),
  );

/** The worked charter that matches a staff member, with the business's name in it. */
export const getCharterExample = (staff) =>
  json("/api/charter-example?staff=" + encodeURIComponent(staff));

/** Whether a staff member's App secrets are set and a daily run has succeeded. Online only. */
export const getStaffProgress = (staff, fresh) =>
  json("/api/staff/progress?staff=" + encodeURIComponent(staff) + (fresh ? "&fresh=1" : ""));

/** Parse what came back from the model. Reads only: saving is a second, deliberate step. */
export const parsePaste = (kind, staff, answer) =>
  fetch("/api/paste", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind, staff, answer }),
  }).then((r) => r.json());

/* `base` is the text the edit started from, when the page knows it. The save is refused if the
   file has moved on since, rather than quietly overwriting somebody else's change. */
export const saveFile = (path, text, message, base) =>
  post({ path, text, message, base }, "/api/save");

/** The scan every checklist is derived from. */
export const getDoctor = (offline) => json("/api/doctor" + (offline ? "?offline=1" : ""));

/** Those findings as one brief for a coding agent, plus the split into who can do what. */
export const getFix = (offline) => json("/api/fix" + (offline ? "?offline=1" : ""));

export const listRepos = (org) => json("/api/setup/repos?org=" + encodeURIComponent(org));
/** Commits org.yaml and pushes, as every other write here does. */
export const addRepo = (name, role, visibility) =>
  post({ name, role, visibility }, "/api/setup/add-repo");
export const startApp = (staff, scope) => post({ staff, scope }, "/api/setup/app");
export const appResult = (state) => json("/api/setup/app-result?state=" + encodeURIComponent(state));

/** Does this org already run roster. "Create" and "join" are different answers. */
export const checkOrg = (org) => json("/api/setup/check-org?org=" + encodeURIComponent(org));
export const joinOrg = (org) => post({ org }, "/api/setup/join");

/** The ops repo's Actions access: read it, or ask the server to set it. */
export const getAccess = () => json("/api/setup/access");
export const setAccess = () => post({}, "/api/setup/access");

/** Where the agent credential goes, and storing it. The value only ever travels in a POST. */
export const getCredential = () => json("/api/setup/credential");
export const storeCredential = (value, repoSecrets) =>
  post({ value, repoSecrets }, "/api/setup/credential");

/** One daily run, now, and where it has got to. */
export const startRun = (staff) => post({ staff }, "/api/run/start");
export const runStatus = (staff, id) =>
  json("/api/run/state?staff=" + encodeURIComponent(staff) + "&id=" + encodeURIComponent(id));
