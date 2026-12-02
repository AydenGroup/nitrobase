import { createHash } from "node:crypto";
import path from "node:path";
import { shellQuote as q } from "#/server/services/executor.ts";
import type { AppBindSource } from "#/server/services/templates/bind-sources.ts";
import { internalError } from "#/utils/error.ts";
import type { AppLocation } from "./commands";
import type { ProjectIdentities } from "./dependents";

/**
 * Rendered files on the server: which to rewrite, and which running
 * containers still read an older version of one.
 *
 * The deploy replaces a file with a new inode (write to a temp file, then
 * rename: `managedWriteScript`). A single-file bind mount keeps the inode
 * it was started with, so a running container goes on reading the old
 * content until it is recreated (or restarted), and `compose up` leaves it
 * running: bind file content is not part of its config hash. So:
 * - a rendered file whose server copy already has the rendered content is
 *   not rewritten (same inode, same mtime: nothing to pick up);
 * - a running container is stale when a file it mounts as a single file
 *   was modified (host mtime) after it started. Decided from the server
 *   alone, so it also holds after a deploy that failed before `up`, or
 *   files refreshed without a restart: the next deploy recreates them.
 *
 * A file inside a bind-mounted directory is left alone: the directory
 * mount sees the new file at once, and the app may reload it by itself (a
 * hot-reloaded config); recreating would change how such apps behave.
 * Pure, so the choices are unit-tested.
 */

const DIGEST_LINE = /^(\d+) ([0-9a-f]{64}) ([0-7]{3,4})$/;
const MTIME_LINE = /^(\d+) (\d+(?:\.\d+)?)$/;

/**
 * Only a regular file reached through real folders: never a symlink, nor
 * a folder a container swapped for one (same guard as the bind checks).
 */
const realFile = (p: string) =>
	`[ -f ${p} ] && [ ! -L ${p} ] && [ "$(realpath -m -- ${p})" = ${p} ]`;

/** Absolute targets of `files` (app-relative), quoted; outside: none. */
function targets(
	location: AppLocation,
	files: readonly string[],
): [index: number, quoted: string][] {
	const out: [number, string][] = [];
	files.forEach((file, index) => {
		const target = path.posix.join(location.appRoot, file);
		if (target.startsWith(`${location.appRoot}/`)) out.push([index, q(target)]);
	});
	return out;
}

/**
 * One line per regular file among `files` (`realFile`; a missing one
 * prints nothing): `<index> <value>`. One script for all of them.
 */
function perFileScript(
	location: AppLocation,
	files: readonly string[],
	value: (quoted: string) => string,
): string {
	return [
		...targets(location, files).map(
			([index, p]) =>
				`if ${realFile(p)}; then printf '%s %s\\n' ${index} "${value(p)}"; fi`,
		),
		"true",
	].join("\n");
}

function parsePerFile(
	output: string,
	files: readonly string[],
	pattern: RegExp,
): Map<string, RegExpExecArray> {
	const out = new Map<string, RegExpExecArray>();
	for (const line of output.split("\n")) {
		const match = pattern.exec(line.trim());
		const file = match ? files[Number(match[1])] : undefined;
		if (match && file !== undefined) out.set(file, match);
	}
	return out;
}

export interface ServerFile {
	sha256: string;
	/** Permission bits, octal (`644`). */
	mode: string;
}

/**
 * `<index> <sha256> <mode>` per file on the server (`perFileScript`):
 * `stat -c %a` (GNU, busybox) with a `stat -f %Lp` (BSD) fallback.
 */
export function fileDigestsScript(
	location: AppLocation,
	files: readonly string[],
): string {
	return perFileScript(
		location,
		files,
		(p) =>
			`$(sha256sum < ${p} | cut -d' ' -f1) $(stat -c %a -- ${p} 2>/dev/null || stat -f %Lp -- ${p})`,
	);
}

/** `fileDigestsScript` output: app-relative path -> digest and mode. */
export function parseFileDigests(
	output: string,
	files: readonly string[],
): Map<string, ServerFile> {
	return new Map(
		[...parsePerFile(output, files, DIGEST_LINE)].map(([file, match]) => [
			file,
			{ sha256: match[2], mode: match[3] },
		]),
	);
}

/** A file's mtime: whole seconds, and nanoseconds when the read had them. */
export interface FileTime {
	seconds: number;
	/** Null: only whole seconds were read (busybox, BSD). */
	nanos: number | null;
}

/**
 * `<index> <mtime>` per file on the server: `stat -c %.9Y` (GNU: seconds
 * with nanoseconds; busybox prints whole seconds) with a `stat -f %m`
 * (BSD, whole seconds) fallback.
 */
export function fileMtimesScript(
	location: AppLocation,
	files: readonly string[],
): string {
	return perFileScript(
		location,
		files,
		(p) => `$(stat -c %.9Y -- ${p} 2>/dev/null || stat -f %m -- ${p})`,
	);
}

