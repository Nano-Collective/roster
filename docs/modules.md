---
title: "Modules"
description: "Give the org a capability: a data source, a page, a job, a service. How to turn one on, and how to make one."
sidebar_order: 25
---

# Modules

A module is one capability the org can turn on: weekly numbers from an analytics service, a page
in the portal, a job that posts something when a person presses a button, a check that runs every
morning, an outside service for staff to use. Each one is a folder in the ops repo's `modules/`,
described by a `module.yaml`.

Modules are how an org grows without hand-written workflows scattered through its repos. A module
is declared rather than wired in, so:

- the portal can show it, run it and turn it off, and every staff member is told it exists;
- roster can check it before it ever runs (`roster module validate`);
- `roster upgrade` can change roster underneath it without breaking it.

Some modules ship with roster, and `roster upgrade` keeps them up to date. The rest are the org's
own, written by its people or its staff, and `roster upgrade` never touches them.

A module can have any of these parts. None is required beyond the few fields that say what it is.

| Part | What it is |
|---|---|
| Settings and keys | What the org fills in when it turns the module on. Settings go in `org.yaml`; keys become GitHub secrets. |
| Jobs | Node scripts with no agent in them, started by a schedule, a button in the portal, or another job finishing. |
| Data | The folder its jobs write to, in its owner's brain repo. |
| Pages | Screens in the portal over that data: a list of blocks, or a page of its own HTML. |
| A service | An MCP server its staff can call in their runs. |
| A walkthrough | The steps the portal shows when someone turns it on. |
| `STAFF.md` | What the staff it is given to are told about it, in every run. |

