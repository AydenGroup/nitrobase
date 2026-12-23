import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sleep } from "#/libs/async.ts";
import {
	docker,
	jobLog,
	KEEP,
	P,
	removeEverything,
	seedPanel,
	sh,
	startPanelDatabase,
	waitJob,
} from "./harness";

/**
 * Post-upload verification against a throwaway MinIO (S3), through the
 * panel's own code:
 *
 * - a real database backup to MinIO: the stored object is checked (size +
 *   md5), and its copy to an append-only secondary bucket too;
 * - `verifyUpload` on objects uploaded by the real rclone session: a
 *   match, a multipart upload (md5 from rclone's metadata, not the
 *   multipart ETag), an object tampered with between upload and verify
 *   (same size, other bytes: hash mismatch, deleted), a size mismatch on
 *   an append-only destination (kept), a missing object, and a key that
 *   may write but not read (unverified: a warning, not a failure).
 *
 * Run it alone: `SMOKE_PREFIX=bh3-smoke scripts/smoke/restore-drill/run.sh upload-verify`.
 */

type Ctx = Awaited<ReturnType<typeof seedPanel>>;
let ctx: Ctx;
const MINIO = `${P}-minio`;
const MINIO_IMAGE = process.env.MINIO_IMAGE ?? "bitnamilegacy/minio:2025.7.23";
const PORT = process.env.MINIO_PORT ?? "19133";
const ENDPOINT = `http://host.docker.internal:${PORT}`;
const ROOT_USER = "smokeroot";
const ROOT_PASSWORD = "smoke-root-password-0123";
const PUTONLY = "smokeputonly";
const PUTONLY_SECRET = "smoke-putonly-secret-0123";
const apps: { id: string; folder: string }[] = [];
const started = Date.now();
const log = (text: string) =>
	console.log(`[${P} ${Math.round((Date.now() - started) / 1000)}s] ${text}`);

function mc(command: string, input?: Buffer): string {
	return sh(
		"docker",
		[
			"exec",
			...(input !== undefined ? ["-i"] : []),
			MINIO,
			"sh",
			"-c",
			`mc alias set m http://127.0.0.1:9000 ${ROOT_USER} ${ROOT_PASSWORD} >/dev/null && ${command}`,
		],
		input !== undefined ? { input } : {},
	);
}

function objects(bucket: string): string[] {
	return mc(`mc ls --recursive m/${bucket}`)
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split(" ").pop() as string)
		.sort();
}

beforeAll(async () => {
	log("panel database and migrations");
	await startPanelDatabase();
	ctx = await seedPanel();
	spawnSync("docker", ["rm", "-f", MINIO]);
	docker([
		"run",
		"-d",
		"--name",
		MINIO,
		"--label",
		`${P}=1`,
		"-p",
		`127.0.0.1:${PORT}:9000`,
		"-e",
		`MINIO_ROOT_USER=${ROOT_USER}`,
		"-e",
		`MINIO_ROOT_PASSWORD=${ROOT_PASSWORD}`,
		MINIO_IMAGE,
	]);
	for (let attempt = 0; attempt < 60; attempt++) {
		const ready = spawnSync("docker", [
			"exec",
			MINIO,
			"sh",
			"-c",
			`mc alias set m http://127.0.0.1:9000 ${ROOT_USER} ${ROOT_PASSWORD}`,
		]);
		if (ready.status === 0) break;
		await sleep(1000);
	}
	mc("mc mb m/primary && mc mb m/appendonly && mc mb m/putonly");
	// A key that may only write to the putonly bucket (no read, no list).
	const policy = JSON.stringify({
		Version: "2012-10-17",
		Statement: [
			{
				Effect: "Allow",
				Action: ["s3:PutObject"],
				Resource: ["arn:aws:s3:::putonly/*"],
			},
		],
	});
	mc(
		`printf '%s' '${policy}' > /tmp/putonly.json && mc admin policy create m putonly /tmp/putonly.json >/dev/null && mc admin user add m ${PUTONLY} ${PUTONLY_SECRET} >/dev/null && mc admin policy attach m putonly --user ${PUTONLY} >/dev/null`,
	);
	log(`MinIO ${MINIO} on ${ENDPOINT}`);
});

afterAll(async () => {
	if (KEEP) return;
	try {
		const { deleteApp } = await import("#/features/apps/app-jobs.server.ts");
		for (const app of apps) {
			const deleted = await deleteApp(ctx.actor, {
				appId: app.id,
				confirmName: app.folder,
				wipeData: true,
				removeImages: false,
			});
			await waitJob(deleted.deploymentId).catch((error) =>
				console.error(error),
			);
		}
	} finally {
		const { db } = await import("#/db/index.ts");
		await (db.$client as { end: () => Promise<void> }).end().catch(() => {});
		spawnSync("docker", ["rm", "-f", MINIO]);
		await removeEverything(apps.map((app) => app.folder));
	}
});

