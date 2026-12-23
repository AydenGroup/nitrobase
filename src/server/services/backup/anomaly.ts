import {
	BACKUP_DATA_MEMBER_KINDS,
	type BackupDataMemberKind,
	type BackupMemberSize,
} from "#/config/backup-members.ts";
import type { ErrorInfo } from "#/libs/coded.ts";
import { coded } from "#/utils/error.ts";
import type { BackupManifest } from "./archive";

/**
 * Backup size anomalies (pure): a data member (database dump, volume,
 * folder) much smaller than usual, or gone, usually means a silently bad
 * backup (an emptied volume, a dump of the wrong database, a path the app
 * moved). The backup stays successful; the row carries warnings.
 */

/** Members as stored on the row (`backups.members`): no hashes. */
export function memberSizes(
	manifest: Pick<BackupManifest, "members">,
): BackupMemberSize[] {
	return manifest.members.map((member) => ({
		path: member.path,
		kind: member.kind,
		...(member.source ? { source: member.source } : {}),
		size: member.size,
	}));
}

function isDataMember(
	member: BackupMemberSize,
): member is BackupMemberSize & { kind: BackupDataMemberKind } {
	return (BACKUP_DATA_MEMBER_KINDS as readonly string[]).includes(member.kind);
}

/**
 * Identity of a member across backups: its kind and what it was taken
 * from (archive paths are indexes, they shift when the plan changes); the
 * dump by its kind alone (its file name follows the engine).
 */
function memberKey(member: BackupMemberSize): string {
	return member.kind === "db"
		? "db"
		: `${member.kind}:${member.source ?? member.path}`;
}

/** What the warning names the member by. */
function memberName(member: BackupMemberSize): string {
	return member.kind === "db"
		? member.path.replace(/^db\//, "")
		: (member.source ?? member.path);
}

export function median(values: readonly number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2
		? sorted[middle]
		: (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * Warnings for `current` against `history` (members of the app's previous
 * successful backups, newest first; rows without recorded members are left
 * out by the caller). A member counts when:
 * - its size is below `shrinkRatio` × its median over the history AND the
 *   drop is larger than `floorBytes` (tiny members never warn);
 * - it is missing now but was in every backup of the history (one that
 *   came and went is not a pattern), unless its median is under the floor.
 * Needs at least `minHistory` previous backups (default 2: one odd
 * backup is not a baseline).
 */
export function detectSizeAnomalies(
	current: readonly BackupMemberSize[],
	history: readonly (readonly BackupMemberSize[])[],
	options: { shrinkRatio: number; floorBytes: number; minHistory?: number },
): ErrorInfo[] {
	if (history.length < (options.minHistory ?? 2)) return [];
	const past = new Map<string, { member: BackupMemberSize; sizes: number[] }>();
	for (const backup of history) {
		for (const member of backup.filter(isDataMember)) {
			const key = memberKey(member);
			const entry = past.get(key) ?? { member, sizes: [] };
			entry.sizes.push(member.size);
			past.set(key, entry);
		}
	}
	const warnings: ErrorInfo[] = [];
	const seen = new Set<string>();
	for (const member of current.filter(isDataMember)) {
		const key = memberKey(member);
		seen.add(key);
		const entry = past.get(key);
		if (!entry) continue;
		const usual = median(entry.sizes);
		if (
			member.size < usual * options.shrinkRatio &&
			usual - member.size > options.floorBytes
		) {
			warnings.push(
				coded("BACKUP_MEMBER_SHRANK", {
					kind: { $terms: { set: "backup_member", ids: [member.kind] } },
					member: memberName(member),
					size: { $bytes: member.size },
					median: { $bytes: Math.round(usual) },
				}),
			);
		}
	}
	for (const [key, entry] of past) {
		if (seen.has(key) || entry.sizes.length < history.length) continue;
		if (median(entry.sizes) <= options.floorBytes) continue;
		warnings.push(
			coded("BACKUP_MEMBER_MISSING", {
				kind: {
					$terms: { set: "backup_member", ids: [entry.member.kind] },
				},
				member: memberName(entry.member),
			}),
		);
	}
	return warnings;
}
