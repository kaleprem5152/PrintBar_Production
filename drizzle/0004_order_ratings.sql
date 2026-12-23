-- 0004_order_ratings: star ratings from the kiosk completion screen (order_ratings in src/db/schema.ts).
-- Additive and idempotent. Safe to paste into the Supabase SQL editor; migrate.mjs then finds everything in place.
-- ROLLBACK: DROP TABLE IF EXISTS order_ratings;
CREATE TABLE IF NOT EXISTS "order_ratings" (
  "order_id" text PRIMARY KEY,
  "device_id" text NOT NULL,
  "stars" integer NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "order_ratings_created_idx" ON "order_ratings" ("created_at");
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_ratings_stars_check') THEN
    ALTER TABLE "order_ratings" ADD CONSTRAINT "order_ratings_stars_check" CHECK ("stars" BETWEEN 1 AND 5);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_ratings_order_id_orders_order_id_fk') THEN
    ALTER TABLE "order_ratings" ADD CONSTRAINT "order_ratings_order_id_orders_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "orders" ("order_id");
  END IF;
END $$;
--> statement-breakpoint
-- Server only: no policies, so Supabase's public API keys cannot read or write ratings.
ALTER TABLE "order_ratings" ENABLE ROW LEVEL SECURITY;
