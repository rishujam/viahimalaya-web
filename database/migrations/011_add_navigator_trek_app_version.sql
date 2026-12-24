-- Which app recorded (uploaded) each hike, so recording quality can be compared
-- across releases and platforms. Sent by the app as X-App-Version (build number:
-- Android versionCode, iOS CFBundleVersion) and X-Platform ('android' | 'ios').
-- Older apps send neither and the columns stay null; existing rows stay null.
-- Set on a hike's first upload and never overwritten (COALESCE in the upload route).
ALTER TABLE navigator_treks
  ADD COLUMN app_version integer,
  ADD COLUMN platform text;
