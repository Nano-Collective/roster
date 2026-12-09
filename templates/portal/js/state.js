/* Every screen's state in one object, and the URL that mirrors it.
 *
 * The URL is the state, so a refresh lands where you were and a link is shareable. Changing
 * staff or view pushes; typing in a filter replaces, so a search does not bury the back
 * button under one entry per keystroke.
 *
 * This used to be a wall of top-level `var`s in a classic script, kept as `var` on purpose
 * because a top-level `let` is not reachable as a global and the state was otherwise
 * untestable. As a module it is exported, so it is neither global nor hidden. */

export const VIEWS = [
  ["brain", "Brain"],
  ["prompt", "Prompt"],
  ["graph", "Graph"],
  ["changed", "What changed"],
  ["health", "Health"],
];

/* Memory used to be its own view. It is a surface of the brain — both manifests already
   declare `memory/` with `render: memory` — so it is now the brain's first stop, and the
   old links still land somewhere sensible. */
export const VIEW_ALIAS = { memory: "brain" };

/** Screens that belong to the org rather than to one staff member. */
export const ORG_WIDE = new Set([
  "setup",
  "home",
  "inbox",
  "prs",
  "runs",
  "org",
  "staff",
  "modules",
  "connectors",
  "routines",
  "docs",
]);

/** The two screens that read the inbox, and so share its filters and its `?t=` thread. */
const INBOXY = new Set(["inbox", "prs"]);

export const S = {
  /** The org export from /api/org. Everything the brain screens read comes off this. */
  data: null,
  /** `{login}` on a hosted portal, null on your own machine. Hosted has no setup, hire or doctor. */
  hosted: null,
  /** The signed-in GitHub login, hosted or local. Null when it could not be read. */
  me: null,
  docs: null,
  inbox: null,
  /** What you have just done to items, kept until GitHub's own answer shows it. See refresh.js. */
  settled: null,
  /** /api/runs. Kept once read: it is minutes of downloads on a cold cache. */
  runs: null,
  sync: null,
  loadedAt: null,
  /** The role whose hire list is open on the Staff screen, kept across a refresh. */
  staffOpen: null,
  /** Per staff member, what is left before they can run. See readiness.js. */
  readiness: null,

  staffHandle: null,
  /* What is waiting on you, not whose brain you read last. The org-wide screens are where a
     session starts, which is also why the Staff list below them opens folded. */
  view: "home",
  /** The inbox filter box. Brain and "what changed" keep their own, below. */
  query: "",

  /* What the brain's right pane is showing: a file path, or one of the memory pseudo-paths
     `mem:*`, `mem:<section>`, `fact:<slug>`. One key, so the URL carries either. */
  openFile: null,
  fileQuery: "",
  /** Which surfaces are unfolded in the brain navigator. Not in the URL: it is furniture. */
  openSurfaces: null,

  changedQuery: "",
  changedFilter: "",

  openDoc: null,
  /** The module page open on the Modules screen, as `<module>/<page>`. */
  moduleOpen: null,
  /** The docs search box. Its own field: the Docs screen keeps it while you read a page. */
  docQuery: "",

  /** Which kind of run the Prompt screen is showing, and which layer of it is open. */
  promptKind: "daily",
  promptOpen: null,

  /** Which org-layer file the Org screen is showing, and what it found on disk. */
  orgOpen: null,
  orgFiles: [],

  inboxFilter: "",
  inboxStaff: "",
  /** "" is open only, which is what an inbox is for. `closed` and `all` widen it. */
  inboxState: "",
  inboxOpen: null,

  applyingHash: false,
};

/* The sidebar badge counts open items, not everything loaded. Once the inbox could show
   closed work the two stopped being the same number, and a badge that says 135 when 34 things
   need you is worse than no badge. Pull requests are excluded for the same reason: they are
   Pending work's, and counting them here would bill you twice for the same pile. */
export const openCount = () =>
  (S.inbox?.items ?? []).filter((i) => i.state === "OPEN" && i.kind !== "pr").length;

/** Issues with activity you have not read, from GitHub's notifications. */
export const unreadCount = () =>
  (S.inbox?.items ?? []).filter((i) => i.unread && i.state === "OPEN" && i.kind !== "pr").length;

export const staff = () => S.data.staff.find((s) => s.handle === S.staffHandle) ?? S.data.staff[0];

