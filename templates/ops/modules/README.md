# Modules

Each folder here is a module: one capability this org can turn on, such as a data source, a page
in the portal, a job that runs on a schedule, or an outside service for staff to use.

Roster ships some modules and keeps them up to date with `roster upgrade`. Others are written by
this org's people and staff, and `roster upgrade` never touches those. Don't give one of your own
modules the id of one roster ships.

- `roster module list` shows every module and which are turned on.
- `roster module new <id>` starts a new one.
- `roster module validate` checks them all.
- `roster module enable <id>` turns one on, in `org.yaml`.

The full format is in roster's docs, under Modules.
