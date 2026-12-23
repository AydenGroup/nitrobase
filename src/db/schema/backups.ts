import {
	bigint,
	boolean,
	index,
	integer,
	jsonb,
	pgEnum,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import type { DrillCheck } from "#/config/backup-drill.ts";
import type { BackupMemberSize } from "#/config/backup-members.ts";
import {
	BACKUP_DRILL_STATUSES,
	BACKUP_KINDS,
	BACKUP_STATUSES,
} from "#/config/enums.ts";
import type { CodedParams, ErrorInfo } from "#/libs/coded.ts";
import { apps } from "./apps";
import { servers } from "./server";
import { teams } from "./teams";
import { users } from "./user";

/** Steps of a destination test, in order (labels: `destinationTestSteps`). */
export const DESTINATION_TEST_STEPS = ["write", "read", "delete"] as const;
export type DestinationTestStep = (typeof DESTINATION_TEST_STEPS)[number];

export interface DestinationTestRecord {
	ok: boolean;
	steps: { step: DestinationTestStep; ok: boolean }[];
	/**
	 * The credentials could delete the probe object (null: not probed, the
	 * write or read failed first). Informational on a normal destination; a
	 * warning on an append-only one (a write-only key or Object Lock is the
	 * point there). Absent on tests made before it was recorded.
	 */
	canDelete?: boolean | null;
	/** Key of the probe object left behind when it could not be deleted. */
	probeLeft?: string | null;
	/** Failure class (UI label) and the distinct rclone lines. */
	kind: string | null;
	detail: string | null;
	serverName: string;
	at: string;
}

// Where archives go. Type = destination driver id (#/server/services/backup/drivers).
export const backupDestinations = pgTable(
	"backup_destinations",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		/** Owning team (access is checked against the caller's team). */
		teamId: uuid("team_id")
			.notNull()
			.references(() => teams.id, { onDelete: "cascade" }),
		/** Member who added it (kept when the member leaves). */
		userId: uuid("user_id").references(() => users.id, {
			onDelete: "set null",
		}),
		name: text("name").notNull(),
		type: text("type").notNull(),
		/** Encrypted JSON of the driver config (credentials included). */
		configEncrypted: text("config_encrypted").notNull(),
		/**
		 * Append-only (ransomware resistance): Nitrobase never deletes objects
		 * here. Retention marks rows past it expired instead, and pruning is
		 * left to the bucket's lifecycle rules (or Object Lock retention).
		 */
		appendOnly: boolean("append_only").default(false).notNull(),
		/** Result of the last "Test" (redacted; no secrets). */
		lastTest: jsonb("last_test").$type<DestinationTestRecord>(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		updatedAt: timestamp("updated_at").defaultNow().notNull(),
	},
	(table) => [index("backup_destinations_team_id_idx").on(table.teamId)],
);

export const backupTargetEnum = pgEnum("backup_target", ["app", "panel"]);

// Scheduled backups: one policy per app, plus the Nitrobase self-backup.
export const backupPolicies = pgTable(
	"backup_policies",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		/** Owning team (access is checked against the caller's team). */
		teamId: uuid("team_id")
			.notNull()
			.references(() => teams.id, { onDelete: "cascade" }),
		/** Member who last saved it; scheduled runs act for the team (kept when the member leaves). */
		userId: uuid("user_id").references(() => users.id, {
			onDelete: "set null",
		}),
		target: backupTargetEnum("target").default("app").notNull(),
		appId: uuid("app_id").references(() => apps.id, { onDelete: "cascade" }),
		/** Self-backup: the server whose rclone uploads the panel dump. */
		serverId: uuid("server_id").references(() => servers.id, {
			onDelete: "cascade",
		}),
		destinationId: uuid("destination_id")
			.notNull()
			.references(() => backupDestinations.id, { onDelete: "restrict" }),
		/**
		 * Second destination (3-2-1): each successful backup to
		 * `destinationId` is copied here too, as its own row (`copyOf`).
		 * Null: no copy. Never equal to `destinationId`.
		 */
		secondaryDestinationId: uuid("secondary_destination_id").references(
			() => backupDestinations.id,
			{ onDelete: "restrict" },
		),
		cron: text("cron").notNull(),
		/** Keep the newest N successful backups (null: no count rule). */
		keepLast: integer("keep_last"),
		/** Keep backups younger than N days (null: no age rule). */
		keepDays: integer("keep_days"),
		/** GFS: keep the newest backup of each of the last N UTC days that have one. */
		keepDaily: integer("keep_daily"),
		/** GFS: the newest of each of the last N ISO weeks (UTC) with a backup. */
		keepWeekly: integer("keep_weekly"),
		/** GFS: the newest of each of the last N months (UTC) with a backup. */
		keepMonthly: integer("keep_monthly"),
		/** Retention also prunes this app's manual backups on the same destination. */
		includeManual: boolean("include_manual").default(false).notNull(),
		enabled: boolean("enabled").default(true).notNull(),
		lastRunAt: timestamp("last_run_at"),
		/** Restore drill schedule of the newest backup (null: no drills). */
		drillCron: text("drill_cron"),
		/** Server drills restore on (null: the app's own server). */
		drillServerId: uuid("drill_server_id").references(() => servers.id, {
			onDelete: "set null",
		}),
		drillLastRunAt: timestamp("drill_last_run_at"),
		/**
		 * When the drill schedule was turned on (null: off, or turned on
		 * before this column existed: `created_at` stands in). The stale
		 * drill alert waits BACKUP_DRILL_STALE_DAYS from here.
		 */
		drillEnabledAt: timestamp("drill_enabled_at"),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		updatedAt: timestamp("updated_at").defaultNow().notNull(),
	},
	(table) => [
		uniqueIndex("backup_policies_app_id_idx").on(table.appId),
		index("backup_policies_team_id_idx").on(table.teamId),
	],
);

