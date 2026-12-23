import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";

/**
 * Data members of an app backup archive whose size is tracked from one
 * backup to the next (size anomaly warnings, disk-space estimates). Labels
 * render coded params (`{ $terms: { set: "backup_member" } }`).
 */
export const BACKUP_DATA_MEMBER_KINDS = ["db", "volume", "path"] as const;
export type BackupDataMemberKind = (typeof BACKUP_DATA_MEMBER_KINDS)[number];

export const backupMemberKindLabels = {
	db: msg({ id: "Database dump" }),
	volume: msg({ id: "Volume" }),
	path: msg({ id: "Folder" }),
} satisfies Record<BackupDataMemberKind, MessageDescriptor>;

/** A member of a stored backup, without its hash (`backups.members`). */
export interface BackupMemberSize {
	/** Path in the archive (`volumes/0.tar`). */
	path: string;
	kind: "env" | "compose" | BackupDataMemberKind;
	/** Compose volume key or app-folder path it was taken from. */
	source?: string;
	size: number;
	/**
	 * Database dump only: what the database held when it was dumped, for
	 * engines whose dump does not say (MongoDB). Absent on older backups
	 * (a restore drill then checks presence only).
	 */
	counts?: BackupSourceCounts;
}

/**
 * Counts taken from the live database just before and just after its
 * dump. Only items whose count was the same both times are kept (the dump
 * ran in between, so it holds that many); the others are listed as
 * `changed` and not compared.
 */
export interface BackupSourceCounts {
	/** `estimated`: collection metadata (cheap); `exact`: counted. */
	method: "estimated" | "exact";
	/**
	 * `ttl`: the collection has a TTL index, so documents may expire between
	 * the backup and a drill (fewer restored passes, more does not).
	 */
	items: { scope: string; name: string; count: number; ttl?: boolean }[];
	changed: { scope: string; name: string }[];
}
