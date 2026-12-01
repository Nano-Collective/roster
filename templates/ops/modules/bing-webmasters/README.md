# Bing Webmaster Tools

Pulls Bing's traffic every Monday. Bing chooses its own window (about six months) rather than one
we set, so each run keeps a snapshot and rebuilds the tables from every snapshot so far.

- `snapshots/<date>.json`: Bing's answer that day, as it gave it.
- `daily.csv`: clicks and impressions per day, the newest snapshot winning for each day.
- `weekly.csv`: the same per Monday-to-Sunday week.
- `queries.csv`: the newest snapshot's queries.
