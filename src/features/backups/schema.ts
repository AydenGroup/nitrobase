import type { I18n } from "@lingui/core";
import { z } from "zod";
import { BACKUP_KINDS, BACKUP_STATUSES } from "#/config/enums.ts";
import { BACKUP_POLICY, MAX_DAYS, NAME_MAX_LENGTH } from "#/config/shared.ts";
import type {
	backupDestinations,
	backupDrills,
	backupPolicies,
	backups,
	DestinationTestRecord,
} from "#/db/schema/backups";
import type { ErrorInfo } from "#/libs/coded.ts";
import type { RetentionReason } from "#/server/services/backup/retention.ts";

export type DestinationRow = typeof backupDestinations.$inferSelect;
export type BackupDrillRow = typeof backupDrills.$inferSelect;

/** A restore drill as the UI and the API see it. */
export type BackupDrillDTO = Omit<BackupDrillRow, "teamId" | "userId">;
export type PolicyRow = typeof backupPolicies.$inferSelect;
export type BackupRow = typeof backups.$inferSelect;

export const DestinationInputSchema = (i18n: I18n) =>
	z.object({
		name: z
			.string()
			.trim()
			.min(1, { message: i18n._("Name is required") })
			.max(NAME_MAX_LENGTH),
		type: z.string().regex(/^[a-z0-9-]+$/),
		/** Driver config; validated by the driver schema on the server. */
		config: z.record(z.string(), z.unknown()),
		/** Never delete objects here (retention marks rows expired instead). */
		appendOnly: z.boolean().default(false),
	});

export const UpdateDestinationSchema = (i18n: I18n) =>
	DestinationInputSchema(i18n).extend({
		id: z.guid(),
		/** Omitted: unchanged. */
		appendOnly: z.boolean().optional(),
	});

export const DestinationIdSchema = z.object({ id: z.guid() });

export const TestDestinationSchema = z.object({
	id: z.guid(),
	/** Server whose rclone runs the probe (default: the first ready one). */
	serverId: z.guid().optional(),
});

export const PolicyInputSchema = z.object({
	appId: z.guid(),
	destinationId: z.guid(),
	cron: z.string().trim().min(9).max(100),
	keepLast: z.number().int().min(1).max(BACKUP_POLICY.maxKeepLast).nullable(),
	keepDays: z.number().int().min(1).max(MAX_DAYS).nullable(),
	/** GFS: newest backup of each of the last N UTC days / ISO weeks / months. */
	keepDaily: z
		.number()
		.int()
		.min(1)
		.max(BACKUP_POLICY.maxKeepLast)
		.nullable()
		.optional(),
	keepWeekly: z
		.number()
		.int()
		.min(1)
		.max(BACKUP_POLICY.maxKeepLast)
		.nullable()
		.optional(),
	keepMonthly: z
		.number()
		.int()
		.min(1)
		.max(BACKUP_POLICY.maxKeepLast)
		.nullable()
		.optional(),
	/** Copy every backup here too (3-2-1); null: no copy; omitted keeps it. */
	secondaryDestinationId: z.guid().nullable().optional(),
	/** Retention also prunes manual backups (same app and destination). */
	includeManual: z.boolean().default(false),
	enabled: z.boolean(),
	/** Restore drill schedule; null turns drills off, omitted keeps it. */
	drillCron: z.string().trim().min(9).max(100).nullable().optional(),
	/** Server for drills; null: the app's own; omitted keeps it. */
	drillServerId: z.guid().nullable().optional(),
});

export const PanelPolicyInputSchema = PolicyInputSchema.omit({
	appId: true,
	drillCron: true,
	drillServerId: true,
}).extend({ serverId: z.guid() });

export const StartDrillSchema = z.object({
	/** The backup to restore into a throwaway copy. */
	id: z.guid(),
	/** Server the copy runs on (default: the app's own). */
	serverId: z.guid().optional(),
});

export const DrillListSchema = z.object({
	appId: z.guid().optional(),
	backupId: z.guid().optional(),
});

export const RunBackupSchema = z.object({
	appId: z.guid(),
	/** Default: the app's policy destination. */
	destinationId: z.guid().optional(),
});

export const RunPanelBackupSchema = z.object({
	destinationId: z.guid(),
	serverId: z.guid(),
});

export const BackupIdSchema = z.object({ id: z.guid() });

/** Manual cleanup: also remove these staging folders (absolute paths). */
export const SweepWorkDirsSchema = z.object({
	serverId: z.guid(),
	paths: z
		.array(z.string().regex(/^\/[\w./-]+$/))
		.max(500)
		.default([]),
});

export const BackupListSchema = z.object({
	appId: z.guid().optional(),
	destinationId: z.guid().optional(),
	status: z.enum(BACKUP_STATUSES).optional(),
	kind: z.enum(BACKUP_KINDS).optional(),
});

