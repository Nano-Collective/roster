# App Store Connect

Pulls Apple's daily Sales summary every Monday, one file per day, written once. Apple keeps a
year of daily reports, so a late key fills in the days it missed. A day's report comes out the
next morning, Pacific time, so the newest two days wait for the next run.

- `days/<date>.json`: that day's rows for the app, as Apple gave them.
- `daily.csv` and `weekly.csv`: first downloads, redownloads, updates, in-app purchases and
  their proceeds, per day and per Monday-to-Sunday week. Units can be negative (refunds).

Needs an App Store Connect team key with the Sales role.
