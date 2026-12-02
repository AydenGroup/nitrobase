import { createHash } from "node:crypto";
import path from "node:path";
import { shellQuote as q } from "#/server/services/executor.ts";
import type { AppBindSource } from "#/server/services/templates/bind-sources.ts";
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

const DIGEST_LINE = /^(\d+) ([0-9a-f]{64})$/;
const MTIME_LINE = /^(\d+) (\d+)$/;

/**
 * One line per regular file among `files` (app-relative; a symlink is
 * never followed, a missing file prints nothing): `<index> <value>`.
 */
function perFileScript(
	location: AppLocation,
	files: readonly string[],
	value: (quoted: string) => string,
): string {
	const lines: string[] = [];
	files.forEach((file, index) => {
		const target = path.posix.join(location.appRoot, file);
		if (!target.startsWith(`${location.appRoot}/`)) return;
		const p = q(target);
		lines.push(
			`if [ -f ${p} ] && [ ! -L ${p} ]; then printf '%s %s\\n' ${index} "${value(p)}"; fi`,
		);
	});
	lines.push("true");
	return lines.join("\n");
}

function parsePerFile(
	output: string,
	files: readonly string[],
	pattern: RegExp,
): Map<string, string> {
	const out = new Map<string, string>();
	for (const line of output.split("\n")) {
		const match = pattern.exec(line.trim());
		const file = match ? files[Number(match[1])] : undefined;
		if (match && file !== undefined) out.set(file, match[2]);
	}
	return out;
}

/** `<index> <sha256>` per file on the server (see `perFileScript`). */
export function fileDigestsScript(
	location: AppLocation,
	files: readonly string[],
): string {
	return perFileScript(
		location,
		files,
		(p) => `$(sha256sum < ${p} | cut -d' ' -f1)`,
	);
}

/** `fileDigestsScript` output: app-relative path -> sha256. */
export function parseFileDigests(
	output: string,
	files: readonly string[],
): Map<string, string> {
	return parsePerFile(output, files, DIGEST_LINE);
}

/**
 * `<index> <mtime, epoch seconds>` per file on the server: `stat -c %Y`
 * (GNU, busybox) with a `stat -f %m` (BSD) fallback.
 */
export function fileMtimesScript(
	location: AppLocation,
	files: readonly string[],
): string {
	return perFileScript(
		location,
		files,
		(p) => `$(stat -c %Y -- ${p} 2>/dev/null || stat -f %m -- ${p})`,
	);
}

/** `fileMtimesScript` output: app-relative path -> mtime (s). */
export function parseFileMtimes(
	output: string,
	files: readonly string[],
): Map<string, number> {
	return new Map(
		[...parsePerFile(output, files, MTIME_LINE)].map(([file, value]) => [
			file,
			Number(value),
		]),
	);
}

/** The sha256 of rendered content (as `sha256sum` prints it). */
export function contentDigest(content: Buffer | string): string {
	return createHash("sha256").update(content).digest("hex");
}

/** Rendered files whose server copy differs (or is missing): to write. */
export function filesToWrite<
	T extends { path: string; content: Buffer | string },
>(files: readonly T[], current: ReadonlyMap<string, string>): T[] {
	return files.filter(
		(file) => current.get(file.path) !== contentDigest(file.content),
	);
}

/**
 * Docker's `State.StartedAt` (RFC 3339, nanoseconds) in epoch seconds;
 * null when unreadable or never started (`0001-01-01…`).
 */
function startedSeconds(startedAt: string): number | null {
	const trimmed = startedAt.replace(/(\.\d{3})\d+/, "$1");
	const ms = Date.parse(trimmed);
	return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
}

/**
 * Running services reading an older version of a file they mount as a
 * single file: a running (or restarting) container that started before
 * the file was last modified. Both are whole seconds: a file written in
 * the very second a container started is taken as read by it. Services
 * without such a container (none, exited one-shot jobs) are left alone;
 * so is one `up` just recreated or restarted (it started after the write).
 */
export function staleFileBinds(input: {
	binds: readonly AppBindSource[];
	mtimes: ReadonlyMap<string, number>;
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
			const started = startedSeconds(item.startedAt);
			return started !== null && started < modified;
		});
		if (!stale) continue;
		services.add(bind.service);
		files.add(bind.path);
	}
	return { services: [...services].sort(), files: [...files].sort() };
}
