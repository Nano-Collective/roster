---
title: "doctor codes"
description: "Every finding roster doctor can emit, what it means, and what to do."
sidebar_order: 20
---

# doctor codes

The portal's [Health](portal.md#health) screen shows these same findings, each with its fix, and
turns the ones an agent could fix into a single brief. This page is the reference behind both.

Every finding `roster doctor` can emit. Each carries a stable `id`, which is what
`--json` reports and what to quote in an issue.

```bash
roster doctor --json | jq '.findings[] | select(.level != "ok")'
```

Levels: `fail` sets exit code 1, `warn` does not, `ok` is reported so you can see the check
ran at all.

## Workspace

| id | Means |
|---|---|
| `gh` | Whether `gh` is installed and authenticated. A warning here means every network check was skipped, not that anything is wrong. |
| `org.yaml` | The org manifest parsed, and how much it declares. |
| `human` | **fail.** `org.yaml` names nobody with a `github` login, in either `human` or `humans`, who is not `view_only`. The mention callers gate on those logins, so nothing can wake an agent. |
| `human.login` | One of the people in `humans` has a name but no `github` login. They read as somebody the staff answer to and are not: the gate can never match them. |
| `repo` | Every repo in `org.yaml` is reachable. A failure means it does not exist or your `gh` cannot see it. |
| `repo.visibility` | A repo's real visibility disagrees with what `org.yaml` records. Cosmetic, but the posture it records is then fiction. |
| `agent` | Which runner this org uses, resolved from the tenant's own `agents.mjs`. **fail** if `org.yaml` names one it does not know. |
| `agent.config` | **fail.** The agent needs a config file of its own and it is missing, or still has a `FILL IN` in it. Nanocoder is the one preset that does: it is a client rather than a model, so without a provider it starts, finds nothing to call, and exits. |
| `connector` | Each [connector](connectors.md) (a module with only a service) in `org.yaml` is usable: in the catalogue or written out with a `url` or `command`, with any setting it needs. A run leaves out one that is not. |
| `connector.staff` | A connector is given to a handle that is not one of the staff. |
| `module` | Each folder in the ops repo's `modules/` is a well-formed [module](modules.md). The finding names what is wrong, as `roster module validate` would. |
| `module.org` | A module `org.yaml` turns on is not set up: no owner, a missing setting, a staff handle that is not real, or a module it uses that is off. Its jobs do not run until it is fixed. |
| `module.workflow` | A workflow in a brain repo that roster did not write. The portal cannot see it and nobody else can reuse it; [make it a module](modules.md#making-a-module), or say why it cannot be one. |
| `business` | **fail** if `org/business.md` is missing. Every prompt is composed on top of it. |
| `business.stub` | `org/business.md` is still the questions it shipped with. Nothing errors; the agents just write competent work about a business that does not exist. |
| `priorities` | No `org/priorities.md`. Nothing breaks; each staff member just picks its own direction. See [concepts](concepts.md#priorities). |
| `priorities.stub` | `org/priorities.md` is still the stub `roster init` wrote. |
| `actions-access` | **fail** unless the ops repo is callable from the whole organisation. This is the "workflow not found" trap. See [manual steps](manual-steps.md#what-roster-does-for-you). |
| `workflows` | No workflow in the repo is failing run after run. Reported for the ops repo here, and for each brain repo under its staff member. |
| `workflows.failing` | **fail.** A workflow that is not one of roster's callers has failed at least its last two runs, with the date it started. Skipped and cancelled runs are stepped over. This is the canary that goes red and stays red, because whatever would have said so broke with it. |
| `budget` | Trailing 30-day spend against a `budget` in `org.yaml`, for the org here and for a staff member under their name. A warning when it is past, never a failure, and only read when a budget is set. Cost comes from each run's record, so it says how many runs it could price. See [cost](cost.md#budgets). |
| `review-gate` | Off unless `review_gate: true` is in `org.yaml`, and then a note that it is off. When on, one per product repo. **fail** when nothing requires a pull request on its default branch, or a staff App can bypass the rule; a warning when a PR is required with no approving review, when the repo is private on GitHub Free (which can't enforce the rule), or when the settings cannot be read. See [security](security.md#the-review-gate). |
| `upgrade` | The tenant is in sync with the framework. |
| `upgrade.stale` | Generated files are behind. `roster upgrade --apply`. |
| `upgrade.owned` | **fail.** A framework-owned file was edited in the tenant. Move the change upstream or the next upgrade reverts it. |
| `upgrade.blocked` | A file cannot be merged: either a conflict to resolve, or no recorded base. See [upgrading](upgrading.md). |

## Per staff member

| id | Means |
|---|---|
| `checkout` | **fail.** Their directory is not checked out beside the ops repo, so nothing else could be checked. |
| `manifest` | **fail.** No `staff.yaml`, or it does not parse. `compose.mjs` reads a small strict YAML subset. |
| `manifest.handle` | **fail.** `staff.yaml` and `org.yaml` disagree about the handle. The composer looks them up by the `org.yaml` one. |
| `manifest.brain` | **fail.** No brain repo declared, so no secrets, labels or runs can be checked. |
| `charter` | **fail** if `CHARTER.md` is absent. Note that a stub counts as present: this checks the file exists, not that it says anything. |
| `charter.stub` | `CHARTER.md` exists but is still the scaffold. `charter` above only checks the file is there, which a stub is. |
| `memory` | `memory/INDEX.md` parses, and how many facts and notes it holds. |
| `compose` | All three prompts compose. A failure names the kind and the placeholder. |
| `callers` | Three caller workflows exist. |
| `connector.key` | A connector this staff member has has no key on their brain repo, neither its own secret nor one shared from the org. The run goes ahead without it. |
| `connector.caller` | This staff member has connectors, and their callers were generated before connectors: they map their secrets by hand rather than passing them on, so no key reaches a run. `roster upgrade --apply`. |
| `callers.uses` | **fail.** A caller references no reusable workflow, or one in a different organisation. A private reusable workflow is only callable inside its own org. |
| `callers.target` | **fail.** A caller points at a workflow file that is not in the ops repo. Fails at run time as "workflow not found". |
| `surfaces` | A surface declared in `staff.yaml` is not on disk. The portal renders nothing for it. |
| `secrets` | Every secret the callers reference exists on the brain repo, or is an organisation secret shared with it. Derived from the callers themselves, not a fixed list. |
| `labels` | Every label declared in `staff.yaml` exists. An agent applying a label that does not exist gets an API error mid-run. |
| `owned-labels` | Roster's own labels exist on the tracker: `decision`, `review`, `chore` and `keep-open`. Checked whatever `staff.yaml` declares, since the prompts apply them. The fix is the `gh label create` lines. |
| `person-labels` | Every person's label (their `marker` in `org.yaml`) exists on the tracker. Staff send an ask to someone by labelling it for them, and `gh` refuses a label that does not exist. The portal's People form creates them; the fix is the `gh label create` lines. |
| `humans-variable` | **fail.** The `ROSTER_HUMANS` Actions variable on the tracker names different people from `org.yaml`. The mention callers prefer the variable, which the portal's People form sets, so a person added to `org.yaml` by hand cannot wake anybody until it matches. Not checked when the variable is unset. The fix is the `gh variable set` line, or saving People in the portal. |
| `ask-kind` | An open issue assigned to a human has no ask kind, or more than one. Home sorts what needs you by kind, so an ask without one lands nowhere. |
| `peer-labels` | The `from-<handle>` label exists on the *peer's* tracker, which is where this staff member's asks land. |
| `status-issue` | The declared status issue is actually pinned. If not, the place you look is not the place the agent maintains. |
| `runs` | A window of recent runs. See below. |
| `runs.timeout` | **fail.** Runs were killed at a ceiling. Drops to `ok` once the ceiling has been raised *and* a run has finished since the last kill: the fix is made and proved, and the old runs are history rather than a problem. |
| `runs.cancelled` | Runs were cancelled short of any ceiling, with their durations. |

## Reading `runs`

This is the only check that proves the whole chain works, so it is worth understanding.

- **"has never run"** is a warning, not an `ok`. Nothing has exercised the App grant or the
  secrets, so nothing is known.
- **"all gated out"** means every recent trigger was `skipped`, which is a mention workflow's
  normal state: every comment on the tracker fires it and the gate drops all but the real ones.
  It is only a warning when *nothing* in that repo has finished a run, because the App grant
  belongs to the repository rather than to the workflow, so one finished run proves it for all
  of them.
- **"ran to a Nm ceiling and were killed"** is a timeout. GitHub reports those as `cancelled`,
  so doctor identifies them by duration. If the ceiling it names differs from the one the
  caller sets today, it says so: those runs happened under the old setting.
- **`N/M recent runs succeeded`** is the healthy form.

A skipped run is never counted as a failure. Most of a mention workflow's history is skipped
runs, and counting them would bury the real ones.
