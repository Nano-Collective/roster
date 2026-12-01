/* The Modules screen: what the org can do beyond its staff's own runs.
 *
 * The modules that are on, as cards with their pages, their jobs and how each last went. What
 * can be turned on, as a grid; picking one walks through its setup one step at a time, from its
 * own `setup:` list, and ends by running its first job. Below them, the services staff can use
 * in their runs, which were Connectors and are modules that only give staff a service.
 *
 * A page opens in place of the list, from `#/-/modules?f=<module>/<page>`.
 */

import { getModules, getModulePage, post } from "../api.js";
import { sheet } from "../dialog.js";
import { ago, el } from "../dom.js";
import { icon } from "../icons.js";
import { render } from "../router.js";
import { S } from "../state.js";
import { connectorsSection } from "./connectors.js";

/* The last answer, so a repaint after Save does not flash an empty screen. */
let last = null;

export function viewModules(m) {
  if (S.moduleOpen && S.moduleOpen.includes("/")) return viewPage(m, S.moduleOpen);
  m.append(el("h1", { textContent: "Modules" }));
  const body = el("div");
  const services = el("div", { className: "modservices" });
  m.append(body, services);
  if (last) draw(body, last);
  else body.append(el("p", { className: "sub", textContent: "Loading…" }));
  getModules()
    .then((d) => {
      if (d.error) throw new Error(d.error);
      last = d;
      body.replaceChildren();
      draw(body, d);
    })
    .catch((err) => body.replaceChildren(el("p", { className: "err", textContent: String(err.message || err) })));
  services.append(el("h2", { className: "connhead", textContent: "Services for staff" }));
  const inner = el("div");
  services.append(inner);
  connectorsSection(inner);
}

function draw(body, d) {
  const on = d.modules.filter((x) => x.on);
  const off = d.modules.filter((x) => !x.on);

  for (const x of d.missing ?? []) {
    body.append(el("p", { className: "err connerr", textContent: x.problems.join(" ") }));
  }

  if (on.length) {
    const list = el("div", { className: "modlist" });
    for (const x of on) list.append(card(x, d));
    body.append(el("h2", { className: "connhead", textContent: "Turned on" }), list);
  }

  const grid = el("div", { className: "conngrid" });
  for (const x of off) {
    const tile = el("button", { className: "conncard" }, [
      el("span", { className: "connicon" }, [icon(x.pages.length ? "bar-chart" : x.jobs.length ? "clock" : "plug")]),
      el("span", {}, [
        el("b", { textContent: x.name }),
        el("small", { textContent: x.summary }),
        x.problems.length ? el("small", { className: "err", textContent: x.problems[0] }) : null,
      ].filter(Boolean)),
    ]);
    tile.disabled = !d.canWrite || x.problems.length > 0;
    tile.onclick = () => openSetup(x, d);
    grid.append(tile);
  }
  if (off.length) body.append(el("h2", { className: "connhead", textContent: on.length ? "Add another" : "Add a module" }), grid);
  if (!d.modules.length) {
    body.append(
      el("p", {
        className: "sub",
        textContent: "No modules yet. Ask a staff member to build one, or start one with roster module new.",
      }),
    );
  }
}

