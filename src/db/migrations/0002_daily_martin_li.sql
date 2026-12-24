ALTER TABLE "runs" ADD COLUMN "config_warnings" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "system_notices" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "notices" jsonb;