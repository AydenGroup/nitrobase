CREATE TYPE "public"."backup_drill_status" AS ENUM('running', 'passed', 'warning', 'failed', 'cancelled');--> statement-breakpoint
CREATE TABLE "backup_drills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"team_id" uuid NOT NULL,
	"user_id" uuid,
	"app_id" uuid,
	"backup_id" uuid,
	"policy_id" uuid,
	"server_id" uuid,
	"deployment_id" uuid,
	"trigger" "backup_trigger" DEFAULT 'manual' NOT NULL,
	"status" "backup_drill_status" DEFAULT 'running' NOT NULL,
	"app_name" text,
	"backup_created_at" timestamp,
	"backup_path" text,
	"checks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"error_code" text,
	"error_params" jsonb,
	"started_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp,
	"duration_ms" integer
);
--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "drill_id" uuid;--> statement-breakpoint
ALTER TABLE "backup_policies" ADD COLUMN "drill_cron" text;--> statement-breakpoint
ALTER TABLE "backup_policies" ADD COLUMN "drill_server_id" uuid;--> statement-breakpoint
ALTER TABLE "backup_policies" ADD COLUMN "drill_last_run_at" timestamp;--> statement-breakpoint
ALTER TABLE "backup_drills" ADD CONSTRAINT "backup_drills_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_drills" ADD CONSTRAINT "backup_drills_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_drills" ADD CONSTRAINT "backup_drills_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_drills" ADD CONSTRAINT "backup_drills_backup_id_backups_id_fk" FOREIGN KEY ("backup_id") REFERENCES "public"."backups"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_drills" ADD CONSTRAINT "backup_drills_policy_id_backup_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."backup_policies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_drills" ADD CONSTRAINT "backup_drills_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "backup_drills_team_id_idx" ON "backup_drills" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "backup_drills_app_started_idx" ON "backup_drills" USING btree ("app_id","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "backup_drills_backup_id_idx" ON "backup_drills" USING btree ("backup_id");--> statement-breakpoint
ALTER TABLE "backup_policies" ADD CONSTRAINT "backup_policies_drill_server_id_servers_id_fk" FOREIGN KEY ("drill_server_id") REFERENCES "public"."servers"("id") ON DELETE set null ON UPDATE no action;