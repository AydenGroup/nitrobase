import type { UploadHash } from "#/config/backup-drivers.ts";
import { shellQuote as q } from "#/server/services/executor.ts";
import { summarizeRcloneError } from "./rclone";

/**
 * Post-upload remote verification (pure parts): after `rclone copyto`,
 * one `rclone lsjson --stat` of the exact object (a HEAD on S3/R2, one
 * file-info call on B2) must show the staged file's size and, where the
 * destination keeps a hash rclone can read without downloading, the same
 * hash.
 *
 * - S3 / R2: MD5. A single-part ETag is the MD5; for multipart uploads
 *   rclone stores the whole file's MD5 in `X-Amz-Meta-Md5chksum` and
 *   reports it from the HEAD. An object without either (another tool,
 *   `disable_checksum`) has no hash: size only, never the multipart ETag.
 * - B2: SHA-1 (`large_file_sha1` for large files uploaded by rclone).
 * - Server folders: size only. rclone already checksums local copies, and
 *   hashing the remote file would read the whole archive again.
 *
 * The recorded SHA-256 stays the archive's identity (restores check it);
 * the remote hash only proves the upload landed intact.
 */

export interface UploadFacts {
	size: number;
	/** Hex hash of the hash type asked for; absent when unknown. */
	hash?: string;
}

/** `rclone lsjson` arguments for one object (with a hash when asked). */
export function uploadVerifyArgs(
	remotePath: string,
	hash: UploadHash | null,
): string[] {
	return [
		"lsjson",
		"--stat",
		"--no-mimetype",
		...(hash ? ["--hash", "--hash-type", hash] : []),
		remotePath,
	];
}

/** Host command printing the staged file's hash (`md5sum` / `sha1sum`). */
export function localHashCommand(file: string, hash: UploadHash): string {
	return `${hash}sum ${q(file)} | cut -d' ' -f1`;
}

const HEX = /^[0-9a-f]+$/;
const HASH_LENGTH: Record<UploadHash, number> = { md5: 32, sha1: 40 };

/** Parse the local hash command's output (null: unreadable). */
export function parseLocalHash(
	output: string,
	hash: UploadHash,
): string | null {
	const value = output.trim().toLowerCase();
	return HEX.test(value) && value.length === HASH_LENGTH[hash] ? value : null;
}

/**
 * The object rclone reported (null: not one file). A hash that is empty,
 * not hex or of the wrong length counts as unknown, never as a mismatch.
 */
export function parseUploadListing(
	stdout: string,
	hash: UploadHash | null,
): UploadFacts | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return null;
	}
	const item = Array.isArray(parsed)
		? parsed.length === 1
			? parsed[0]
			: null
		: parsed;
	if (!item || typeof item !== "object") return null;
	const object = item as {
		Size?: unknown;
		IsDir?: unknown;
		Hashes?: Record<string, unknown>;
	};
	if (object.IsDir === true) return null;
	if (typeof object.Size !== "number" || !Number.isSafeInteger(object.Size)) {
		return null;
	}
	const raw = hash ? object.Hashes?.[hash] : undefined;
	const value = typeof raw === "string" ? raw.toLowerCase() : "";
	const known =
		hash && HEX.test(value) && value.length === HASH_LENGTH[hash]
			? value
			: undefined;
	return { size: object.Size, ...(known ? { hash: known } : {}) };
}

/** The listing names a directory (or nothing at all) instead of a file. */
function listsDirectory(stdout: string): boolean {
	try {
		const parsed: unknown = JSON.parse(stdout);
		const item = Array.isArray(parsed) ? parsed[0] : parsed;
		return (
			!!item &&
			typeof item === "object" &&
			(item as { IsDir?: unknown }).IsDir === true
		);
	} catch {
		return false;
	}
}

export type UploadVerdict =
	/** Size matched; `hash` tells whether a hash was compared too. */
	| { status: "verified"; hash: boolean }
	| { status: "mismatch"; expected: string; actual: string }
	/** Nothing could be read back (the object may well be fine). */
	| { status: "unverified"; detail: string };

/** `1234 B, md5 0123abcd…` (params of the coded mismatch). */
export function describeUpload(
	facts: UploadFacts | null,
	hash: UploadHash | null,
): string {
	if (!facts) return "missing";
	return facts.hash && hash
		? `${facts.size} B, ${hash} ${facts.hash}`
		: `${facts.size} B`;
}

/**
 * Judge one verification run: the lsjson exit code and output, and what
 * was uploaded. A missing object after a successful upload is a mismatch
 * (the listing worked and the object is not there); any other listing
 * error (network, auth, throttling) leaves the upload unverified.
 */
export function judgeUpload(input: {
	expected: UploadFacts;
	hash: UploadHash | null;
	exitCode: number;
	stdout: string;
	stderr: string;
}): UploadVerdict {
	const { expected, hash } = input;
	if (input.exitCode !== 0) {
		const { kind, detail } = summarizeRcloneError(input.stderr);
		// lsjson --stat of a missing object: "object not found" (exit 3).
		if (
			/object not found|file not found|not found/i.test(detail) &&
			kind !== "auth" &&
			kind !== "network" &&
			kind !== "tls"
		) {
			return {
				status: "mismatch",
				expected: describeUpload(expected, hash),
				actual: "missing",
			};
		}
		return { status: "unverified", detail: detail || `exit ${input.exitCode}` };
	}
	if (listsDirectory(input.stdout)) {
		// Bucket remotes (S3, B2) answer `--stat` of a missing key with a
		// placeholder directory and exit 0: the object is not there.
		return {
			status: "mismatch",
			expected: describeUpload(expected, hash),
			actual: "missing",
		};
	}
	const actual = parseUploadListing(input.stdout, hash);
	if (!actual) {
		return { status: "unverified", detail: "unreadable listing" };
	}
	const sameSize = actual.size === expected.size;
	const compared = !!(expected.hash && actual.hash);
	const sameHash = !compared || expected.hash === actual.hash;
	if (sameSize && sameHash) return { status: "verified", hash: compared };
	return {
		status: "mismatch",
		expected: describeUpload(
			compared ? expected : { size: expected.size },
			compared ? hash : null,
		),
		actual: describeUpload(
			compared ? actual : { size: actual.size },
			compared ? hash : null,
		),
	};
}
