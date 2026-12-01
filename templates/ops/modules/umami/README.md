# Umami Analytics

Pulls [Umami](https://umami.is) every Monday: one file per finished Monday-to-Sunday week, never
rewritten, so a missed Monday or a late key fills itself in on the next run.

- `weeks/<start>--<end>.json`: that week's stats, pages, referrers, countries and events.
- `weekly.csv`: one row per week, rebuilt from the week files on every run. Visitors are
  counted once per week by Umami, so they do not add up across weeks.
- `lifetime.json`: stats and events since the first day, asked of Umami directly, which is the
  right total for visitors.

Settings: the Website ID, the first day to pull, optionally the events to give a column in
`weekly.csv` and the countries to break them down for (`cn_visitors`, `cn_<event>`), and the API address for a self-hosted Umami (`https://<host>/api`). Works with
Umami Cloud's API key; a self-hosted Umami needs an API key too.
