# App Store Connect

Pulls Apple's daily Sales summary every Monday, one file per day, written once. Apple keeps a
year of daily reports, so a late key fills in the days it missed. A day's report comes out the
next morning, Pacific time, so the newest two days wait for the next run.

- `days/<date>.json`: that day's rows for the app, as Apple gave them.
- `daily.csv` and `weekly.csv`: first downloads, redownloads, updates, in-app purchases and
  their proceeds, per day and per Monday-to-Sunday week. Units can be negative (refunds).

After the Sales pull, the `analytics` job reads Apple's Analytics Reports, which a small app's
Sales summary can miss entirely (it can say "no sales" on days the analytics show downloads).
Apple only writes them once someone has asked for them, which takes an Admin key, once; the job
asks on its first run, and the first reports arrive a day or two later.

- `analytics/<report>/<date>.tsv`: each daily report as Apple wrote it.
- `analytics-weekly.csv`: first downloads, redownloads, store page impressions and views, and
  sessions per week. Apple leaves out very small counts, so these are floors.

Needs an App Store Connect team key: Admin for the first run, Sales after that.
