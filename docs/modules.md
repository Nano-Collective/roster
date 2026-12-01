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

Connectors are modules too: a module that only gives staff a service. They are listed under
**Services for staff** on the portal's Modules screen, and turned on in the same `modules:` block.

## Modules roster ships

| Module | What it gives the org |
|---|---|
| `umami` | Umami Analytics: visits, visitors, pages, referrers and events, week by week. |
| `google-analytics` | Google Analytics 4: sessions, users, views and events, week by week. |
| `search-console` | Google Search Console: clicks, impressions, queries and pages. |
| `bing-webmasters` | Bing Webmaster Tools: clicks, impressions and queries. |
| `app-store` | App Store Connect: downloads, updates and in-app purchases, day by day. |
| `x` | X: drafts that go out when a person presses **Post**, and the account's numbers. |

Each has a page in the portal, a job that runs on Monday mornings (or a button), and a setup
walkthrough that says where to get each key.

## Using one

Turn one on from the portal's **Modules** screen: pick it, follow its steps, and it runs its first
job and opens its page. Or from a terminal:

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
| `jobs` | no | Work with no agent in it. Each has an `id`, the script it `run`s, and exactly one of `schedule` (a five-field cron in numbers, UTC), `button` (the label of a button in the portal) or `after` (`<module>.<job>`). With `alert: <title>`, a failure files an issue under that title on the owner's tracker, and the next good run closes it. |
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

## Jobs

A job is a plain Node script, run with no install step, in its owner's brain repo, by a workflow
roster writes there (`<handle>-modules.yaml`) from `org.yaml`. It gets:

| Variable | Holds |
|---|---|
| `ROSTER_CONFIG` | Its settings from `org.yaml`, as JSON. |
| `ROSTER_CREDENTIALS` | Its own keys, as JSON. No other module's, and no GitHub token. |
| `ROSTER_DATA` | The folder it writes to: its `data` in the owner's brain repo. |
| `ROSTER_USES` | The data folder of each module it `uses`, as JSON. |
| `ROSTER_INPUT` | What a button passed it, such as which draft to post. Empty otherwise. |
| `ROSTER_MODULE`, `ROSTER_JOB`, `ROSTER_ORG` | Which module, job and org this is. |

It exits non-zero when it fails. Anything it writes outside its data folder is undone, and the
job counts as failed. What it wrote is committed, with a line in `<data>/_runs.json` saying how
it went, which is what the portal shows. **Run now** on the Modules screen starts any job
straight away.

## Pages

A page is a `.yaml` list of blocks over the module's data files:

```yaml
title: Traffic
blocks:
  - { type: stat, title: Visitors last week, file: weekly.csv, column: visitors }
  - { type: line, title: Visits by week, file: weekly.csv, x: week_start, y: [visits, visitors] }
  - { type: table, title: Week by week, file: weekly.csv, limit: 12 }
```

| Block | Shows |
|---|---|
| `stat` | One number: the last row's `column`, with the change on the row before, or the whole column with `sum: true`. |
| `line`, `bar` | `y` (a column, or a list of them) against `x`, optionally the last `limit` rows. |
| `table` | The rows, newest first (`newest_first: false` keeps the file's order), optionally only `columns` and the last `limit`. |
| `note` | A paragraph of `text`. |
| `files` | Every file in a `folder` of its data, each with a button that runs the job named by `button` with that file as its input. |

`file` is a CSV or JSON file in the module's data folder, or `<module>:<file>` for one in the data
of a module it uses. A JSON file's `path` picks the list or value inside it.

A page can instead be a folder with an `index.html`, for anything the blocks cannot draw. It runs
in a sandbox, with no access to the portal, its session or GitHub, and receives the module's data
files, and those of the modules it uses, in a message once it loads:

```js
addEventListener("message", (e) => {
  const { files } = e.data.roster; // { "weekly.csv": "week_start,visits\n..." }
});
```

## What validate checks

Everything above, plus, for the org: that every module `org.yaml` turns on exists, that a module
keeping data has an owner, that every handle is a staff member, that every required setting is
there and looks right, and that every module it uses is turned on too.