/** Nanoseconds of a fraction (`.123` -> 123000000). */
const nanosOf = (fraction: string) =>
	Number(fraction.slice(0, 9).padEnd(9, "0"));

/** `fileMtimesScript` output: app-relative path -> mtime. */
export function parseFileMtimes(
	output: string,
	files: readonly string[],
): Map<string, FileTime> {
	return new Map(
		[...parsePerFile(output, files, MTIME_LINE)].map(([file, match]) => {
			const [seconds, fraction] = match[2].split(".");
			return [
				file,
				{
					seconds: Number(seconds),
					nanos: fraction === undefined ? null : nanosOf(fraction),
				},
			];
		}),
	);
}

/** The sha256 of rendered content (as `sha256sum` prints it). */
export function contentDigest(content: Buffer | string): string {
	return createHash("sha256").update(content).digest("hex");
}

/**
 * What the upload does with each rendered file, given its server copy:
 * `write` the missing or changed ones; `chmod` the unchanged ones whose
 * mode is not the one the deploy gives them (`modeOf`, octal), which a
 * skipped write would otherwise leave as it was (a secret file left
 * world-readable, an executable bit set or cleared). chmod keeps the
 * mtime, so a container is not taken as stale for it.
 */
export function planFileWrites<
	T extends { path: string; content: Buffer | string },
>(
	files: readonly T[],
	current: ReadonlyMap<string, ServerFile>,
	modeOf: (file: T) => string,
): { write: T[]; chmod: { path: string; mode: string }[] } {
	const write: T[] = [];
	const chmod: { path: string; mode: string }[] = [];
	for (const file of files) {
		const server = current.get(file.path);
		if (server?.sha256 !== contentDigest(file.content)) {
			write.push(file);
			continue;
		}
		const mode = modeOf(file);
		if (Number.parseInt(server.mode, 8) !== Number.parseInt(mode, 8)) {
			chmod.push({ path: file.path, mode });
		}
	}
	return { write, chmod };
}

/** chmod `entries` (app-relative, octal modes), real files only. */
export function chmodFilesScript(
	location: AppLocation,
	entries: readonly { path: string; mode: string }[],
): string {
	const modes = entries.map((entry) => {
		if (!/^0?[0-7]{3}$/.test(entry.mode)) {
			throw internalError(`Invalid file mode ${entry.mode}`);
		}
		return entry.mode;
	});
	return [
		...targets(
			location,
			entries.map((entry) => entry.path),
		).map(
			([index, p]) =>
				`if ${realFile(p)}; then chmod ${modes[index]} -- ${p}; fi`,
		),
		"true",
	].join("\n");
}

/**
 * Docker's `State.StartedAt` (RFC 3339 with nanoseconds); null when
 * unreadable or never started (`0001-01-01…`).
 */
function startedTime(startedAt: string): FileTime | null {
	const match = /^([^.]+?)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(startedAt);
	if (!match) return null;
	const ms = Date.parse(`${match[1]}${match[3]}`);
	if (!Number.isFinite(ms) || ms <= 0) return null;
	return { seconds: ms / 1000, nanos: nanosOf(match[2] ?? "") };
}

/**
 * Whether a container that started at `started` predates a file modified
 * at `modified`. Both precise: compared exactly. Only whole seconds for
 * the file: the same second counts as before (at worst one extra
 * recreate).
 */
function startedBefore(started: FileTime, modified: FileTime): boolean {
	if (modified.nanos === null) return started.seconds <= modified.seconds;
	if (started.seconds !== modified.seconds) {
		return started.seconds < modified.seconds;
	}
	return (started.nanos ?? 0) < modified.nanos;
}

/**
 * Running services reading an older version of a file they mount as a
 * single file: a running (or restarting) container that started before
 * the file was last modified (`startedBefore`). Services without such a
 * container (none, exited one-shot jobs) are left alone; so is one `up`
 * just recreated or restarted (it started after the write).
 */
export function staleFileBinds(input: {
	binds: readonly AppBindSource[];
	mtimes: ReadonlyMap<string, FileTime>;
	identities: ProjectIdentities;
}): { services: string[]; files: string[] } {
	const services = new Set<string>();
	const files = new Set<string>();
	for (const bind of input.binds) {
		const modified = input.mtimes.get(bind.path);
		if (modified === undefined) continue;
		const stale = (input.identities.get(bind.service) ?? []).some((item) => {
			if (item.state !== "running" && item.state !== "restarting") {
				return false;
			}
			const started = startedTime(item.startedAt);
			return started !== null && startedBefore(started, modified);
		});
		if (!stale) continue;
		services.add(bind.service);
		files.add(bind.path);
	}
	return { services: [...services].sort(), files: [...files].sort() };
}
