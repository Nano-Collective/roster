/**
 * Pip, one row per Monday-to-Sunday week, copied from the CMO's
 * data/series/weekly.csv (playpip/cmo), which the weekly export rebuilds from
 * Umami's API and the Supabase user count.
 * `total` counts every profile created, accounts included. `day` counts from
 * 19 Jul 2026, the Sunday before the announcement, so the first row is the zero.
 */
export const readings = [
  { day: 0, date: "19 Jul", week: 0, total: 0, note: "Before the announcement" },
  { day: 7, date: "26 Jul", week: 25, total: 25, note: "Launch week, r/SideProject on 23 Jul" },
  { day: 14, date: "2 Aug", week: 25, total: 50, note: "" },
  { day: 21, date: "9 Aug", week: 20, total: 70, note: "The staff's first pull requests merge" },
  { day: 28, date: "16 Aug", week: 25, total: 95, note: "Four weeks at about two dozen" },
  { day: 35, date: "23 Aug", week: 91, total: 186, note: "The first big week" },
  { day: 42, date: "30 Aug", week: 65, total: 251, note: "" },
  { day: 49, date: "6 Sep", week: 87, total: 338, note: "" },
  { day: 56, date: "13 Sep", week: 73, total: 411, note: "" },
  { day: 63, date: "20 Sep", week: 94, total: 505, note: "" },
  { day: 70, date: "27 Sep", week: 61, total: 566, note: "Membership goes on sale" },
  { day: 77, date: "4 Oct", week: 50, total: 616, note: "" },
  { day: 84, date: "11 Oct", week: 60, total: 676, note: "Multiplayer goes live" },
  { day: 91, date: "18 Oct", week: 101, total: 777, note: "" },
  { day: 98, date: "25 Oct", week: 118, total: 895, note: "Slow play and daily rewards ship" },
  { day: 105, date: "1 Nov", week: 164, total: 1059, note: "The biggest week so far" },
  { day: 112, date: "8 Nov", week: 114, total: 1173, note: "The Pip Rating and its leaderboard go live" },
  { day: 119, date: "15 Nov", week: 142, total: 1315, note: "" },
  { day: 126, date: "22 Nov", week: 105, total: 1420, note: "Friends, profiles and the lifetime membership" },
  { day: 133, date: "29 Nov", week: 123, total: 1543, note: "Game history and open tables" },
  { day: 140, date: "6 Dec", week: 106, total: 1649, note: "" },
  // The weekly export has no account count for 13 Dec; 401 is from data/admin/2026-12-15.json.
  { day: 147, date: "13 Dec", week: 111, total: 1760, note: "" },
  { day: 154, date: "20 Dec", week: 168, total: 1928, note: "Five-Card Draw opens to everyone" },
  { day: 161, date: "27 Dec", week: 170, total: 2098, note: "The best week yet, as Chip-mas begins" },
] as const;

/** Since launch, from Umami's own lifetime read (data/series/totals.json). */
export const lifetime = { views: 77008, visitors: 6572, profiles: 2098, firstHands: 5056 };
