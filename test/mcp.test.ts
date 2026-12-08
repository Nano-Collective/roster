import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { InboxItem } from "../src/lib/inbox.js";
import { type Actor, createPortal } from "../src/portal/handler.js";
import { memoryKV } from "../src/portal/kv.js";
import {
  briefText,
  handleMcp,
  listText,
  prText,
  repliesTo,
  runsText,
  TOOLS,
} from "../src/portal/mcp.js";
import { bearerOf, handleOAuth, redirectAllowed, s256 } from "../src/portal/oauth.js";
import { type AuthConfig, open } from "../src/portal/session.js";
import { serveRepos } from "./helpers/githubrepos.js";
import { makeTenant } from "./helpers/tenant.js";

/**
 * Talking to the staff from Claude: a connector signs in through the portal's own OAuth, in
 * front of GitHub, and then reaches the same routes Home uses with the person's own token.
 */

const ORIGIN = "https://roster.example";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const auth: AuthConfig = {
  clientId: "gh-client",
  clientSecret: "gh-secret",
  sessionKey: Buffer.alloc(32, 7).toString("base64"),
  allowed: async (login) => login === "ada",
};

const oauth = (path: string, init: RequestInit = {}) => {
  const req = new Request(`${ORIGIN}${path}`, init);
  return handleOAuth(req, new URL(req.url), auth, "Acme");
};

/** Every Set-Cookie on a response, as one Cookie header to send back. */
function cookies(res: Response, prior = ""): string {
  const jar = new Map(
    prior
      .split("; ")
      .filter(Boolean)
      .map((c) => c.split("=") as [string, string]),
  );
  for (const c of res.headers.getSetCookie()) {
    const [pair = ""] = c.split(";");
    const [k = "", ...v] = pair.split("=");
    jar.set(k, v.join("="));
  }
  return [...jar]
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

/** GitHub's half, as the callback asks it: the code for a token, then who the token is. */
function stubGitHub(login: string) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/login/oauth/access_token"))
      return Response.json({ access_token: "gho_ada" });
    if (url.endsWith("/user")) return Response.json({ login });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
}

/** A connector from discovery to a token, the way claude.ai goes about it. */
async function connect(login = "ada", allow = true) {
  const reg = await oauth("/oauth/register", {
    method: "POST",
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT] }),
  });
  assert.equal(reg?.status, 201);
  const { client_id } = (await reg!.json()) as { client_id: string };

  const verifier = "a-verifier-of-at-least-forty-three-characters-long-xyz";
  const q = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    code_challenge: await s256(verifier),
    code_challenge_method: "S256",
    state: "st8",
  });
  const toGitHub = await oauth(`/oauth/authorize?${q}`);
  assert.equal(toGitHub?.status, 302);
  const gh = new URL(toGitHub!.headers.get("location")!);
  assert.equal(gh.host, "github.com");
  assert.equal(gh.searchParams.get("redirect_uri"), `${ORIGIN}/auth/callback`);
  // Not the portal's own set of scopes, so a portal sign-in never revokes a connector's token.
  assert.equal(gh.searchParams.get("scope"), "repo notifications workflow read:user");
  let jar = cookies(toGitHub!);

  const restore = stubGitHub(login);
  let consent: Response | undefined;
  try {
    consent = await oauth(`/auth/callback?code=c&state=${gh.searchParams.get("state")}`, {
      headers: { cookie: jar },
    });
  } finally {
    restore();
  }
  if (consent?.status !== 200) return { consent, client_id, verifier };
  jar = cookies(consent, jar);

  const back = await oauth("/oauth/approve", {
    method: "POST",
    headers: { cookie: jar, origin: ORIGIN },
    body: new URLSearchParams({ allow: allow ? "1" : "0" }),
  });
  assert.equal(back?.status, 302);
  return { consent, back: new URL(back!.headers.get("location")!), client_id, verifier };
}

test("a connector finds where to sign in from the endpoint itself", async () => {
  const resource = (await (await oauth("/.well-known/oauth-protected-resource"))!.json()) as any;
  assert.equal(resource.resource, `${ORIGIN}/mcp`);
  assert.deepEqual(resource.authorization_servers, [ORIGIN]);
  const server = (await (await oauth("/.well-known/oauth-authorization-server"))!.json()) as any;
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
  assert.equal(server.registration_endpoint, `${ORIGIN}/oauth/register`);
});

