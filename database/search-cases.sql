-- Search cases: the query of src/app/api/treks/search/route.ts, run for each case
-- at once. Paste into the Neon SQL editor; read-only. One row per case with the
-- first three results and why each matched, next to what is expected.
--
-- Keep the body in step with route.ts (MIN_SCORE 0.4, NEAR_BEST 0.85,
-- REGION_SCORE 0.5, close matches from 3 letters, places from 4).
-- plans/search-tags-places-location.md.

WITH cases(q, expect) AS (VALUES
  ('abc',          'Annapurna Base Camp first (tag)'),
  ('tungnath',     'Deoriatal Chandrashila (tag or place)'),
  ('chopta',       'Deoriatal Chandrashila (tag or place)'),
  ('kedarnath',    'Vasuki Tal (tag or place)'),
  ('nepal',        'every Nepal trek (location)'),
  ('uttrakhand',   'Uttarakhand treks (location, close)'),
  ('pangarchulla', 'Kuari Pass with Pangarchulla'),
  ('bramhatal',    'Brahmatal (close, as before)'),
  ('kauri pass',   'Kuari Pass (close, as before)'),
  ('harkidun',     'Har Ki Dun (spaces ignored, as before)'),
  ('pass',         'the treks named ... Pass first'),
  ('roopkund',     'Roopkund, not Beas Kund'),
  ('tul',          'no place matches (3 letters)')
),
p AS (
  SELECT q, expect, lower(trim(q)) AS lq, replace(lower(trim(q)), ' ', '') AS nq FROM cases
),
scored AS (
  SELECT p.q, p.expect, t.name,
    (lower(t.name) = p.lq OR p.lq = ANY(t.tags)) AS exact,
    (t.name ILIKE '%' || p.lq || '%'
      OR replace(lower(t.name), ' ', '') LIKE '%' || p.nq || '%'
      OR EXISTS (SELECT 1 FROM unnest(t.tags) g
                 WHERE g LIKE '%' || p.lq || '%' OR replace(g, ' ', '') LIKE '%' || p.nq || '%')) AS contains,
    (length(p.nq) >= 3 AND (t.location ILIKE '%' || p.lq || '%'
      OR word_similarity(p.lq, lower(t.location)) >= 0.5)) AS in_region,
    pl.place AS matched_place,
    greatest(similarity(replace(lower(t.name), ' ', ''), p.nq),
             word_similarity(p.lq, lower(t.name)),
             coalesce(tg.score, 0)) AS score
  FROM p CROSS JOIN treks t
  LEFT JOIN LATERAL (
    SELECT max(greatest(similarity(replace(g, ' ', ''), p.nq), word_similarity(p.lq, g))) AS score
    FROM unnest(t.tags) g
  ) tg ON true
  LEFT JOIN LATERAL (
    SELECT x AS place FROM unnest(t.places) x
    WHERE length(p.nq) >= 4 AND (x LIKE '%' || p.lq || '%' OR replace(x, ' ', '') LIKE '%' || p.nq || '%')
    ORDER BY length(x) LIMIT 1
  ) pl ON true
),
ranked AS (
  SELECT *, max(score) OVER (PARTITION BY q) AS best,
    CASE WHEN exact THEN 0 WHEN contains THEN 1 WHEN in_region THEN 2
         WHEN matched_place IS NOT NULL THEN 3 ELSE 4 END AS rank
  FROM scored
),
hits AS (
  SELECT *, row_number() OVER (PARTITION BY q ORDER BY rank, score DESC, name) AS n,
         count(*) OVER (PARTITION BY q) AS total
  FROM ranked
  WHERE exact OR contains OR in_region OR matched_place IS NOT NULL
     OR (length(replace(q, ' ', '')) >= 3 AND score >= 0.4 AND score >= 0.85 * best)
)
SELECT c.q, c.expect,
  coalesce(max(h.total), 0) AS results,
  string_agg(h.name || ' [' || CASE h.rank WHEN 0 THEN 'exact' WHEN 1 THEN 'name/tag'
             WHEN 2 THEN 'location' WHEN 3 THEN 'place: ' || h.matched_place ELSE 'close' END || ']',
             '  |  ' ORDER BY h.n) FILTER (WHERE h.n <= 3) AS first_three
FROM cases c LEFT JOIN hits h ON h.q = c.q
GROUP BY c.q, c.expect
ORDER BY min(array_position(ARRAY['abc','tungnath','chopta','kedarnath','nepal','uttrakhand',
  'pangarchulla','bramhatal','kauri pass','harkidun','pass','roopkund','tul'], c.q));
