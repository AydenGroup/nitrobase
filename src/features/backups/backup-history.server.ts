import { and, desc, eq, isNotNull, ne } from "drizzle-orm";
import type { BackupMemberSize } from "#/config/backup-members.ts";
import { db } from "#/db/index.ts";
import { backups } from "#/db/schema/backups.ts";

/**
 * Member sizes of an app's previous successful backups (newest first):
 * the disk-space estimate of its next backup and the size anomaly check.
 * Backups made before members were recorded are skipped.
 */
export async function recentBackupMembers(
	appId: string,
	limit: number,
	excludeId?: string,
): Promise<BackupMemberSize[][]> {
	const rows = await db
		.select({ members: backups.members })
		.from(backups)
		.where(
			and(
				eq(backups.appId, appId),
				eq(backups.kind, "full"),
				eq(backups.status, "success"),
				isNotNull(backups.members),
				...(excludeId ? [ne(backups.id, excludeId)] : []),
			),
		)
		.orderBy(desc(backups.createdAt))
		.limit(Math.max(1, limit));
	return rows.flatMap((row) => (row.members ? [row.members] : []));
}
