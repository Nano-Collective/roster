# Google Analytics

Pulls a Google Analytics 4 property every Monday through the Data API: every finished
Monday-to-Sunday week since the first day, one row each, replaced on every run because Google
keeps processing recent days.

- `weekly.csv`: sessions, active users, new users, page views and event count per week. Active
  users are counted once per week by Google, so they do not add up across weeks.
- `pages.csv`, `sources.csv`: the whole range, by page and by session source.

Needs a Google service account with a JSON key, added to the property as a Viewer, with the
Google Analytics Data API turned on in its Cloud project.
