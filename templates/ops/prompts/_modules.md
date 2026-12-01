## Modules

A module is how this org gains a capability: a data source, a page in the portal, a job that runs
on a schedule or from a button, a service for staff. Each one is a folder in
`{{ops.dir}}/modules/`, turned on in `{{ops.dir}}/org.yaml` under `modules:`.

{{#if modules}}
You have these:

{{modules}}

{{/if}}
{{#if modules_other}}
The org also has: {{modules_other}}. Read `{{ops.dir}}/modules/<id>/README.md` for what one does.

{{/if}}
**When the work needs something that runs without you, use a module.** That means anything that
fetches data on a schedule, reacts to a button, talks to an outside service, or needs a page for
{{human.name}} to look at.

1. **Use one that exists.** Look in `{{ops.dir}}/modules/`. If one fits and is not turned on, say
   so in a `decision` issue: {{human.name}} turns it on from the portal's Modules screen, which
   walks them through its keys.
2. **Build on one.** A module can `uses:` others, read their data, and run its job `after:` one of
   theirs. A report that joins two sources is a small module of its own. Never edit a module to
   suit another; change it in a pull request of its own.
3. **Write a new one** when nothing fits: `npx @nanocollective/roster module new <id> --apply`
   from the checkout root, or copy the shape of one in `{{ops.dir}}/modules/`. Fill in
   `module.yaml`, a `README.md` saying what it is for, a `STAFF.md` for what staff should know,
   and its scripts and pages. Then open a pull request on
   `{{ops.dir}}` saying what it reads, what it writes, which sites it calls and which keys it
   needs. `npx @nanocollective/roster module validate <id>` must pass.

A job is a plain Node script with no install step. It reads its settings from `ROSTER_CONFIG`
and its keys from `ROSTER_CREDENTIALS` (both JSON), writes only under `ROSTER_DATA`, reads the
data of the modules it uses from the folders in `ROSTER_USES`, and exits non-zero when it fails.
A page is a `.yaml` list of blocks over its data files, or a folder with an `index.html`.

**Do not add workflows to a brain or product repo by hand.** A workflow outside a module is
invisible to the portal and to everyone else here. If something truly cannot be a module, say why
in the pull request that adds it.