export const backupKindEnum = pgEnum("backup_kind", BACKUP_KINDS);
/** `corrupt`: the archive failed verification (checksum/manifest): never restore it. */
export const backupStatusEnum = pgEnum("backup_status", BACKUP_STATUSES);
export const backupTriggerEnum = pgEnum("backup_trigger", [
	"manual",
	"schedule",
]);

// One archive per row. App identity is snapshotted so backups outlive the app.
export const backups = pgTable(
	"backups",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		/** Owning team (access is checked against the caller's team). */
		teamId: uuid("team_id")
			.notNull()
			.references(() => teams.id, { onDelete: "cascade" }),
		/** Member who started it (kept when the member leaves). */
		userId: uuid("user_id").references(() => users.id, {
			onDelete: "set null",
		}),
		appId: uuid("app_id").references(() => apps.id, { onDelete: "set null" }),
		/** Server that built (and, for `local`, stores) the archive. */
		serverId: uuid("server_id").references(() => servers.id, {
			onDelete: "set null",
		}),
		destinationId: uuid("destination_id")
			.notNull()
			.references(() => backupDestinations.id, { onDelete: "restrict" }),
		policyId: uuid("policy_id").references(() => backupPolicies.id, {
			onDelete: "set null",
		}),
		deploymentId: uuid("deployment_id"),
		/**
		 * A secondary-destination copy: id of the backup it copies (same
		 * archive: checksum, encryption, key and members). No foreign key:
		 * the copy outlives its primary (restoring from it when the primary
		 * is gone is the point).
		 */
		copyOf: uuid("copy_of"),
		kind: backupKindEnum("kind").notNull(),
		status: backupStatusEnum("status").default("running").notNull(),
		trigger: backupTriggerEnum("trigger").default("manual").notNull(),
		appName: text("app_name"),
		templateId: text("template_id"),
		folder: text("folder"),
		version: text("version"),
		commitSha: text("commit_sha"),
		/**
		 * Custom-compose apps: their encrypted compose spec at backup time
		 * (as on `apps`), so "restore as a new app" works after the app is
		 * deleted. The archive's env.enc carries it too; this copy is needed
		 * before the archive is downloaded (routes and domains of the new app).
		 */
		customSpecEncrypted: text("custom_spec_encrypted"),
		/** Path inside the destination. */
		path: text("path"),
		sizeBytes: bigint("size_bytes", { mode: "number" }),
		/** sha256 of the archive file (as stored: encrypted when encrypted). */
		checksum: text("checksum"),
		/**
		 * Archive encryption scheme (`ARCHIVE_ENCRYPTION_SCHEMES` in
		 * #/server/services/backup/encryption.ts); null: plaintext archive
		 * (backups made before encryption, or with it turned off). Panel
		 * self-backups are encrypted with ENCRYPTION_KEY instead: null too.
		 */
		encryption: text("encryption"),
		/** Id of the instance backup key that encrypted it (`backupKeyId`). */
		keyId: text("key_id"),
		/**
		 * Members of the archive with their uncompressed sizes (from its
		 * manifest): size anomaly checks and disk-space estimates of the
		 * next backups. Null for backups made before it was recorded.
		 */
		members: jsonb("members").$type<BackupMemberSize[]>(),
		/** Problems of a successful backup (e.g. a member that shrank). */
		warnings: jsonb("warnings").$type<ErrorInfo[]>(),
		durationMs: integer("duration_ms"),
		error: text("error"),
		/** Coded form of the error (see `ErrorInfo` in #/libs/coded.ts). */
		errorCode: text("error_code"),
		errorParams: jsonb("error_params").$type<CodedParams>(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		finishedAt: timestamp("finished_at"),
		/** Last successful "Verify" (download + sha256 + manifest). */
		verifiedAt: timestamp("verified_at"),
		/**
		 * Past retention on an append-only destination: the archive was not
		 * deleted (the bucket's lifecycle rules prune it), so it may be gone.
		 */
		expiredAt: timestamp("expired_at"),
	},
	(table) => [
		index("backups_team_id_idx").on(table.teamId),
		index("backups_app_id_idx").on(table.appId),
		index("backups_destination_id_idx").on(table.destinationId),
		index("backups_copy_of_idx").on(table.copyOf),
	],
);

