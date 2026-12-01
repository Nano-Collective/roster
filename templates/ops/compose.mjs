#!/usr/bin/env node
// Composes the runtime prompt for one staff member, for one kind of run.
//
// This file is VENDORED into every tenant's ops repo on purpose: the workflow that runs an agent
// must not depend on npm, on a network call, or on an org the tenant does not control. It is also
// the single source of truth for composition - `roster prompt` imports this exact file, so what you
// see locally is byte-for-byte what the agent is sent.
//
// Dependency-free by design, including the YAML parsing. Manifests are deliberately simple enough
// for the subset below; `roster lint` enforces that.
//
// Usage:  node compose.mjs --staff cmo --kind daily [--ops .] [--brains ..]

import * as nodeFs from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// Beside this file in a tenant, but read without failing when it is not: an ops repo vendored
// before connectors existed still composes, with no services in its prompts.
const { connectorsOf } = await import("./connectors.mjs").catch(() => ({ connectorsOf: () => [] }));
// The same for modules: an ops repo from before them composes, with no modules in its prompts.
const modulesLib = await import("./modules.mjs").catch(() => null);

// ---------------------------------------------------------------------------
// A strict, tiny YAML subset: nested maps, lists of scalars, lists of inline
// maps ({a: 1, b: 2}), and scalars. Anything else is an error rather than a
// silent misparse - a manifest that needs more than this is a manifest that has
// outgrown being a manifest.
// ---------------------------------------------------------------------------

export function parseYaml(text, file = "<yaml>") {
  const lines = [];
  text.split("\n").forEach((raw, i) => {
    const noComment = stripComment(raw);
    if (!noComment.trim()) return;
    if (noComment.trim() === "---") return;
    lines.push({ n: i + 1, indent: raw.match(/^ */)[0].length, text: noComment.trimEnd() });
  });

  let pos = 0;
  const fail = (msg, line) => {
    throw new Error(`${file}:${line?.n ?? "?"} ${msg}`);
  };

  function parseBlock(indent) {
    const first = lines[pos];
    if (!first) return null;
    if (first.text.trim().startsWith("- ")) return parseList(indent);
    return parseMap(indent);
  }

  function parseMap(indent) {
    const out = {};
    while (pos < lines.length) {
      const line = lines[pos];
      if (line.indent < indent) break;
      if (line.indent > indent) fail("unexpected indentation", line);
      const body = line.text.trim();
      if (body.startsWith("- ")) break;
      const m = body.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
      if (!m) fail(`expected "key: value", got ${JSON.stringify(body)}`, line);
      const [, key, rest] = m;
      pos++;
      if (rest === "") {
        const next = lines[pos];
        if (next && next.indent > indent) out[key] = parseBlock(next.indent);
        else out[key] = null;
      } else {
        out[key] = parseScalar(rest, line);
      }
    }
    return out;
  }

  function parseList(indent) {
    const out = [];
    while (pos < lines.length) {
      const line = lines[pos];
      if (line.indent < indent) break;
      const body = line.text.trim();
      if (!body.startsWith("- ")) break;
      if (line.indent > indent) fail("unexpected indentation in list", line);
      const item = body.slice(2).trim();
      pos++;
      if (item.startsWith("{") && item.endsWith("}")) {
        out.push(parseInlineMap(item, line));
      } else if (/^[A-Za-z0-9_.-]+:/.test(item)) {
        // "- key: value" then possibly more keys indented under it
        const sub = { ...parseInlinePair(item, line) };
        while (pos < lines.length && lines[pos].indent > indent) {
          const c = lines[pos];
          const cm = c.text.trim().match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
          if (!cm) fail(`expected "key: value" in list item, got ${JSON.stringify(c.text.trim())}`, c);
          pos++;
          if (cm[2] === "") {
            const next = lines[pos];
            sub[cm[1]] = next && next.indent > c.indent ? parseBlock(next.indent) : null;
          } else {
            sub[cm[1]] = parseScalar(cm[2], c);
          }
        }
        out.push(sub);
      } else {
        out.push(parseScalar(item, line));
      }
    }
    return out;
  }

  function parseInlinePair(item, line) {
    const m = item.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
    if (!m) fail("bad list item", line);
    return { [m[1]]: m[2] === "" ? null : parseScalar(m[2], line) };
  }

  function parseInlineMap(item, line) {
    const out = {};
    for (const part of splitTopLevel(item.slice(1, -1))) {
      if (!part.trim()) continue;
      const m = part.match(/^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
      if (!m) fail(`bad inline map entry ${JSON.stringify(part)}`, line);
      out[m[1]] = parseScalar(m[2].trim(), line);
    }
    return out;
  }

  const root = parseBlock(lines.length ? lines[0].indent : 0);
  if (pos < lines.length) fail("could not parse to end of file", lines[pos]);
  return root ?? {};
}

function stripComment(raw) {
  let out = "";
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote) {
      out += c;
      if (c === quote && raw[i - 1] !== "\\") quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      out += c;
      continue;
    }
    if (c === "#" && (i === 0 || /\s/.test(raw[i - 1]))) break;
    out += c;
  }
  return out;
}