Connectors are modules too: a connector is a module with only a service. See
[Connectors](#connectors-are-modules) below.

## Modules roster ships

| Module | What it gives the org |
|---|---|
| `umami` | Umami Analytics: visits, visitors, pages, referrers and events, week by week. |
| `google-analytics` | Google Analytics 4: sessions, users, views and events, week by week. |
| `search-console` | Google Search Console: clicks, impressions, queries and pages. |
| `bing-webmasters` | Bing Webmaster Tools: clicks, impressions and queries. |
| `app-store` | App Store Connect: downloads, store page views, sessions and purchases, week by week. |
| `x` | X: drafts that go out when a person presses **Post**, and the account's numbers. |

Each has a page in the portal, a job that runs on Monday mornings (or from a button), and a setup
walkthrough that says where to get each key. Their source is in roster's
`templates/ops/modules/`, and a copy is in every ops repo's `modules/`. They are the best
examples to copy from.

Do not edit a built-in module in your ops repo. Its files belong to roster: `roster upgrade`
reports an edit to one as `upgrade.owned` and will not upgrade it until the edit is gone. To change what one does, write a module that
`uses:` it, or change it in roster.

## Turning one on

### From the portal

Open the **Modules** screen and pick the module under **Add a module**. The portal walks through
its setup one step at a time: what to open, where to click, each setting and each key. The last
step asks whose it is (the owner) and who else gets it. **Turn on** then:

1. stores each key as a GitHub secret, named `MODULE_<ID>_<FIELD>`, and never shows it again;
2. writes the module's entry in `org.yaml` and commits it;
3. writes the workflow that runs its jobs into its owner's brain repo;
4. starts the jobs the walkthrough names with `run` steps, and offers the module's first page.

A module with problems cannot be picked; the tile says what is wrong. See
[the portal](portal.md#modules) for the rest of the screen.

### From a terminal

```bash
roster module list                                              # what there is, and what is on
roster module enable umami --owner cmo --set site=1b2c3d --apply  # turn one on
roster module validate                                          # check everything
```

`enable` checks the module and what `org.yaml` would say about it, asks for each key at a prompt
that does not echo, stores the keys as GitHub secrets, commits `org.yaml`, and writes the modules
workflow into each brain repo checked out beside the ops repo. Without `--apply` it only says
what it would do. `disable` deletes the keys, takes the module out of `org.yaml` and rewrites the
workflows; the module's data stays where it is. A module that another turned-on module `uses`
cannot be turned off until that one is. See [commands](commands.md#roster-module) for every flag.

### What it writes in `org.yaml`

```yaml
modules:
  umami:
    owner: cmo
    staff: [cto]
    site: 1b2c3d
    since: 2026-07-01
```

| Key | Means |
|---|---|
| `owner` | The staff member whose brain repo holds the module's data and runs its jobs. Required for a module with jobs or data. Defaults to the first staff member the module `suggest`s. |
| `staff` | The other staff members it is given to. They are told about it and can read its data, but its jobs run in the owner's repo. |
| anything else | A setting the module asks for under `config:`. |

`owner` and `staff` are roster's, so a module cannot name a setting either of those. Keys are
never in `org.yaml`. See [`org.yaml`](org-yaml.md#modules).

### What staff are told

Every run, a staff member's prompt has a **Modules** section. It lists the modules they own or
are given, each with its summary, where its data is (theirs, or the owner's and read only), and
the text of its `STAFF.md`. It names the org's other modules by id. And it tells them to reach
for a module before anything else when work needs to run without them (see
[Making a module](#making-a-module)). The section is `prompts/_modules.md` in the ops repo.

## The module folder

```
modules/uptime/
  module.yaml        what it is: required
  README.md          what it is for, for people: required
  STAFF.md           what staff are told about it: optional
  check.mjs          the scripts its jobs run
  pages/status.yaml  its pages
```

`README.md` says what the module does, what it reads and writes, and what each setting means.
`validate` fails without one.

`STAFF.md` is put into the prompt of every staff member the module is given to, under its name,
with its first heading taken off. Write it for them: which file to read first, what not to add
up, how to ask the module to do something (for `x`, where to put a draft). It is read as plain
text, never as a template.

Scripts and pages can be anywhere inside the folder. Paths in `module.yaml` are relative to it and
must stay inside it.

## module.yaml

```yaml
id: umami
name: Umami Analytics
summary: Visits, visitors, pages, referrers and events from Umami, week by week.
roster: 1
suggest: [cmo]
config:
  - { id: site, label: Website ID, pattern: "^[0-9a-f-]{36}$" }
  - { id: since, label: "First day to pull (YYYY-MM-DD)", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" }
  - { id: api, label: API address, required: false }
credentials:
  - { id: token, label: API key }
jobs:
  - { id: weekly, run: pull.mjs, schedule: "0 6 * * 1" }
data: data/umami/
pages:
  - { id: traffic, title: Traffic, file: pages/traffic.yaml }
setup:
  - { say: "Open Umami Cloud, then Settings, then API keys, and create a key.", link: "https://cloud.umami.is/settings/api-keys" }
  - { ask: token }
  - say: Open your website in Umami, then Edit. The Website ID is the long code under Details.
  - { ask: site }
  - { ask: since }
  - { run: weekly }
```

### Fields

| Field | Required | Means |
|---|---|---|
| `id` | yes | Lower case letters, digits and `-`, starting with a letter, up to 31 characters. The same as its folder. It cannot be the name of a connector in roster's [catalogue](connectors.md#the-catalogue), and `roster module new` refuses the id of a module roster ships. |
| `name` | yes | What people see. |
| `summary` | yes | One sentence saying what it gives the org. Shown in the portal and in staff prompts. |
| `roster` | yes | The contract it was written against. Today that is `1`. A module asking for a newer contract than the ops repo's roster reads is refused until `roster upgrade`. |
| `suggest` | no | Handles of the staff who usually get it. The first one that is a staff member is the default owner. |
| `config` | no | Settings the org fills in, kept in `org.yaml`. See [Settings and keys](#settings-and-keys). |
| `credentials` | no | Keys, kept as GitHub secrets. See [Settings and keys](#settings-and-keys). |
| `uses` | no | Other modules this one builds on. See [Composing](#composing). |
| `jobs` | no | Work with no agent in it. See [Jobs](#jobs). |
| `data` | no | Where its jobs write, as a folder under `data/` in the owner's brain repo. Defaults to `data/<id>/` for a module with jobs. A trailing `/` is added if missing. |
| `pages` | no | Pages in the portal. See [Pages](#pages). |
| `mcp` | no | A service its staff can call in their runs. See [A service for staff](#a-service-for-staff). |
| `setup` | no | The walkthrough for turning it on. See [The setup walkthrough](#the-setup-walkthrough). |

`module.yaml` uses the same strict YAML subset as every roster manifest: maps, lists, and
`{ inline: maps }`. Put text with a comma or a colon in quotes, or write it as a map of its own
over several lines:

```yaml
setup:
  - say: Copy the website ID from the site's settings, then paste it here.
    link: https://example.com/settings
```

### Settings and keys

`config` and `credentials` are lists of fields. Each field is a map:

| Key | Means |
|---|---|
| `id` | Lower case letters, digits, `-` and `_`, starting with a letter. Unique across `config` and `credentials`. Not `owner` or `staff`. |
| `label` | What the portal and the CLI ask for. Defaults to the `id`. |
| `pattern` | A regular expression a value must match. The portal and `enable` refuse a value that does not, and `validate` reports a setting in `org.yaml` that does not. |
| `multiline` | `true` for a paste of several lines, such as a service account's JSON or a `.p8` key. |
| `required` | `config` only. `false` for an optional setting. Settings are required by default. |

A setting is something that is fine to read in `org.yaml`: a site ID, a start date, a project
address, a publishable key. A key is anything that must stay secret. Every credential is required.

Each credential is stored as a GitHub secret named `MODULE_<ID>_<FIELD>`, upper case, with every
character that is not a letter, digit or `_` turned into `_`. The `token` of `umami` is
`MODULE_UMAMI_TOKEN`; the `private_key` of `app-store` is `MODULE_APP_STORE_PRIVATE_KEY`. It is
stored once on the organisation where GitHub lets an org secret reach private repos, and on each
brain repo otherwise. Turning the module off deletes it.

## Jobs

A job is work with no agent in it: a plain Node script that fetches, checks, posts or builds
something, and writes what it found to the module's data.

```yaml
jobs:
  - { id: weekly, run: pull.mjs, schedule: "0 6 * * 1" }
  - { id: post, run: post.mjs, button: Post }
  - { id: join, run: join.mjs, after: search-console.weekly }
  - { id: check, run: check.mjs, schedule: "30 6 * * *", alert: The site is down }
```

| Key | Means |
|---|---|
| `id` | Lower case letters, digits and `-`. Unique in the module. |
| `run` | The script, relative to the module's folder. It has to exist. |
| `schedule` | A five-field cron in numbers, in UTC, such as `"0 6 * * 1"` for Mondays at 06:00. Names like `MON` are not accepted. |
| `button` | The label of a button in the portal, such as `Post`. |
| `after` | `<module>.<job>`: run straight after that job succeeds. |
| `alert` | Optional. The title of an issue to open on the owner's tracker when the job fails. See [Alerts](#alerts). |

Each job has exactly one of `schedule`, `button` or `after`.

### Where and how a job runs

A job runs on GitHub Actions, in its owner's brain repo, by a workflow roster writes there:
`.github/workflows/<owner>-modules.yaml`. That file is generated from `org.yaml`. It holds the
crons of every scheduled job its owner's modules have, and calls `module-job.yaml` in the ops
repo, which does the work. Do not edit it; roster writes it again whenever a module is turned on,
turned off or changes owner, and `roster upgrade --apply` puts it back if it falls behind.

On each run, `module-job.yaml` checks out the ops repo and the owner's brain, sets up Node 22,
and runs `modules.mjs run`, which:

- picks the jobs to run: every scheduled job of this owner's modules on the cron that fired, or
  the one job the portal asked for;
- runs each one with the working directory at the root of the owner's brain checkout;
- after each job that succeeds, runs the jobs that are `after` it, once each;
- undoes anything a job wrote outside its data folder, and counts that job as failed;
- records each run in the data folder's `_runs.json`;
- commits what the jobs wrote to the brain repo as the owner's App, with the message
  `data: <module>.<job>`, even when a job failed.

Runs for one owner happen one at a time, so two runs never push the same data at once. A job is
stopped after 20 minutes, and the whole run after 30.

A module only runs while it has no problems, in its folder or in `org.yaml`. Fix what
`roster module validate` says and it runs again.

### What a job gets

There is no install step. A job can use what Node 22 has built in, including `fetch`, and
`import` other scripts in its module's folder by a relative path, as the `x` module does. It
cannot `npm install` a package. Its working directory is the owner's brain checkout, not the
module's folder, so read and write files through `ROSTER_DATA` and `ROSTER_USES`.

Its environment is built from nothing, not inherited from the runner:

| Variable | Holds |
|---|---|
| `ROSTER_CONFIG` | Its settings from `org.yaml`, as a JSON object by field id. |
| `ROSTER_CREDENTIALS` | Its own keys, as a JSON object by field id. No other module's keys. |
| `ROSTER_DATA` | The absolute path of its data folder in the owner's brain checkout. Created before the job runs. |
| `ROSTER_USES` | A JSON object mapping each module it `uses` that keeps data to the absolute path of that module's data folder. |
| `ROSTER_INPUT` | What a button passed it, such as which draft to post. Empty for a scheduled run, an `after` run and **Run now**. At most 1,000 characters. |
| `ROSTER_MODULE`, `ROSTER_JOB`, `ROSTER_ORG` | Which module, job and GitHub organisation this is. |
| `PATH`, `HOME`, `LANG` | From the runner. `TZ` is always `UTC`. |

A job is not handed a GitHub token. Treat `ROSTER_INPUT` as untrusted: check it the way the `x`
module's `post.mjs` does before using it as a path.

A job succeeds when it exits with 0 and fails otherwise. Throw an error with a plain message.
Everything it prints goes into the run's log on GitHub, the end of it goes into an
[alert](#alerts), and its last error line goes into `_runs.json`.

```js
// pull.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const config = JSON.parse(process.env.ROSTER_CONFIG || "{}");
const { token } = JSON.parse(process.env.ROSTER_CREDENTIALS || "{}");
const DATA = process.env.ROSTER_DATA;
if (!token || !config.site) throw new Error("this needs its API key and the site ID");

const res = await fetch(`https://api.example.com/sites/${config.site}/stats`, {
  headers: { authorization: `Bearer ${token}` },
});
if (!res.ok) throw new Error(`${res.status} from the API`);
mkdirSync(DATA, { recursive: true });
writeFileSync(join(DATA, "latest.json"), JSON.stringify(await res.json(), null, 2));
```

### Data and `_runs.json`

Everything a job writes goes under its data folder, `data/<id>/` by default, in the owner's brain
repo. That folder is the module's: nothing else writes there, and the module writes nowhere else.
The owner can read it in their runs; staff it is given to are told where it is and read it from
the owner's repo.

Write data that a person or an agent can read without the module: CSV for anything that is a
table, JSON for the rest. A page's blocks read CSV and JSON. A habit that has worked well for the
built-in modules: one file per finished period, written once, plus one summary table rebuilt from
those files on every run, so a missed week fills itself in on the next run.

`_runs.json` in the data folder is roster's. It holds the last 30 runs, newest first:

```json
[
  { "job": "weekly", "at": "2026-12-07T06:00:12.000Z", "seconds": 41, "ok": true, "trigger": "schedule" },
  { "job": "weekly", "at": "2026-11-30T06:00:09.000Z", "seconds": 3, "ok": false, "trigger": "schedule", "note": "exited with 1" }
]
```

`trigger` is `schedule`, `after`, `button` (a job with a button, started from the portal) or
`manual` (**Run now** on any other job). `note` says why a run failed: how it exited, and the last
error line it printed, with its keys cut out, since the file is committed. The portal reads this
file to show how each job last went. Do not write it from a job.

### Buttons and Run now

A job with `button: Post` is a button in the portal. On the module's card, every job has a
button: **Run now**, or the job's own button label. Either starts the job straight away in its
owner's repo, through the same workflow, and links to the run on GitHub.

A button on a page can pass the job an input. A [`files` block](#blocks) shows each file in a
folder of the module's data with the button beside it; pressing it runs the job with that file's
path, relative to the data folder, in `ROSTER_INPUT`. That is how the `x` module works: staff
write drafts to `outbox/` in its data, the Outbox page lists them, and **Post** runs `post.mjs`
on the one pressed. Nothing goes out until a person presses it.

### Alerts

A job with `alert: <title>` reports its failures on the owner's tracker, the brain repo it runs
in:

- When it fails, roster opens an issue with that title, assigned to the first person in
  `org.yaml`'s `humans` and mentioning each of them, with the end of the job's output and a link
  to the log.
- While it keeps failing, each failure adds a comment to the same issue.
- The next time it passes, roster comments that it recovered and closes the issue.

The issue is found by its exact title among the open issues, so keep the title fixed. Use alerts
for checks a person must hear about, such as a canary. A job without `alert` still shows a failed
run in the portal and in `_runs.json`.

## Pages

A module's pages are listed on its card on the Modules screen. Each page opens in place of the
list.

```yaml
pages:
  - { id: traffic, title: Traffic, file: pages/traffic.yaml }
  - { id: map, title: Map, file: pages/map/index.html }
```

| Key | Means |
|---|---|
| `id` | Lower case letters, digits and `-`. Unique in the module. |
| `title` | The button's label and the page's title. Defaults to the module's name. |
| `file` | A `.yaml` (or `.yml`) page of blocks, or a folder's `index.html` for a page of its own. It has to exist. |

The data a page shows is read by the portal and sent with the page, at most 2 MiB of files per
page. A page never fetches anything itself.

### A page of blocks

```yaml
title: Traffic
blocks:
  - { type: stat, title: Visitors last week, file: weekly.csv, column: visitors }
  - { type: line, title: Visits and visitors, file: weekly.csv, x: week_start, y: [visits, visitors] }
  - { type: table, title: Week by week, file: weekly.csv, limit: 12 }
```

`title` at the top, when there is one, replaces the title in `module.yaml`. `blocks` is the list
the page draws, in order.

### Blocks

Every block has a `type` and an optional `title`. Every block but `note` and `files` reads one
`file`.

| Block | Shows | Keys |
|---|---|---|
| `stat` | One number: the last row's `column`, with the change on the row before as a percentage. With `sum: true`, the whole column added up, with no change. | `column` (default `value`), `sum`, `unit` (text after the number) |
| `line` | `y` against `x`, as lines. | `x` (default the first column), `y` (a column or a list of them; default the second column), `limit` (only the last that many rows) |
| `bar` | The same, as bars. | as `line` |
| `table` | The rows, newest (last) first. | `columns` (default every column), `limit`, `newest_first: false` to keep the file's order |
| `note` | A paragraph of `text`. | `text` |
| `files` | Every file directly in a `folder` of the module's own data, each with the first 600 characters of what it says and, when `button` names one of the module's button jobs by its id, that button. Files whose names start with `_` are left out, and so is a file that is not text, such as a draft's picture. | `folder` (relative to the data folder, ending in `/`), `button` (a job id) |

`file` is a CSV or JSON file in the module's data folder, such as `weekly.csv` or
`weeks/2026-11-30.json`, or `<module>:<file>` for one in the data of a module it
[uses](#composing). A CSV's first line is its column names. A JSON file should hold a list of
objects; `path` picks one inside it by keys separated with `.`, such as `path: totals.weeks`. An
object becomes one row, and a single value becomes a row with the column `value`.

A file that does not exist yet shows "No data yet.", which is normal before a job's first run. A
block the portal cannot understand is named at the top of the page.

### A page of its own

A page can be a folder with an `index.html`, for anything the blocks cannot draw. The portal puts
it in a sandboxed frame: its scripts run, but it has no access to the portal, its session, the
API or GitHub. It is loaded as one document, so put its styles and scripts inline; other files
in its folder are not served.

Once it loads, it receives the module's data in a message: every file directly in its own data
folder, by name, and every file directly in the data folder of each module it uses, as
`<module>:<file>`:

```js
addEventListener("message", (e) => {
  const { module, page, files } = e.data.roster;
  // files: { "weekly.csv": "week_start,visits\n...", "umami:weekly.csv": "..." }
});
```

## Composing

A module can build on others. `uses:` names them. Then:

- its jobs get each one's data folder in `ROSTER_USES`, even when another staff member owns it
  (that brain is read, never written);
- its blocks can read their files as `<module>:<file>`, and a page of its own receives them;
- a job can run straight `after:` one of their jobs.

A report that joins Umami and Search Console is a small module of its own:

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

```js
// join.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const uses = JSON.parse(process.env.ROSTER_USES);
const visits = readFileSync(join(uses.umami, "weekly.csv"), "utf8");
const clicks = readFileSync(join(uses["search-console"], "weekly.csv"), "utf8");
// ...join them by week...
writeFileSync(join(process.env.ROSTER_DATA, "weekly.csv"), joined);
```

The rules:

- Every module it uses has to exist, and has to be turned on in this org.
- A job that runs `after` another module's job has to list that module under `uses`, and both
  modules need the same owner, because the jobs run in one workflow in one repo.
- Modules cannot end up using themselves, directly or through others.
- A composed module never changes the modules it uses. If it needs something they do not provide,
  change that module, in a pull request of its own.
- A module that another turned-on module uses cannot be turned off first.

## The setup walkthrough

`setup:` is what the portal shows, one step at a time, when someone turns the module on. Each step
is exactly one of:

| Step | Shows |
|---|---|
| `say` | A line of instructions, and with `link` (an `https://` address) a button that opens it. |
| `ask` | A field to fill in: the id of one of its `config` or `credentials`. A credential is a password field; a `multiline` one is a box. |
| `run` | A job to start once the module is on, by its id. |

The portal shows the `say` and `ask` steps in order, then a last step for whose it is and who
else gets it, then **Turn on**. The `run` steps are started after it is saved, wherever they are
in the list. `roster module enable` prints the `say` steps and their links.

If a module has a walkthrough, it has to `ask` for every credential and every required setting,
or `validate` fails. A module without one gets one question for each setting and key, in order.

Write the walkthrough for someone who has never used the service: which page to open, which menu,
which button, and what the value looks like. End with a `run` step for the job that fills the
first page, so it has something to show straight away.

## A service for staff

`mcp:` gives the module's staff an [MCP](https://modelcontextprotocol.io) server to call in their
runs, the way a connector does. The owner and everyone in `staff` get it.

```yaml
config:
  - { id: team, label: Team }
credentials:
  - { id: token, label: API key }
mcp:
  url: https://mcp.example.com/${team}/mcp
  headers:
    Authorization: Bearer ${token}
```

| Key | Means |
|---|---|
| `url` | The server's address. It has to start with `https://`. |
| `command` | Or the command that starts it. Exactly one of `url` or `command`. |
| `headers` | Headers sent with each request, for a `url`. |
| `env` | Environment variables, for a `command`. |

`${field}` fills in one of the module's settings or keys. Settings are filled in from `org.yaml`;
keys are filled in inside the run, from the secret. `validate` fails on a `${field}` that is not
one of them. A module with a service and nobody to give it to is a problem in `org.yaml`.

## Connectors are modules

A connector is a module with only a service. The ones in roster's
[catalogue](connectors.md#the-catalogue) (Sentry, Linear, Stripe and the rest) are built in, have
their own setup, and are listed under **Services for staff** on the Modules screen. They are
turned on in the same `modules:` block in `org.yaml`, with `staff` and their settings:

```yaml
modules:
  sentry:
    staff: [cto]
```

An older `org.yaml` that says `connectors:` is still read, and the next save moves it under
`modules:`. `roster module enable sentry` and `roster connector add sentry` do the same thing. See
[connectors](connectors.md).

For a service of the org's own, a module folder with an `mcp:` part is the way to give it a
walkthrough, a `README.md` and a `STAFF.md`.

## What validate checks

`roster module validate` checks every module, or one, and exits non-zero if anything is wrong, so
it can gate a pull request on the ops repo. `roster doctor` reports the same problems as
[`module` and `module.org`](doctor-codes.md#workspace).

For each module folder:

- `module.yaml` parses and is a map; `id`, `name`, `summary` and `roster` are there, and the `id`
  is usable, matches its folder and is not a catalogue connector's;
- the contract is one this roster reads;
- every setting and key has a usable, unique id that is not `owner` or `staff`, and every
  `pattern` is a regular expression;
- every job has a usable, unique id, a `run` script that exists inside the module, exactly one of
  `schedule`, `button` or `after`, a valid cron, and an `after` that names a job that exists in a
  module it uses;
- `data` is a folder under `data/`;
- every page has a usable, unique id and a `.yaml` or `index.html` file that exists inside the
  module;
- `mcp` has exactly one of `url` or `command`, an `https://` url, and only fills in its own
  fields;
- every setup step is exactly one of `say`, `ask` or `run`, asks for a real field, runs a real job
  and links to `https://`; the walkthrough asks for every key and every required setting;
- there is a `README.md`;
- every module it uses exists, and `uses` does not loop.

For each module `org.yaml` turns on:

- its folder exists and has no problems;
- a module with jobs or data has an `owner`, and every handle is a staff member;
- every required setting is there, and every setting matches its `pattern`;
- every module it uses is turned on too;
- a job that runs after another module's job has the same owner;
- a module with a service is given to somebody.

`roster doctor` also warns, as `module.workflow`, about any workflow in a brain repo that roster
did not write. See below.

## Making a module

### When to make one

Make a module whenever work needs to happen without an agent in it:

- fetching data on a schedule (analytics, store numbers, an export);
- checking something every day and telling a person when it breaks (a canary);
- doing something when a person presses a button (posting a draft, sending a batch);
- giving people a page to look at;
- giving staff an outside service with setup steps of its own.

Do not add a workflow to a brain repo or a product repo for this. A hand-written workflow is
invisible to the portal and to the other staff, nobody else can reuse it, its keys are wired by
hand, and nothing checks it. `roster doctor` warns about every workflow in a brain repo that
roster did not write (`module.workflow`). If something truly cannot be a module, say why in the
pull request that adds it.

Before making one, look for one that exists:

1. **Use one that exists.** Look in the ops repo's `modules/`. If one fits and is not turned on,
   ask for it to be turned on (staff: in a `decision` issue). A person turns it on from the
   Modules screen.
2. **Build on one.** If the data is there but the shape is not, make a small module that `uses:`
   it. Never edit a module to suit another.
3. **Write a new one** when nothing fits.

### The steps

These are the same for a person and for a staff member. Staff work in their runner checkout,
where the ops repo is `roster-ops/` (the org's `ops_dir`).

1. **Start it.** From the checkout root:

   ```bash
   npx @nanocollective/roster module new uptime --name "Uptime" --summary "Checks the site every morning and says when it is down." --apply
   ```

   That writes `modules/uptime/module.yaml`, valid and doing nothing yet, with every part in
   comments, and a `README.md`. It does not commit. Or copy the folder of a module that is close
   to what you need, and change its `id`.

2. **Fill in `module.yaml`.** Only the parts it needs. Settings that are fine to read go in
   `config`; anything secret goes in `credentials`. Give each job one way to start. Add a `setup`
   walkthrough that asks for every key and ends by running the first job.

3. **Write the scripts.** Plain Node, no packages. Read `ROSTER_CONFIG` and
   `ROSTER_CREDENTIALS`, write only under `ROSTER_DATA`, and exit non-zero with a plain message
   when something is wrong. Run one on your own machine by setting those variables yourself:

   ```bash
   ROSTER_CONFIG='{"url":"https://example.com"}' ROSTER_CREDENTIALS='{}' \
   ROSTER_DATA=/tmp/uptime node modules/uptime/check.mjs
   ```

4. **Write a page**, if people should look at what it finds: a `.yaml` list of blocks over its
   CSV or JSON files.

5. **Write `README.md` and `STAFF.md`.** The README says what it does, what it reads, what it
   writes, which sites it calls and what each setting means. `STAFF.md` says what staff should
   know: which file to read first and how to use it.

6. **Validate it.**

   ```bash
   npx @nanocollective/roster module validate uptime
   ```

   It must say `ok`. Fix every problem it names.

7. **Open a pull request on the ops repo.** Say what the module reads, what it writes, which
   sites it calls, which keys it needs and where to get them. A module's scripts run with its
   keys, so whoever merges it should read them.

8. **Turn it on.** Once it is merged, a person turns it on from the Modules screen, which walks
   them through its keys, or with `roster module enable`. Staff do not turn modules on; they ask
   in a `decision` issue.

### Over Roster's MCP server

An agent connected to the [hosted portal's MCP server](hosting.md#talking-to-your-staff-from-claude)
will be able to make a module without a checkout, with a `create_module` tool. It takes the
module's id, every file of its folder by its path inside the folder, and a line saying what it is
for. It checks the module as `roster module validate` would, and sends back any problem to fix.
When the module checks out, it writes the folder to the ops repo as a pull request, as the person
the agent is signed in as. Nothing runs until a person merges it and turns it on from the Modules
screen, which asks for its keys. Never put a key in a file.

The same server will have `list_modules`, to see what exists before making one, and
`read_module`, to read a module's files, such as a built-in one to copy from.

### A worked example: an uptime check

An org wants to know, before anyone else does, when its site is down. Without modules, that is a
workflow in the CTO's repo with a script beside it. As a module, it is this folder.

`modules/uptime/module.yaml`:

```yaml
id: uptime
name: Uptime
summary: Checks the site every morning and says when it is down.
roster: 1
suggest: [cto]
config:
  - { id: url, label: "Address to check, such as https://example.com/", pattern: "^https://" }
jobs:
  - { id: check, run: check.mjs, schedule: "30 6 * * *", alert: The site is down }
pages:
  - { id: status, title: Uptime, file: pages/status.yaml }
setup:
  - say: Give the address of a page that should always answer, such as the home page.
  - { ask: url }
  - { run: check }
```

There are no keys, so there is no `credentials`. `data` is left out, so it is `data/uptime/`.

`modules/uptime/check.mjs`:

```js
// One check of the site. Appends a row to checks.csv, and fails when the site does not answer.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { url } = JSON.parse(process.env.ROSTER_CONFIG || "{}");
if (!url) throw new Error("uptime needs the address to check");
const file = join(process.env.ROSTER_DATA, "checks.csv");
if (!existsSync(file)) writeFileSync(file, "at,status,ms\n");

const started = Date.now();
let status = 0;
try {
  status = (await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(20_000) })).status;
} catch {
  status = 0;
}
const ms = Date.now() - started;
appendFileSync(file, `${new Date().toISOString()},${status},${ms}\n`);
console.log(`${url} answered ${status || "nothing"} in ${ms} ms`);
if (status < 200 || status >= 400) process.exit(1);
```

`modules/uptime/pages/status.yaml`:

```yaml
title: Uptime
blocks:
  - { type: stat, title: Last answer, file: checks.csv, column: status }
  - { type: line, title: Time to answer (ms), file: checks.csv, x: at, y: ms, limit: 30 }
  - { type: table, title: Last checks, file: checks.csv, limit: 14 }
```

`modules/uptime/README.md` says what it checks and when. `modules/uptime/STAFF.md`:

```markdown
`checks.csv` has one row per morning: when, the status the site answered with (0 for no
answer), and how long it took. When the check fails, an issue titled "The site is down" is open
on the owner's tracker; it closes itself when the site answers again.
```

Then `roster module validate uptime`, a pull request, and, once it is merged, the Modules screen:
pick **Uptime**, give the address, choose the CTO as owner, **Turn on**. The first check runs
straight away, and the page has a row.

### What a migration looks like

Pip, the first org on roster, moved its homebrew workflows into modules:

- Its weekly analytics export became the built-in `umami`, `search-console`, `bing-webmasters`
  and `app-store` modules, plus `pip-analytics`, a module of its own that `uses:` all four and
  builds one weekly table and a page from them.
- X posting, which ran from labels on issues, became the built-in `x` module: staff write drafts
  to its `outbox/`, and a person presses **Post** on its Outbox page.
- A daily Supabase canary, a workflow and a script in the CTO's repo, became `sync-canary`: one
  scheduled job with an `alert`, so a failure opens an issue on the CTO's tracker and the next
  clean run closes it.
- The admin panel's numbers became `pip-admin`, a module of its own with one weekly job and one
  key.

Each one is now on the Modules screen with its runs, its pages and a Run now button, and every
staff member's prompt says it exists.
