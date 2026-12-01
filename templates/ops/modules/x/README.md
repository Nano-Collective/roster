# X

Drafts go out when a person presses **Post**, and never otherwise.

- `outbox/<name>.md`: a draft, written by staff. The whole file is the post. A line
  `Image: <file>` names an image in `outbox/` to attach, and is not part of the text.
- **Post** on the Outbox page posts that draft, then moves it to `posted/<name>.md` with the
  post's link at the end, and adds a row to `posted.csv`.
- `posts.csv`: the account's posts from the last 30 days and their numbers, refreshed every
  Monday by the `stats` job. X only gives link and profile clicks for posts under 30 days old.

Needs user-context keys (OAuth 1.0a) for the account, from an app with Read and Write permission.
On X's pay-per-use plan, each post and each post read is billed.
