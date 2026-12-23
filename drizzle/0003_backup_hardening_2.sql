ALTER TABLE "backup_destinations" ADD COLUMN "append_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "backup_policies" ADD COLUMN "secondary_destination_id" uuid;--> statement-breakpoint
ALTER TABLE "backup_policies" ADD COLUMN "keep_daily" integer;--> statement-breakpoint
ALTER TABLE "backup_policies" ADD COLUMN "keep_weekly" integer;--> statement-breakpoint
ALTER TABLE "backup_policies" ADD COLUMN "keep_monthly" integer;--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "copy_of" uuid;--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "expired_at" timestamp;--> statement-breakpoint
ALTER TABLE "backup_policies" ADD CONSTRAINT "backup_policies_secondary_destination_id_backup_destinations_id_fk" FOREIGN KEY ("secondary_destination_id") REFERENCES "public"."backup_destinations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "backups_copy_of_idx" ON "backups" USING btree ("copy_of");