/** One module that is on: what it is, whose, its pages, its jobs, and what needs doing. */
function card(x, d) {
  const problems = [...x.problems, ...x.orgProblems];
  const status = problems.length
    ? el("span", { className: "chip hot", textContent: "Needs fixing" })
    : x.keys === "missing"
      ? el("span", { className: "chip warm", textContent: "Key missing" })
      : failed(x)
        ? el("span", { className: "chip warm", textContent: "Last run failed" })
        : el("span", { className: "chip ok", textContent: "Ready" });

  const who = el("div", { className: "connwho" });
  if (x.owner) who.append(el("span", { className: "chip", textContent: "owned by " + x.owner }));
  for (const h of x.staff) who.append(el("span", { className: "chip cool", textContent: h }));

  const pages = el("div", { className: "row modpages" });
  for (const p of x.pages) {
    const b = el("button", { className: "ghbtn primary", textContent: p.title });
    b.onclick = () => openPage(x.id + "/" + p.id);
    pages.append(b);
  }

  const jobs = el("div", { className: "modjobs" });
  for (const j of x.jobs) jobs.append(jobRow(x, j, d));

  const edit = el("button", { className: "ghbtn", textContent: "Edit" });
  edit.disabled = !d.canWrite;
  edit.onclick = () => openSetup(x, d);
  const remove = el("button", { className: "ghbtn", textContent: "Turn off" });
  remove.disabled = !d.canWrite;
  remove.onclick = () => confirmOff(x, remove);

  return el("div", { className: "modcard" }, [
    el("div", { className: "modhead" }, [
      el("span", { className: "connicon" }, [icon(x.pages.length ? "bar-chart" : "plug")]),
      el("div", { className: "conntext" }, [el("b", { textContent: x.name }), el("small", { textContent: x.summary })]),
      status,
    ]),
    problems.length ? el("ul", { className: "moderrs" }, problems.map((p) => el("li", { className: "err", textContent: p }))) : who,
    x.pages.length ? pages : null,
    x.jobs.length ? jobs : null,
    el("div", { className: "row connacts" }, [edit, remove]),
  ].filter(Boolean));
}

function failed(x) {
  const seen = new Set();
  for (const r of x.runs) {
    if (seen.has(r.job)) continue;
    seen.add(r.job);
    if (!r.ok) return true;
  }
  return false;
}

/** A job: when it runs, how it last went, and Run now. */
function jobRow(x, j, d) {
  const when = j.schedule ? "On a schedule: " + cronWords(j.schedule) : j.button ? "From the " + j.button + " button" : "After " + j.after;
  const lastRun = x.runs.find((r) => r.job === j.id);
  const state = !lastRun
    ? el("span", { className: "chip", textContent: "Not run yet" })
    : el("span", {
        className: "chip " + (lastRun.ok ? "ok" : "hot"),
        title: lastRun.note ?? "",
        textContent: (lastRun.ok ? "Ran " : "Failed ") + ago(lastRun.at),
      });
  const run = el("button", { className: "ghbtn", textContent: j.button || "Run now" });
  run.disabled = !d.canWrite || x.problems.length > 0 || x.orgProblems.length > 0;
  const out = el("span", { className: "modrunout" });
  run.onclick = () => runJob(x, j.id, "", run, out);
  return el("div", { className: "modjob" }, [
    el("div", { className: "conntext" }, [el("b", { textContent: j.id }), el("small", { textContent: when })]),
    state,
    el("div", { className: "row connacts" }, [run]),
    out,
  ]);
}

async function runJob(x, job, input, btn, out) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Starting…";
  try {
    const r = await post({ id: x.id, job, input }, "/api/modules/run");
    out.replaceChildren(
      el("a", { href: r.url, target: "_blank", rel: "noopener", textContent: "Started. Watch it on GitHub" }),
    );
    btn.textContent = "Started";
  } catch (err) {
    out.replaceChildren(el("span", { className: "err", textContent: String(err.message || err) }));
    btn.disabled = false;
    btn.textContent = label;
  }
}

/** "0 6 * * 1" in words, for the common shapes; the cron itself otherwise. */
function cronWords(cron) {
  const [mi, h, dom, mon, dow] = cron.trim().split(/\s+/);
  const days = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];
  if (!/^\d+$/.test(mi) || !/^\d+$/.test(h) || dom !== "*" || mon !== "*") return cron + " (UTC)";
  const at = String(h).padStart(2, "0") + ":" + String(mi).padStart(2, "0") + " UTC";
  if (dow === "*") return "every day at " + at;
  if (dow === "1-5") return "weekdays at " + at;
  if (/^\d$/.test(dow)) return days[Number(dow) % 7] + " at " + at;
  return cron + " (UTC)";
}

async function confirmOff(x, btn) {
  if (btn.dataset.sure !== "1") {
    btn.dataset.sure = "1";
    btn.textContent = "Turn off " + x.name + "?";
    btn.classList.add("danger");
    return;
  }
  btn.disabled = true;
  btn.textContent = "Turning off…";
  try {
    await post({ id: x.id }, "/api/modules/remove");
    last = null;
    render();
  } catch (err) {
    btn.textContent = String(err.message || err);
  }
}

