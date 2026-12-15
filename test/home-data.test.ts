import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "../src/lib/act.js";
import { askFollowUp, askHead } from "../src/lib/ask.js";
import { dueOf, fetchChanges, fetchThread } from "../src/lib/inbox.js";
import { parseTitle, shapeLive } from "../src/lib/live.js";
import { fakeGitHub } from "./helpers/fakegithub.js";

/* What Home reads that the inbox did not: a decision's default, a run's trigger, and the one
   tracker issue per pull request. */

test("a decision's default is read from the line the prompts ask for", () => {
  assert.deepEqual(
    dueOf('Ship it?\n\n**"If I hear nothing by 2026-10-09, I\'ll merge it as it is."**'),
    {
      date: "2026-10-09",
      action: "merge it as it is",
    },
  );
  assert.deepEqual(dueOf("If I hear nothing by 2026-10-09 I’ll leave it off"), {
    date: "2026-10-09",
    action: "leave it off",
  });
  assert.equal(dueOf("No default here. I'll wait."), undefined);
});

test("a run's trigger and issue come from the name its caller gave it", () => {
  assert.deepEqual(parseTitle("cto", "cto peer #12"), { trigger: "peer", issue: 12 });
  assert.deepEqual(parseTitle("cto", "cto mention #3"), { trigger: "mention", issue: 3 });
  assert.deepEqual(parseTitle("cto", "cto follow-on"), { trigger: "follow-on", issue: null });
  assert.deepEqual(parseTitle("cto", "cmo peer #12"), { trigger: "unknown", issue: null });
  // Before the callers named their runs.
  assert.deepEqual(parseTitle("cto", "CTO daily run", "CTO daily run"), {
    trigger: "daily",
    issue: null,
  });
});

test("live runs: running, finished in the last hours, and today's automatic count", () => {
  const now = Date.parse("2026-10-04T12:00:00Z");
  const run = (
    id: number,
    title: string,
    status: string,
    conclusion: string | null,
    at: string,
  ) => ({
    databaseId: id,
    displayTitle: title,
    status,
    conclusion,
    createdAt: at,
    updatedAt: at,
    url: `u${id}`,
  });
  const live = shapeLive(
    "cto",
    "acme/cto",
    [
      run(1, "cto peer #4", "in_progress", null, "2026-10-04T11:58:00Z"),
      run(2, "cto follow-on", "completed", "success", "2026-10-04T10:00:00Z"),
      run(3, "cto mention #9", "completed", "skipped", "2026-10-04T11:00:00Z"),
      run(4, "cto daily", "completed", "success", "2026-10-03T07:00:00Z"),
      run(5, "cto peer #2", "completed", "success", "2026-10-03T23:00:00Z"),
      run(6, "cto ignored #104", "queued", null, "2026-10-04T11:59:00Z"),
    ],
    6,
    now,
  );
  assert.deepEqual(
    live.running.map((r) => [r.id, r.trigger, r.issue]),
    [[1, "peer", 4]],
  );
  assert.deepEqual(
    live.finished.map((r) => r.id),
    [2],
    "yesterday's and skipped runs are not shown",
  );
  assert.equal(live.automatic, 2, "today's peer and follow-on, not yesterday's");
});

const ASK = {
  staff: { handle: "cto", name: "CTO", mention: "@cto", brain: "acme/cto" },
  pr: { repo: "acme/web", number: 161, title: "Second opinion", url: "https://x/161" },
  body: "Fix the conflicts",
};

test("a second ask about the same pull request goes on the issue already open", async () => {
  const gh = fakeGitHub([
    {
      match: /^GET search\/issues\?.*repo%3Aacme%2Fcto/,
      data: {
        items: [
          { number: 7, title: "web#16 — another one" },
          { number: 9, title: `${askHead(ASK)}Second opinion` },
        ],
      },
    },
    {
      match: /^POST repos\/acme\/cto\/issues\/9\/comments$/,
      data: { html_url: "https://github.com/acme/cto/issues/9#c1" },
    },
  ]);
  const r = await act(gh, { action: "ask", repo: "acme/cto", ask: ASK });
  assert.equal(r.url, "https://github.com/acme/cto/issues/9#c1");
  assert.ok(
    !gh.calls.some((c) => c.method === "POST" && c.path === "repos/acme/cto/issues"),
    "no second issue",
  );
  assert.match(
    askFollowUp(ASK),
    /^@cto Fix the conflicts\n\nSame as above: answer on the pull request/,
  );
});

test("with none open, an ask opens one as before", async () => {
  const gh = fakeGitHub([
    {
      match: /^GET search\/issues/,
      data: { items: [{ number: 7, title: "web#16 — another one" }] },
    },
    {
      match: /^POST repos\/acme\/cto\/issues$/,
      data: { html_url: "https://github.com/acme/cto/issues/10" },
    },
  ]);
  const r = await act(gh, { action: "ask", repo: "acme/cto", ask: ASK });
  assert.equal(r.url, "https://github.com/acme/cto/issues/10");
  const opened = gh.calls.find((c) => c.path === "repos/acme/cto/issues")!;
  assert.match(opened.body.body, /^@cto Fix the conflicts/);
});

