import { NextRequest, NextResponse } from 'next/server';
import { neon } from '@neondatabase/serverless';
import { Trek, TrekMatch } from '@/types/trek';

export async function GET(request: NextRequest) {
  const authHeader = request.headers.get('Authorization');
  const expectedAuth = `Bearer ${process.env.INTERNAL_API_KEY}`;
  
  if (!authHeader || authHeader !== expectedAuth) {
    return NextResponse.json(
      { error: 'Unauthorized: Invalid or missing API key' },
      { status: 401 }
    );
  }

  try {
    const { searchParams } = new URL(request.url);
    const query = searchParams.get('q');

    // Validate search query
    if (!query || query.trim().length === 0) {
      return NextResponse.json(
        {
          success: false,
          error: 'Search query parameter "q" is required'
        },
        { status: 400 }
      );
    }

    // Initialize database connection
    const sql = neon(process.env.DATABASE_URL!);
    
    // What a trek is matched on, best first (plans/search-tags-places-location.md):
    //   0 exact   the name, or one of its tags, is the query ("abc" -> ABC)
    //   1 name    the name or a tag contains the query; spaces are ignored
    //             ("harkidun" finds Har Ki Dun)
    //   2 region  the location contains the query ("nepal"), or is close to it
    //             word for word ("uttrakhand")
    //   3 place   a named stop along the trek contains it ("tungnath" finds
    //             Deoriatal Chandrashila), queries of 4+ letters only, so "tul"
    //             does not match half the list
    //   4 close   the name or a tag is close to the query (pg_trgm), so a
    //             misspelling still finds the trek ("Bramhatal" finds Brahmatal)
    //
    // Close matches as before: words are cut into 3-letter pieces and scored by
    // how many they share; word_similarity scores the query against the best-
    // matching part, so a misspelt half word ("kuwari") still finds "Kuari Pass".
    // A close match must score at least MIN_SCORE, and at least NEAR_BEST of the
    // best score: a shared word like "pass" or "kund" alone gives about
    // 0.33-0.45, so "kauri pass" finds Kuari Pass (0.55) without every other pass
    // (0.45), and "roopkund" does not offer Beas Kund (tried in Neon,
    // 2026-11-28). Queries under 3 letters only use the "contains" match.
    // Places get no close match: with 20-170 names a trek it would be noise.
    const MIN_SCORE = 0.4;
    const NEAR_BEST = 0.85;
    const REGION_SCORE = 0.5;
    const q = query.trim().toLowerCase();
    const qNoSpaces = q.replace(/\s+/g, '');
    const searchPattern = `%${q}%`;
    const noSpacesPattern = `%${qNoSpaces}%`;
    const fuzzyOk = qNoSpaces.length >= 3;
    const placesOk = qNoSpaces.length >= 4;

    const treks = await sql`
      SELECT * FROM (
        SELECT *, max(score) OVER () AS best FROM (
          SELECT
            t.id, t.name, t.location, t.distance, t.elevation,
            t.bounding_box, t.coordinate_url, t.image_url,
            t.poi_url, t.poi_updated_at, t.routes_url, t.routes_updated_at, t.details_url, t.created_at,
            (lower(t.name) = ${q} OR ${q} = ANY(t.tags)) AS exact,
            (lower(t.name) = ${q} OR t.name ILIKE ${searchPattern}
              OR replace(lower(t.name), ' ', '') LIKE ${noSpacesPattern}) AS name_hit,
            greatest(
              similarity(replace(lower(t.name), ' ', ''), ${qNoSpaces}),
              word_similarity(${q}, lower(t.name))
            ) AS name_score,
            (t.name ILIKE ${searchPattern}
              OR replace(lower(t.name), ' ', '') LIKE ${noSpacesPattern}
              OR EXISTS (
                SELECT 1 FROM unnest(t.tags) g
                WHERE g LIKE ${searchPattern} OR replace(g, ' ', '') LIKE ${noSpacesPattern}
              )) AS contains,
            (${fuzzyOk} AND (t.location ILIKE ${searchPattern}
              OR word_similarity(${q}, lower(t.location)) >= ${REGION_SCORE})) AS in_region,
            pl.place AS matched_place,
            greatest(
              similarity(replace(lower(t.name), ' ', ''), ${qNoSpaces}),
              word_similarity(${q}, lower(t.name)),
              coalesce(tg.score, 0)
            ) AS score
          FROM treks t
          LEFT JOIN LATERAL (
            SELECT max(greatest(similarity(replace(g, ' ', ''), ${qNoSpaces}), word_similarity(${q}, g))) AS score
            FROM unnest(t.tags) g
          ) tg ON true
          LEFT JOIN LATERAL (
            SELECT p AS place FROM unnest(t.places) p
            WHERE ${placesOk} AND (p LIKE ${searchPattern} OR replace(p, ' ', '') LIKE ${noSpacesPattern})
            ORDER BY length(p) LIMIT 1
          ) pl ON true
        ) s
      ) r
      WHERE exact OR contains OR in_region OR matched_place IS NOT NULL
        OR (${fuzzyOk} AND score >= ${MIN_SCORE} AND score >= ${NEAR_BEST} * best)
      ORDER BY
        CASE WHEN exact THEN 0 WHEN contains THEN 1 WHEN in_region THEN 2
             WHEN matched_place IS NOT NULL THEN 3 ELSE 4 END,
        score DESC, name ASC
    `;

    // Why each trek came back, for the app to explain a result that does not
    // look like the query ("passes Tungnath"). Mirrors the ORDER BY above.
    const matchOf = (t: Record<string, unknown>): TrekMatch => {
      if (t.exact || t.contains) return t.name_hit ? 'name' : 'tag';
      if (t.in_region) return 'location';
      if (t.matched_place) return 'place';
      return Number(t.name_score) >= Number(t.score) ? 'name' : 'tag';
    };

    // Transform the results to ensure proper typing
    const formattedTreks: Trek[] = treks.map(trek => ({
      id: trek.id,
      name: trek.name,
      location: trek.location,
      distance: trek.distance,
      elevation: trek.elevation,
      bounding_box: trek.bounding_box,
      coordinate_url: trek.coordinate_url,
      image_url: trek.image_url,
      poi_url: trek.poi_url ?? null,
      poi_updated_at: trek.poi_updated_at ?? null,
      routes_url: trek.routes_url ?? null,
      routes_updated_at: trek.routes_updated_at ?? null,
      details_url: trek.details_url ?? null,
      created_at: trek.created_at,
      match: matchOf(trek),
      matched_place: matchOf(trek) === 'place' ? String(trek.matched_place) : null
    }));
    
    // Return success response with search results
    return NextResponse.json({
      success: true,
      data: {
        query: query.trim(),
        count: formattedTreks.length,
        treks: formattedTreks,
        searched_at: new Date().toISOString()
      }
    }, {
      status: 200,
      headers: {
        'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600'
      }
    });

  } catch (error) {
    console.error('Trek search error:', error);
    
    // Handle specific database errors
    if (error instanceof Error) {
      if (error.message.includes('relation') && error.message.includes('does not exist')) {
        return NextResponse.json(
          {
            success: false,
            error: 'Treks table not found. Please ensure the table exists in the database.'
          },
          { status: 500 }
        );
      }
      
      if (error.message.includes('permission denied')) {
        return NextResponse.json(
          {
            success: false,
            error: 'Database permission denied'
          },
          { status: 403 }
        );
      }
    }

    return NextResponse.json(
      {
        success: false,
        error: 'Internal server error while searching treks'
      },
      { status: 500 }
    );
  }
}

// Handle unsupported methods
export async function POST() {
  return NextResponse.json(
    { 
      success: false,
      error: 'Method not allowed. Use GET to search treks.' 
    },
    { status: 405 }
  );
}

export async function PUT() {
  return NextResponse.json(
    { 
      success: false,
      error: 'Method not allowed. Use GET to search treks.' 
    },
    { status: 405 }
  );
}

export async function DELETE() {
  return NextResponse.json(
    { 
      success: false,
      error: 'Method not allowed. Use GET to search treks.' 
    },
    { status: 405 }
  );
}