/* ------------------------------- the setup walkthrough ------------------------------- */

/**
 * The steps to show: the module's own `setup:`, or, when it has none, one question for each
 * setting and key. Who gets it always comes last, then Save, then any `run` steps.
 */
export function stepsFor(x) {
  const asks = x.setup.filter((s) => !s.run);
  const fields = [...x.config, ...x.credentials.map((k) => ({ ...k, secret: true }))];
  const steps = asks.length ? asks.map((s) => ({ ...s })) : fields.map((f) => ({ ask: f.id }));
  for (const s of steps) if (s.ask) s.field = fields.find((f) => f.id === s.ask);
  steps.push({ who: true });
  return { steps, runs: x.setup.filter((s) => s.run).map((s) => s.run) };
}

function openSetup(x, d) {
  let box = null;
  const node = el("div", { className: "connform modsetup" });
  box = sheet({ node, onClose: () => {} });
  if (!box) document.querySelector("#main")?.append(node);
  walkthrough(node, x, d, () => box?.close());
}

function walkthrough(node, x, d, close) {
  const { steps, runs } = stepsFor(x);
  const values = {};
  const settings = { ...x.settings };
  const editing = x.on;
  let owner = x.owner ?? x.suggest.find((h) => d.staff.some((s) => s.handle === h)) ?? d.staff[0]?.handle ?? "";
  const picked = new Set(x.staff);
  let at = 0;

  const paint = () => {
    const step = steps[at];
    node.replaceChildren();
    node.append(
      el("h2", { className: "sheettitle", textContent: (editing ? "" : "Set up ") + x.name }),
      el("p", { className: "sub", textContent: "Step " + (at + 1) + " of " + steps.length + (runs.length ? ", then its first run" : "") }),
    );
    const status = el("div");
    const fail = (msg) => status.replaceChildren(el("p", { className: "err", textContent: msg }));

    if (step.say) {
      node.append(el("p", { className: "modsay", textContent: step.say }));
      if (step.link) {
        node.append(el("a", { className: "ghbtn", href: step.link, target: "_blank", rel: "noopener", textContent: "Open " + hostOf(step.link) }));
      }
    } else if (step.ask) {
      const f = step.field ?? { id: step.ask, label: step.ask };
      const input = el(f.multiline ? "textarea" : "input", {
        ...(f.multiline ? { rows: 6, className: "modarea" } : { type: f.secret ? "password" : "text" }),
        autocomplete: "off",
        spellcheck: false,
        placeholder: f.secret && editing ? "Leave empty to keep the stored key" : f.required === false ? "Optional" : "",
        value: f.secret ? (values[f.id] ?? "") : (settings[f.id] ?? ""),
      });
      input.oninput = () => (f.secret ? (values[f.id] = input.value) : (settings[f.id] = input.value));
      node.append(el("div", { className: "setupform" }, [el("label", { className: "field" }, [el("span", { textContent: f.label }), input])]));
      if (f.secret) node.append(el("p", { className: "sub", textContent: "Stored as a GitHub secret and never shown again." }));
      setTimeout(() => input.focus(), 0);
    } else if (step.who) {
      const select = el("select");
      for (const s of d.staff) select.append(el("option", { value: s.handle, textContent: s.name, selected: s.handle === owner }));
      const keeps = x.jobs.length || x.data;
      const othersHead = el("h3", { className: "connsub", textContent: "Who else gets it" });
      const who = el("div", { className: "connstaff" });
      // Everyone but the owner, who has it already; redrawn when the owner changes.
      const others = () => {
        const rest = d.staff.filter((s) => s.handle !== owner);
        othersHead.hidden = who.hidden = !rest.length;
        who.replaceChildren(
          ...rest.map((s) => {
            const tick = el("input", { type: "checkbox", checked: picked.has(s.handle) });
            tick.onchange = () => (tick.checked ? picked.add(s.handle) : picked.delete(s.handle));
            return el("label", { className: "conntick" }, [tick, el("span", { textContent: s.name })]);
          }),
        );
      };
      select.onchange = () => {
        owner = select.value;
        others();
      };
      others();
      node.append(
        el("h3", { className: "connsub", textContent: keeps ? "Whose is it" : "Who owns it" }),
        el("p", { className: "sub", textContent: keeps ? "Its data lives in their repo, and its jobs run there." : "Who looks after it." }),
        select,
        othersHead,
        who,
      );
    }

    const back = el("button", { className: "ghbtn", textContent: at ? "Back" : "Cancel" });
    back.onclick = () => (at ? (at--, paint()) : close());
    const lastStep = at === steps.length - 1;
    const next = el("button", { className: "ghbtn primary", textContent: lastStep ? (editing ? "Save" : "Turn on") : "Next" });
    next.onclick = async () => {
      if (step.ask && step.field) {
        const f = step.field;
        const v = String((f.secret ? values[f.id] : settings[f.id]) ?? "").trim();
        if (!v && f.required !== false && !(f.secret && editing)) return fail("Fill this in to go on.");
        if (v && f.pattern && !new RegExp(f.pattern).test(v)) return fail("That does not look like a " + f.label.toLowerCase() + ".");
      }
      if (!lastStep) {
        at++;
        return paint();
      }
      next.disabled = true;
      next.textContent = "Saving…";
      try {
        const r = await post(
          { id: x.id, owner, staff: [...picked].filter((h) => h !== owner), settings, values },
          "/api/modules/save",
        );
        last = null;
        afterSave(node, x, r, runs, close);
      } catch (err) {
        next.disabled = false;
        next.textContent = editing ? "Save" : "Turn on";
        fail(String(err.message || err));
      }
    };
    node.append(status, el("div", { className: "row connfoot" }, [next, back]));
  };
  paint();
}

