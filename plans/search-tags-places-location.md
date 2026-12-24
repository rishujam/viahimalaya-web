# Search: tags, places along the trek, and location

Status: live 2026-12-13 (migration 010, tags, places, search deployed). App logging fix waits for the next release.

## Why

GA4 `search` events with `results = 0` (2026-11-20 to 2026-12-12), by people:

| typed | people | why nothing came back |
|---|---|---|
| abc | 45 | short form; the name is "Annapurna Base Camp" |
| ebc, dz, kashmir great lake(s) | 2-4 each | short forms, other spellings |
| tungnath, tung, chopta | 6, 6, 4 | stops inside Deoriatal Chandrashila |
| kedarnath, kalpa, deurali, bamboo, zero point | 1-5 | stops on other treks |
| nepal, kashmir, uttarakhand / uttrakhand, sikkim, kullu, kinnaur | 2-8 each | regions: `location` is not searched |
| pangarchulla | 12 (+2 "pangarchula") | a side trip of Kuari Pass (renamed "Kuari Pass with Pangarchulla") |

Some zeros are failed requests, not empty answers: the app logs `results = 0` when
the call errors (offline). Part 4 fixes that.

## What changes

Search today matches the query against `name` only: "contains" first, then
pg_trgm fuzzy matches (`src/app/api/treks/search/route.ts`). After the change it
matches four things, ranked:

| rank | match | rule |
|---|---|---|
| 0 | exact name or exact tag | `lower(name) = q` or `q = ANY(tags)` (so "abc" puts ABC first) |
| 1 | name or tag contains the query | as today for the name, the same for each tag (spaces ignored) |
| 2 | location contains the query | `location ILIKE %q%`, query 3+ letters |
| 3 | a place along the trek contains the query | `places`, query 4+ letters (so "tul" does not match half the list) |
| 4 | fuzzy name or tag | as today (MIN_SCORE 0.4, NEAR_BEST 0.85), the score now the best of the name and every tag |

Location also gets a fuzzy match at a higher bar (similarity >= 0.6), for
"uttrakhand". Places get no fuzzy match: with 20-170 names per trek it would be
noise. Within a rank, the current order (score, then name) stays.

The response gains two optional fields per trek: `match` (`name`, `tag`,
`location`, `place`) and `matched_place` (for rank 3). Today's app ignores
unknown fields (lenient JSON); a later app version can show "passes Tungnath"
under the result.

Search runs on the server, so every installed app version gets parts 1-3 at once.

## Part 1. Database (migration 010)

`database/migrations/010_add_trek_tags_places.sql`:

```sql
ALTER TABLE treks
  ADD COLUMN IF NOT EXISTS tags   text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS places text[] NOT NULL DEFAULT '{}';
```

Lower-case on write, so the search compares plainly. No index: about 90 rows.
The user runs it in Neon.

## Part 2. Search endpoint

`src/app/api/treks/search/route.ts`: the query above, as one SQL statement (tags
and places through `unnest` in a lateral subquery for the best tag score and the
first matching place). Same caching headers. `src/types/trek.ts`: `tags`,
`places` are not sent back (only `match` / `matched_place`), so the payload does
not grow by the place lists.

Checked in Neon before deploying, with `database/search-cases.sql` (new): one
query per case below, each showing the expected first result.

| query | expected |
|---|---|
| abc | Annapurna Base Camp first |
| tungnath, chopta | Deoriatal Chandrashila |
| kedarnath | Vasuki Tal (rank 3, "passes Kedarnath") |
| nepal | every Nepal trek |
| uttrakhand | every Uttarakhand trek |
| pangarchulla | Kuari Pass with Pangarchulla |
| bramhatal | Brahmatal (today's fuzzy still works) |
| pass | the treks named "... Pass", not everything with a pass on it |
| kund | as today; places do not flood it |
| tul | no place matches (3 letters) |

The user deploys, as now (`DEPLOYMENT.md`).

## Part 3. Filling the columns

**Tags, by hand.** The user runs `SELECT id, name, location FROM treks ORDER BY
name;` and pastes the result; Claude drafts tags from the table above and common
short forms; the user approves the list; one SQL file of
`UPDATE treks SET tags = ARRAY[...] WHERE id = '...';`. First draft, by trek:

- Annapurna Base Camp: abc, annapurna sanctuary
- Everest Base Camp: ebc, everest
- Deoriatal Chandrashila: tungnath, chopta, deoriatal, chandrashila
- Vasuki Tal: kedarnath
- Kuari Pass with Pangarchulla: pangarchulla, pangarchula, curzon trail
- Valley of Flowers with Hemkund Sahib: vof, hemkund
- Kinnaur Kailash: kinner kailash, kinnar kailash
- Manimahesh Lake: manimahesh kailash
- Kanchenjunga North Base Camp: kbc, kanchenjunga, pangpema
- Kanchenjunga Base Camp (Sikkim): kbc, kanchenjunga, hmi base camp
- Sandakphu: phalut, singalila
- Dzukou Valley: dzukou, dzuko
- the rest once the list of ids is in

New treks get their tags in the trek's SQL file from then on (a line in the
validate-trek routine).

**Places, from the routes files.** New `scripts/trek_places.py <id>...`: reads
`trek_routes/<id>.json` and prints `UPDATE treks SET places = ARRAY[...] WHERE id
= ...;`. A place is a named node, or a named POI on the route (`off_route` empty,
`offset_m` <= 300), of the categories shelter, stay, camp_site, landmark, lake,
pass and water. Generic names are dropped ("teahouse", "homestay", "shelter",
"campsite", "proper house with doors", ...: a list in the script). Names are
lower-cased, deduplicated, Devanagari kept (harmless). No network calls.

`build_routes.py` prints the same UPDATE after the routes UPDATE, so every new
or rebuilt trek gets its places in the same SQL file.

For the treks already live: only 36 routes files are on disk. Claude reads the
others from R2 into a scratch folder (read only, `wrangler r2 object get`), runs
the script on all of them, and writes one SQL file for the user to run.

## Part 4. App: tell failures from empty results

`shared/.../presentation/explore/ExploreViewModel.kt`, the `search` event:
`results` is the count on success and `error` on failure (offline, server error),
instead of `0` for both. BigQuery queries for missed searches then filter
`results = '0'` and mean it. Next app release; older versions keep logging 0.

## Order

1. Rename Kuari Pass (done in SQL, 2026-12-13).
2. Migration 010 (user, Neon).
3. Search endpoint + `search-cases.sql` checked in Neon (Claude), deploy (user).
4. Tags SQL (Claude drafts, user approves and runs).
5. `trek_places.py`, places SQL for every trek (Claude), run (user).
6. `build_routes.py` prints places; validate-trek gains the tags step.
7. App logging fix, next release.

Steps 3-5 can ship in one go; the columns default to empty, so the new search
behaves exactly like today's until tags and places are filled.

## Not doing

- A search index or external service (Algolia, Typesense): 90 treks fit in one
  SQL query.
- Offline search in the app: it needs the trek list on the phone first.
- Treks people looked for that we do not have (Pangarchulla aside: Churdhar,
  Rupin, Dodital, Kalsubai, Kashmir Great Lakes, Bijli Mahadev, Parashar Lake): a
  list to add, not a search problem.