function splitTopLevel(s) {
  const parts = [];
  let depth = 0;
  let cur = "";
  let quote = null;
  for (const c of s) {
    // A comma inside quotes is text: a module's setup step says "Open it, then Settings".
    if (quote) {
      if (c === quote) quote = null;
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    if (c === "{" || c === "[") depth++;
    if (c === "}" || c === "]") depth--;
    if (c === "," && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  parts.push(cur);
  return parts;
}

function parseScalar(raw, line) {
  const v = raw.trim();
  if (v.startsWith("[") && v.endsWith("]")) {
    const inner = v.slice(1, -1).trim();
    return inner === "" ? [] : splitTopLevel(inner).map((s) => parseScalar(s, line));
  }
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1);
  }
  if (v === "true") return true;
  if (v === "false") return false;
  if (v === "null" || v === "~") return null;
  if (/^-?\d+$/.test(v)) return Number(v);
  return v;
}

// ---------------------------------------------------------------------------
// Templating: {{ path.to.value }}, {{> partial.md }}, {{#if path}}…{{/if}}
// ---------------------------------------------------------------------------

const MAX_INCLUDE_DEPTH = 8;

/* A partial's output is scanned again by the template that included it, so a value containing
   `{{` would be rendered as though somebody had written it into a prompt: a PR title saying
   `{{nope}}` failed the run, and one saying `{{> some/file}}` read that file in. Values are
   fenced off with a character no template can contain, and let back out once, at the end. */
const FENCE = "\u0000";

export function render(template, ctx, readPartial, depth = 0) {
  if (depth > MAX_INCLUDE_DEPTH) throw new Error("include depth exceeded; a partial probably includes itself");

  // Conditionals first, so an excluded block's includes are never read.
  let out = template.replace(
    /\{\{#if\s+([A-Za-z0-9_.]+)\s*\}\}\n?([\s\S]*?)\{\{\/if\}\}\n?/g,
    (_, path, body) => (truthy(lookup(ctx, path)) ? body : ""),
  );

  // {{> path}} is required; {{>? path}} renders empty when absent, which is how a
  // staff member opts out of an override the org offers.
  out = out.replace(/\{\{>(\??)\s*([^}\s]+)\s*\}\}/g, (_, optional, rel) => {
    const partial = readPartial(rel);
    if (partial === null) {
      if (optional) return "";
      throw new Error(`partial not found: ${rel}`);
    }
    return render(partial, ctx, readPartial, depth + 1).replace(/\n+$/, "");
  });

  out = out.replace(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g, (_, path) => {
    const v = lookup(ctx, path);
    if (v === undefined || v === null) {
      if (path.startsWith("event.")) {
        throw new Error(
          `{{${path}}} needs trigger context, which arrives as ROSTER_CONTEXT.\n` +
            `  A "mention" prompt is written for the comment that woke it, so it cannot\n` +
            `  be composed without one. To see it locally:\n` +
            `    ROSTER_CONTEXT='{"issue_number":"1","comment_id":"1","repo":"o/r"}' \\\n` +
            `      node compose.mjs --staff <handle> --kind <kind>`,
        );
      }
      throw new Error(`unknown or empty placeholder: {{${path}}}`);
    }
    return String(v).replace(/\{\{/g, FENCE);
  });

  return depth === 0 ? out.replaceAll(FENCE, "{{") : out;
}

function lookup(ctx, path) {
  return path.split(".").reduce((acc, k) => (acc == null ? undefined : acc[k]), ctx);
}

function truthy(v) {
  return !(v === undefined || v === null || v === false || v === "" || (Array.isArray(v) && v.length === 0));
}

// ---------------------------------------------------------------------------
// Who the staff answer to
//
// One person was written as `human:`. More than one is a `humans:` list. Both are read, the
// singular still works, and the first entry is the one the prose addresses. Anyone marked
// `view_only` reads along and nothing more: they are left out of everything that says who the
// staff answer to, and named only so a staff member knows what not to act on. Duplicated in
// roster's own src/lib/humans.ts rather than imported, for the same reason the YAML parser
// above is: a run must not depend on npm or on a network call.
// ---------------------------------------------------------------------------

export function readHumans(org) {
  const listed = Array.isArray(org?.humans) ? org.humans : org?.humans ? [org.humans] : [];
  const out = [];
  for (const entry of [...listed, org?.human].filter(Boolean)) {
    const github = String(entry.github ?? entry.login ?? "").trim();
    const name = String(entry.name ?? github).trim();
    if (!github && !name) continue;
    if (github && out.some((h) => h.github.toLowerCase() === github.toLowerCase())) continue;
    out.push({
      github,
      name: name || github,
      marker: String(entry.marker ?? "").trim() || defaultMarker(name || github),
      role: entry.role ?? undefined,
      ...(handlesOf(entry.handles).length ? { handles: handlesOf(entry.handles) } : {}),
      ...(entry.view_only === true ? { viewOnly: true } : {}),
    });
  }
  return out;
}

/** `handles: [marketing, content]`, or one string, as a list of what that person looks after. */
function handlesOf(v) {
  const list = Array.isArray(v) ? v : v ? String(v).split(",") : [];
  return list.map((x) => String(x ?? "").trim()).filter(Boolean);
}

/** Who looks after what, one line each, for when there is more than one person to ask. */
export function handlesList(humans) {
  if (humans.length < 2 || !humans.some((h) => h.handles?.length)) return "";
  return humans
    .map((h) => {
      const who = `- **${h.name}**${h.github ? ` (@${h.github}, label \`${h.marker}\`)` : ""}`;
      return h.handles?.length ? `${who}: ${h.handles.join(", ")}` : `${who}: anything else`;
    })
    .join("\n");
}

/** "Will (@will-lamerton) and Sam (@sam)", for a sentence in a prompt. */
export function humanSentence(humans) {
  const parts = humans.map((h) => (h.github ? `${h.name} (@${h.github})` : h.name));
  if (parts.length < 2) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

function defaultMarker(name) {
  return (
    String(name)
      .trim()
      .split(/[\s-]+/)[0]
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "") || "human"
  );
}

// ---------------------------------------------------------------------------
// Composition
// ---------------------------------------------------------------------------

// `fs` and `context` are for the portal, which composes from a copy of the repos held in memory
// rather than from a checkout, for a preview rather than a run. A workflow passes neither.
export function compose({
  opsDir,
  brainsDir,
  staff,
  kind,
  runDir,
  fs = nodeFs,
  context = process.env.ROSTER_CONTEXT,
}) {
  const { readFileSync, existsSync } = fs;
  const org = parseYaml(readFileSync(join(opsDir, "org.yaml"), "utf8"), "org.yaml");

  const entry = (org.staff ?? []).find((s) => s.handle === staff);
  if (!entry) {
    const known = (org.staff ?? []).map((s) => s.handle).join(", ") || "none";
    throw new Error(`unknown staff handle "${staff}". org.yaml knows: ${known}`);
  }

  const brainDir = resolve(brainsDir, entry.dir ?? entry.handle);
  const staffFile = join(brainDir, "staff.yaml");
  if (!existsSync(staffFile)) throw new Error(`no staff.yaml at ${staffFile}`);
  const self = parseYaml(readFileSync(staffFile, "utf8"), `${entry.handle}/staff.yaml`);

  const peers = (org.staff ?? [])
    .filter((s) => s.handle !== staff)
    .map((s) => ({ ...s, ...(s.dir ? {} : { dir: s.handle }) }));

  // Trigger context (the comment that woke us, the PR we were asked to amend) arrives as
  // JSON in the environment rather than as arguments, so a workflow never has to quote a
  // comment body onto a command line.
  let event = {};
  if (context) {
    try {
      event = JSON.parse(context);
    } catch (err) {
      throw new Error(`ROSTER_CONTEXT is not valid JSON: ${err.message}`);
    }
  }

  // The `issues` route carries no comment: the ask is the body of a new issue. There is no
  // `{{#unless}}`, and a prompt that tells an agent to read comment `` as its first instruction
  // sends it to a 404 before it has read anything. So the absence is a value of its own.
  if (Object.keys(event).length) event = { ...event, no_comment: !event.comment_id };

  // Who started this run, as flags: the prompt language has `{{#if}}` and nothing to compare
  // with. A peer's ask reads differently from a person's, and a follow-on picks up mid-task.
  const trigger = String(event.trigger ?? "");
  event = {
    ...event,
    from_peer: trigger === "peer",
    from_human: trigger !== "peer",
    follow_on: trigger === "follow-on",
  };

  // A routine run carries the routine's id; what to do is the person's own words in
  // routines/<id>.md. Read as a value, never rendered as a template, like the in-flight list.
  const routineId = String(event.routine ?? "");
  let routine = null;
  if (/^[a-z0-9][a-z0-9-]{0,39}$/.test(routineId)) {
    const file = join(brainDir, "routines", `${routineId}.md`);
    if (existsSync(file)) {
      const text = readFileSync(file, "utf8").trimStart();
      const heading = /^#\s+(.+)\n?/.exec(text);
      routine = {
        id: routineId,
        title: heading ? heading[1].trim() : routineId,
        body: (heading ? text.slice(heading[0].length) : text).trim(),
      };
    } else {
      routine = { id: routineId, title: routineId, body: "", missing: true };
    }
  }

  // What people have open on the product repos, gathered by inflight.mjs just before this runs.
  // Read as a value and never rendered as a template: it is PR titles, which are a person's
  // words, and a `{{` in one must not be able to break composition.
  const inflightFile = join(runDir ?? join(brainsDir, ".roster-run"), "inflight.md");
  const inflight = existsSync(inflightFile) ? readFileSync(inflightFile, "utf8").trim() : "";

  // The modules this staff member owns or is given, and what each one's STAFF.md tells them.
  // STAFF.md is read as a value and never rendered, like a routine: a `{{` in it is text.
  let mods = [];
  let mine = [];
  let moduleServices = [];
  if (modulesLib) {
    try {
      mods = modulesLib.readModules(opsDir, parseYaml, fs);
      mine = modulesLib.modulesOf(org, mods, staff).filter((e) => !e.problems.length);
      moduleServices = modulesLib.mcpServices(org, mods);
    } catch {
      /* A broken module folder costs the section, never the run. */
    }
  }
  const dirOf = (h) => {
    const s = (org.staff ?? []).find((x) => x.handle === h);
    return s ? (s.dir ?? s.handle) : h;
  };
  const moduleList = mine
    .map((e) => {
      const lines = [`- **${e.name}** (\`${e.id}\`): ${e.module.summary}`];
      if (e.module.data && e.owner) {
        const whose = e.owner === staff ? "yours" : `${e.owner}'s, read only`;
        lines.push(`  Its data is in \`${dirOf(e.owner)}/${e.module.data}\` (${whose}).`);
      }
      const note = join(opsDir, "modules", e.id, "STAFF.md");
      if (existsSync(note)) {
        const text = readFileSync(note, "utf8").trim().replace(/^#.*\n+/, "");
        if (text) lines.push(...text.split("\n").map((l) => (l ? `  ${l}` : "")));
      }
      return lines.join("\n");
    })
    .join("\n");
  const otherModules = mods
    .filter((m) => !mine.some((e) => e.id === m.id) && !m.problems.length)
    .map((m) => `\`${m.id}\``)
    .join(", ");

  const everyone = readHumans(org);
  const humans = everyone.filter((h) => !h.viewOnly);
  const ctx = {
    org,
    event,
    // The first is who the prose addresses; `humans` is everybody the mention gate accepts.
    human: humans[0] ?? org.human,
    humans,
    ops: { dir: org.ops_dir ?? "roster-ops" },
    // `dir` lives in the org registry (it is where the checkout lands), everything
    // else lives in the staff member's own manifest.
    staff: {
      ...self,
      dir: entry.dir ?? entry.handle,
      // The repo this role contributes to but does not own. Named explicitly in the
      // prompt because "a repo you do not own" is vaguer than an agent needs.
      product: (self.works_in ?? [])[0] ?? null,
      // Absent from manifests written before it existed; the callers fall back to the same.
      max_runs_per_day: self.max_runs_per_day ?? 6,
      // One staff member drafts next month's org/priorities.md, so there is one draft rather
      // than one per person: whoever org.yaml lists first.
      drafts_priorities: (org.staff ?? [])[0]?.handle === staff,
    },
    peers,
    peer: peers[0] ?? null,
    kind,
    routine,
    // Convenience strings the fragments lean on, computed once here so a
    // fragment never has to do string work.
    peer_list: peers.map((p) => `- \`${p.dir}/\` - the ${p.name}'s brain`).join("\n"),
    // Everybody who can wake this staff member and rule on their work, and the same list
    // without the one the prose already names. Empty when there is only one, which is what
    // makes `{{#if humans_extra}}` the right way to mention the others at all.
    human_list: humanSentence(humans),
    inflight,
    humans_extra: humanSentence(humans.slice(1)),
    // Who looks after what, when an org has said. Empty for one person, and the rule goes.
    humans_handles: handlesList(humans),
    // Who can read along and cannot rule. Empty, and the paragraph gone, when nobody is.
    humans_viewing: humanSentence(everyone.filter((h) => h.viewOnly)),
    // The services this staff member may use, as a list for the prompt. Empty, and the section
    // gone, when they have none. Whether each one's key is present is only known in the run.
    connectors: connectorsOf(org, staff, moduleServices)
      .filter((c) => !c.problem)
      .map((c) => {
        const ro = c.readOnly || self.permissions === "read-only";
        return `- **${c.name}**, as the \`${c.id}\` MCP server${ro ? ", read only" : ""}`;
      })
      .join("\n"),
    // The modules this staff member has, as a list, and the ids of the rest of the org's.
    modules: moduleList,
    modules_other: otherModules,
  };

  // "staff:foo.md" resolves inside the staff member's own brain repo, which is how a
  // role overrides or extends an org fragment without forking it.
  const readPartial = (rel) => {
    const p = rel.startsWith("staff:") ? join(brainDir, rel.slice(6)) : join(opsDir, rel);
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  };

  const kindFile = join(opsDir, "prompts", `${kind}.md`);
  if (!existsSync(kindFile)) throw new Error(`no prompt for kind "${kind}" at ${kindFile}`);

  const body = render(readFileSync(kindFile, "utf8"), ctx, readPartial);
  return body.replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith("--")) throw new Error(`unexpected argument ${argv[i]}`);
    args[argv[i].slice(2)] = argv[i + 1];
  }
  if (!args.staff || !args.kind) {
    console.error("usage: node compose.mjs --staff <handle> --kind <daily|mention> [--ops DIR] [--brains DIR]");
    process.exit(2);
  }
  const opsDir = resolve(args.ops ?? dirname(fileURLToPath(import.meta.url)));
  const brainsDir = resolve(args.brains ?? join(opsDir, ".."));
  process.stdout.write(compose({ opsDir, brainsDir, staff: args.staff, kind: args.kind }));
}

// Run as a script, and only as itself: bundled into another program (the portal's), this file's
// URL is that program's, and `node <program>` must not be taken for `node compose.mjs`.
const self = import.meta.url ? fileURLToPath(import.meta.url) : "";
if (process.argv[1] && self.endsWith("compose.mjs") && resolve(process.argv[1]) === resolve(self)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`compose: ${err.message}`);
    process.exit(1);
  }
}