describe("post-upload verification", () => {
	it("checks real uploads and catches tampered objects", async () => {
		const { createDestination } = await import(
			"#/features/backups/destinations.server.ts"
		);
		const { createDatabase } = await import(
			"#/features/databases/databases.server.ts"
		);
		const { saveAppPolicy } = await import(
			"#/features/backups/policies.server.ts"
		);
		const { startAppBackup } = await import(
			"#/features/backups/jobs.server.ts"
		);
		const { openRclone, newWorkDir } = await import(
			"#/features/backups/rclone.server.ts"
		);
		const { verifyUpload } = await import(
			"#/features/backups/upload-verify.server.ts"
		);
		const { getExecutor } = await import(
			"#/features/servers/servers.server.ts"
		);
		const { db } = await import("#/db/index.ts");
		const { apps: appsTable } = await import("#/db/schema/apps.ts");
		const { backupDestinations, backups } = await import(
			"#/db/schema/backups.ts"
		);
		const { asc, eq } = await import("drizzle-orm");

		const s3 = (bucket: string, key: string, secret: string) => ({
			endpoint: ENDPOINT,
			region: "us-east-1",
			bucket,
			prefix: "",
			accessKeyId: key,
			secretAccessKey: secret,
			pathStyle: true,
			privateEndpoint: true,
		});
		const primary = await createDestination(ctx.actor, {
			name: "Smoke MinIO",
			type: "s3",
			config: s3("primary", ROOT_USER, ROOT_PASSWORD),
		});
		const appendOnly = await createDestination(ctx.actor, {
			name: "Smoke append-only",
			type: "s3",
			config: s3("appendonly", ROOT_USER, ROOT_PASSWORD),
			appendOnly: true,
		});
		const putOnly = await createDestination(ctx.actor, {
			name: "Smoke put-only",
			type: "s3",
			config: s3("putonly", PUTONLY, PUTONLY_SECRET),
		});

		// 1. A real backup (Valkey database) to MinIO, copied to the
		// append-only bucket: both uploads are checked.
		const created = await createDatabase(ctx.actor, {
			serverId: ctx.server.id,
			name: "Verify smoke",
			engine: "valkey",
			version: "9.1.2",
		} as never);
		const [row] = await db
			.select()
			.from(appsTable)
			.where(eq(appsTable.id, created.appId));
		apps.push({ id: row.id, folder: row.folder });
		await waitJob(created.deploymentId);
		await saveAppPolicy(ctx.actor, {
			appId: row.id,
			destinationId: primary.id,
			secondaryDestinationId: appendOnly.id,
			cron: "0 3 * * *",
			keepLast: 5,
			keepDays: null,
			includeManual: true,
			enabled: true,
		});
		const job = await startAppBackup(ctx.actor, {
			appId: row.id,
			destinationId: primary.id,
		});
		await waitJob(job.deploymentId);
		const text = await jobLog(job.deploymentId);
		const rows = await db
			.select()
			.from(backups)
			.where(eq(backups.deploymentId, job.deploymentId))
			.orderBy(asc(backups.copyOf));
		log(
			`backup: ${rows.map((item) => `${item.status} ${item.path} ${item.sizeBytes} B warnings=${JSON.stringify(item.warnings)}`).join(" | ")}`,
		);
		log(
			text
				.split("\n")
				.filter((line) => /Upload checked|could not be checked|does not match/.test(line))
				.join("\n"),
		);
		expect(rows.map((item) => item.status)).toEqual(["success", "success"]);
		expect(text).toContain("Upload checked on Smoke MinIO (size + md5 match)");
		expect(text).toContain(
			"Upload checked on Smoke append-only (size + md5 match)",
		);
		expect(rows.every((item) => item.warnings === null)).toBe(true);

		// 2. verifyUpload on objects the real rclone session uploads.
		const executor = await getExecutor(ctx.server);
		const events: { code: string; params?: unknown }[] = [];
		const logger = {
			event: (code: string, params?: unknown) => events.push({ code, params }),
			log: () => {},
		} as never;
		const destinationRow = async (id: string) =>
			(
				await db
					.select()
					.from(backupDestinations)
					.where(eq(backupDestinations.id, id))
			)[0];
		const md5 = (data: Buffer) => createHash("md5").update(data).digest("hex");
		const withSession = async <T>(
			destinationId: string,
			fn: (
				session: Awaited<ReturnType<typeof openRclone>>,
				destination: Awaited<ReturnType<typeof destinationRow>>,
			) => Promise<T>,
		) => {
			const destination = await destinationRow(destinationId);
			const session = await openRclone(
				executor,
				destination,
				newWorkDir("bh3-verify"),
			);
			try {
				return await fn(session, destination);
			} finally {
				await session.close();
			}
		};
		const upload = async (
			session: Awaited<ReturnType<typeof openRclone>>,
			key: string,
			data: Buffer,
			extra: string[] = [],
		) => {
			await executor.upload(data, `${session.workDir}/obj.bin`, "0600");
			const result = await session.run(
				["copyto", ...extra, "/work/obj.bin", session.remotePath(key)],
				{ workReadOnly: true },
			);
			if (result.exitCode !== 0) throw new Error(result.stderr);
		};
		const verify = (
			session: Awaited<ReturnType<typeof openRclone>>,
			destination: Awaited<ReturnType<typeof destinationRow>>,
			key: string,
			data: Buffer,
		) =>
			verifyUpload({
				session,
				destination,
				key,
				size: data.length,
				localHash: async () => md5(data),
				log: logger,
			});
		const outcome = async (promise: Promise<unknown>) =>
			promise.then(
				(warning) => ({ ok: true, warning }),
				(error: { code?: string; params?: unknown }) => ({
					ok: false,
					code: error.code,
					params: error.params,
				}),
			);

		const small = randomBytes(64 * 1024);
		const big = randomBytes(12 * 1024 * 1024);
		const results = await withSession(primary.id, async (session, dest) => {
			await upload(session, "verify/match.bin", small);
			const match = await outcome(verify(session, dest, "verify/match.bin", small));
			// Multipart (5 MiB parts): the ETag is not an MD5.
			await upload(session, "verify/multipart.bin", big, [
				"--s3-upload-cutoff",
				"5M",
				"--s3-chunk-size",
				"5M",
			]);
			const etag = mc("mc stat --json m/primary/verify/multipart.bin");
			const multipart = await outcome(
				verify(session, dest, "verify/multipart.bin", big),
			);
			// Tampered between upload and verify: same size, other bytes.
			await upload(session, "verify/tampered.bin", small);
			const other = Buffer.from(small);
			other[0] ^= 0xff;
			// A single PUT (mc pipe would store a multipart object, no MD5).
			mc("cat > /tmp/other.bin && mc cp /tmp/other.bin m/primary/verify/tampered.bin >/dev/null", other);
			const tamperedSize = mc("mc stat --json m/primary/verify/tampered.bin");
			const tampered = await outcome(
				verify(session, dest, "verify/tampered.bin", small),
			);
			const missing = await outcome(
				verify(session, dest, "verify/never-uploaded.bin", small),
			);
			return { match, etag, multipart, tamperedSize, tampered, missing };
		});
		log(`match: ${JSON.stringify(results.match)}`);
		log(`multipart etag: ${JSON.parse(results.etag).etag}`);
		log(`multipart: ${JSON.stringify(results.multipart)}`);
		log(`tampered object size: ${JSON.parse(results.tamperedSize).size}`);
		log(`tampered: ${JSON.stringify(results.tampered)}`);
		log(`missing: ${JSON.stringify(results.missing)}`);
		expect(results.match).toEqual({ ok: true, warning: null });
		expect(JSON.parse(results.etag).etag).toMatch(/-3$/);
		expect(results.multipart).toEqual({ ok: true, warning: null });
		expect(JSON.parse(results.tamperedSize).size).toBe(small.length);
		expect(results.tampered).toMatchObject({
			ok: false,
			code: "BACKUP_UPLOAD_MISMATCH",
			params: {
				expected: `${small.length} B, md5 ${md5(small)}`,
				actual: `${small.length} B, md5 ${md5(Buffer.from(small.map((byte, index) => (index === 0 ? byte ^ 0xff : byte))))}`,
			},
		});
		expect(results.missing).toMatchObject({
			ok: false,
			params: { actual: "missing" },
		});
		// The bad object was deleted (normal destination).
		expect(objects("primary").filter((name) => name.startsWith("verify/"))).toEqual([
			"verify/match.bin",
			"verify/multipart.bin",
		]);
		const checks = events
			.filter((event) => event.code === "backup.upload_verified")
			.map((event) => (event.params as { check: string }).check);
		expect(checks).toEqual(["size + md5", "size + md5"]);

		// Append-only: a size mismatch fails, the object stays.
		const appendResult = await withSession(appendOnly.id, async (session, dest) => {
			await upload(session, "verify/short.bin", small);
			mc(
				"cat > /tmp/short.bin && mc cp /tmp/short.bin m/appendonly/verify/short.bin >/dev/null",
				Buffer.from("short"),
			);
			return outcome(verify(session, dest, "verify/short.bin", small));
		});
		log(`append-only size mismatch: ${JSON.stringify(appendResult)}`);
		expect(appendResult).toMatchObject({
			ok: false,
			code: "BACKUP_UPLOAD_MISMATCH",
			params: { expected: `${small.length} B, md5 ${md5(small)}`, actual: "5 B, md5 " + md5(Buffer.from("short")) },
		});
		expect(objects("appendonly")).toContain("verify/short.bin");
		expect(events.map((event) => event.code)).toContain(
			"backup.upload_mismatch_kept",
		);

		// A key that may write but not read: unverified (a warning).
		const putOnlyResult = await withSession(putOnly.id, async (session, dest) => {
			await upload(session, "verify/blind.bin", small, [
				"--no-check-dest",
				"--s3-no-head",
			]);
			return outcome(verify(session, dest, "verify/blind.bin", small));
		});
		log(`put-only key: ${JSON.stringify(putOnlyResult)}`);
		expect(putOnlyResult).toMatchObject({
			ok: true,
			warning: { code: "BACKUP_UPLOAD_UNVERIFIED" },
		});
		expect(mc("mc ls m/putonly/verify/")).toContain("blind.bin");
		executor.close();
	});
});