test("signed in with GitHub and allowed, the connector gets a token that opens /mcp and nothing else", async () => {
  const { consent, back, client_id, verifier } = await connect();
  assert.match(await consent!.clone().text(), /Claude<\/b> will act as <b>ada/);
  assert.equal(back?.searchParams.get("state"), "st8");
  const code = back!.searchParams.get("code")!;

  const swap = (over: Record<string, string> = {}) =>
    oauth("/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
        ...over,
      }),
    });
  assert.equal((await swap({ code_verifier: "wrong" }))?.status, 400, "PKCE is checked");
  assert.equal((await swap({ redirect_uri: "https://evil.example/cb" }))?.status, 400);

  const tokens = (await (await swap())!.json()) as any;
  assert.equal(tokens.token_type, "Bearer");
  const bearer = (t: string) =>
    new Request(`${ORIGIN}/mcp`, { headers: { authorization: `Bearer ${t}` } });
  assert.deepEqual(await bearerOf(bearer(tokens.access_token), auth.sessionKey), {
    token: "gho_ada",
    login: "ada",
  });
  assert.equal(
    await bearerOf(bearer(tokens.refresh_token), auth.sessionKey),
    null,
    "a refresh token is not a bearer",
  );
  assert.equal(await bearerOf(bearer(code), auth.sessionKey), null, "nor is a code");
  assert.equal(
    await open(tokens.access_token, auth.sessionKey),
    null,
    "nor is any of them a portal cookie",
  );

  const refreshed = await oauth("/oauth/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id,
    }),
  });
  assert.equal(refreshed?.status, 200);
  assert.ok(((await refreshed!.json()) as any).access_token);

  // GitHub revoked the token under it: refreshing says so, rather than handing out an access
  // token every request would refuse, so the connector signs in again straight away.
  const revoked = { ...auth, allowed: async () => "no" as const };
  const req = new Request(`${ORIGIN}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id,
    }),
  });
  const dead = await handleOAuth(req, new URL(req.url), revoked, "Acme");
  assert.equal(dead?.status, 400);
  assert.equal(((await dead!.json()) as any).error, "invalid_grant");
});

test("Cancel sends the connector away with nothing", async () => {
  const { back } = await connect("ada", false);
  assert.equal(back?.searchParams.get("error"), "access_denied");
  assert.equal(back?.searchParams.get("code"), null);
});

test("somebody who is not one of the org's humans never reaches the yes page", async () => {
  const { consent } = await connect("mallory");
  assert.equal(consent?.status, 403);
});

test("only a redirect the client registered, and only https or this machine, is ever used", async () => {
  assert.ok(redirectAllowed(REDIRECT));
  assert.ok(redirectAllowed("http://localhost:6274/oauth/callback"));
  assert.ok(!redirectAllowed("http://claude.ai/cb"));
  assert.ok(!redirectAllowed("javascript:alert(1)"));

  const reg = await oauth("/oauth/register", {
    method: "POST",
    body: JSON.stringify({ redirect_uris: [REDIRECT] }),
  });
  const { client_id } = (await reg!.json()) as any;
  const q = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: "https://evil.example/cb",
    code_challenge: "x",
    code_challenge_method: "S256",
  });
  const res = await oauth(`/oauth/authorize?${q}`);
  assert.equal(res?.status, 400, "an error page, never a redirect somewhere unregistered");
});

/* ------------------------------------------------------------------ the server itself */

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "roster-mcp-"));
  await makeTenant(root, {
    org: "acme",
    staff: [{ handle: "cto", name: "Chief Technology Officer" }],
  });
  const gh = serveRepos("acme", root, ["roster-ops", "cto"]);
  const portal = createPortal({
    org: "acme",
    opsName: "roster-ops",
    kv: memoryKV(),
    root: "/@roster-mcp",
  });
  const actor: Actor = { gh, id: "ada", canWrite: true };
  const call = async (method: string, params?: unknown, id: number | null = 1) => {
    const res = await handleMcp(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          ...(id === null ? {} : { id }),
          method,
          params,
        }),
      }),
      portal,
      actor,
      "Acme",
    );
    return res.status === 202 ? null : ((await res.json()) as any);
  };
  return { call };
}

test("it says what it is and lists its tools, and a notification gets no answer", async () => {
  const { call } = await setup();
  const init = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.ok(init.result.capabilities.tools);
  assert.equal(await call("notifications/initialized", undefined, null), null);

  const list = await call("tools/list");
  assert.deepEqual(
    list.result.tools.map((t: any) => t.name),
    TOOLS.map((t) => t.name),
  );
  assert.ok(!TOOLS.some((t) => /hire|retire|upgrade/.test(t.name)), "no changing the org");
  const merge = TOOLS.find((t) => t.name === "merge")!;
  assert.deepEqual((merge.inputSchema as any).required, ["repo", "number", "said"]);
  assert.equal(merge.annotations.destructiveHint, true, "a client asks before it merges");
});

test("merge without the person's words merges nothing", async () => {
  const { call } = await setup();
  const res = await call("tools/call", {
    name: "merge",
    arguments: { repo: "acme/cto", number: 3, said: "  " },
  });
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /ask the person first/);
});

test("wait needs something to wait for", async () => {
  const { call } = await setup();
  const res = await call("tools/call", { name: "wait", arguments: {} });
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /thread|staff member/);
});

test("a brain file is read by handle or by role, and a stranger's name says who there is", async () => {
  const { call } = await setup();
  const charter = await call("tools/call", {
    name: "read_brain",
    arguments: { staff: "cto", file: "CHARTER.md" },
  });
  assert.ok(!charter.result.isError, charter.result.content[0].text);
  assert.match(charter.result.content[0].text, /Chief Technology Officer|cto/i);

  const byName = await call("tools/call", {
    name: "read_brain",
    arguments: { staff: "chief technology officer", file: "memory/INDEX.md" },
  });
  assert.ok(!byName.result.isError, byName.result.content[0].text);

  const nobody = await call("tools/call", { name: "read_brain", arguments: { staff: "cfo" } });
  assert.equal(nobody.result.isError, true);
  assert.match(nobody.result.content[0].text, /cto \(Chief Technology Officer\)/);

  const outside = await call("tools/call", {
    name: "read_brain",
    arguments: { staff: "cto", file: "../roster-ops/org.yaml" },
  });
  assert.equal(outside.result.isError, true, "only the files a brain has, nothing beside it");
});

test("the brief reads like Home: reports, what needs you with its default, requests, closed today", () => {
  const ada = { github: "ada" };
  const cto = { handle: "cto", name: "CTO", brain: "acme/cto", statusIssue: 1 };
  const text = briefText({
    reports: [
      {
        staff: cto,
        item: { repo: "acme/cto", number: 1 },
        at: "2026-10-13T12:06:36Z",
        body: "Updated 13 Oct 12:06 UTC.\n\nShipped it.",
      },
    ],
    needs: [
      {
        kind: "decision",
        item: {
          repo: "acme/cto",
          number: 7,
          title: "Pick a name",
          due: { date: "2026-10-15", action: "I'll pick Pip" },
        },
      },
      {
        kind: "merge",
        item: {
          repo: "acme/web",
          number: 9,
          title: "Fix",
          checks: "passing",
          reviewDecision: "REVIEW_REQUIRED",
        },
      },
    ],
    requests: [
      {
        item: { repo: "acme/cto", number: 8, title: "Do X", author: ada.github },
        status: "working",
      },
    ],
    closedToday: [{ item: { repo: "acme/cto", number: 6, title: "Old" }, reason: "done in #9" }],
  });
  assert.match(text, /CTO \(acme\/cto#1\):\n {2}Updated 13 Oct 12:06 UTC\.\n {2}Shipped it\./);
  assert.match(text, /Needs you \(2\)/);
  assert.match(
    text,
    /\[decision\] acme\/cto#7 "Pick a name" \(default on 2026-10-15: I'll pick Pip\)/,
  );
  assert.match(text, /\[merge\] acme\/web#9 "Fix" \(checks passing, needs your approval\)/);
  assert.match(text, /acme\/cto#8 "Do X": working/);
  assert.match(text, /acme\/cto#6 "Old": done in #9/);
});

const item = (o: Record<string, unknown>) =>
  ({
    repo: "acme/cto",
    role: "brain",
    kind: "issue",
    number: 1,
    title: "t",
    body: "",
    labels: [],
    assignees: [],
    author: "cto-bot",
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z",
    url: "",
    state: "OPEN",
    ...o,
  }) as any;

test("list_issues shows what is open, newest first, narrowed by repo, kind and label", () => {
  const items = [
    item({ number: 1, title: "old", updatedAt: "2026-11-01T00:00:00Z" }),
    item({ number: 2, title: "new", updatedAt: "2026-11-05T00:00:00Z", labels: ["decision"] }),
    item({ number: 3, title: "shut", state: "CLOSED" }),
    item({ repo: "acme/web", number: 9, kind: "pr", title: "fix", checks: "failing" }),
  ];
  const all = listText(items, { limit: 30 });
  assert.ok(all.indexOf("#2") < all.indexOf("#1"), "newest activity first");
  assert.doesNotMatch(all, /shut/, "closed ones are left out");
  assert.match(
    listText(items, { repo: "web", limit: 30 }),
    /acme\/web#9 "fix" \(PR · by cto-bot · checks failing/,
  );
  assert.doesNotMatch(listText(items, { kind: "pr", limit: 30 }), /acme\/cto/);
  assert.match(listText(items, { label: "Decision", limit: 30 }), /^- acme\/cto#2 "new"/);
  assert.match(listText(items, { limit: 1 }), /…and 2 more\./);
  assert.equal(listText(items, { repo: "nope", limit: 30 }), "Nothing open matches.");
});

test("runs reads newest first, with how it went, how long and what it cost", () => {
  const run = (o: Record<string, unknown>) =>
    ({
      id: 1,
      kind: "daily",
      url: "https://gh/run",
      status: "completed",
      conclusion: "success",
      minutes: 12,
      record: null,
      createdAt: "2026-11-01T07:00:00Z",
      ...o,
    }) as any;
  const text = runsText(
    [
      { who: "CTO", run: run({ record: { cost_usd: 1.234 } }) },
      {
        who: "CMO",
        run: run({
          kind: "mention",
          status: "in_progress",
          conclusion: null,
          createdAt: "2026-11-02T08:30:00Z",
        }),
      },
    ],
    10,
  );
  assert.equal(
    text,
    "- CMO, 2026-11-02 08:30 UTC: mention · in_progress · 12 min https://gh/run\n" +
      "- CTO, 2026-11-01 07:00 UTC: daily · success · 12 min · $1.23 https://gh/run",
  );
  assert.equal(runsText([], 10), "No runs yet.");
});

const thread = (over: Partial<InboxItem> = {}): InboxItem => ({
  repo: "acme/cto",
  role: "brain",
  kind: "issue",
  number: 7,
  title: "Ship the lobby",
  body: "",
  labels: [],
  assignees: [],
  author: "ada",
  createdAt: "2026-11-11T09:00:00Z",
  updatedAt: "2026-11-11T09:00:00Z",
  url: "",
  state: "OPEN",
  comments: [],
  events: [],
  reactions: [],
  ...over,
});

test("a wait's answer is what came after the person last spoke, even before the wait began", () => {
  const since = "2026-11-11T10:00:00Z";
  const c = (author: string, createdAt: string, body = "") => ({ author, createdAt, body });
  // Opened by them, answered before the wait: still the answer.
  assert.deepEqual(
    repliesTo(
      thread({ comments: [c("cto-bot", "2026-11-11T09:30:00Z", "done")] }),
      "ada",
      since,
    ).map((x) => x.body),
    ["done"],
  );
  // Only what follows their last comment, never their own.
  const later = thread({
    comments: [
      c("cto-bot", "2026-11-11T09:10:00Z", "old"),
      c("Ada", "2026-11-11T09:20:00Z", "and this?"),
      c("cto-bot", "2026-11-11T09:40:00Z", "new"),
    ],
  });
  assert.deepEqual(
    repliesTo(later, "ada", since).map((x) => x.body),
    ["new"],
  );
  // Somebody else's thread they have not spoken on: from when the wait began.
  const theirs = thread({ author: "cto-bot", comments: [c("cmo-bot", "2026-11-11T09:50:00Z")] });
  assert.equal(repliesTo(theirs, "ada", since).length, 0);
});

test("read_pr says where a pull request stands, and keeps a long diff short", () => {
  const item = thread({
    kind: "pr",
    title: "Lobby",
    author: "cto-bot",
    body: "Adds the lobby.",
    checks: "passing",
    mergeable: "MERGEABLE",
    reviewDecision: "REVIEW_REQUIRED",
  });
  const pr = {
    base: "main",
    head: "lobby",
    additions: 3,
    deletions: 1,
    changedFiles: 2,
    commits: [{ sha: "abc1234", subject: "lobby", author: "cto-bot" }],
    files: [
      {
        path: "a.ts",
        status: "modified",
        additions: 2,
        deletions: 1,
        patch: "@@ -1 +1 @@\n-x\n+y",
      },
      { path: "big.ts", status: "added", additions: 1, deletions: 0, patch: "+".repeat(50_000) },
    ],
  };
  const text = prText(item, pr);
  assert.match(
    text,
    /lobby into main · open · checks passing · merges cleanly · review review required/,
  );
  assert.match(text, /--- a\.ts \(modified, \+2 −1\)\n@@ -1 \+1 @@/);
  assert.match(text, /Left out[^\n]*\n- big\.ts/);
  assert.match(prText(item, pr, "big.ts"), /\+{50000}/, "one file asked for comes in full");
  assert.match(prText(item, pr, "nope.ts"), /No file nope\.ts[\s\S]*- a\.ts/);
});
