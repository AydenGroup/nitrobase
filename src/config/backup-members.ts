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
}
