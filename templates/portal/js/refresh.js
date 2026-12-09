/* Re-reading the world, and saying so.
 *
 * Everything is read from disk per request, so a refresh is just re-fetching. Without it a
 * run that lands while the page is open stays invisible until a reload, which is what made
 * the diffs look days old.
 *
 * Its own module because both the shell and the inbox need it, and importing the shell from
 * a view would make the module graph a ring. */

import { getInbox, getOrg, getSync } from "./api.js";
import { $, ago, el, esc } from "./dom.js";
import { render } from "./router.js";
import { isFor, sortHome } from "./homesort.js";
import { checkAll, forgetReadiness } from "./readiness.js";
import { humansOf, openCount, S, unreadCount } from "./state.js";

/**
 * The inbox, fetched at most once at a time.
 *
 * Two things want it the moment the page opens: the sidebar, which counts what is waiting on
 * you, and the Inbox screen, if that is where the URL landed. Both used to ask separately, and
 * the second one paid a second round trip through every repo on GitHub to learn what the first
 * was already finding out.
 *
 * So the request is shared. `force` always goes to GitHub — it is the refresh button — and
 * everything else takes whatever is in flight or already loaded.
 */
let inflight = null;
/* Reads are numbered, and an older one never replaces a newer one. A read takes seconds, so one
   that set off before a press could land after the read that press asked for, and put back what
   the press had just dealt with. */
let asks = 0;
let landed = 0;

export function ensureInbox(force) {
  if (!force && S.inbox) return Promise.resolve(S.inbox);
  if (!force && inflight) return inflight;
  const n = ++asks;
  const asked = getInbox(force)
    .then((data) => {
      if (inflight === asked) inflight = null;
      if (n < landed) return S.inbox ?? data;
      landed = n;
      S.inbox = resettle(data);
      return data;
    })
    .catch((err) => {
      if (inflight === asked) inflight = null;
      throw err;
    });
  inflight = asked;
  return asked;
}

/**
 * What you have just done to an item, kept until GitHub's own answer shows it.
 *
 * A press changes one thing that is known: it is closed, merged, approved, or the last word on
 * it is yours. The item here is changed at once, so every repaint has it right. But the next
 * read of the inbox can still be from before the press: one already on its way, or GitHub
 * answering from a copy that has not caught up. That read used to replace the item with the old
 * one, and something you had dealt with came back to Needs you. So each change is kept with the
 * `updatedAt` the item had before it, and made again to any read that still has that
 * `updatedAt`. Once GitHub shows the item has moved, its answer stands.
 */
const refOf = (item) => item.repo + "#" + item.number;
const settled = () => (S.settled ??= new Map());

export function settle(item, changes) {
  const key = refOf(item);
  const held = settled().get(key);
  settled().set(key, { was: held?.was ?? item.updatedAt, changes: { ...held?.changes, ...changes } });
  const current = (S.inbox?.items ?? []).find((i) => refOf(i) === key);
  if (current) Object.assign(current, changes);
  if (current !== item) Object.assign(item, changes);
}

function resettle(data) {
  for (const [key, { was, changes }] of settled()) {
    const item = (data.items ?? []).find((i) => refOf(i) === key);
    if (item && item.updatedAt === was) Object.assign(item, changes);
    else settled().delete(key);
  }
  return data;
}

/**
 * The two sidebar counts, wherever they are asked for.
 *
 * They live here rather than on the Inbox screen because they are the shell's, and because the
 * whole point of this pass is that they are right before anybody has opened that screen. While
 * the first fetch is out they show a placeholder rather than nothing: an empty badge reads as
 * "zero", and zero is a different claim from "still counting".
 */
export function stampCounts() {
  const waiting = !S.inbox;
  for (const [sel, n] of [
    ["#homecount", needsCount],
    ["#inboxcount", openCount],
    ["#unreadcount", unreadCount],
  ]) {
    const slot = document.querySelector(sel);
    if (!slot) continue;
    slot.textContent = waiting ? "" : String(n());
    slot.classList.toggle("wait", waiting);
  }
}

/**
 * Count what is waiting on you without opening the screen that lists it.
 *
 * The badges used to fill in only once something else caused a render with an inbox loaded,
 * which in practice meant "after you visit the Inbox". A sidebar that says nothing until you
 * look at it is not a sidebar.
 */
