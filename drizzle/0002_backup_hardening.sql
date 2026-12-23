ALTER TABLE "backups" ADD COLUMN "encryption" text;--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "key_id" text;--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "members" jsonb;--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "warnings" jsonb;