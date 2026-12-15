/* Re-reading the world, and saying so.
 *
 * Everything is read from disk per request, so a refresh is just re-fetching. Without it a
 * run that lands while the page is open stays invisible until a reload, which is what made
 * the diffs look days old.
 *
 * Its own module because both the shell and the inbox need it, and importing the shell from
 * a view would make the module graph a ring. */

import { getInbox, getInboxChanges, getOrg, getSync } from "./api.js";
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
      fullAt = Date.now();
      cursor = newest(data.items, Date.parse(data.fetchedAt ?? "") - 60_000 || Date.now() - 60_000);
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

/* ------------------------------ watching it ------------------------------ */

/**
 * The inbox, kept current while the page is open.
 *
 * Reading it is a query per repo and seconds of waiting, so it used to be read when something
 * asked: a refresh, a run ending, coming back to the tab. A reply that arrived in between sat
 * on GitHub until one of those happened, and each of them emptied the screen to do it.
 *
 * So the page looks instead. Every few seconds it asks only what moved since the newest thing
 * it holds, which is one cheap request, and puts those rows into the inbox it already has.
 * Whoever is on screen is told which threads changed and repaints only that. Nothing is asked
 * while the tab is hidden, and a look that fails waits longer before the next.
 */
const LOOK = 8_000;
const LOOK_MAX = 60_000;
/** A look goes back this far past the newest row held: GitHub's lists can lag each other. */
const OVERLAP = 20_000;
/** Away from Home, which re-reads on its own clock, how old the whole inbox may get. */
const FULL_STALE = 300_000;
let cursor = 0;
let fullAt = 0;
let looking = false;
let lookEvery = LOOK;
let lookTimer = null;
let watching = false;

const newest = (items, floor) =>
  (items ?? []).reduce((at, i) => Math.max(at, Date.parse(i.updatedAt) || 0), floor);

/* One listener per place that draws the inbox, by name, so a screen drawn again replaces the
   one it was drawn over rather than joining it. Each is told which threads changed, as a set
   of `repo#number`, or null when the whole inbox was read again. */
const listeners = new Map();
export function onInboxChange(name, fn) {
  listeners.set(name, fn);
}
function tell(changed) {
  stampCounts();
  for (const fn of listeners.values()) {
    try {
      fn(changed);
    } catch {
      // One screen failing to repaint must not stop the others hearing.
    }
  }
}

/**
 * Put rows that moved into the inbox already held, and say which ones were news.
 *
 * The item is changed where it is rather than replaced: an open thread and its buttons hold
 * it. A thread that had been read whole keeps its conversation on screen and is marked partial
 * again, so it is read again rather than trusted.
 */
function mergeChanges(rows) {
  const changed = new Set();
  const items = S.inbox.items;
  for (const row of rows ?? []) {
    const key = refOf(row);
    const old = items.find((i) => refOf(i) === key);
    cursor = Math.max(cursor, Date.parse(row.updatedAt) || 0);
    // A press may have moved the date on the item here; what GitHub last said is kept beside it.
    const held = settled().get(key)?.was ?? old?.updatedAt;
    if (old && held === row.updatedAt) continue;
    changed.add(key);
    if (!old) {
      items.push(row);
      continue;
    }
    const whole = old.partial ? {} : { body: old.body, events: old.events, comments: old.comments, reactions: old.reactions };
    Object.assign(old, row, whole, { unread: row.unread ?? old.unread });
  }
  if (changed.size) {
    items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    resettle(S.inbox);
  }
  return changed;
}

/** Look once, now. Skipped while hidden, before the first read, or while a read is out. */
export async function lookNow() {
  if (looking || inflight || !S.inbox || globalThis.document?.hidden === true) return;
  looking = true;
  const at = landed;
  try {
    if (S.view !== "home" && Date.now() - fullAt > FULL_STALE) {
      await ensureInbox(true);
      tell(null);
      return;
    }
    const data = await getInboxChanges(new Date(cursor - OVERLAP).toISOString());
    if (data?.error) throw new Error(data.error);
    // The whole inbox was read while this was out, and is newer than what this found.
    if (at !== landed || !S.inbox) return;
    if (data.overflow) {
      await ensureInbox(true);
      tell(null);
    } else {
      const changed = mergeChanges(data.items);
      if (data.fetchedAt) S.inbox.fetchedAt = data.fetchedAt;
      if (changed.size) tell(changed);
    }
    lookEvery = LOOK;
  } catch {
    lookEvery = Math.min(lookEvery * 2, LOOK_MAX);
  } finally {
    looking = false;
  }
}

function lookLater() {
  clearTimeout(lookTimer);
  lookTimer = setTimeout(() => lookNow().finally(lookLater), lookEvery);
  // Under the tests' Node shim a timer must not hold the process open.
  lookTimer?.unref?.();
}

/** Start looking. Called once at boot; calling it again changes nothing. */
export function watchInbox() {
  if (watching) return;
  watching = true;
  globalThis.document?.addEventListener?.("visibilitychange", () => {
    if (globalThis.document.hidden) clearTimeout(lookTimer);
    else lookNow().finally(lookLater);
  });
  lookLater();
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
    /* The inbox is read again alongside, and what is on screen stays there until it lands.
       It used to be dropped here, so every refresh was seconds of placeholders where the
       inbox had been, to show what was mostly the same inbox. A read that fails leaves the
       old one up; a first read that fails is said by the screen that asked for it. */
    const inbox = ensureInbox(true).catch(() => {});
    // Pull first. The portal reads the working tree, so a run that has landed on GitHub is
    // invisible here until the checkout catches up.
    S.sync = await getSync();
    S.data = await getOrg();
    await inbox;
    S.loadedAt = new Date();
    // A step may have been finished since: a first run, a credential added on another machine.
    forgetReadiness();
    checkAll(() => !soft && render());
    if (!soft) render();
    stampLoaded();
    stampCounts();
  } finally {
    bar?.classList.remove("spin");
  }
}

/**
 * The same thing, for coming back to the tab.
 *
 * Asked for by a focus event rather than by a person, so it has to earn every visible effect.
 * A repaint throws away whatever was on screen, including a half-written issue. Almost every
 * focus finds nothing new, so this one syncs, looks, and only then repaints.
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
      render();
      // What is on screen stays while it is read again, and only what moved is repainted.
      ensureInbox(true)
        .then(() => tell(null))
        .catch(() => {});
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
