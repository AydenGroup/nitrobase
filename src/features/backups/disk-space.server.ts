import type { JobLogger } from "#/features/deployments/deployments.server.ts";
import {
	freeSpaceCommand,
	parseFreeSpace,
} from "#/server/services/backup/disk-space.ts";
import { AppError } from "#/utils/error.ts";

/**
 * Refuse a job that would fill a server's disk: the smallest free space of
 * the filesystems holding `paths` must cover `needed` bytes. Shared by
 * backups (`BACKUP_DISK_SPACE`, before anything stops) and restore drills
 * (`DRILL_DISK_SPACE`, before the download). `read` runs the command on
 * the server and returns its output (it throws its own coded failure).
 */
export async function assertFreeSpace(input: {
	read: (command: string) => Promise<string>;
	log: JobLogger;
	paths: string[];
	needed: number;
	refusal:
		| "BACKUP_DISK_SPACE"
		| "BACKUP_DISK_SPACE_PACK"
		| "BACKUP_COPY_DISK_SPACE"
		| "DRILL_DISK_SPACE";
	event: "backup.disk_space" | "drill.disk_space";
}): Promise<number> {
	const free = parseFreeSpace(await input.read(freeSpaceCommand(input.paths)));
	input.log.event(input.event, {
		free: { $bytes: free },
		needed: { $bytes: input.needed },
	});
	if (free < input.needed) {
		throw new AppError(input.refusal, {
			needed: { $bytes: input.needed },
			free: { $bytes: free },
		});
	}
	return free;
}
