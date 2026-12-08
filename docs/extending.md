---
title: "Extending it"
description: "The five seams, and which one to reach for."
sidebar_order: 7
---

# Extending it for your business

Five seams, in the order you are likely to reach for them.

## 1. Change how everyone works

Edit `org/*.md` in the ops repo. It reaches every staff member on their next run.

The [Org screen](portal.md#org) is exactly this seam: every one of these files listed off disk
with a line saying what it is for, an Edit button, and a save that commits and pushes. The list
comes off disk rather than being written into the page, so a file you add yourself is editable
there too.

| File | For |
|---|---|
| `business.md` | what the business is. The one everything else is downstream of. |
| `voice.md` | house style. How anything anyone writes should read. |
| `guardrails.md` | non-negotiables. What nobody may do, regardless of charter. |
| `operating.md` | the autonomy contract: the boot ritual, the hand-off, decision rights. |

This is the seam that pays. A rule written here is one file, and the next morning everybody
has it.

Keep the split honest. If a rule would be true of every staff member you will ever hire, it
belongs here. If it is about one role, it belongs in that role's charter.

## 2. Change what a staff member is sent

`prompts/` holds the fragments `compose.mjs` assembles.

```
_identity.md    who you are posting as, and where
_paths.md       where things are in the runner checkout
daily.md        the scheduled session
mention.md      a focused task from a comment
```

The syntax is small on purpose: `{{ path.to.value }}`, `{{> partial.md }}`,
`{{>? optional.md }}` and `{{#if path}}...{{/if}}`. Conditionals do not nest.

**Guard anything that assumes a manifest field.** `{{staff.product.repo}}` is empty for a staff
member whose `works_in` is empty, and an unresolved placeholder is a hard error rather than a
blank. Wrap it:

```
{{#if staff.product}}
... anything that mentions the product repo ...
{{/if}}
```

A staff member can override a fragment for themselves. `{{>? staff:prompts/work.md}}` in
`daily.md` renders `prompts/work.md` from their own brain repo if it exists, and nothing if it
does not. That is how one role gets a different working ritual without changing anybody else's.

See what you actually built on the [Prompt screen](portal.md#prompt), which walks the includes
rather than listing them from memory, so a fragment you just added shows up on it, marked with
the repo it came from. An optional fragment a role does not have is shown as absent rather than
hidden. The layers are editable there too, subject to the writable list on that page.

From a terminal:

```bash
roster prompt cto --kind daily
```

## 3. Give a role something new to keep

Declare a surface in `staff.yaml`:

```yaml
surfaces:
  - { path: assets/, render: gallery }
  - { path: data/,   render: table }
```

The portal renders it without knowing what the role is. `render` is one of `memory`, `doc`,
`gallery`, `table` or `code`.

A surface is also a promise: `roster doctor` warns when one is declared and not on disk.

## 4. Give the org a capability

Make a [module](modules.md): a folder in the ops repo's `modules/` with a `module.yaml`, the
scripts its jobs run, and its pages.

```bash
roster module new uptime --apply
roster module validate uptime
```

This is the seam for anything that has to happen without an agent: data fetched on a schedule, a
check that opens an issue when it fails, a button that posts a draft, a page of numbers, a service
for staff. Once it is merged, it is turned on from the portal's Modules screen, which walks
through its keys and writes the workflow that runs its jobs.

Reach for a module before a hand-written workflow. A workflow in a brain repo is invisible to the
portal, nobody else can reuse it, and `roster doctor` warns about it. Staff are told the same. See
[making a module](modules.md#making-a-module).

## 5. Change what a new hire starts with

`templates/brain/` in the framework is what `roster hire` renders. Editing it changes every
future hire and nothing that already exists.

Filenames are rendered too, which is why the callers are `%%STAFF%%-daily.yaml`.

Two classes of file, and the difference decides what `roster upgrade` does later:

- **The caller workflows** are generated. They track the template forever and are regenerated
  wholesale.
- **Everything else** is scaffold. It belongs to the staff member from the moment it is
  created, and upgrade only ever adds a new one, never rewrites an existing one. That is why a
  working agent's `CHARTER.md` and `memory/INDEX.md` are safe from you.

## What not to extend

`compose.mjs`, `agents.mjs`, `connectors.mjs`, `modules.mjs`, `runner-plan.mjs`,
`session.yaml`, `module-job.yaml` and the modules roster ships are the framework's. Change them in
the framework and run `roster upgrade`. To change what a built-in module does, write a module
that `uses:` it. Editing them in the tenant works until the
framework touches the same file, and `roster upgrade --check` fails on it for that reason.
