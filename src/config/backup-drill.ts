import type { BACKUP_DRILL_STATUSES } from "#/config/enums.ts";
import type { ErrorInfo } from "#/libs/coded.ts";

/**
 * Result model of a restore drill (stored as jsonb on `backup_drills`,
 * shown by the UI and the API). Macro-free: the database schema imports it.
 */
export type BackupDrillStatus = (typeof BACKUP_DRILL_STATUSES)[number];

/** What one check looked at. */
export type DrillCheckKind =
	| "archive"
	| "volume"
	| "path"
	| "database"
	| "table"
	/** A document collection (MongoDB). */
	| "collection"
	/** Removing the throwaway copy afterwards. */
	| "cleanup";

/**
 * `warning`: done, but not cleanly (the database loaded with SQL errors).
 * `skipped`: not compared, with the reason (never a silent pass).
 */
export type DrillCheckStatus = "passed" | "warning" | "failed" | "skipped";

/** Measured facts; the UI formats them in the reader's language. */
export interface DrillFacts {
	rows?: number;
	/** The dump holds rows for the table (exact counts not claimed). */
	hasRows?: boolean;
	files?: number;
	bytes?: number;
	/** SQL errors of the database load. */
	errors?: number;
	/** Keys (Valkey/Redis: all numbered databases). */
	keys?: number;
	/** Documents of a collection (MongoDB). */
	documents?: number;
}

export interface DrillCheck {
	kind: DrillCheckKind;
	/** Volume key, app path, strategy id, `schema.table` or a collection. */
	name: string;
	/** Database the table is in (multi-database dumps). */
	scope?: string;
	status: DrillCheckStatus;
	expected?: DrillFacts;
	actual?: DrillFacts;
	/** Why it failed or was skipped (coded, rendered where shown). */
	reason?: ErrorInfo;
}