/** Saved: say what happened, start the first run when the module asks for one, and offer its page. */
async function afterSave(node, x, r, runs, close) {
  node.replaceChildren(el("h2", { className: "sheettitle", textContent: x.name + " is on" }));
  const lines = el("ul", { className: "modafter" });
  node.append(lines);
  for (const c of r.callers ?? []) {
    if (!c.ok) lines.append(el("li", { className: "err", textContent: c.path + ": " + c.note }));
  }
  const done = el("button", { className: "ghbtn primary", textContent: "Done" });
  done.onclick = () => {
    close();
    render();
  };
  node.append(el("div", { className: "row connfoot" }, [done]));
  for (const job of runs) {
    const li = el("li", { textContent: "Starting " + job + "…" });
    lines.append(li);
    try {
      const started = await post({ id: x.id, job }, "/api/modules/run");
      li.replaceChildren(
        "Started " + job + ". It takes a minute or two. ",
        el("a", { href: started.url, target: "_blank", rel: "noopener", textContent: "Watch it" }),
      );
    } catch (err) {
      li.className = "err";
      li.textContent = job + " did not start: " + (err.message || err);
    }
  }
  if (x.pages[0]) {
    const open = el("button", { className: "ghbtn", textContent: "Open " + x.pages[0].title });
    open.onclick = () => {
      close();
      openPage(x.id + "/" + x.pages[0].id);
    };
    node.querySelector(".connfoot")?.append(open);
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "it";
  }
}

/* ------------------------------------- pages ------------------------------------- */

function openPage(ref) {
  S.view = "modules";
  S.moduleOpen = ref;
  render();
}

function viewPage(m, ref) {
  const [mod, page] = ref.split("/");
  const back = el("button", { className: "ghbtn modback", textContent: "All modules" });
  back.onclick = () => {
    S.moduleOpen = null;
    render();
  };
  const title = el("h1", { textContent: "…" });
  const body = el("div", { className: "modpage" });
  m.append(back, title, body);
  getModulePage(mod, page)
    .then((p) => {
      if (p.error) throw new Error(p.error);
      title.textContent = p.title;
      for (const msg of p.problems) body.append(el("p", { className: "err connerr", textContent: msg }));
      if (p.kind === "html") body.append(customPage(p));
      else for (const b of p.blocks) body.append(block(b, p));
    })
    .catch((err) => body.replaceChildren(el("p", { className: "err", textContent: String(err.message || err) })));
}

