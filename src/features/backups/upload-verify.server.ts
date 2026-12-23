import {
	destinationCapabilities,
	type UploadHash,
} from "#/config/backup-drivers.ts";
import type { JobLogger } from "#/features/deployments/deployments.server.ts";
import type { ErrorInfo } from "#/libs/coded.ts";
import {
	judgeUpload,
	uploadVerifyArgs,
} from "#/server/services/backup/upload-verify.ts";
import { AppError, coded } from "#/utils/error.ts";
import { deleteArchive } from "./backups.server";
import type { RcloneSession } from "./rclone.server";
import type { DestinationRow } from "./schema";

/** Read-after-write lag of some S3-compatible stores (one retry). */
const MISSING_RETRY_MS = 3000;

function delay(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(signal.reason);
			},
			{ once: true },
		);
	});
}

/**
 * Verify an object just uploaded (pure rules: upload-verify.ts). One
 * extra rclone call: `lsjson --stat` of the exact object.
 *
 * - match: logged, returns null;
 * - an object that reads as missing (or as a bucket's placeholder
 *   directory) is listed once more after `MISSING_RETRY_MS`: some
 *   S3-compatible stores show a new object a moment after the upload;
 * - mismatch (wrong size, wrong hash, object missing): the bad object is
 *   deleted unless the destination is append-only (kept, logged), then
 *   `BACKUP_UPLOAD_MISMATCH` is thrown: the backup or copy fails;
 * - the listing itself failed (network, throttling, a key that may write
 *   but not read): returns a coded `BACKUP_UPLOAD_UNVERIFIED` warning. The
 *   upload succeeded (rclone checks its own transfers), so one transient
 *   listing error must not fail a backup that is most likely fine; the
 *   caller stores the warning on the row and notifies.
 */
export async function verifyUpload(input: {
	session: RcloneSession;
	destination: Pick<DestinationRow, "type" | "name" | "appendOnly">;
	key: string;
	size: number;
	/** Hash of the staged file (only called when the destination has one). */
	localHash: (hash: UploadHash) => Promise<string | null>;
	log: JobLogger;
	signal?: AbortSignal;
	/** Tests only: the wait before listing a missing object again. */
	retryMs?: number;
}): Promise<ErrorInfo | null> {
	const { session, destination, key, log } = input;
	const hash = destinationCapabilities(destination.type).uploadHash ?? null;
	const expectedHash = hash ? await input.localHash(hash) : null;
	const check = async () => {
		const listed = await session.run(
			uploadVerifyArgs(session.remotePath(key), expectedHash ? hash : null),
			{ signal: input.signal, timeoutMs: 5 * 60_000 },
		);
		return judgeUpload({
			expected: {
				size: input.size,
				...(expectedHash ? { hash: expectedHash } : {}),
			},
			hash: expectedHash ? hash : null,
			exitCode: listed.exitCode,
			stdout: listed.stdout,
			stderr: listed.stderr,
		});
	};
	let verdict = await check();
	if (verdict.status === "mismatch" && verdict.actual === "missing") {
		await delay(input.retryMs ?? MISSING_RETRY_MS, input.signal);
		verdict = await check();
	}
	if (verdict.status === "verified") {
		log.event("backup.upload_verified", {
			destination: destination.name,
			check: verdict.hash && hash ? `size + ${hash}` : "size",
		});
		return null;
	}
	if (verdict.status === "unverified") {
		const warning = coded("BACKUP_UPLOAD_UNVERIFIED", {
			destination: destination.name,
		});
		log.event("backup.upload_unverified", {
			destination: destination.name,
			detail: verdict.detail,
		});
		return warning;
	}
	log.event("backup.upload_mismatch", {
		destination: destination.name,
		expected: verdict.expected,
		actual: verdict.actual,
	});
	if (destination.appendOnly) {
		log.event("backup.upload_mismatch_kept", { key });
	} else if (verdict.actual !== "missing") {
		const outcome = await deleteArchive(session, key).catch(
			(error: unknown) => ({
				kept: error instanceof Error ? error.message : String(error),
			}),
		);
		if (typeof outcome === "object") {
			log.event("backup.retention_failed", { path: key, detail: outcome.kept });
		}
	}
	throw new AppError("BACKUP_UPLOAD_MISMATCH", {
		expected: verdict.expected,
		actual: verdict.actual,
	});
}
