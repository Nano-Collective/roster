/* The inbox: everything open across the org, and the thread beside it. */

import { getLabels, getPr, getThread, post, upload } from "../api.js";
import { askText, askYes } from "../dialog.js";
import { ago, el, esc, markCurrent, skeleton } from "../dom.js";
import { icon, iconHTML, staffIcon } from "../icons.js";
import { mdlite } from "../md.js";
import { attachMentions } from "../mention.js";
import { canRun } from "../readiness.js";
import { ensureInbox, onInboxChange, refreshAll, settle as settleInbox, stampCounts } from "../refresh.js";
import { humanLabel, humansOf, isHuman, S, writeHash } from "../state.js";
import { renderDiff } from "./changed.js";

/* The labels roster itself creates, and what each one means about urgency. Everything else is
   the org's own vocabulary and stays plain: colouring a word this file has never heard of
   would be guessing. */
const LABEL_TONE = {
  decision: "hot", blocked: "hot", review: "warm", submit: "warm",
  idea: "cool", build: "cool", setup: "cool", data: "cool",
};

/**
 * A label's tone.
 *
 * `roster hire` puts a label on every tracker named after the human's marker, so "this is on a
 * person" is a label like `will` or `sam` — it used to be spelled `will` in the map above,
 * which coloured exactly one org's and left every other org's looking like an ordinary tag.
 * It comes off org.yaml now, so it is right wherever this runs.
 */
export function tone(label) {
  if (LABEL_TONE[label]) return LABEL_TONE[label];
  const name = String(label).toLowerCase();
  return humansOf().some(
    (h) => String(h.marker ?? "").toLowerCase() === name ||
      String(h.github ?? "").toLowerCase() === name,
  )
    ? "hot"
    : "";
}

/**
 * The staff member this repo is the tracker for, or null.
 *
 * A staff member's caller workflow lives in their own brain repo and gates on their `@handle`
 * appearing there. So a mention is a mechanism in exactly one repository per person, and
 * decoration in every other — including the product repos, where the pull requests are.
 *
 * That asymmetry is invisible on the page otherwise: the reply box takes `@cto` anywhere and
 * posts it anywhere, and the difference between "asked the CTO" and "typed their name" is a
 * workflow file in another repository. This is what the two things below use to say so.
 */
function listener(repo) {
  return S.data.staff.find((s) => s.brain && s.brain === repo) ?? null;
}