/**
 * A page the module wrote itself, in a sandbox: scripts run, but it is its own origin, so it
 * cannot reach this page, the session or the API. Its data arrives by message once it loads.
 */
function customPage(p) {
  const frame = el("iframe", { className: "modframe", title: p.title });
  frame.setAttribute("sandbox", "allow-scripts");
  frame.srcdoc = p.html;
  frame.onload = () => frame.contentWindow?.postMessage({ roster: { module: p.module, page: p.id, files: p.files } }, "*");
  return frame;
}

/** Rows from a CSV or JSON file: a list of objects either way. `path` digs into JSON first. */
export function rowsOf(text, name, path) {
  if (text === undefined) return [];
  if (/\.json$/i.test(name)) {
    let v;
    try {
      v = JSON.parse(text);
    } catch {
      return [];
    }
    if (path) for (const k of String(path).split(".")) v = v?.[k];
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") return [v];
    return v === undefined ? [] : [{ value: v }];
  }
  return parseCsv(text);
}

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  const [head, ...rest] = rows.filter((r) => r.some((x) => x !== ""));
  if (!head) return [];
  return rest.map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), r[i] ?? ""])));
}

const num = (v) => {
  const n = Number(String(v ?? "").replace(/[,%\s]/g, ""));
  return Number.isFinite(n) ? n : null;
};

const fmt = (n) =>
  n === null ? "–" : Math.abs(n) >= 1000 ? Math.round(n).toLocaleString() : String(Math.round(n * 100) / 100);

function block(b, p) {
  const rows = b.file ? rowsOf(p.files[b.file], String(b.file), b.path) : [];
  const limit = Number(b.limit) || 0;
  const recent = limit ? rows.slice(-limit) : rows;
  const head = b.title ? el("h3", { className: "modbtitle", textContent: b.title }) : null;
  if (b.type === "note") return el("div", { className: "modblock modnote" }, [head, el("p", { textContent: String(b.text ?? "") })].filter(Boolean));
  if (b.file && !(b.file in p.files)) return el("div", { className: "modblock" }, [head, el("p", { className: "sub", textContent: "No data yet." })].filter(Boolean));
  if (b.type === "stat") return stat(b, rows, head);
  if (b.type === "table") return table(b, recent, head);
  if (b.type === "line" || b.type === "bar") return chart(b, recent, head);
  if (b.type === "files") return files(b, p, head);
  return el("div");
}

function stat(b, rows, head) {
  const col = String(b.column ?? "value");
  let value = null;
  let delta = null;
  if (b.sum) value = rows.reduce((s, r) => s + (num(r[col]) ?? 0), 0);
  else if (rows.length) {
    value = num(rows[rows.length - 1][col]);
    const prev = rows.length > 1 ? num(rows[rows.length - 2][col]) : null;
    if (value !== null && prev) delta = (value - prev) / Math.abs(prev);
  }
  return el("div", { className: "modblock modstat" }, [
    el("small", { textContent: String(b.title ?? b.label ?? col) }),
    el("b", { textContent: fmt(value) + (b.unit ? String(b.unit) : "") }),
    delta === null
      ? null
      : el("span", { className: "chip " + (delta >= 0 ? "ok" : "warm"), textContent: (delta >= 0 ? "+" : "") + Math.round(delta * 100) + "% on the one before" }),
  ].filter(Boolean));
}

function table(b, rows, head) {
  const cols = Array.isArray(b.columns) && b.columns.length ? b.columns.map(String) : Object.keys(rows[0] ?? {});
  const t = el("table", { className: "modtable" });
  t.append(el("thead", {}, [el("tr", {}, cols.map((c) => el("th", { textContent: c })))]));
  const shown = b.newest_first === false ? rows : [...rows].reverse();
  t.append(el("tbody", {}, shown.map((r) => el("tr", {}, cols.map((c) => el("td", { textContent: String(r[c] ?? "") }))))));
  return el("div", { className: "modblock" }, [head, el("div", { className: "modscroll" }, [t])].filter(Boolean));
}

