import type {
	DrillCheck,
	DrillCheckKind,
	DrillFacts,
} from "#/config/backup-drill.ts";
import { shellQuote as q } from "#/server/services/executor.ts";
import { TemplateError } from "#/server/services/templates/naming.ts";
import { coded } from "#/utils/error.ts";
import { type BackupManifest, toolsCommand } from "./archive";

/**
 * Restore drill helpers (pure): how a drill compares what it restored with
 * what the archive holds, and how its outcome is summed up. Commands only
 * read: member tars and restored targets are mounted read-only in a
 * throwaway tools container (no network).
 */

/** Overall result: any failed check fails the drill; a warning warns. */
export function drillStatus(
	checks: readonly DrillCheck[],
): "passed" | "warning" | "failed" {
	if (checks.some((check) => check.status === "failed")) return "failed";
	if (checks.some((check) => check.status === "warning")) return "warning";
	return "passed";
}

/**
 * Keep the stored checks bounded (jsonb on one row): every non-table check,
 * then failed tables first, then the rest, up to `max`; a last row says
 * how many were left out. The status is computed before capping.
 */
export function capChecks(checks: DrillCheck[], max: number): DrillCheck[] {
	if (checks.length <= max) return checks;
	const rank = (check: DrillCheck) =>
		check.kind !== "table" ? 0 : check.status === "passed" ? 2 : 1;
	const kept = checks
		.map((check, index) => ({ check, index }))
		.sort((a, b) => rank(a.check) - rank(b.check) || a.index - b.index)
		.slice(0, Math.max(0, max - 1))
		.sort((a, b) => a.index - b.index)
		.map((item) => item.check);
	return [
		...kept,
		{
			kind: "table",
			name: "…",
			status: "skipped",
			reason: coded("DRILL_CHECKS_TRUNCATED", {
				count: checks.length - kept.length,
			}),
		},
	];
}

// ---------------------------------------------------------------------------
// Volumes and app paths: regular files and bytes, member tar vs target

/**
 * `<files> <bytes>` of a member tar (GNU tar listing). Hard links (`h`)
 * count as files without bytes: on disk they share their target's inode.
 */
const TAR_STATS = String.raw`tar -tvf "/work/x/$1" --numeric-owner | awk '
$1 ~ /^-/ { files++; bytes += $3; next }
$1 ~ /^h/ { files++ }
END { printf "%d %.0f\n", files, bytes }'`;

/** `<files> <bytes>` of a restored folder: each inode's bytes once. */
const TARGET_STATS = String.raw`find /dst -type f -printf '%D:%i %s\n' | awk '
{ files++ }
!seen[$1]++ { bytes += $2 }
END { printf "%d %.0f\n", files, bytes }'`;

export function memberStatsCommand(
	image: string,
	workDir: string,
	member: string,
): string {
	if (!/^(files|volumes)\/\d{1,4}\.tar$/.test(member)) {
		throw new TemplateError("ARCHIVE_MEMBER_INVALID", { member });
	}
	return toolsCommand(
		image,
		[{ source: workDir, target: "/work", readOnly: true }],
		TAR_STATS,
		[member],
	);
}

/** Read-only: a drill never writes to what it checks. */
export function targetStatsCommand(image: string, target: string): string {
	return toolsCommand(
		image,
		[{ source: target, target: "/dst", readOnly: true }],
		TARGET_STATS,
	);
}

export function parseFileStats(output: string): {
	files: number;
	bytes: number;
} {
	const match = /^(\d+) (\d+)$/.exec(output.trim());
	if (!match) throw new TemplateError("DRILL_STATS_UNREADABLE");
	return { files: Number(match[1]), bytes: Number(match[2]) };
}

/** One volume/path check: same number of regular files and bytes. */
export function fileCheck(
	kind: Extract<DrillCheckKind, "volume" | "path">,
	name: string,
	expected: { files: number; bytes: number },
	actual: { files: number; bytes: number },
): DrillCheck {
	const same =
		expected.files === actual.files && expected.bytes === actual.bytes;
	return {
		kind,
		name,
		status: same ? "passed" : "failed",
		expected,
		actual,
		...(same ? {} : { reason: coded("DRILL_FILES_MISMATCH") }),
	};
}

// ---------------------------------------------------------------------------
// Disk space

/**
 * Free space (KiB) of the filesystems holding `paths` on the server, one
 * line per path (`df -P`'s 4th column). A missing path is measured at its
 * nearest existing parent (the staging root may not exist yet).
 */
export function freeSpaceCommand(paths: string[]): string {
	return [
		`for p in ${paths.map(q).join(" ")}; do`,
		'  while [ ! -e "$p" ] && [ "$p" != / ]; do p=$(dirname -- "$p"); done',
		`  df -Pk -- "$p" | awk 'NR == 2 { print $4 }' || exit 1`,
		"done",
	].join("\n");
}

/** Docker's data root on the server (volumes live there). */
export const DOCKER_ROOT_COMMAND =
	"docker info --format '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker";

/** The smallest free space reported, in bytes. */
export function parseFreeSpace(output: string): number {
	const values = output
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => (/^\d+$/.test(line) ? Number(line) * 1024 : Number.NaN));
	if (values.length === 0 || values.some(Number.isNaN)) {
		throw new TemplateError("DRILL_STATS_UNREADABLE");
	}
	return Math.min(...values);
}

/** Bytes the restored data takes besides the archive: data members. */
export function restoredBytes(
	manifest: Pick<BackupManifest, "members">,
): number {
	return manifest.members
		.filter(
			(member) =>
				member.kind === "volume" ||
				member.kind === "path" ||
				member.kind === "db",
		)
		.reduce((sum, member) => sum + member.size, 0);
}

/** Space a drill needs before the archive is known (download, extract, restore). */
export function estimatedNeed(input: {
	archiveBytes: number;
	factor: number;
	headroomBytes: number;
}): number {
	return Math.ceil(input.archiveBytes * input.factor) + input.headroomBytes;
}

/** The database check of a strategy without row-level inspection. */
export function notComparedCheck(name: string, facts?: DrillFacts): DrillCheck {
	return {
		kind: "database",
		name,
		status: "skipped",
		...(facts ? { actual: facts } : {}),
		reason: coded("DRILL_DATABASE_NOT_COMPARED"),
	};
}