/** What Home's "Needs you" holds, for the sidebar. */
function needsCount() {
  if (!S.inbox || !S.data) return 0;
  return sortHome(S.inbox.items ?? [], S.data.staff, humansOf(), S.live?.staff ?? []).needs.filter(
    (e) => isFor(e, S.me),
  ).length;
}

export function countInBackground() {
  stampCounts();
  return ensureInbox(false)
    .then(stampCounts)
    .catch(() => stampCounts());
}

export async function refreshAll(soft) {
  const bar = $("#refreshall");
  bar?.classList.add("spin");
  try {
    // Pull first. The portal reads the working tree, so a run that has landed on GitHub is
    // invisible here until the checkout catches up.
    S.sync = await getSync();
    S.data = await getOrg();
    S.inbox = null; // the inbox re-fetches itself on next paint
    inflight = null;
    landed = asks; // a read already out is from before the sync
    S.loadedAt = new Date();
    // A step may have been finished since: a first run, a credential added on another machine.
    forgetReadiness();
    checkAll(() => !soft && render());
    if (!soft) render();
    stampLoaded();
    // The badges are now claiming a count from before the sync. Re-ask, and say so meanwhile.
    countInBackground();
  } finally {
    bar?.classList.remove("spin");
  }
}

/**
 * The same thing, for coming back to the tab.
 *
 * Asked for by a focus event rather than by a person, so it has to earn every visible effect.
 * A full refresh drops the inbox, which sends the next paint to GitHub for four seconds and
 * throws away whatever was on screen — including a half-written issue. Almost every focus
 * finds nothing new, so this one syncs, looks, and only then does any of that.
 */
export async function refreshQuietly() {
  const bar = $("#refreshall");
  bar?.classList.add("spin");
  try {
    S.sync = await getSync();
    const data = await getOrg();
    const changed = shape(data) !== shape(S.data);
    S.data = data;
    S.loadedAt = new Date();
    stampLoaded();
    // Something landed in a checkout: the inbox is stale too, and the screen should say so.
    if (changed || (S.sync?.results ?? []).some((r) => r.pulled)) {
      S.inbox = null;
      inflight = null;
      landed = asks;
      render();
      countInBackground();
    }
  } finally {
    bar?.classList.remove("spin");
  }
}

/** The export minus its timestamp, which is stamped per request and always differs. */
function shape(data) {
  if (!data) return "";
  const { generatedAt, ...rest } = data;
  return JSON.stringify(rest);
}

export function stampLoaded() {
  const s = $("#loaded");
  if (s && S.loadedAt) s.textContent = "data " + ago(S.loadedAt.toISOString());
}

/* A repo that could not be fast-forwarded is the difference between "nothing happened
   today" and "something happened and you cannot see it", so it is said out loud. */
export function syncNotice() {
  const stuck = (S.sync?.results ?? []).filter((r) => r.skipped || r.error || r.behind > 0);
  if (!stuck.length) return null;
  const d = el("div", { className: "notice" });
  const lines = el("div");
  lines.innerHTML = stuck
    .map(
      (r) =>
        "<b>" + esc(r.dir) + "</b> " +
        (r.error
          ? "could not sync: " + esc(r.error)
          : r.skipped === "dirty"
            ? "is " + r.behind + " behind and has uncommitted changes, so it was not pulled. " +
              "Commit or stash them, then pull."
            : r.skipped === "diverged"
              ? "has diverged (" + r.ahead + " ahead, " + r.behind + " behind). " +
                "Push or rebase it by hand: a merge is not this button's to make."
              : r.skipped === "no-remote"
                ? "has no remote"
                : "is " + r.behind + " behind"),
    )
    .join("<br>");
  d.append(lines);

  /* The same conservative pull `roster portal` runs on a refresh, on demand: fetch, and pull
     only what is clean and fast-forward. It is here because the answer to "commit those and
     pull" should not be to reload the page and hope. */
  const status = el("span", { className: "meta" });
  const pull = el("button", { className: "ghbtn", textContent: "Pull now" });
  pull.onclick = async () => {
    pull.disabled = true;
    status.textContent = "pulling…";
    status.className = "meta";
    S.sync = await getSync();
    const pulled = (S.sync?.results ?? []).filter((r) => r.pulled);
    // Anything that landed is on disk now, so the export and the inbox are both behind it.
    if (pulled.length) await refreshAll(false);
    else {
      pull.disabled = false;
      status.textContent = "nothing could be pulled";
      render();
    }
  };
  d.append(el("div", { className: "row", style: "margin-top:10px" }, [pull, status]));
  return d;
}