export const backupDrillStatusEnum = pgEnum(
	"backup_drill_status",
	BACKUP_DRILL_STATUSES,
);

// Restore drills: a backup restored into a throwaway copy, compared, removed.
// Backup and app identity are kept so the history outlives retention.
export const backupDrills = pgTable(
	"backup_drills",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		/** Owning team (access is checked against the caller's team). */
		teamId: uuid("team_id")
			.notNull()
			.references(() => teams.id, { onDelete: "cascade" }),
		/** Who started it (scheduled: the policy's author). */
		userId: uuid("user_id").references(() => users.id, {
			onDelete: "set null",
		}),
		/** The backed-up app (never the throwaway copy). */
		appId: uuid("app_id").references(() => apps.id, { onDelete: "set null" }),
		backupId: uuid("backup_id").references(() => backups.id, {
			onDelete: "set null",
		}),
		policyId: uuid("policy_id").references(() => backupPolicies.id, {
			onDelete: "set null",
		}),
		/** Server the copy was restored on. */
		serverId: uuid("server_id").references(() => servers.id, {
			onDelete: "set null",
		}),
		deploymentId: uuid("deployment_id"),
		trigger: backupTriggerEnum("trigger").default("manual").notNull(),
		status: backupDrillStatusEnum("status").default("running").notNull(),
		appName: text("app_name"),
		backupCreatedAt: timestamp("backup_created_at"),
		backupPath: text("backup_path"),
		checks: jsonb("checks").$type<DrillCheck[]>().default([]).notNull(),
		error: text("error"),
		/** Coded form of the error (see `ErrorInfo` in #/libs/coded.ts). */
		errorCode: text("error_code"),
		errorParams: jsonb("error_params").$type<CodedParams>(),
		startedAt: timestamp("started_at").defaultNow().notNull(),
		finishedAt: timestamp("finished_at"),
		durationMs: integer("duration_ms"),
	},
	(table) => [
		index("backup_drills_team_id_idx").on(table.teamId),
		index("backup_drills_app_started_idx").on(
			table.appId,
			table.startedAt.desc(),
		),
		index("backup_drills_backup_id_idx").on(table.backupId),
	],
);
