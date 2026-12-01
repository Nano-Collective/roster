---
title: "Modules"
description: "Give the org a capability: a data source, a page, a job, a service."
sidebar_order: 25
---

# Modules

A module is one capability the org can turn on: weekly numbers from an analytics service, a page
in the portal, a job that posts something when you press a button, an outside service for staff
to use. Each one is a folder in the ops repo's `modules/`, described by a `module.yaml`.

Modules are how an org grows without hand-written workflows scattered through its repos. They are
declared rather than wired in, so `roster upgrade` can change roster underneath them without
breaking them, and roster can check one before it ever runs.

Some modules ship with roster, and `roster upgrade` keeps them up to date. The rest are the org's
own, written by its people or its staff, and `roster upgrade` never touches them.

> **Alpha.** Today roster reads and checks modules, and turns them on and off. Running their
> jobs, showing their pages in the portal and the portal's setup walkthrough are on the way.

## Using one

```bash
roster module list                              # what there is, and what is on
roster module enable umami --owner cmo --apply  # turn one on
roster module validate                          # check everything
```

`enable` asks for the module's keys, stores them as GitHub secrets named
`MODULE_<ID>_<FIELD>`, and records the rest in [`org.yaml`](org-yaml.md#modules):

```yaml
modules:
  umami:
    owner: cmo
    staff: [cto]
    site: 1b2c3d
```

The **owner** is the staff member whose brain repo holds the module's data and runs its jobs.
**Staff** are the others it is given to.

## Writing one

```bash
roster module new weekly-read --name "Weekly read" --apply
```

That writes `modules/weekly-read/` with a `module.yaml` that is valid and does nothing yet, and
a `README.md`. Fill in the parts it needs, run `roster module validate weekly-read`, and open a
pull request on the ops repo.

```yaml
id: umami
name: Umami Analytics
summary: Weekly traffic and events from Umami.
roster: 1
suggest: [cmo]
config:
  - { id: site, label: Website ID }
credentials:
  - { id: token, label: API key }
jobs:
  - { id: weekly, run: jobs/weekly.mjs, schedule: "0 6 * * 1" }
data: data/umami/
pages:
  - { id: traffic, title: Traffic, file: pages/traffic.yaml }
setup:
  - { say: "Open Umami, then Settings, then API keys.", link: "https://cloud.umami.is" }
  - { ask: token }
  - { ask: site }
  - { run: weekly }
```

| Field | Required | Means |
|---|---|---|
| `id` | yes | Lower case letters, digits and `-`. The same as its folder. |
| `name` | yes | What people see. |
| `summary` | yes | One sentence saying what it gives the org. |
| `roster` | yes | The contract it was written against. Today that is `1`. |
| `suggest` | no | Who usually gets it. The first one is its usual owner. |
| `config` | no | Settings the org fills in, kept in `org.yaml`. Each has an `id`, a `label`, and optionally `required: false`, a `pattern` a value must match, and `multiline: true` for a paste of several lines. |
| `credentials` | no | Keys, kept as GitHub secrets. Each has an `id`, a `label`, and optionally a `pattern` and `multiline: true`, for a key that is a file, like a service account's JSON. |
| `uses` | no | Other modules this one builds on. See [Composing](#composing). |
| `jobs` | no | Work with no agent in it. Each has an `id`, the script it `run`s, and exactly one of `schedule` (a five-field cron in numbers, UTC), `button` (the label of a button in the portal) or `after` (`<module>.<job>`). |
| `data` | no | Where its jobs write, under `data/` in the owner's brain repo. Defaults to `data/<id>/` for a module with jobs. |
| `pages` | no | Pages in the portal. Each has an `id`, a `title` and a `file`: a `.yaml` page of blocks, or a folder's `index.html`. |
| `setup` | no | The walkthrough for turning it on. Each step is one of `say` (with an optional `link`), `ask` (a config or credential id) or `run` (a job id). If there is a walkthrough, it has to ask for every key and every required setting. |

Beside `module.yaml`, `README.md` says what the module is for, and `STAFF.md`, when there is one,
is what the staff it is given to are told about it.

`module.yaml` uses the same strict YAML subset as every roster manifest: maps, lists, and
`{ inline: maps }`. Put text with a comma in quotes, or write the step as a list item of its
own:

```yaml
setup:
  - say: Copy the website ID from the site's settings, then paste it here.
```

## Composing

A module can build on others. `uses:` names them, a job can run straight `after:` one of theirs,
and its pages can read their data. A report that joins Umami and Search Console is a small module
of its own:

```yaml
id: traffic-report
name: Traffic report
summary: Visits and search clicks, week by week, side by side.
roster: 1
uses: [umami, search-console]
jobs:
  - { id: join, run: join.mjs, after: search-console.weekly }
pages:
  - { id: report, title: Traffic, file: pages/report.yaml }
```

A composed module never changes the modules it uses. If it needs something they do not provide,
change that module, in a pull request of its own. `validate` fails on a module it uses that does
not exist, a job it waits for that does not exist, and modules that end up using themselves.

## What validate checks

Everything above, plus, for the org: that every module `org.yaml` turns on exists, that a module
keeping data has an owner, that every handle is a staff member, that every required setting is
there and looks right, and that every module it uses is turned on too.