/** The handles mentioned in some text, as staff members. */
function mentioned(text) {
  const said = String(text ?? "");
  return S.data.staff.filter((s) => {
    const at = String(s.mention ?? "@" + s.handle);
    return new RegExp("(^|\\s)" + at.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(\\s|$)", "i").test(said);
  });
}

/** Half-written replies, by thread, for as long as the page is open. */
const DRAFTS = new Map();

/** A pull request's commits and diff, once fetched. Same lifetime, same reason. */
const PRS = new Map();

/* Bookkeeping. Real history, worth being able to see, but not what you opened the thread
   to read — so a run of it folds away. */
const QUIET = new Set([
  "labeled", "unlabeled", "assigned", "unassigned", "renamed",
  "review-requested", "ready-for-review",
]);

/* Whose work an item is. The inbox is org-wide, so without this the CTO's product PRs and
   the CMO's are one undifferentiated list — which is the complaint.
   In descending order of confidence: it lives in their brain, their own app wrote it, a peer
   addressed it to them with a from-<handle> label, it is assigned to their app, or the
   shared public identity wrote it in a repo they work in.
   That last one matches both of them on purpose. Both agents push through the same robot, so
   the honest answer is "one of these two" — better than hiding real work behind a filter. */
export function belongsTo(item, s) {
  if (!s) return true;
  if (item.repo === s.brain) return true;
  const solo = s.soloBots ?? [];
  if (solo.includes(item.author)) return true;
  if ((item.labels ?? []).some((l) => l === "from-" + s.handle || l === s.handle)) return true;
  if ((item.assignees ?? []).some((a) => solo.includes(a))) return true;
  if ((s.sharedBots ?? []).includes(item.author) && (s.worksIn ?? []).includes(item.repo)) return true;
  return false;
}

/* Threads read so far, by repo#number, kept for the session. Each is reused while its
   updatedAt matches the list's, so a thread is fetched again only when it has changed, or once
   the signed links to its images (good for five minutes) are about to run out. */
const THREADS = new Map();
const THREAD_AT = new Map();
const THREAD_FRESH = 4 * 60_000;

/* The action row each thread has on screen now, and what it is in the middle of.

   A merge is seconds of GitHub, and the thread can be drawn again meanwhile: the inbox it came
   from is re-read under an open sheet, or the thread finishes loading. The press used to write
   its answer into the row it started from, which by then was off screen, so the new row said
   "Merge" with nothing beside it and a refusal was never seen. Answers go to whichever row is
   current, and a row drawn mid-press starts out busy. */
const ROWS = new Map();
const BUSY = new Map();

export const viewInbox = (m) => inboxScreen(m, {});

/**
 * The same screen, scoped to pull requests.
 *
 * Its own place in the sidebar because open PRs are a different question from an inbox: an
 * inbox is what is waiting on you, and a PR is work that is finished and waiting on a merge.
 * Everything else — the threads, the reactions, the commits and the diff — is the one
 * implementation, because a PR is a thread with more on it and not a second kind of screen.
 */
export const viewPrs = (m) => inboxScreen(m, { prs: true });

/**
 * One thread, drawn into `host` on its own: the header, its actions, the reply box and the
 * conversation, with no list beside it. Home opens a card this way, in a side sheet.
 *
 * It is the same screen as Trackers, built off-page, with only its viewer kept. Replying,
 * closing and merging repaint a list nobody can see and then reopen this thread, which is
 * what they do on Trackers too.
 */
export function threadInto(host, ref) {
  /* Read fresh. Home can be minutes behind GitHub, and the reason to open something is usually
     to read the reply that made its row change. Reading it again also brings the row up to
     date, so Home is right when the sheet closes. */
  const item = (S.inbox?.items ?? []).find((i) => i.repo === ref.repo && i.number === ref.number);
  if (item) {
    THREADS.delete(item.repo + "#" + item.number);
    item.partial = true;
  }
  /* A #175 in a report is as likely to be closed, or in a repo nobody watches, as it is to be
     in the inbox. It is read on its own and kept beside the inbox rather than added to it,
     where it would turn up as a row on Trackers. */
  const stray = item
    ? null
    : { repo: ref.repo, number: ref.number, kind: ref.kind ?? "issue", labels: [], partial: true };
  host.append(inboxScreen(el("div"), { prs: ref.kind === "pr", only: ref, stray }));
}

function inboxScreen(m, opts) {
  /* "Pending work", not "Pull requests". Every one of these is a piece of work a staff member
     has finished and cannot land on their own, which is the thing you are being asked about.
     That it arrives as a pull request is how it is delivered, not what it is. */
  m.append(el("h1", { textContent: opts.prs ? "Pending work" : "Trackers" }));
  const sub = el("p", {
    className: "sub",
    textContent: opts.prs
      ? "Work the staff have finished and cannot land themselves."
      : "Every issue on each staff member's tracker and the product repos. What needs you is on Home.",
  });
  m.append(sub);

  const search = el("input", {
    type: "search",
    placeholder: "Filter by title, label, repo…",
    value: S.query,
  });
  /* Open or closed, as a toggle. Who and what (a staff member, what is on you, decisions)
     moved to the sidebar under Inbox, where a row of dropdowns used to be. */
  if (S.inboxState === "all") S.inboxState = "";
  const toggle = el("div", { className: "modes inboxstate" });
  for (const [value, label] of [["", "Open"], ["closed", "Closed"]]) {
    const b = el("button", { className: "mode", textContent: label });
    b.classList.toggle("on", (S.inboxState || "") === value);
    b.onclick = () => {
      S.inboxState = value;
      for (const x of toggle.children) x.classList.toggle("on", x === b);
      writeHash(false);
      paint();
    };
    toggle.append(b);
  }

  const refresh = el("button", { className: "iconbtn", title: "Refresh from GitHub" });
  refresh.innerHTML = '<span class="sync">' + iconHTML("refresh") + "</span>";
  const controls = [search, toggle, refresh];
  // A pull request comes from a branch, so there is nothing here that could open one.
  if (!opts.prs) {
    const newBtn = el("button", { className: "ghbtn", textContent: "New issue" });
    newBtn.onclick = () => {
      delete viewer.dataset.wait;
      newIssueForm(viewer);
    };
    controls.push(newBtn);
  }
  m.append(el("div", { className: "row inboxbar", style: "margin-bottom:16px" }, controls));

  const split = el("div", { className: "split" });
  const list = el("div", { className: "tree" });
  const viewer = el("div", { className: "viewer" });
  split.append(list, viewer);
  m.append(split);

  search.oninput = () => { S.query = search.value; writeHash(false); paint(); };
  refresh.onclick = () => { refresh.classList.add("spin"); load(true); };

  /* Which thread the viewer is showing, and which of a pull request's tabs. A thread that
     changes on GitHub while it is open is drawn again where it is, but only the conversation:
     a diff you are halfway down is not replaced because somebody commented. */
  let showing = null;
  let tab = "conversation";
  const freshening = new Set();

  /* Told when the inbox has been brought up to date behind the page: the list is drawn again,
     and the open thread is read again if it is one of the ones that moved. */
  onInboxChange(opts.only ? "sheet" : "screen", (changed) => {
    if (viewer.isConnected === false) return;
    if (!opts.only) repaintList();
    const ref = opts.only ?? S.inboxOpen;
    if (!ref) return;
    const key = ref.repo + "#" + ref.number;
    if (showing === key && (!changed || changed.has(key))) freshen(ref);
  });

  if (S.inbox) { stampCounts(); paint(); restore(); } else load(false);
  if (opts.only) return viewer;

  /** The list again, with the keyboard still on the row it was on. */
  function repaintList() {
    const at = list.scrollTop;
    const focused = globalThis.document?.activeElement?.dataset?.ref;
    paint();
    list.scrollTop = at;
    if (focused) {
      for (const row of list.children) if (row.dataset?.ref === focused) row.focus?.();
    }
  }

  /**
   * Read the open thread again without taking it off the screen.
   *
   * What is there stays until the new one has arrived, and then it is drawn where you were
   * rather than from the top. A reply still being sent is carried across, since a read from a
   * moment before it would otherwise take it away.
   */
  async function freshen(ref) {
    const key = ref.repo + "#" + ref.number;
    if (freshening.has(key)) return;
    freshening.add(key);
    try {
      const fresh = await getThread(ref.repo, ref.number, ref.kind);
      const item = find(ref);
      if (!fresh || fresh.error || !item) return;
      const sending = (item.events ?? []).filter((e) => e.pending);
      THREADS.set(key, fresh);
      THREAD_AT.set(key, Date.now());
      Object.assign(item, fresh, { role: item.role, unread: item.unread, partial: false });
      if (sending.length) item.events = [...item.events, ...sending];
      if (showing !== key || tab !== "conversation") return;
      const at = viewer.scrollTop;
      openThread(ref);
      viewer.scrollTop = at;
    } catch {
      /* what is on screen is still the thread; the next look tries again */
    } finally {
      freshening.delete(key);
    }
  }

  /** A `?t=` in the URL names a thread. It used to be read into the state and then never
      acted on, because only the already-loaded branch opened one. */
  function restore() {
    if (opts.only) {
      openThread(opts.only);
      return;
    }
    if (!S.inboxOpen) return;
    // The two screens share one open thread, and each holds half the org. Whatever was open on
    // the other one is not in this list, so it is dropped rather than opened beside it.
    if (!!opts.prs !== (S.inboxOpen.kind === "pr")) {
      S.inboxOpen = null;
      writeHash(false);
      return;
    }
    openThread(S.inboxOpen);
  }

  /**
   * Fetch, through the one request the shell may already have in flight.
   *
   * Waiting looks like what is coming: rows in the list, a thread in the viewer. The reads run
   * across every repo in the org, so on a cold cache this is seconds, and seconds of a blank
   * panel beside a blank panel reads as a page that has failed rather than one that is working.
   */
  async function load(force) {
    sub.dataset.busy = "1";
    /* Placeholders only when there is nothing to show. A refresh of an inbox that is already
       on screen leaves it there, with the button turning, and swaps in what comes back. */
    const had = Boolean(S.inbox);
    if (!had) {
      list.replaceChildren(
        el("p", { className: "skhead", textContent: "Asking GitHub…" }),
        ...skeleton("row", 7),
      );
      /* The flag is what makes the placeholder safe to remove: you can open New issue while
         this is still running, and the arriving inbox must not throw away what you have
         started typing. Anything that writes real content into the viewer clears it. */
      if (!S.inboxOpen) {
        viewer.dataset.wait = "1";
        viewer.replaceChildren(...skeleton("head", 1), ...skeleton("line", 6));
      }
    }
    try {
      await ensureInbox(force);
    } catch (e) {
      refresh.classList.remove("spin");
      delete sub.dataset.busy;
      clearPlaceholder();
      list.replaceChildren(
        el("p", { className: "empty err", textContent: "Could not reach GitHub: " + e.message }),
      );
      return;
    }
    refresh.classList.remove("spin");
    delete sub.dataset.busy;
    stampCounts();
    if (had) {
      // Already drawn: the list in place, and the open thread only if GitHub has more of it.
      repaintList();
      const ref = opts.only ?? S.inboxOpen;
      if (ref && showing === ref.repo + "#" + ref.number) freshen(ref);
      return;
    }
    paint();
    restore();
    // Nothing was selected, so the placeholder thread has nothing to become.
    clearPlaceholder();
  }

  /** Take the waiting shapes away, and leave alone anything that replaced them. */
  function clearPlaceholder() {
    if (viewer.dataset.wait !== "1") return;
    delete viewer.dataset.wait;
    viewer.replaceChildren();
  }

  function paint() {
    if (!S.inbox) return;
    const q = S.query.trim().toLowerCase();
    // "On you" is on any of the humans this org answers to, not only the first one.
    const onAHuman = (i) => (i.assignees ?? []).some(isHuman);

    // The sidebar's filters are the inbox's. Pending work has no control for them, so it ignores them.
    const staffPick = opts.prs ? "" : S.inboxStaff;
    // "Issues" is the product repos: every repo a staff member works in.
    const products = new Set(S.data.staff.flatMap((s) => s.worksIn ?? []));
    const issuesOnly = staffPick === "@issues";
    const unreadOnly = staffPick === "@unread";
    const whoseStaff = staffPick && !issuesOnly ? S.data.staff.find((s) => s.handle === staffPick) : null;
    /* The two screens partition the org rather than overlap on it. Pending work is every pull
       request; the inbox is everything else. An inbox that also listed the PRs said the same
       thing twice and made the badge beside it a number you could not act on. */
    const mine = S.inbox.items
      /* A staff member's link is their tracker: what is in their repo, whoever filed it. Matching
         on who filed or was named put an issue the CMO filed for the CTO under both of them. */
      .filter((i) =>
        unreadOnly ? Boolean(i.unread) : issuesOnly ? products.has(i.repo) : !whoseStaff || i.repo === whoseStaff.brain,
      )
      .filter((i) => (i.kind === "pr") === !!opts.prs);
    const isOpen = (i) => i.state === "OPEN";
    const scoped = mine.filter(
      S.inboxState === "closed" ? (i) => !isOpen(i) : S.inboxState === "all" ? () => true : isOpen,
    );

    let items = scoped.filter(
      (i) => !q || (i.title + " " + i.repo + " " + i.labels.join(" ") + " #" + i.number)
        .toLowerCase().includes(q),
    );
    const filter = opts.prs ? "" : S.inboxFilter;
    if (filter === "mine") items = items.filter(onAHuman);
    else if (filter === "decision") items = items.filter((i) => i.labels.includes("decision"));
    /* `s=pr` was the inbox's "Open work (PRs)" scope, and Pending work is now that screen. An
       old bookmark carrying it is ignored rather than honoured into an empty list. */

    const open = mine.filter(isOpen);
    const onYou = open.filter(onAHuman).length;
    const shut = mine.length - open.length;
    /* Pending work owns the pull requests now, so this is a pointer to that screen rather than
       a count of anything on this list. Scoped the same way, or the two would not add up. */
    const prs = S.inbox.items.filter(
      (i) => i.kind === "pr" && isOpen(i) && belongsTo(i, whoseStaff),
    ).length;
    const where = whoseStaff
      ? " for <b>" + esc(whoseStaff.name) + "</b>"
      : " across " + (S.inbox.repos ?? []).length + " repos";
    /* On the PR screen the count that matters is not "how many are open" — it is how many are
       green and still sitting there, because that is the pile you are the bottleneck on. */
    const failing = open.filter((i) => i.checks === "failing").length;
    const ready = open.filter((i) => i.checks === "passing").length;
    sub.innerHTML =
      (S.inboxState === "closed"
        ? shut + " closed in the last 45 days" + where
        : opts.prs
          ? open.length + " open" + where + " · <b>" + ready + " with checks passing</b>" +
            (failing ? " · " + failing + " failing" : "") +
            (S.inboxState === "all" ? " · " + shut + " closed or merged" : "")
          : open.length + " open" + where + " · <b>" + onYou + " on " +
            esc(humanLabel()) + "</b> · " + prs + " in Pending work" +
            (S.inboxState === "all" ? " · " + shut + " closed" : "")) +
      (S.inbox.fetchedAt ? ' <span class="meta">· checked ' + ago(S.inbox.fetchedAt) + "</span>" : "");

    list.replaceChildren();
    for (const e of S.inbox.errors ?? []) {
      list.append(el("div", { className: "tdir err", textContent: e }));
    }

    // Unread first, then newest first, flat. Grouping by repo buried a fresh comment under
    // whichever project happened to sort first; the project moves onto the row instead.
    items = items
      .slice()
      .sort(
        (a, b) =>
          Number(Boolean(b.unread)) - Number(Boolean(a.unread)) ||
          String(b.updatedAt).localeCompare(String(a.updatedAt)),
      );
    if (!items.length) {
      // With nobody hired there is nothing to match yet, and that is setup, not a filter.
      list.append(
        el("p", {
          className: "empty",
          textContent: S.data.staff.length ? "Nothing matches." : "Nothing here yet: nobody is hired. Home says what setup has left.",
        }),
      );
      return;
    }

    for (const i of items) {
      const shutState = i.state === "MERGED" ? "merged" : i.state === "OPEN" ? "" : "closed";
      const b = el("button", { className: "irow" + (shutState ? " shut" : "") + (i.unread ? " unread" : "") });
      const yours = onAHuman(i);
      const chips = i.labels
        .slice(0, 3)
        .map((l) => '<span class="chip ' + tone(l) + '">' + esc(l) + "</span>")
        .join("");
      b.innerHTML =
        '<div class="ititle">' +
          (yours ? '<span class="dot" title="assigned to ' + esc(humanLabel()) + '"></span>' : "") +
          esc(i.title) + "</div>" +
        '<div class="imeta">' +
          '<span class="repo">' + esc(i.repo.split("/")[1]) + "</span>" +
          (shutState
            ? '<span class="ist ' + shutState + '" title="' + esc(i.state) + '">' +
              iconHTML(shutState === "merged" ? "merged" : "issue-closed") + "</span>"
            : "") +
          '<span class="num">' + (i.kind === "pr" ? "PR " : "") + "#" + i.number + "</span>" +
          (i.checks && i.checks !== "none"
            ? '<span class="ck ' + i.checks + '">' + checkGlyph(i.checks) + "</span>" : "") +
          /* Green checks on a branch that no longer applies is the one case where the row
             reads as ready and is not. It has to say so here, not three clicks in. */
          (i.mergeable === "CONFLICTING"
            ? '<span class="chip conflict" title="This branch conflicts with its base">' +
              "conflicts</span>"
            : "") +
          // How much conversation is on a thread, which is most of what tells a live one from
          // something that was filed and never answered.
          ((i.commentCount ?? i.comments.length)
            ? '<span class="cc" title="' + (i.commentCount ?? i.comments.length) + ' comments">' +
              iconHTML("review") + (i.commentCount ?? i.comments.length) + "</span>"
            : "") +
          chips +
          '<span class="when">' + ago(i.updatedAt) + "</span>" +
        "</div>";
      b.dataset.ref = i.repo + "#" + i.number;
      b.setAttribute("aria-current", String(S.inboxOpen?.repo === i.repo && S.inboxOpen?.number === i.number));
      b.onclick = () => {
        markCurrent(list, b);
        S.inboxOpen = { repo: i.repo, number: i.number, kind: i.kind };
        writeHash(false);
        openThread(S.inboxOpen);
      };
      list.append(b);
    }
  }

  function find(ref) {
    const same = (i) => i.repo === ref.repo && i.number === ref.number;
    return (S.inbox?.items ?? []).find(same) ?? (opts.stray && same(opts.stray) ? opts.stray : null);
  }

  /* Everything is already loaded, so opening a thread is a render, not a request. */
  function openThread(ref) {
    const item = find(ref);
    if (!item) {
      viewer.replaceChildren(
        el("p", { className: "empty", textContent: "That one is no longer open. Refresh." }),
      );
      return;
    }
    showing = item.repo + "#" + item.number;
    tab = "conversation";
    const row = list.querySelector('[data-ref="' + item.repo + "#" + item.number + '"]');
    if (row) markCurrent(list, row);
    // Opening it is reading it: cleared here at once, and on GitHub in the background.
    if (item.unread) {
      const thread = item.unread.thread;
      item.unread = null;
      row?.classList.remove("unread");
      stampCounts();
      post({ thread, ref: item.repo + "#" + item.number }, "/api/notifications/read").catch(() => {});
    }

    /* The list carries no bodies or timelines (carrying them cost most of an hour's GitHub
       allowance per load), so a thread is read when it is opened, and kept until GitHub says
       it has changed. Reopening one costs nothing. */
    if (item.partial) {
      const key = item.repo + "#" + item.number;
      const kept = THREADS.get(key);
      const keep = { role: item.role, unread: item.unread };
      if (kept && kept.updatedAt === item.updatedAt && Date.now() - (THREAD_AT.get(key) ?? 0) < THREAD_FRESH) {
        Object.assign(item, kept, keep, { partial: false });
      } else {
        viewer.dataset.want = key;
        viewer.replaceChildren(...skeleton("head", 1), ...skeleton("line", 8));
        getThread(item.repo, item.number, item.kind)
          .then((fresh) => {
            if (!fresh || fresh.error) throw new Error(fresh?.error ?? "could not read it");
            THREADS.set(key, fresh);
            THREAD_AT.set(key, Date.now());
            Object.assign(item, fresh, keep, { partial: false });
          })
          .catch((e) => {
            item.partial = false;
            item.loadError = String(e.message || e);
          })
          .finally(() => {
            // Somebody may have opened another thread while this one was loading.
            if (viewer.dataset.want === key) openThread(ref);
          });
        return;
      }
    }

    const head = el("div", { className: "thead" });
    head.innerHTML =
      '<div class="meta">' + esc(item.repo) + " · " + (item.kind === "pr" ? "PR " : "") + "#" + item.number +
        ' · <span class="' + (item.state === "OPEN" ? "ok" : "") + '">' + esc(item.state) + "</span>" +
        " · " + esc(item.author) + " · " + ago(item.updatedAt) +
        // The labels sit on this line, after the time, rather than taking a line of their own.
        (item.labels.length
          ? '<span class="tmetalabels">' +
            item.labels.map((l) => '<span class="chip ' + tone(l) + '">' + esc(l) + "</span>").join("") +
            "</span>"
          : "") +
        "</div>" +
      "<h3>" + esc(item.title) + "</h3>" +
      (item.mergeable === "CONFLICTING"
        ? '<p class="tconflict">This branch conflicts with its base and cannot be merged ' +
          "until someone rebases or merges the base into it.</p>"
        : "") +
      "";
    head.append(threadActions(item));
    delete viewer.dataset.wait;
    viewer.replaceChildren(head);

    /* A pull request is a conversation, a set of commits and a diff. The inbox carries the
       first; the other two are a click away rather than in every refresh of every repo.
       An issue has only the conversation, so it stays flat in the viewer rather than paying
       for a wrapper that would only ever hold one thing. */
    const pane = item.kind === "pr" ? el("div") : viewer;
    if (item.kind === "pr") viewer.append(prTabs(item, pane), pane);
    if (item.loadError) {
      pane.append(el("p", { className: "err", textContent: "Couldn't load the conversation: " + item.loadError }));
      delete item.loadError;
      item.partial = true; // so opening it again tries again
    }
    conversation(pane, item);
    viewer.scrollTop = 0;
  }

  /** Appends; whoever is swapping panes owns clearing them. */
  function conversation(pane, item) {
    /* Newest first, opening post last. GitHub's own order puts the answer you came for at the
       bottom of a year of bookkeeping, and the thing you do most on this screen is read what
       just happened. The title and the actions are in the header, so nothing you need is
       further down than the first screenful. */
    const from = pane.children.length;
    const nodes = timeline(item, openThread);
    /* The newest message is what you came for, so it is marked and everything between it and
       the opening post folds behind one button. What happened after it (closed, relabelled)
       stays in view above it, and the opening post stays at the bottom, since it says what
       was asked in the first place. */
    const latest = nodes.findIndex((n) => n.classList?.contains("cmt"));
    if (latest >= 0) {
      nodes[latest].classList.add("latest");
      nodes[latest].querySelector?.(".cwhen")?.before?.(el("span", { className: "pill clatest", textContent: "Latest" }));
      const older = nodes.slice(latest + 1);
      const said = older.filter((n) => n.classList?.contains("cmt")).length;
      if (said) {
        nodes.splice(latest + 1, older.length, earlier(older, said));
      }
    }
    for (const node of nodes) pane.append(node);
    pane.append(
      comment({
        author: item.author, when: item.createdAt, body: item.body, first: true,
        repo: item.repo, reactions: item.reactions,
      }),
    );
    /* Whatever ends up first drops its own top rule. The header already draws a line under
       itself, and with the thread reversed the first thing under it is any of three shapes. */
    pane.children[from]?.classList?.add("lead");
  }

  /**
   * Conversation, commits, files — for pull requests only.
   *
   * The detail is fetched once per thread and kept, so switching back and forth is free. A
   * failure is shown in the pane rather than swallowed: "no diff" and "GitHub would not give
   * me the diff" are different answers.
   */
  function prTabs(item, pane) {
    const bar = el("div", { className: "tabs" });
    const key = item.repo + "#" + item.number;
    let detail = PRS.get(key) ?? null;

    const tabs = [
      ["conversation", "Conversation", () => { pane.replaceChildren(); conversation(pane, item); }],
      ["commits", "Commits", () => paintCommits(pane, detail)],
      ["files", "Files", () => paintFiles(pane, detail, item)],
    ];

    const pick = async (id) => {
      tab = id;
      for (const b of bar.children) b.setAttribute("aria-current", String(b.dataset.tab === id));
      if (id === "conversation") {
        pane.replaceChildren();
        conversation(pane, item);
        return;
      }
      if (!detail) {
        pane.replaceChildren(el("p", { className: "empty", textContent: "Asking GitHub…" }));
        try {
          detail = await getPr(item.repo, item.number);
          PRS.set(key, detail);
        } catch (e) {
          pane.replaceChildren(el("p", { className: "empty err", textContent: e.message }));
          return;
        }
      }
      if (detail.error) {
        pane.replaceChildren(el("p", { className: "empty err", textContent: detail.error }));
        return;
      }
      tabs.find((t) => t[0] === id)[2]();
    };

    for (const [id, label] of tabs) {
      const b = el("button", { className: "tab", textContent: label });
      b.dataset.tab = id;
      b.setAttribute("aria-current", String(id === "conversation"));
      b.onclick = () => pick(id);
      bar.append(b);
    }
    return bar;
  }

  function paintCommits(pane, d) {
    pane.replaceChildren(
      el("p", { className: "meta", style: "margin:14px 0 10px",
        textContent: d.commits.length + " commits · " + d.head + " → " + d.base }),
    );
    if (!d.commits.length) {
      pane.append(el("p", { className: "empty", textContent: "No commits on this branch yet." }));
      return;
    }
    for (const c of d.commits) {
      const row = el("div", { className: "prcommit" });
      row.append(
        el("a", { className: "sha", href: c.url, target: "_blank", rel: "noopener", textContent: c.sha }),
        el("span", { className: "subj", textContent: c.subject }),
        el("span", { className: "meta", textContent: c.author + (c.date ? " · " + ago(c.date) : "") }),
      );
      pane.append(row);
    }
  }

  function paintFiles(pane, d, item) {
    pane.replaceChildren(
      el("p", { className: "meta", style: "margin:14px 0 10px",
        textContent: d.changedFiles + " files · +" + d.additions + " −" + d.deletions }),
    );
    if (!d.files.length) {
      pane.append(el("p", { className: "empty", textContent: "This pull request changes nothing." }));
      return;
    }
    for (const f of d.files) {
      /* renderDiff reads a git diff, so each file's patch is given the header the API leaves
         off. A file with no patch is binary or too big for GitHub to send one — say which. */
      if (!f.patch) {
        const wrap = el("div", { className: "dblock" });
        const h = el("div", { className: "dfile" });
        h.innerHTML = "<b>" + esc(f.path) + "</b>" +
          '<span class="p">+' + f.additions + '</span><span class="m">−' + f.deletions + "</span>";
        wrap.append(h, el("p", { className: "dempty",
          textContent: "No patch: this file is binary or too large for the API to send one." }));
        pane.append(wrap);
        continue;
      }
      const blocks = renderDiff("diff --git a/" + f.path + " b/" + f.path + "\n" + f.patch);
      /* The ask goes in the file's own heading, because "this file is wrong" is the thing you
         want to say while looking at one file, and the alternative is describing in prose which
         of thirty files you meant. The hunk goes with it, so the agent gets the part you were
         reading rather than the whole diff and a guess. */
      const head = blocks[0]?.children?.[0];
      if (item && head && String(head.className ?? "").includes("dfile")) {
        head.append(replyAboutFile(item, f));
      }
      for (const block of blocks) pane.append(block);
    }
  }

  /**
   * The same reply box, opened about one file.
   *
   * "This bit is wrong" is what you want to say while looking at one file, and the alternative
   * is describing in prose which of thirty files you meant. It is not a second kind of thing:
   * it opens the composer the Reply button opens, with the file remembered, so the hunk rides
   * along to whoever you name in it.
   */
  function replyAboutFile(item, f) {
    const b = el("button", {
      className: "ghbtn askfile",
      textContent: "Reply",
      title: "Reply about " + f.path,
    });
    b.onclick = async () => {
      b.disabled = true;
      try {
        // Same reason as the header's Reply: the wait is after the box closes, not during it.
        const r = await openReply(item, f, () => {
          b.textContent = "Replying…";
        });
        b.textContent = r ? (r.warning ? "sent, with a warning" : "sent") : "Reply";
      } catch (e) {
        b.textContent = e.message;
      }
      b.disabled = false;
    };
    return b;
  }

  /**
   * Reply, close, merge — at the top of the thread, next to the title.
   *
   * They used to sit under the last comment, which meant scrolling a long thread to the end to
   * answer it, and then the thread put the newest thing there too. The actions are about the
   * thread rather than about its last message, so they belong where the thread starts. Writing
   * happens in a dialog for the same reason: a box you can only reach by scrolling is a box you
   * stop using.
   *
   * All of it goes out as the human, through their own `gh`, so it is indistinguishable from
   * doing it on the site.
   */
  function threadActions(item) {
    const key = item.repo + "#" + item.number;
    const status = el("span", { className: "meta" });
    const buttons = [];

    ROWS.set(key, { status, buttons });
    const busy = (on, msg) => {
      if (on) BUSY.set(key, msg ?? "");
      else BUSY.delete(key);
      const now = ROWS.get(key);
      for (const b of now.buttons) b.disabled = on;
      now.status.textContent = msg ?? "";
      now.status.className = "meta";
    };
    // busy(false) clears the status line, so it goes first: the other way round wiped the
    // error as it was written, and a refused merge looked like nothing happening at all.
    const failed = (e) => {
      busy(false);
      const now = ROWS.get(key);
      now.status.textContent = e.message;
      now.status.className = "meta err";
    };
    /* What a write changed, made to the item on screen as well as this one. The inbox may have
       been re-read since this row was drawn, and then `item` is an old copy: changing only it
       redrew the thread from the fresh one, still open and unapproved, as if nothing happened. */
    const settle = (changes) => {
      // Kept against the next read of the inbox too, which can be from before the write.
      settleInbox(item, changes);
      const kept = THREADS.get(key);
      if (kept) Object.assign(kept, changes);
    };

    /* A reply you started and did not send survives closing the dialog, and comes back the
       next time you open it rather than being lost to a stray Escape. `compose` is kept for
       the close button below, which also takes a parting comment. */
    const compose = ({ title, hint, confirm, allowEmpty }) =>
      askText({
        title,
        hint,
        confirm,
        allowEmpty,
        value: DRAFTS.get(key) ?? "",
        placeholder:
          "Reply as " + (humansOf().length === 1 ? humansOf()[0].github : "yourself") + "…",
        decorate: (ta) => {
          ta.oninput = () => {
            if (ta.value) DRAFTS.set(key, ta.value);
            else DRAFTS.delete(key);
          };
          return attachBox(ta, () => item.repo).node;
        },
      });

    /* One button, because there was no way to tell the two apart. Reply reaches whoever you
       named in it; see `openReply`. */
    const reply = el("button", { className: "ghbtn primary", textContent: "Reply" });

    /* Posting a comment is a round trip to GitHub through `gh`, and on a cold connection that
       is seconds of a button that still says "Reply" and still takes clicks. Saying nothing
       reads as a page that ignored you, which is how the same comment gets sent twice. */
    const sending = (on) => {
      busy(on, on ? "sending…" : "");
      reply.textContent = on ? "Replying…" : "Reply";
    };

    /* What you wrote goes on the thread the moment you send it, marked as on its way. Posting
       and reading the thread back is two trips to GitHub, and until both were done the thread
       looked exactly as it had before you answered. If the post is refused it comes off again,
       and the words are still in the box when you open it. */
    const redraw = () => openThread({ repo: item.repo, number: item.number, kind: item.kind });
    const showSending = (body) => {
      const on = find(item) ?? item;
      const mine = {
        type: "comment",
        actor: S.me ?? humansOf()[0]?.github ?? "you",
        createdAt: new Date().toISOString(),
        body,
        pending: true,
      };
      on.events = [...(on.events ?? []), mine];
      redraw();
      return {
        undo: () => {
          on.events = (on.events ?? []).filter((e) => e !== mine);
          redraw();
        },
        // GitHub has it. Reading the thread back replaces this with the real one.
        landed: () => delete mine.pending,
      };
    };

    reply.onclick = async () => {
      let r;
      let sent = null;
      try {
        r = await openReply(item, null, (body) => {
          sending(true);
          sent = showSending(body);
        });
      } catch (e) {
        sent?.undo();
        sending(false);
        failed(e);
        return;
      }
      // Closed the box without sending: nothing ever started, so there is nothing to put back.
      if (!r) {
        sending(false);
        return;
      }
      /* Repaint only when something was said on this thread, which is always true here: `ask`
         posts the comment too. A warning means the tracker issue went up and the comment did
         not, and then the status line is the only thing that says so. */
      if (r.warning) {
        sent?.undo();
        sending(false);
        // The row on screen now, which is not the one this press started from.
        const now = ROWS.get(key);
        now.status.className = "meta err";
        now.status.textContent = r.warning;
        return;
      }
      /* Held across the reload as well as the post. The reply is not on screen until the
         thread repaints, and a button that said "Reply" again before then would be claiming
         it was done over a thread that still did not show it. */
      sent?.landed();
      await reloadThread(item);
      sending(false);
    };
    buttons.push(reply);

    /* Closing, in words a person uses: "close" read as shutting the panel. Light red and over
       by Open in GitHub, away from Reply, so it is not pressed on the way to answering. */
    const closeBtn = el("button", {
      className: "ghbtn" + (item.state === "OPEN" ? " danger" : ""),
      textContent: item.state === "OPEN" ? "Mark as completed" : "Reopen",
    });
    closeBtn.onclick = async () => {
      const closing = item.state === "OPEN";
      let body;
      if (closing) {
        // Closing is the one thing here that is awkward to undo from a phone later, so it asks
        // — and since it is asking anyway, it takes a parting comment.
        body = await compose({
          title: "Are you sure you want to mark #" + item.number + " as completed?",
          hint: "This closes it. Anything you write here is posted as a comment first.",
          confirm: "Mark as completed",
          allowEmpty: true,
        });
        if (body === null) return;
      }
      busy(true, closing ? "closing…" : "reopening…");
      try {
        await post({
          action: closing ? "close" : "reopen",
          repo: item.repo,
          number: item.number,
          body: body || undefined,
        });
        DRAFTS.delete(key);
        /* What changed is known, so it is changed here rather than re-reading every repo,
           which redrew the whole inbox for one issue. The next refresh confirms it. */
        const me = humansOf()[0]?.github ?? "you";
        const now = new Date().toISOString();
        item.events = [
          ...(item.events ?? []),
          ...(body ? [{ type: "comment", actor: me, createdAt: now, body }] : []),
          { type: closing ? "closed" : "reopened", actor: me, createdAt: now },
        ];
        settle({ state: closing ? "CLOSED" : "OPEN", updatedAt: now, events: item.events });
        busy(false);
        stampCounts();
        paint();
        openThread({ repo: item.repo, number: item.number, kind: item.kind });
      } catch (e) { failed(e); }
    };
    const row = el("div", { className: "row tacts" }, buttons);
    buttons.push(closeBtn);

    /* Merging cannot be undone with another click, so it asks first and names what it is about
       to merge. It does not ask *how*: squash, merge commit or rebase is a question about git
       rather than about this pull request, and the repository has already answered it in its
       own settings. The server reads it from there. */
    if (item.kind === "pr" && item.state === "OPEN") {
      const merge = el("button", { className: "ghbtn", textContent: "Merge" });
      /* A conflicted branch cannot be merged by anyone, so the button says why instead of
         spending a round trip to come back with GitHub's version of the same sentence. */
      if (item.mergeable === "CONFLICTING") {
        merge.disabled = true;
        merge.title = "This branch conflicts with its base";
      }
      merge.onclick = async () => {
        const yes = await askYes({
          title: "Merge " + item.repo + " #" + item.number + " into its base branch?",
          confirm: "Merge",
        });
        if (!yes) return;
        busy(true, "merging…");
        try {
          await post({ action: "merge", repo: item.repo, number: item.number });
          // As with closing: the change is known, so it is made here rather than re-reading every repo.
          settle({ state: "MERGED", updatedAt: new Date().toISOString() });
          busy(false);
          stampCounts();
          paint();
          openThread({ repo: item.repo, number: item.number, kind: item.kind });
        } catch (e) { failed(e); }
      };
      /* The branch rules want an approving review before a merge. Approve is your review,
         given on purpose; Merge never gives it for you, so it waits until there is one. */
      if (item.reviewDecision === "REVIEW_REQUIRED" && item.mergeable !== "CONFLICTING") {
        merge.disabled = true;
        merge.title = "Approve it first: the branch rules need an approving review";
        const approve = el("button", { className: "ghbtn primary", textContent: "Approve" });
        approve.onclick = async () => {
          busy(true, "approving…");
          try {
            await post({ action: "approve", repo: item.repo, number: item.number });
            settle({ reviewDecision: "APPROVED" });
            busy(false);
            openThread({ repo: item.repo, number: item.number, kind: item.kind });
          } catch (e) { failed(e); }
        };
        buttons.push(approve);
        row.append(approve);
      }
      buttons.push(merge);
      row.append(merge);
    }

    row.append(status);
    // Last, and pushed to the far end: it is the way out of this screen rather than one of the
    // things you do on it. Same shape as the rest, so the row reads as one set of controls.
    closeBtn.classList.add("out");
    row.append(
      closeBtn,
      el("a", {
        className: "ghbtn",
        href: item.url,
        target: "_blank",
        rel: "noopener",
        textContent: "Open in GitHub",
      }),
    );
    // Drawn while a press on this thread is still out: it says so, and takes no second press.
    if (BUSY.has(key)) {
      for (const b of buttons) b.disabled = true;
      status.textContent = BUSY.get(key);
    }
    return row;
  }

  async function reloadThread(item) {
    // Re-read just this one, so a reply appears without paying for the whole org again.
    try {
      const fresh = await getThread(item.repo, item.number, item.kind);
      if (fresh && !fresh.error) {
        const at = S.inbox.items.findIndex(
          (i) => i.repo === item.repo && i.number === item.number,
        );
        if (at >= 0) {
          const old = S.inbox.items[at];
          // The reply is the last word now, even if the next read of the inbox predates it.
          if (fresh.lastComment) settleInbox(old, { lastComment: fresh.lastComment });
          THREADS.set(item.repo + "#" + item.number, fresh);
          THREAD_AT.set(item.repo + "#" + item.number, Date.now());
          // A single thread does not know which part of the org it is in, or whether it is unread.
          S.inbox.items[at] = { ...old, ...fresh, role: old.role, unread: old.unread, partial: false };
        } else if (opts.stray && find(item) === opts.stray) {
          Object.assign(opts.stray, fresh, { partial: false });
        }
      }
    } catch {
      /* the comment posted; a stale pane is not worth an error */
    }
    paint();
    // The thread is newest first, so what you just wrote is the first thing on it.
    openThread({ repo: item.repo, number: item.number, kind: item.kind });
  }
}

/* -------------------------- one composer, one box ------------------------- */

/**
 * Reply to a thread, and reach whoever you named while doing it.
 *
 * There used to be two buttons on a thread, Reply and "Ask a staff member", and nothing on the
 * page said which one you wanted. They did almost the same thing: both put your words on the
 * thread, and both could open a request on somebody's tracker. The only real difference was
 * that one of them made you pick a name from a dropdown, which is a worse way of saying who you
 * mean than typing their name in the sentence.
 *
 * So there is one box. Type `@cto` in it, and if a comment here would not reach them the offer
 * to open it on their tracker appears underneath, ticked. One press does both.
 *
 * @param anchor  the file this is about, when it was opened from a diff. Its hunk rides along.
 * @returns the result of the write, or null if nothing was written.
 */
/**
 * @param onSend Called once, the moment the box is submitted and the writing starts.
 *
 * The dialog and the send are one `await` to whoever called this, so a caller cannot tell the
 * two apart by itself — and the two want opposite things from a button. While the box is open
 * you are still typing and the button has to stay as it was; once it closes there is a request
 * in flight against GitHub that can take seconds, and that is what needs saying.
 */
/**
 * Who a reply is for, by default: the staff member whose tracker the issue is on, or whose App
 * opened it. They are only woken by an @mention, so a reply without one reached nobody.
 */
export function addressee(item) {
  const staff = S.data?.staff ?? [];
  const s =
    staff.find((x) => x.brain === item.repo) ??
    staff.find((x) => (x.soloBots ?? []).includes(item.author));
  if (!s) return "";
  return (s.mention || "@" + s.handle) + " ";
}

async function openReply(item, anchor, onSend) {
  const key = item.repo + "#" + item.number + (anchor ? " · " + anchor.path : "");
  let deaf = null;

  const body = await askText({
    title: "Reply to " + item.repo + " #" + item.number,
    hint: anchor ? anchor.path : item.title,
    confirm: "Comment",
    value: DRAFTS.get(key) ?? addressee(item),
    /* It goes out through whoever's `gh` is signed in here, which is only knowably one person
       when the org has one. With two it would be a guess, and a wrong name on a reply box is
       worse than no name. */
    placeholder: "Reply as " + (humansOf().length === 1 ? humansOf()[0].github : "yourself") + "…",
    decorate: (ta) => {
      ta.oninput = () => {
        if (ta.value) DRAFTS.set(key, ta.value);
        else DRAFTS.delete(key);
      };
      deaf = deafNote(ta, item, anchor);
      // Typing starts after the @mention, not in front of it.
      setTimeout(() => {
        ta.selectionStart = ta.selectionEnd = ta.value.length;
      }, 0);
      return el("div", {}, [attachBox(ta, () => item.repo).node, deaf.node]);
    },
  });
  if (!body) return null;
  onSend?.(body);

  /* One press, both writes. `ask` posts the comment itself when told to, so these are not two
     requests racing: the tracker issue goes up first because it is the half that actually
     reaches anybody, and the comment on the thread carries a link to it.

     Who to reach comes off the text that was submitted rather than off what was in the box
     while it was being typed, so a handle you typed and then deleted is not asked. */
  const reaching = listener(item.repo) ? [] : mentioned(body);
  const to = deaf?.declined() ? null : reaching[0];
  if (!to) {
    // Dropped once GitHub has it: a comment that was refused is still yours to send again.
    const r = await post({ action: "comment", repo: item.repo, number: item.number, body });
    DRAFTS.delete(key);
    return r;
  }

  const detail = PRS.get(item.repo + "#" + item.number);
  const r = await post({
    action: "ask",
    repo: to.brain,
    ask: {
      staff: {
        handle: to.handle,
        name: to.name,
        mention: to.mention ?? "@" + to.handle,
        brain: to.brain,
      },
      pr: {
        repo: item.repo,
        number: item.number,
        title: item.title ?? "",
        url: item.url ?? "",
        kind: item.kind,
        // The branch names only. The rest of the detail is commits and every file's patch, and
        // none of it belongs in a request that is about a sentence.
        head: detail?.head,
        base: detail?.base,
      },
      body,
      ...(anchor ? { anchor: { path: anchor.path, patch: anchor.patch } } : {}),
    },
    alsoOnPr: true,
  });
  DRAFTS.delete(key);
  return r;
}

/**
 * "You typed a name nobody here answers to." And then an offer to fix it.
 *
 * The `@` list offers every staff member in every box, and posting one on a product repo looks
 * exactly like posting one on a tracker: it goes up, it renders as a chip, and nothing happens.
 *
 * Saying so is not enough. An earlier version told you to post the comment and then go and
 * press the other button, which is the round trip this whole lane exists to remove, with a
 * lecture in front of it. If the box knows who you meant and knows a comment here will not
 * reach them, it should offer to reach them.
 */
function deafNote(ta, on, anchor) {
  const line = el("span", {});
  const box = el("input", { type: "checkbox", checked: true, id: "reply-alsoask" });
  const offer = el("label", { className: "meta", htmlFor: "reply-alsoask" }, [
    box,
    el("span", {
      textContent:
        " open it on their tracker too, with a link to this" +
        (anchor ? " and the diff for " + anchor.path : ""),
    }),
  ]);
  const note = el("div", { className: "meta err", style: "margin:8px 0 0" }, [line, offer]);

  const check = () => {
    const deaf = listener(on.repo) ? [] : mentioned(ta.value);
    note.hidden = !deaf.length;
    line.textContent = deaf.length
      ? deaf.map((s) => s.mention ?? "@" + s.handle).join(" and ") +
        " is not woken by a comment on " + on.repo + ": it is not their tracker. "
      : "";
  };
  ta.addEventListener("input", check);
  check();
  /* Only whether the offer was declined. Who, and whether there is anybody at all, is worked
     out from the text that was actually submitted. */
  return { node: note, declined: () => !box.checked };
}

/* ------------------------------- the thread ------------------------------ */

/**
 * A thread's history, newest first: comments and reviews as cards, references as lines, and a
 * run of bookkeeping folded behind one disclosure.
 *
 * A run of exactly one stays inline. Hiding "added the build label" behind a click costs
 * more attention than reading it does.
 *
 * Reversed rather than rendered in GitHub's order, because the question this screen answers is
 * "what just happened", and the answer was at the bottom of everything that happened before it.
 */
function timeline(item, openThread) {
  const out = [];
  let quiet = [];

  const flush = () => {
    if (!quiet.length) return;
    if (quiet.length === 1) out.push(eventLine(quiet[0], item, openThread));
    else out.push(folded(quiet, item, openThread));
    quiet = [];
  };

  for (const e of [...(item.events ?? [])].reverse()) {
    if (QUIET.has(e.type)) { quiet.push(e); continue; }
    flush();
    if (e.type === "comment") {
      out.push(
        comment({
          author: e.actor, when: e.createdAt, body: e.body, repo: item.repo,
          reactions: e.reactions, badge: e.pending ? "Sending…" : undefined, pending: e.pending,
        }),
      );
    } else if (e.type === "review" && (e.body ?? "").trim()) {
      out.push(
        comment({
          author: e.actor, when: e.createdAt, body: e.body, repo: item.repo,
          badge: reviewWord(e.state),
        }),
      );
    } else {
      out.push(eventLine(e, item, openThread));
    }
  }
  flush();
  return out;
}

/** Older messages in a thread, behind one button that shows them all. */
function earlier(nodes, said) {
  const box = el("div", { className: "tearlier" });
  const btn = el("button", {
    className: "tearlierbtn",
    textContent: "Show " + said + " earlier message" + (said === 1 ? "" : "s"),
  });
  btn.setAttribute("aria-expanded", "false");
  const body = el("div", {}, nodes);
  body.hidden = true;
  btn.onclick = () => {
    body.hidden = false;
    btn.remove();
  };
  box.append(btn, body);
  return box;
}

function folded(events, item, openThread) {
  const box = el("div");
  const btn = el("button", { className: "tevmore" });
  btn.setAttribute("aria-expanded", "false");
  btn.append(
    icon("chevron", "caret"),
    el("span", { textContent: events.length + " more events" }),
  );
  const body = el("div", { className: "tevquiet" }, events.map((e) => eventLine(e, item, openThread)));
  body.hidden = true;
  btn.onclick = () => {
    body.hidden = !body.hidden;
    btn.setAttribute("aria-expanded", String(!body.hidden));
  };
  box.append(btn, body);
  return box;
}

/* One icon per kind of thing that can happen to a thread. Labels and people repeat on
   purpose: "added the build label" and "removed" are the same kind of event, and the verb
   next to it is what tells them apart. */
const GLYPH = {
  "cross-referenced": "crossref", referenced: "commit", closed: "closed",
  reopened: "reopened", merged: "merged",
  review: "review", "review-requested": "review", "ready-for-review": "review",
  labeled: "label", unlabeled: "label", assigned: "person", unassigned: "person",
  renamed: "rename",
};

function reviewWord(state) {
  return state === "APPROVED" ? "approved" :
    state === "CHANGES_REQUESTED" ? "requested changes" : "reviewed";
}

/** One event as a line: a marker, what happened, and whatever it points at. */
function eventLine(e, item, openThread) {
  const d = el("div", { className: "tev " + e.type });
  const mark = el("span", { className: "tico" });
  mark.innerHTML = iconHTML(GLYPH[e.type] ?? "dot");
  d.append(mark);
  const body = el("div", { className: "tbody" });
  d.append(body);

  const said = (html) => {
    body.insertAdjacentHTML(
      "beforeend",
      "<b>" + esc(e.actor || "someone") + "</b> " + html +
        ' <span class="twhen">· ' + esc(ago(e.createdAt)) + "</span>",
    );
  };

  switch (e.type) {
    case "cross-referenced":
      said("mentioned this in");
      body.append(xref(e.source, item, openThread));
      break;

    case "referenced": {
      const where = e.commit?.repo && e.commit.repo !== item.repo ? " in " + esc(e.commit.repo) : "";
      said("added a commit that references this" + where);
      if (e.commit) {
        body.append(
          el("a", {
            className: "tcommit",
            href: e.commit.url,
            target: "_blank",
            rel: "noopener",
            textContent: e.commit.subject || e.commit.sha,
            title: e.commit.sha,
          }),
        );
      }
      break;
    }

    case "closed":
      said(e.closer ? "closed this as completed by" : "closed this");
      if (e.closer) body.append(xref({ ...e.closer, kind: "pr", state: "MERGED", repo: item.repo }, item, openThread));
      break;

    case "reopened": said("reopened this"); break;
    case "merged": said("merged this"); break;
    case "review": said(reviewWord(e.state) + " this"); break;
    case "ready-for-review": said("marked this ready for review"); break;
    case "review-requested": said("requested a review from <b>" + esc(e.assignee) + "</b>"); break;
    case "labeled": said("added the <b>" + esc(e.label) + "</b> label"); break;
    case "unlabeled": said("removed the <b>" + esc(e.label) + "</b> label"); break;
    case "assigned": said("assigned <b>" + esc(e.assignee) + "</b>"); break;
    case "unassigned": said("unassigned <b>" + esc(e.assignee) + "</b>"); break;
    case "renamed": said("renamed this from “" + esc(e.from) + "”"); break;
    default: said(e.type);
  }
  return d;
}

/** The issue or PR an event points at. Open it here if it is one of ours; GitHub if not. */
function xref(source, item, openThread) {
  const state = String(source.state ?? "OPEN").toLowerCase();
  const b = el("button", { className: "xref" });
  const glyph =
    state === "merged" ? "merged" :
    state === "closed" ? "issue-closed" :
    state === "draft" ? "draft" : "issue-open";
  const st = el("span", { className: "st " + state, title: state });
  st.innerHTML = iconHTML(glyph);
  b.append(
    st,
    el("span", { className: "t", textContent: source.title || "#" + source.number }),
    el("span", {
      className: "n",
      textContent: (source.repo && source.repo !== item.repo ? source.repo.split("/")[1] + " " : "") +
        "#" + source.number,
    }),
  );
  // Open it in the portal when it is something the inbox already holds; otherwise GitHub,
  // because a closed issue is not in the inbox and there is nothing here to show.
  b.onclick = () => {
    const known = (S.inbox?.items ?? []).find(
      (i) => i.repo === source.repo && i.number === source.number,
    );
    if (known) {
      S.inboxOpen = { repo: known.repo, number: known.number, kind: known.kind };
      writeHash(false);
      openThread(S.inboxOpen);
      return;
    }
    if (source.url) open(source.url, "_blank", "noopener");
  };
  return b;
}

/* Who wrote something, as a person would say it: a staff member by their role, with their
   icon; one of the humans by name; anyone else by their login. */
function whoWrote(login) {
  const s = (S.data?.staff ?? []).find((x) => (x.soloBots ?? []).includes(login));
  if (s) return { name: s.name, glyph: staffIcon(s), kind: "staff" };
  if (isHuman(login)) {
    const h = humansOf().find((x) => x.github === login);
    return { name: h?.name ?? login, glyph: "person", kind: "human" };
  }
  return { name: login || "?", glyph: "person", kind: "other" };
}

/* A comment is a card: a header strip saying who and when, then what they said. As text
   between thin rules, it was hard to see where one message ended and the next began. */
function comment({ author, when, body, first, repo, badge, reactions, pending }) {
  const who = whoWrote(author);
  const d = el("div", {
    className: "cmt " + who.kind + (first ? " first" : "") + (pending ? " pending" : ""),
  });
  const head = el("div", { className: "chead" });
  head.append(icon(who.glyph, "ic"), el("b", { textContent: who.name }));
  if (who.name !== author && author) head.append(el("span", { className: "clogin", textContent: author }));
  if (badge) head.append(el("span", { className: "pill", textContent: badge }));
  head.append(
    el("span", { className: "cwhen", title: new Date(when).toLocaleString(), textContent: ago(when) }),
  );
  d.append(head);
  const bodyEl = el("div", { className: "cbodywrap" });
  bodyEl.append(el("div", { className: "md cbody", innerHTML: mdlite(body || "_no description_", { repo }) }));
  const marks = reactionRow(reactions);
  if (marks) bodyEl.append(marks);
  d.append(bodyEl);
  return d;
}

/* GitHub's eight, by their API names. An agent that has picked something up puts 👀 on it, and
   that acknowledgement is most of why these are worth rendering at all: without it a person
   posts a comment and has no way to see it landed short of opening GitHub. */
const REACTION = {
  THUMBS_UP: "👍", THUMBS_DOWN: "👎", LAUGH: "😄", HOORAY: "🎉",
  CONFUSED: "😕", HEART: "❤️", ROCKET: "🚀", EYES: "👀",
};

function reactionRow(reactions) {
  const list = (reactions ?? []).filter((r) => r.count > 0);
  if (!list.length) return null;
  const row = el("div", { className: "reacts" });
  for (const r of list) {
    const extra = r.count - r.by.length;
    row.append(
      el("span", {
        className: "react",
        title: r.by.join(", ") + (extra > 0 ? " and " + extra + " more" : ""),
        textContent: (REACTION[r.content] ?? "•") + " " + r.count,
      }),
    );
  }
  return row;
}

function checkGlyph(state) {
  return iconHTML(state === "passing" ? "check" : state === "failing" ? "close" : "dot");
}

/* --------------------------------- new issue -------------------------------- */

/**
 * Ask one of the staff for something.
 *
 * One question, one dropdown: **who is this for**. It used to be two — a staff member and a
 * repo — which asked you to know that an issue reaches an agent by landing in their brain repo
 * *and* saying their `@handle`, and let you set the pair to a combination that reaches nobody.
 * Neither of those is a decision worth having; both follow from the name you picked.
 *
 * So the repo is their brain, the mention goes in the body and is kept in step with the choice,
 * and where it is going is said on the page rather than chosen on it.
 */
function newIssueForm(viewer) {
  const box = el("div");
  const title = el("input", { type: "search", placeholder: "Title", style: "width:100%" });
  const body = el("textarea", {
    placeholder: "What do you want them to do? (markdown)",
    rows: 8,
    value: "",
  });
  const status = el("span", { className: "meta" });
  const create = el("button", { className: "ghbtn primary", textContent: "Send it" });

  const mentionOf = (s) => s.mention ?? "@" + s.handle;
  const chosen = () => S.data.staff.find((x) => x.handle === who.value) ?? null;
  const repoOf = () => chosen()?.brain ?? "";

  const picked = labelPicker(repoOf);
  const files = attachBox(body, repoOf);
  // The recipient's mention is written in for you; this is for the second one, when an issue
  // needs somebody else to see it too.
  attachMentions(body);

  const who = el("select", { title: "Whose brain this goes to" });
  who.append(
    ...S.data.staff.map((s) =>
      el("option", {
        value: s.handle,
        textContent: s.name + (s.brain ? "" : " · no brain repo"),
      }),
    ),
  );
  if (!S.data.staff.length) {
    who.append(el("option", { value: "", textContent: "nobody has been hired yet" }));
  }
  who.value = S.inboxStaff || S.data.staff[0]?.handle || "";

  /* The mention is the mechanism: their workflow gates on it, so a body without one is a note
     nobody is woken by. It is written in for you, and rewritten when you change your mind —
     leaving the last person's `@handle` at the top would send the issue to one staff member
     and address it to another. */
  const MENTIONS = S.data.staff.map(mentionOf);
  const retarget = (to) => {
    const at = mentionOf(to);
    let text = String(body.value ?? "");
    for (const old of MENTIONS) {
      if (old === at) continue;
      text = text.replace(new RegExp("^\\s*" + old.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*"), "");
    }
    body.value = text.includes(at) ? text : at + " " + text.replace(/^\s+/, "");
  };

  who.onchange = () => {
    const s = chosen();
    if (!s) return;
    retarget(s);
    picked.load();
    hint();
  };

  /* Where it lands and what wakes them, said out loud. Somebody who deletes the mention from
     the body has quietly turned a request into a note, and this is the only thing that says so. */
  const forWhom = el("p", { className: "meta", style: "margin:9px 0 0" });
  const hint = () => {
    const s = chosen();
    if (!s) {
      forWhom.textContent = "There is nobody to send this to yet. Hire a staff member first.";
      create.disabled = true;
      return;
    }
    if (!s.brain) {
      forWhom.textContent =
        s.name + " has no brain repo in their manifest, so there is nowhere to put this.";
      create.disabled = true;
      return;
    }
    create.disabled = false;
    // The issue is worth filing either way; it waits. What it must not do is promise a reply.
    if (!canRun(s.handle)) {
      forWhom.textContent =
        "Goes to " + s.brain + ". " + s.name + " is not set up yet, so nothing will wake them: it waits for their first run.";
      return;
    }
    forWhom.textContent =
      "Goes to " + s.brain + ". " +
      (String(body.value ?? "").includes(mentionOf(s))
        ? mentionOf(s) + " in the body is what wakes them, usually within a minute."
        : "Put " + mentionOf(s) + " back in the body, or nothing will wake them.");
  };
  body.addEventListener("input", hint);

  if (chosen()) retarget(chosen());
  picked.load();
  hint();

  create.onclick = async () => {
    const s = chosen();
    if (!s?.brain) return;
    if (!title.value.trim()) { title.focus(); return; }
    create.disabled = true;
    status.textContent = "creating…";
    status.className = "meta";
    try {
      const r = await post({
        action: "create",
        repo: s.brain,
        title: title.value,
        body: body.value,
        labels: picked.chosen(),
      });
      /* The form is done once GitHub has the issue. What you sent is shown as what it now is,
         a thread in the inbox, open and selected, rather than a link out to github.com beside
         a form still holding what you typed. The filters are set so its row is on the list. */
      const number = Number(String(r.url ?? "").match(/\/issues\/(\d+)/)?.[1]);
      S.inboxOpen = number ? { repo: s.brain, number, kind: "issue" } : null;
      S.inboxState = "";
      S.inboxFilter = "";
      S.query = "";
      if (S.inboxStaff && S.inboxStaff !== s.handle) S.inboxStaff = s.handle;
      writeHash(false);
      status.textContent = "sent · opening it…";
      // It is sent either way. A refresh that fails must not read as a send that failed.
      await refreshAll(false).catch(() => {
        status.textContent = "sent · refresh to see it";
      });
      return;
    } catch (e) {
      status.textContent = e.message;
      status.className = "meta err";
    }
    create.disabled = false;
  };

  box.append(
    el("h3", { style: "margin:0 0 12px;font:600 16px var(--sans)", textContent: "Ask a staff member" }),
    el("div", { className: "row", style: "margin-bottom:9px" }, [
      el("label", { className: "meta", textContent: "For", htmlFor: "newissue-who" }),
      Object.assign(who, { id: "newissue-who" }),
    ]),
    el("div", { className: "row", style: "margin-bottom:9px" }, [title]),
    body,
    forWhom,
    files.node,
    picked.node,
    el("div", { className: "row", style: "margin-top:10px" }, [create, status]),
  );
  viewer.replaceChildren(box);
}

/* --------------------------------- labels --------------------------------- */

/**
 * The repo's own labels, as toggles.
 *
 * This used to be a text box you typed comma-separated names into, which is a spelling test:
 * `from-cmo` and `from-CMO` are different labels and only one of them exists. The set is small
 * and it is knowable, so it is offered instead.
 *
 * When GitHub cannot be reached the labels already on items in the inbox stand in. They are
 * not the whole vocabulary, but they are real, and a picker with the common ones beats a
 * disabled one.
 */
function labelPicker(repoOf) {
  const node = el("div", { className: "labelpick" });
  const head = el("div", { className: "meta", textContent: "Labels" });
  const wrap = el("div", { className: "chips" });
  node.append(head, wrap);
  const chosen = new Set();

  const paint = (labels, note) => {
    wrap.replaceChildren();
    head.textContent = "Labels" + (note ? " · " + note : "");
    if (!labels.length) {
      wrap.append(el("span", { className: "meta", textContent: "none on this repo" }));
      return;
    }
    for (const name of labels) {
      const b = el("button", { className: "chip pick " + tone(name), textContent: name });
      b.type = "button";
      b.setAttribute("aria-pressed", String(chosen.has(name)));
      b.onclick = () => {
        if (chosen.has(name)) chosen.delete(name);
        else chosen.add(name);
        b.setAttribute("aria-pressed", String(chosen.has(name)));
      };
      wrap.append(b);
    }
  };

  const seen = (repo) => [
    ...new Set((S.inbox?.items ?? []).filter((i) => i.repo === repo).flatMap((i) => i.labels ?? [])),
  ].sort();

  const load = async () => {
    const repo = repoOf();
    chosen.clear();
    if (!repo) { paint([]); return; }
    paint([], "asking GitHub…");
    try {
      const r = await getLabels(repo);
      if (r.error) paint(seen(repo), "GitHub said: " + r.error);
      else paint((r.labels ?? []).map((l) => l.name));
    } catch {
      paint(seen(repo), "offline, showing labels already in use");
    }
  };

  return { node, load, chosen: () => [...chosen] };
}

/* ------------------------------- attachments ------------------------------- */

/**
 * Files onto an issue.
 *
 * GitHub's own drag-and-drop attachments are minted by its web app and cannot be made with
 * `gh`, so a file dropped here is committed into the repo the issue is in and linked. That is
 * the better answer for this org anyway: every run clones the repo, so an agent opens the
 * screenshot off its own disk instead of being handed a URL it has no token for.
 *
 * Drop, pick or paste — paste is the one that matters, because a screenshot is on the
 * clipboard and never on disk.
 */
function attachBox(ta, repoOf) {
  const node = el("div", { className: "attach" });
  const pick = el("input", { type: "file", multiple: true, hidden: true });
  const btn = el("button", { className: "ghbtn", type: "button" });
  btn.append(icon("paperclip", "ic"), el("span", { textContent: "Attach files" }));
  const status = el("span", { className: "meta", textContent: "or drop them on the box above" });
  node.append(pick, btn, status);

  const say = (text, bad) => {
    status.textContent = text;
    status.className = bad ? "meta err" : "meta";
  };

  /* Written at the cursor, so an attachment lands where you were typing rather than at the
     end of whatever you had written. The repo path goes in beside the link: the link is for
     the person, the path is for the model. */
  const insert = (a) => {
    const name = a.path.split("/").pop();
    const media = /\.(png|jpe?g|gif|svg|webp|mp4|mov|webm|m4v)$/i.test(name);
    const text = (media ? "!" : "") + "[" + name + "](" + a.url + ")\n`" + a.path + "`\n";
    const at = ta.selectionStart ?? ta.value.length;
    const before = ta.value.slice(0, at);
    ta.value = before + (before && !before.endsWith("\n") ? "\n" : "") + text + ta.value.slice(at);
    ta.selectionStart = ta.selectionEnd = before.length + text.length + 1;
    ta.focus();
  };

  const send = async (list) => {
    const repo = repoOf();
    if (!repo) { say("pick a repo first", true); return; }
    const files = [...list].filter((f) => f.size);
    if (!files.length) return;
    btn.disabled = true;
    for (const [n, f] of files.entries()) {
      say("uploading " + f.name + (files.length > 1 ? " (" + (n + 1) + "/" + files.length + ")" : "") + "…");
      try {
        const a = await upload(repo, f);
        insert(a);
        say(
          a.pushed
            ? "committed " + a.path + " to " + repo
            : "committed locally but not pushed: " + a.note,
          !a.pushed,
        );
      } catch (e) {
        say(f.name + ": " + e.message, true);
        break;
      }
    }
    btn.disabled = false;
    pick.value = "";
  };

  btn.onclick = () => pick.click();
  pick.onchange = () => send(pick.files);

  for (const zone of [node, ta]) {
    zone.addEventListener("dragover", (e) => {
      e.preventDefault();
      ta.classList.add("dropping");
    });
    zone.addEventListener("dragleave", () => ta.classList.remove("dropping"));
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      ta.classList.remove("dropping");
      send(e.dataTransfer?.files ?? []);
    });
  }
  ta.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (!files.length) return;
    e.preventDefault();
    send(files);
  });

  return { node };
}