const SVG = "http://www.w3.org/2000/svg";
const svg = (tag, attrs = {}) => {
  const n = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
};

/** A line or bar chart, drawn by hand: a few series over a few dozen rows needs no library. */
function chart(b, rows, head) {
  const x = String(b.x ?? Object.keys(rows[0] ?? {})[0] ?? "");
  const ys = (Array.isArray(b.y) ? b.y : [b.y ?? Object.keys(rows[0] ?? {})[1]]).filter(Boolean).map(String);
  const W = 640;
  const H = 200;
  const pad = { l: 44, r: 10, t: 10, b: 24 };
  const values = rows.flatMap((r) => ys.map((y) => num(r[y]) ?? 0));
  const max = Math.max(1, ...values);
  const n = Math.max(1, rows.length);
  const px = (i) => pad.l + ((W - pad.l - pad.r) * (b.type === "bar" ? i + 0.5 : i)) / (b.type === "bar" ? n : Math.max(1, n - 1));
  const py = (v) => H - pad.b - ((H - pad.t - pad.b) * v) / max;
  const box = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "modchart", role: "img", "aria-label": b.title ?? ys.join(", ") });
  for (const f of [0, 0.5, 1]) {
    const yv = max * f;
    box.append(svg("line", { x1: pad.l, x2: W - pad.r, y1: py(yv), y2: py(yv), class: "grid" }));
    const t = svg("text", { x: pad.l - 6, y: py(yv) + 4, class: "axis", "text-anchor": "end" });
    t.textContent = fmt(yv);
    box.append(t);
  }
  if (rows.length) {
    for (const [i, label] of [[0, rows[0][x]], [rows.length - 1, rows[rows.length - 1][x]]]) {
      const t = svg("text", { x: px(i), y: H - 6, class: "axis", "text-anchor": i ? "end" : "start" });
      t.textContent = String(label ?? "");
      box.append(t);
    }
  }
  ys.forEach((y, k) => {
    if (b.type === "bar") {
      const slot = (W - pad.l - pad.r) / n;
      const w = Math.max(1, (slot * 0.8) / ys.length);
      rows.forEach((r, i) => {
        const v = num(r[y]) ?? 0;
        const rect = svg("rect", { x: px(i) - (slot * 0.4) + k * w, y: py(v), width: w, height: Math.max(0, H - pad.b - py(v)), class: "s" + (k % 4) });
        rect.append(Object.assign(svg("title"), { textContent: `${r[x]}: ${y} ${fmt(v)}` }));
        box.append(rect);
      });
    } else {
      const pts = rows.map((r, i) => `${px(i)},${py(num(r[y]) ?? 0)}`).join(" ");
      box.append(svg("polyline", { points: pts, class: "s" + (k % 4) }));
    }
  });
  const legend = el("div", { className: "modlegend" }, ys.map((y, k) => el("span", { className: "s" + (k % 4), textContent: y })));
  return el("div", { className: "modblock" }, [head, box, ys.length > 1 ? legend : null].filter(Boolean));
}

/** Files in a folder of the module's data, each with the module's button: Post this draft. */
function files(b, p, head) {
  const button = p.buttons.find((x) => x.job === b.button);
  const items = Array.isArray(b.items) ? b.items : [];
  const list = el("div", { className: "modfiles" });
  if (!items.length) list.append(el("p", { className: "sub", textContent: "Nothing here." }));
  for (const name of items) {
    const out = el("span", { className: "modrunout" });
    const go = button ? el("button", { className: "ghbtn primary", textContent: button.label }) : null;
    if (go) go.onclick = () => runJob({ id: p.module }, button.job, name, go, out);
    list.append(
      el("div", { className: "modfile" }, [
        el("b", { textContent: name.split("/").pop() }),
        el("pre", { textContent: String(p.files[name] ?? "").slice(0, 600) }),
        go ? el("div", { className: "row connacts" }, [go, out]) : null,
      ].filter(Boolean)),
    );
  }
  return el("div", { className: "modblock" }, [head, list].filter(Boolean));
}
