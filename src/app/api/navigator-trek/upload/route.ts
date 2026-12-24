import { NextRequest, NextResponse } from 'next/server';
import { neon } from '@neondatabase/serverless';

// TypeScript interfaces matching your Kotlin data classes
interface RawSensors {
  accelerometerX?: number | null;
  accelerometerY?: number | null;
  accelerometerZ?: number | null;
  gyroscopeX?: number | null;
  gyroscopeY?: number | null;
  gyroscopeZ?: number | null;
  magnetometerX?: number | null;
  magnetometerY?: number | null;
  magnetometerZ?: number | null;
  pressure?: number | null;
}

interface Point {
  lat: number;
  lon: number;
  timestamp: number;
  altGps?: number | null;
  altBaro?: number | null;
  accuracyH?: number | null;
  accuracyV?: number | null;
  speed?: number | null;
  bearing?: number | null;
  battery?: number | null;
  rawSensors?: RawSensors | null;
}

interface NavigatorTrek {
  id: string;
  user: string;
  trekId: string;
  points?: Point[] | null;
}

export async function POST(request: NextRequest) {
  // Validate API key
  const authHeader = request.headers.get('Authorization');
  const expectedAuth = `Bearer ${process.env.INTERNAL_API_KEY}`;
  
  if (!authHeader || authHeader !== expectedAuth) {
    return NextResponse.json(
      { 
        success: false,
        error: 'Unauthorized: Invalid or missing API key' 
      },
      { status: 401 }
    );
  }

  try {
    // Parse request body. The raw text is kept: the points go to Postgres as
    // this same JSON, so a long hike is not serialised a second time.
    const rawBody = await request.text();
    let navigatorTrek: NavigatorTrek;
    try {
      navigatorTrek = JSON.parse(rawBody);
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid JSON body' },
        { status: 400 }
      );
    }

    // Validate required fields
    if (!navigatorTrek.id || !navigatorTrek.user || !navigatorTrek.trekId) {
      return NextResponse.json(
        {
          success: false,
          error: 'Missing required fields: id, user, and trekId are required'
        },
        { status: 400 }
      );
    }

    // Validate points array if provided
    if (navigatorTrek.points && !Array.isArray(navigatorTrek.points)) {
      return NextResponse.json(
        {
          success: false,
          error: 'Invalid points field: must be an array'
        },
        { status: 400 }
      );
    }

    // Validate each point has required fields
    if (navigatorTrek.points && navigatorTrek.points.length > 0) {
      for (let i = 0; i < navigatorTrek.points.length; i++) {
        const point = navigatorTrek.points[i];
        if (
          typeof point.lat !== 'number' ||
          typeof point.lon !== 'number' ||
          typeof point.timestamp !== 'number'
        ) {
          return NextResponse.json(
            {
              success: false,
              error: `Invalid point at index ${i}: lat, lon, and timestamp are required and must be numbers`
            },
            { status: 400 }
          );
        }

        // Validate lat/lon ranges
        if (point.lat < -90 || point.lat > 90) {
          return NextResponse.json(
            {
              success: false,
              error: `Invalid latitude at point ${i}: must be between -90 and 90`
            },
            { status: 400 }
          );
        }

        if (point.lon < -180 || point.lon > 180) {
          return NextResponse.json(
            {
              success: false,
              error: `Invalid longitude at point ${i}: must be between -180 and 180`
            },
            { status: 400 }
          );
        }
      }
    }

    // Initialize database connection
    const sql = neon(process.env.DATABASE_URL!);

    // One transaction, one round trip, whatever the hike's length. Points used
    // to go in one query each, and Cloudflare Workers allow about 50 database
    // calls a request: the 49th failed, so no hike kept more than 48 points and
    // the app re-sent every hike on every sync (HANDOFF section 53 item 13).
    // Now the points are read straight out of the request body by Postgres
    // (jsonb_to_recordset, keys as the app sends them), and the delete and the
    // insert commit together - a failed upload leaves the old points in place.
    //
    // A request replaces only the points within its own time range, first to
    // last timestamp. Apps from 2026-12-10 send a long hike in chunks: each
    // chunk replaces its own stretch, so chunks can be re-sent, in any order,
    // without doubling or losing points. Older apps send the whole hike, whose
    // range covers every point: replaced whole, as before.
    const points = navigatorTrek.points ?? [];
    let firstTs = 0;
    let lastTs = 0;
    if (points.length > 0) {
      firstTs = points[0].timestamp;
      lastTs = points[0].timestamp;
      for (const p of points) {
        if (p.timestamp < firstTs) firstTs = p.timestamp;
        if (p.timestamp > lastTs) lastTs = p.timestamp;
      }
    }
    // Which app sent the hike (headers from app builds after 23; older apps send
    // none and the columns stay null). It is the version that uploaded, which is
    // nearly always the one that recorded. Kept from the first upload: a later
    // chunk, or a retry after an app update, does not change it.
    const versionHeader = request.headers.get('X-App-Version');
    const parsedVersion = versionHeader && /^\d{1,7}$/.test(versionHeader) ? Number(versionHeader) : null;
    const appVersion = parsedVersion && parsedVersion > 0 ? parsedVersion : null;
    const platformHeader = request.headers.get('X-Platform')?.toLowerCase();
    const platform = platformHeader === 'android' || platformHeader === 'ios' ? platformHeader : null;

    const queries = [
      sql`
        INSERT INTO navigator_treks (
          id, user_id, trek_id, created_at, app_version, platform
        ) VALUES (
          ${navigatorTrek.id},
          ${navigatorTrek.user},
          ${navigatorTrek.trekId},
          NOW(),
          ${appVersion},
          ${platform}
        )
        ON CONFLICT (id) DO UPDATE SET
          user_id = EXCLUDED.user_id,
          trek_id = EXCLUDED.trek_id,
          app_version = COALESCE(navigator_treks.app_version, EXCLUDED.app_version),
          platform = COALESCE(navigator_treks.platform, EXCLUDED.platform),
          updated_at = NOW()
        RETURNING id
      `,
    ];
    if (points.length > 0) {
      // Delete the points this request replaces (in case of re-upload)
      queries.push(sql`
        DELETE FROM points
        WHERE navigator_trek_id = ${navigatorTrek.id}
          AND timestamp BETWEEN ${firstTs} AND ${lastTs}
      `);
      queries.push(sql`
        INSERT INTO points (
          navigator_trek_id, lat, lon, timestamp, alt_gps, alt_baro,
          accuracy_h, accuracy_v, speed, bearing, battery,
          raw_sensors, created_at
        )
        SELECT
          ${navigatorTrek.id}, p.lat, p.lon, p."timestamp", p."altGps", p."altBaro",
          p."accuracyH", p."accuracyV", p.speed, p.bearing, p.battery,
          NULLIF(p."rawSensors", 'null'::jsonb), NOW()
        FROM jsonb_to_recordset((${rawBody}::jsonb) -> 'points') AS p(
          lat float8, lon float8, "timestamp" bigint, "altGps" float8, "altBaro" float8,
          "accuracyH" float8, "accuracyV" float8, speed float8, bearing float8,
          battery int, "rawSensors" jsonb
        )
      `);
    }
    const [navigatorTrekResult] = await sql.transaction(queries);

    const insertedTrekId = navigatorTrekResult[0].id;
    const insertedPointsCount = points.length;

    // Return success response
    return NextResponse.json(
      {
        success: true,
        data: {
          id: insertedTrekId,
          user: navigatorTrek.user,
          trekId: navigatorTrek.trekId,
          pointsCount: insertedPointsCount,
          message: 'Navigator trek uploaded successfully'
        }
      },
      { status: 201 }
    );

  } catch (error) {
    console.error('Navigator trek upload error:', error);

    // Handle specific database errors
    if (error instanceof Error) {
      // Foreign key violation
      if (error.message.includes('foreign key constraint')) {
        return NextResponse.json(
          {
            success: false,
            error: 'Referenced trek does not exist'
          },
          { status: 400 }
        );
      }

      // Table doesn't exist
      if (error.message.includes('relation') && error.message.includes('does not exist')) {
        return NextResponse.json(
          {
            success: false,
            error: 'Database tables not found. Please run migrations first.'
          },
          { status: 500 }
        );
      }

      // Permission denied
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
        error: 'Internal server error during navigator trek upload'
      },
      { status: 500 }
    );
  }
}

// Handle unsupported methods
export async function GET() {
  return NextResponse.json(
    {
      success: false,
      error: 'Method not allowed. Use POST to upload navigator trek data.'
    },
    { status: 405 }
  );
}

export async function PUT() {
  return NextResponse.json(
    {
      success: false,
      error: 'Method not allowed. Use POST to upload navigator trek data.'
    },
    { status: 405 }
  );
}

export async function DELETE() {
  return NextResponse.json(
    {
      success: false,
      error: 'Method not allowed. Use POST to upload navigator trek data.'
    },
    { status: 405 }
  );
}
