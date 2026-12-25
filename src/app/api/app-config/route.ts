import { NextResponse } from 'next/server';
import { neon } from '@neondatabase/serverless';

/**
 * Rows that differ per platform. The iOS app asks with `?platform=ios` and gets
 * `banner_ios` and `app_update_ios` under the usual names, so the app reads
 * `banner` and `app_update` either way. With no platform, or any other value,
 * the reply is the Android one, as before the parameter existed: installed
 * Android builds send none. A missing iOS row means that section is off on iOS;
 * it never falls back to Android's row (`app_update` holds Android versionCodes).
 * Every other row (`features`) is shared.
 */
const PER_PLATFORM = ['banner', 'app_update'];
const IOS_SUFFIX = '_ios';

/**
 * Remote config, fetched once per app launch.
 *
 * DELIBERATELY UNAUTHENTICATED - see 006_create_app_config.sql for why, and for
 * the rule that follows from it: everything in this response is public.
 *
 * Cached at the CDN rather than through Next's cache. open-next.config.ts sets
 * incrementalCache and tagCache to "dummy", so `export const revalidate` and
 * `dynamic = 'force-static'` do nothing useful in this deployment; response
 * headers are how the other read routes cache, and this follows them.
 *
 * The caching is not a nicety here. With no API key in front of it, an
 * uncached route would put one Neon query on the end of every request anyone
 * cared to send.
 */
export async function GET(request: Request) {
  const isIos = new URL(request.url).searchParams.get('platform') === 'ios';
  try {
    const sql = neon(process.env.DATABASE_URL!);

    const rows = await sql`
      SELECT key, value
      FROM app_config
      WHERE is_enabled = TRUE
    `;

    // Assembled straight from the rows: the table's keys are the response's
    // keys. A disabled or missing row simply does not appear, and the client
    // reads an absent section as "feature off" - so retiring the banner is an
    // UPDATE, not a release.
    const config: Record<string, unknown> = {};
    for (const row of rows) {
      const key = row.key as string;
      if (key.endsWith(IOS_SUFFIX)) {
        // An iOS row: served to iOS under the shared name, never to Android.
        const base = key.slice(0, -IOS_SUFFIX.length);
        if (isIos && PER_PLATFORM.includes(base)) config[base] = row.value;
      } else if (!(isIos && PER_PLATFORM.includes(key))) {
        config[key] = row.value;
      }
    }
    // Tells the iOS app this answer holds the iOS rows. A server from before the
    // parameter sent Android's app_update to iOS too, so the app acts on an
    // update row only when this says "ios".
    if (isIos) config.platform = 'ios';

    // Wrapped in the { success, data } envelope every other route uses, so the
    // app can reuse VResponse<T> rather than special-casing this one endpoint.
    return NextResponse.json({ success: true, data: config }, {
      status: 200,
      headers: {
        // Matches /api/treks/search. Five minutes means switching a key off
        // reaches everyone within five minutes, while Neon sees at most one
        // query per interval per edge location.
        'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600'
      }
    });

  } catch (error) {
    console.error('App config fetch error:', error);

    // An empty config, not a 500.
    //
    // Every section is optional and absence already means "off", so an empty
    // config is a valid answer the client knows how to handle. Returning an
    // error instead would give the app a failure to report on a screen the
    // user did not ask anything of. The banner not appearing is the correct
    // degradation; a toast about config is not.
    return NextResponse.json({ success: true, data: {} }, {
      status: 200,
      headers: {
        // Short, so a database blip does not pin an empty config at the edge
        // for the full five minutes.
        'Cache-Control': 'public, s-maxage=30'
      }
    });
  }
}
