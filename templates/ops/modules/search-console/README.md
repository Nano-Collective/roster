# Google Search Console

Pulls Search Console's search analytics every Monday, for the whole range from the first day to
three days ago (the last two or three days are still filling in). Each run replaces the files,
because Search Console's own numbers for past days still move.

- `daily.csv`: clicks, impressions, CTR and position per day.
- `weekly.csv`: the same, summed per Monday-to-Sunday week. CTR and position are worked out
  from the sums, not averaged.
- `queries.csv`, `pages.csv`, `countries.csv`: the whole range, one row each. Countries are
  ISO alpha-3 codes, as the API gives them.

Needs a Google service account with a JSON key, added to the property as a Restricted user.
