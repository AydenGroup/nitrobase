import { shellQuote as q } from "#/server/services/executor.ts";
import { TemplateError } from "#/server/services/templates/naming.ts";
import { toolsCommand } from "./archive";

/**
 * Free-space checks of backups and restore drills (pure): what a job
 * needs on the server's filesystems before it writes anything, and how
 * much is free. One implementation for both (see `disk-space.server.ts`).
 */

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

/** Lines of KiB counts, as bytes (throws on anything else). */
function kibLines(output: string): number[] {
	const values = output
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => (/^\d+$/.test(line) ? Number(line) * 1024 : Number.NaN));
	if (values.some(Number.isNaN)) {
		throw new TemplateError("DISK_SPACE_UNREADABLE");
	}
	return values;
}

/** The smallest free space reported, in bytes. */
export function parseFreeSpace(output: string): number {
	const values = kibLines(output);
	if (values.length === 0) throw new TemplateError("DISK_SPACE_UNREADABLE");
	return Math.min(...values);
}

/**
 * Size (KiB) of the data a backup would copy, measured read-only before
 * anything stops: one line per app path (`du` on the server, symlinks not
 * followed) and per named volume (`du` in a throwaway tools container
 * mounting it read-only, no network). A missing path or volume counts as
 * nothing and is never created (a missing volume would be by `docker run`).
 */
export function sourcesSizeCommand(
	image: string,
	sources: { paths: string[]; volumes: string[] },
): string {
	const du = "du -sk /src | cut -f1";
	return [
		...sources.paths.map(
			(path) =>
				`if [ -e ${q(path)} ]; then du -sk -- ${q(path)} | cut -f1 || exit 1; else echo 0; fi`,
		),
		...sources.volumes.map(
			(volume) =>
				`if docker volume inspect -- ${q(volume)} >/dev/null 2>&1; then ${toolsCommand(image, [{ source: volume, target: "/src", readOnly: true }], du)} || exit 1; else echo 0; fi`,
		),
		"true",
	].join("\n");
}

/** Total of `sourcesSizeCommand`'s lines, in bytes. */
export function parseSourcesSize(output: string): number {
	return kibLines(output).reduce((sum, value) => sum + value, 0);
}

/** Space needed for `dataBytes` of data: × factor + headroom. */
export function spaceNeed(input: {
	dataBytes: number;
	factor: number;
	headroomBytes: number;
}): number {
	return Math.ceil(input.dataBytes * input.factor) + input.headroomBytes;
}

/** Sum of member sizes (a manifest's, or a backup row's `members`). */
export function membersBytes(
	members: readonly { size: number }[] | null | undefined,
): number {
	return (members ?? []).reduce((sum, member) => sum + member.size, 0);
}
