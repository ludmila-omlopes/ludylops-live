-- Both objects come from 0010 and 0018 but were missing from schema.ts, so a database
-- maintained with `db:push` may have lost them. Safe whether or not they exist.
CREATE INDEX IF NOT EXISTS "game_suggestions_steam_app_id_idx" ON "game_suggestions" USING btree ("steam_app_id");--> statement-breakpoint
ALTER TABLE "video_suggestions" DROP CONSTRAINT IF EXISTS "video_suggestions_status_check";--> statement-breakpoint
ALTER TABLE "video_suggestions" ADD CONSTRAINT "video_suggestions_status_check" CHECK ("video_suggestions"."status" IN ('open', 'accepted', 'reacted', 'rejected'));