export const RestoreSchema = z.discriminatedUnion("mode", [
	z.object({
		id: z.guid(),
		mode: z.literal("overwrite"),
		/** The app's folder, typed to confirm. */
		confirmName: z.string(),
	}),
	z.object({
		id: z.guid(),
		mode: z.literal("clone"),
		serverId: z.guid(),
		name: z.string().trim().min(1).max(NAME_MAX_LENGTH),
		/** Empty: a free domain is generated. */
		domain: z.string().trim().max(253).optional(),
	}),
]);
export type RestoreInput = z.infer<typeof RestoreSchema>;

/** Variables a clone changes vs keeps (template-level, no secret values). */
export interface RestoreClonePreview {
	/** Recomputed for the new domain. */
	recomputed: { name: string; label: string }[];
	/** Editable credentials kept from the original app. */
	kept: { name: string; label: string }[];
	/**
	 * Credentials only read on the app's first start (`initial_only`): the
	 * restored data holds the current ones (they may differ from the env).
	 */
	fromData: { name: string; label: string }[];
	/**
	 * Why a new app cannot be made from this backup (its version is below
	 * the template's `min_version`), or null. Restoring over the existing
	 * app still works.
	 */
	blocked: ErrorInfo | null;
}

// DTOs (no secrets)

export interface DestinationDTO {
	id: string;
	name: string;
	type: string;
	/** Config with secret fields masked. */
	config: Record<string, string | number | boolean | null>;
	createdAt: Date;
	updatedAt: Date;
	backups: number;
	/** Nitrobase never deletes objects here (ransomware resistance). */
	appendOnly: boolean;
	lastTest: DestinationTestRecord | null;
}

export interface PolicyDTO {
	id: string;
	appId: string | null;
	serverId: string | null;
	destinationId: string;
	cron: string;
	keepLast: number | null;
	keepDays: number | null;
	keepDaily: number | null;
	keepWeekly: number | null;
	keepMonthly: number | null;
	/** Second destination every backup is copied to (null: none). */
	secondaryDestinationId: string | null;
	includeManual: boolean;
	enabled: boolean;
	lastRunAt: Date | null;
	nextRunAt: Date | null;
	/** Restore drill schedule (null: no drills). */
	drillCron: string | null;
	/** Server drills run on (null: the app's own). */
	drillServerId: string | null;
	drillLastRunAt: Date | null;
	drillNextRunAt: Date | null;
}

export type BackupDTO = Omit<
	BackupRow,
	"userId" | "teamId" | "customSpecEncrypted" | "members"
> & {
	destinationName: string | null;
	/** Its destination is append-only (Nitrobase never deletes there). */
	destinationAppendOnly: boolean | null;
	/**
	 * Retention rules of its policy that keep it (empty: past retention,
	 * pruned at the next run); null: no retention rule judges it.
	 */
	keptBecause: RetentionReason[] | null;
	/**
	 * Restore-tested: the newest restore drill of this backup that passed
	 * cleanly (`warning` does not count), whatever ran after it.
	 */
	drillPassed: { id: string; at: Date } | null;
	/** Newest restore drill of this backup (none: never drilled). */
	lastDrill: Pick<
		BackupDrillDTO,
		"id" | "status" | "startedAt" | "finishedAt"
	> | null;
};

export type DestinationTestResult = DestinationTestRecord;

/** Backups of one app, as the app page and risky-action dialogs show them. */
export interface AppBackupSummary {
	destinations: { id: string; name: string; onServer: boolean }[];
	/** Used by "Back up first" and preselected in "Back up now". */
	defaultDestinationId: string | null;
	lastBackup: {
		at: Date;
		status: "running" | "success" | "failed" | "corrupt";
		destinationName: string | null;
		sizeBytes: number | null;
	} | null;
	schedule: { enabled: boolean; cron: string } | null;
	/** Restore drills of this app, as the backup page shows them. */
	drill: {
		/**
		 * The viewer may schedule drills of this app and a drill of it could
		 * start (same rules as a drill: template, sources, permissions).
		 */
		available: boolean;
		/** Why not (coded), when not available. */
		reason: ErrorInfo | null;
		/** Finished time of the newest passed drill of any of its backups. */
		lastPassedAt: Date | null;
	};
	/** The template stops services during a backup (consistent copy). */
	stopsApp: boolean;
	/** Median duration of recent successful backups (an upper bound of the stop). */
	estimatedSeconds: number | null;
}

/** Recovery kit: the instance backup key and stock decrypt commands. */
export interface RecoveryKit {
	key: string;
	keyId: string;
	createdAt: string;
	/** Scheme id (`backups.encryption`). */
	scheme: string;
	cipher: string;
	digest: string;
	iterations: number;
	commands: {
		checksum: string;
		checksumMac: string;
		setKey: string;
		decrypt: string;
		list: string;
		extract: string;
	};
}

/** The instance backup keyring as admins see it (no key material). */
export interface BackupKeyStatus {
	/** Key new archives use (null: none yet). */
	keyId: string | null;
	createdAt: string | null;
	/** The recovery kit of the current key was revealed at least once. */
	kitSaved: boolean;
	keys: {
		keyId: string;
		createdAt: string;
		source: "generated" | "imported" | "legacy";
		current: boolean;
	}[];
}

export const ImportBackupKeySchema = z.object({
	key: z.string().trim().max(200),
});
