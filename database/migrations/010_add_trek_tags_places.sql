-- ViaHimalaya trek tags and places, for search
--
-- tags:   other names people type for the trek, hand-picked: short forms ("abc"),
--         other spellings ("pangarchula"), the temple or peak a trek is known by
--         ("tungnath"). Lower case.
-- places: the named stops along the trek (villages, camps, huts, lakes, passes),
--         from its routes file by scripts/trek_places.py. Lower case.
--
-- Search (src/app/api/treks/search/route.ts) matches the name, the tags, the
-- location and the places, in that order. Both columns default to empty, so
-- search behaves as before until they are filled.
--
-- Additive only. Run before deploying the search change that reads them.
-- plans/search-tags-places-location.md.

ALTER TABLE treks ADD COLUMN IF NOT EXISTS tags   TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE treks ADD COLUMN IF NOT EXISTS places TEXT[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN treks.tags IS
    'Other names for the trek, lower case (short forms, spellings, the temple or peak). Matched by search like the name.';
COMMENT ON COLUMN treks.places IS
    'Named stops along the trek, lower case, from its routes file (scripts/trek_places.py). Matched by search, ranked last.';
