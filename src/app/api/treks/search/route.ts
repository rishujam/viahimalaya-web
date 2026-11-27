import { NextRequest, NextResponse } from 'next/server';
import { neon } from '@neondatabase/serverless';
import { Trek } from '@/types/trek';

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
    
    // Names that contain the query come first, as before. Then names that are
    // close to it, so a misspelling still finds the trek ("Bramhatal" finds
    // Brahmatal), using pg_trgm: words are cut into 3-letter pieces and scored
    // by how many they share. Spaces are ignored ("harkidun" finds Har Ki Dun).
    // word_similarity scores the query against the best-matching part of the
    // name, so a misspelt half word ("kuwari") still finds "Kuari Pass".
    // Queries under 3 letters only use the "contains" match: fuzzy is noise there.
    //
    // A close match must score at least MIN_SCORE, and at least NEAR_BEST of
    // the best score: a shared word like "pass" or "kund" alone gives about
    // 0.33-0.45, so "kauri pass" finds Kuari Pass (0.55) without every other
    // pass (0.45), and "roopkund" does not offer Beas Kund (tried in Neon,
    // 2026-11-28).
    const MIN_SCORE = 0.4;
    const NEAR_BEST = 0.85;
    const q = query.trim().toLowerCase();
    const qNoSpaces = q.replace(/\s+/g, '');
    const searchPattern = `%${q}%`;
    const noSpacesPattern = `%${qNoSpaces}%`;

    const treks = await sql`
      SELECT * FROM (
        SELECT *, max(score) OVER () AS best FROM (
          SELECT
            id, name, location, distance, elevation,
            bounding_box, coordinate_url, image_url,
            poi_url, poi_updated_at, routes_url, routes_updated_at, details_url, created_at,
            (name ILIKE ${searchPattern}
              OR replace(lower(name), ' ', '') LIKE ${noSpacesPattern}) AS contains,
            greatest(
              similarity(replace(lower(name), ' ', ''), ${qNoSpaces}),
              word_similarity(${q}, lower(name))
            ) AS score
          FROM treks
        ) s
      ) t
      WHERE contains
        OR (${qNoSpaces.length} >= 3 AND score >= ${MIN_SCORE} AND score >= ${NEAR_BEST} * best)
      ORDER BY contains DESC, score DESC, name ASC
    `;
    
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
      created_at: trek.created_at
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