test("a thread is read as what GitHub says it is, not what it was asked for", async () => {
  /* A #228 in a report does not say whether it is an issue or a PR. The portal asks for it
     either way, and a PR read as an issue would lose its tabs and its merge button. */
  const node = (typename: string) => ({
    __typename: typename,
    number: 228,
    title: "Stop stalls",
    body: "",
    url: "",
    state: "OPEN",
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-02T00:00:00Z",
    isDraft: false,
    mergeable: "MERGEABLE",
  });
  const gh = (n: unknown) =>
    ({
      graphql: async () => ({ ok: true, data: { repository: { issueOrPullRequest: n } } }),
    }) as any;
  const pr = await fetchThread(gh(node("PullRequest")), "o/pip-web", 228, "issue");
  assert.equal(pr.kind, "pr");
  assert.equal(pr.mergeable, "MERGEABLE");
  const issue = await fetchThread(gh(node("Issue")), "o/pip-web", 228, "pr");
  assert.equal(issue.kind, "issue");
  assert.equal(issue.mergeable, undefined);
});

test("what moved is one request while nothing has, and one more for the rows that did", async () => {
  const repos = [
    { owner: "acme", name: "cto", role: "brain" },
    { owner: "acme", name: "app", role: "product" },
  ];
  const since = "2026-10-04T12:00:00.000Z";
  const quiet = fakeGitHub([
    {
      match: /GRAPHQL .*filterBy:\{since:\$since\}/,
      data: {
        r0: {
          issues: { nodes: [] },
          pullRequests: { nodes: [{ number: 4, updatedAt: "2026-10-01T00:00:00Z" }] },
        },
        r1: { issues: { nodes: [] }, pullRequests: { nodes: [] } },
      },
    },
  ]);
  assert.deepEqual(await fetchChanges(quiet, repos, since), {
    items: [],
    overflow: false,
    failed: [],
  });
  assert.equal(quiet.calls.length, 1, "every repo in the one request");
  assert.equal(quiet.calls[0]!.vars?.n1, "app");

  const busy = fakeGitHub([
    {
      match: /GRAPHQL .*filterBy:\{since:\$since\}/,
      data: {
        r0: {
          // GitHub's `since` includes the second itself; only what is after it is news.
          issues: {
            nodes: [
              { number: 12, updatedAt: "2026-10-04T12:00:09Z" },
              { number: 11, updatedAt: since },
            ],
          },
          pullRequests: { nodes: [] },
        },
        r1: {
          issues: { nodes: [] },
          pullRequests: { nodes: [{ number: 5, updatedAt: "2026-10-04T12:00:03Z" }] },
        },
      },
    },
    {
      match: /GRAPHQL .*issueOrPullRequest/,
      data: (vars: any) => ({
        t0: {
          issueOrPullRequest: {
            __typename: "Issue",
            number: vars.k0,
            title: "A question",
            state: "OPEN",
            createdAt: "2026-10-01T00:00:00Z",
            updatedAt: "2026-10-04T12:00:09Z",
            body: "",
            comments: { totalCount: 2 },
            last: {
              nodes: [
                {
                  author: { login: "acme-cto" },
                  createdAt: "2026-10-04T12:00:09Z",
                  body: "Done. @will",
                },
              ],
            },
          },
        },
        t1: {
          issueOrPullRequest: {
            __typename: "PullRequest",
            number: vars.k1,
            title: "A fix",
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            createdAt: "2026-10-01T00:00:00Z",
            updatedAt: "2026-10-04T12:00:03Z",
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
          },
        },
      }),
    },
  ]);
  const got = await fetchChanges(busy, repos, since);
  assert.equal(busy.calls.length, 2);
  assert.deepEqual(
    got.items.map((i) => [i.repo, i.number, i.kind, i.role, i.partial]),
    [
      ["acme/cto", 12, "issue", "brain", true],
      ["acme/app", 5, "pr", "product", true],
    ],
  );
  assert.equal(got.items[0]!.lastComment?.author, "acme-cto");
  assert.deepEqual(got.items[0]!.lastComment?.mentions, ["will"]);
  assert.equal(got.items[1]!.checks, "passing");
});

test("too much moving at once says to read the whole inbox, and a repo that will not answer is named", async () => {
  const repos = [
    { owner: "acme", name: "cto", role: "brain" },
    { owner: "acme", name: "gone", role: "product" },
  ];
  const flood = fakeGitHub([
    {
      match: /GRAPHQL .*filterBy/,
      data: {
        r0: {
          issues: {
            nodes: Array.from({ length: 10 }, (_, i) => ({
              number: i + 1,
              updatedAt: "2026-10-05T00:00:00Z",
            })),
          },
          pullRequests: { nodes: [] },
        },
        r1: { issues: { nodes: [] }, pullRequests: { nodes: [] } },
      },
    },
  ]);
  const got = await fetchChanges(flood, repos, "2026-10-04T12:00:00.000Z");
  assert.equal(got.overflow, true);
  assert.equal(flood.calls.length, 1, "the rows are not asked for: the inbox will be");

  // One repo that is gone fails the request for all of them, so each is asked on its own once.
  const partial = fakeGitHub([
    {
      match: /GRAPHQL .*filterBy/,
      data: (vars: any) =>
        vars.n1 || vars.n0 === "gone"
          ? undefined
          : { r0: { issues: { nodes: [] }, pullRequests: { nodes: [] } } },
    },
  ]);
  const real = partial.graphql.bind(partial);
  partial.graphql = (async (q: string, vars: Record<string, unknown> = {}) =>
    vars.n1 || vars.n0 === "gone"
      ? { ok: false, status: 200, error: "Could not resolve to a Repository" }
      : real(q, vars)) as typeof partial.graphql;
  assert.deepEqual(await fetchChanges(partial, repos, "2026-10-04T12:00:00.000Z"), {
    items: [],
    overflow: false,
    failed: ["acme/gone"],
  });
});
