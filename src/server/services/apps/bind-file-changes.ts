import { createHash } from "node:crypto";
import path from "node:path";
import { shellQuote as q } from "#/server/services/executor.ts";
import type { AppBindSource } from "#/server/services/templates/bind-sources.ts";
import type { AppLocation } from "./commands";
import type { ProjectIdentities } from "./dependents";

/**
 * Rendered files bind-mounted as single files, changed by a redeploy.
 *
 * The deploy replaces a file with a new inode (write to a temp file, then
 * rename: `managedWriteScript`). A single-file bind mount keeps the inode
 * it was started with, so a running container goes on reading the old
 * content until it is recreated (or restarted), and `compose up` leaves it
 * running: bind file content is not part of its config hash. The digest of
 * each such file is read before the upload; after `up`, the services
 * mounting one whose content changed are recreated, unless `up` already
 * recreated or (re)started them.
 *
 * A file inside a bind-mounted directory is left alone: the directory
 * mount sees the new file at once, and the app may reload it by itself (a
 * hot-reloaded config); recreating would change how such apps behave.
 * Pure, so the choice is unit-tested.
 */

const DIGEST_LINE = /^(\d+) ([0-9a-f]{64})$/;

/**
 * Prints `<index> <sha256>` for each of `files` (app-relative) that is a
 * regular file on the server (a symlink is never followed); a missing one
 * prints nothing. Never fails on a missing file or folder.
 */
export function bindFileDigestsScript(
	location: AppLocation,
	files: readonly string[],
): string {
	const lines: string[] = [];
	files.forEach((file, index) => {
		const target = path.posix.join(location.appRoot, file);
		if (!target.startsWith(`${location.appRoot}/`)) return;
		const p = q(target);
		lines.push(
			`if [ -f ${p} ] && [ ! -L ${p} ]; then printf '%s %s\\n' ${index} "$(sha256sum < ${p} | cut -d' ' -f1)"; fi`,
		);
	});
	lines.push("true");
	return lines.join("\n");
}

/** `bindFileDigestsScript` output: app-relative path -> sha256. */
export function parseBindFileDigests(
	output: string,
	files: readonly string[],
): Map<string, string> {
	const out = new Map<string, string>();
	for (const line of output.split("\n")) {
		const match = DIGEST_LINE.exec(line.trim());
		const file = match ? files[Number(match[1])] : undefined;
		if (match && file !== undefined) out.set(file, match[2]);
	}
	return out;
}

/** The sha256 of rendered content (as `sha256sum` prints it). */
export function contentDigest(content: Buffer | string): string {
	return createHash("sha256").update(content).digest("hex");
}

/**
 * Single-file binds whose file the deploy changes: on the server before
 * (`previous`) with another content than the rendered one. A file not on
 * the server before (first deploy, newly added) changes nothing running.
 */
export function changedFileBinds(input: {
	binds: readonly AppBindSource[];
	files: readonly { path: string; content: Buffer | string }[];
	previous: ReadonlyMap<string, string>;
}): AppBindSource[] {
	const rendered = new Map(input.files.map((file) => [file.path, file]));
	return input.binds.filter((bind) => {
		const before = input.previous.get(bind.path);
		const file = rendered.get(bind.path);
		return (
			before !== undefined &&
			file !== undefined &&
			before !== contentDigest(file.content)
		);
	});
}

const fingerprint = (identities: ProjectIdentities, service: string) =>
	(identities.get(service) ?? [])
		.map((item) => `${item.id}@${item.startedAt}`)
		.join(",");

/**
 * Services to recreate for `changed` binds, sorted: those with containers
 * after `up` that `up` neither recreated nor (re)started (a container
 * started after the upload mounted the new file). Unknown identities
 * (null): every service mounting a changed file.
 */
export function servicesToRecreate(
	changed: readonly AppBindSource[],
	before: ProjectIdentities | null,
	after: ProjectIdentities | null,
): string[] {
	const services = new Set(changed.map((bind) => bind.service));
	return [...services]
		.filter(
			(service) =>
				!before ||
				!after ||
				((after.get(service)?.length ?? 0) > 0 &&
					fingerprint(before, service) === fingerprint(after, service)),
		)
		.sort();
}
