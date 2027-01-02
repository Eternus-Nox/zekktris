-- What the app on a device calls itself: its name and version ("ios/6.0.18").
-- Empty for apps from before it was asked for.
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "app" text;