/**
 * Everyone the staff answer to.
 *
 * An org can have more than one. `humans` is the list the export sends now; `human` is what a
 * portal whose server predates the list sends, and falling back to it is what keeps the page
 * working across the upgrade rather than showing an org with nobody in it.
 */
export const humansOf = () =>
  S.data?.humans?.length ? S.data.humans : S.data?.human?.github ? [S.data.human] : [];

/** Whether a login is one of them. Assignment to any of them is assignment to "us". */
export const isHuman = (login) =>
  !!login &&
  humansOf().some((h) => String(h.github ?? "").toLowerCase() === String(login).toLowerCase());

/** What to call them collectively, for a filter label or a count. */
export const humanLabel = () => {
  const humans = humansOf();
  if (!humans.length) return "you";
  if (humans.length === 1) return humans[0].name ?? humans[0].github ?? "you";
  return humans.map((h) => h.name ?? h.github).join(" or ");
};

export function readHash() {
  const raw = (location.hash || "").replace(/^#\/?/, "");
  if (!raw) return null;
  const [path, qs] = raw.split("?");
  const [handle, view] = path.split("/");
  const p = new URLSearchParams(qs || "");
  return {
    handle,
    view,
    q: p.get("q") || "",
    f: p.get("f") || null,
    k: p.get("k") || "",
    x: p.get("x") || "",
    s: p.get("s") || "",
    w: p.get("w") || "",
    t: p.get("t") || null,
    p: p.get("p") || null,
  };
}

export function writeHash(push) {
  if (S.applyingHash) return;
  if (!S.staffHandle && !ORG_WIDE.has(S.view)) return;
  const params = new URLSearchParams();
  const q =
    S.view === "brain"
      ? S.fileQuery
      : S.view === "changed"
        ? S.changedQuery
        : S.view === "docs"
          ? S.docQuery
          : S.query;
  if (q) params.set("q", q);
  if (S.view === "brain" && S.openFile) params.set("f", S.openFile);
  if (S.view === "docs" && S.openDoc) params.set("p", S.openDoc);
  if (S.view === "org" && S.orgOpen) params.set("f", S.orgOpen);
  if (S.view === "modules" && S.moduleOpen) params.set("f", S.moduleOpen);
  if (S.view === "prompt") {
    if (S.promptKind !== "daily") params.set("k", S.promptKind);
    if (S.promptOpen) params.set("f", S.promptOpen);
  }
  if (INBOXY.has(S.view)) {
    if (S.inboxFilter) params.set("s", S.inboxFilter);
    if (S.inboxStaff) params.set("w", S.inboxStaff);
    if (S.inboxState) params.set("x", S.inboxState);
    if (S.inboxOpen) {
      params.set("t", S.inboxOpen.repo + "#" + S.inboxOpen.number + ":" + S.inboxOpen.kind);
    }
  }
  const qs = params.toString();
  const next = "#/" + (S.staffHandle ?? "-") + "/" + S.view + (qs ? "?" + qs : "");
  if (location.hash === next) return;
  if (history.pushState) history[push ? "pushState" : "replaceState"](null, "", next);
  else location.hash = next;
}

export function applyHash() {
  const h = readHash();
  if (!h) return false;
  const known = S.data.staff.some((s) => s.handle === h.handle);
  if (known) S.staffHandle = h.handle;
  const asked = VIEW_ALIAS[h.view] ?? h.view;
  if (ORG_WIDE.has(asked) || VIEWS.some(([id]) => id === asked)) S.view = asked;

  if (S.view === "brain") {
    S.fileQuery = h.q;
    S.openFile = h.f;
  } else if (S.view === "changed") {
    S.changedQuery = h.q;
  } else if (S.view === "docs") {
    S.docQuery = h.q;
  } else {
    S.query = h.q;
  }

  if (S.view === "docs") S.openDoc = h.p;
  if (S.view === "org") S.orgOpen = h.f;
  if (S.view === "modules") S.moduleOpen = h.f;

  if (S.view === "prompt") {
    S.promptKind = h.k || "daily";
    S.promptOpen = h.f;
  }

  if (INBOXY.has(S.view)) {
    S.inboxFilter = h.s;
    S.inboxStaff = h.w;
    S.inboxState = h.x;
    if (h.t) {
      const [repoNum, kind] = h.t.split(":");
      const [repo, number] = repoNum.split("#");
      S.inboxOpen = { repo, number: Number(number), kind: kind === "pr" ? "pr" : "issue" };
    }
  }
  return known;
}
