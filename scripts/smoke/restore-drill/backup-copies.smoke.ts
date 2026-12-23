import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sleep } from "#/libs/async.ts";
import {
	docker,
	jobLog,
	KEEP,
	P,
	projectResources,
	removeEverything,
	seedPanel,
	startPanelDatabase,
	waitJob,
} from "./harness";

/**
 * Secondary copies, append-only destinations and retention, through the
 * panel's own code against a throwaway MinIO (S3) and a real standalone
 * Postgres database app:
 *
 * - the destination test's delete probe, with a key that can delete (the
 *   probe is gone) and a key a bucket policy denies delete to (reported,
 *   the probe stays);
 * - a backup to the primary bucket copied to the secondary bucket (same
 *   object bytes and checksum), a restore drill of the copy row;
 * - retention keepLast 1: deleted remotely on the normal primary, nothing
 *   deleted on the append-only secondary (the expired copy is still in
 *   the bucket), the drill-passed copy kept;
 * - a restore as a new app from the copy whose primary is gone;
 * - a failed copy (wrong secret) leaves the backup successful.
 *
 * Run it alone: `scripts/smoke/restore-drill/run.sh backup-copies`.
 * MinIO's port is published on the Docker host's loopback (MINIO_PORT):
 * rclone containers run on Docker's default network and reach it through
 * host.docker.internal (Docker Desktop, OrbStack).
 */

type Ctx = Awaited<ReturnType<typeof seedPanel>>;
let ctx: Ctx;
const MINIO = `${P}-minio`;
const MINIO_IMAGE = process.env.MINIO_IMAGE ?? "bitnamilegacy/minio:2025.7.23";
const PORT = process.env.MINIO_PORT ?? "19123";
const ENDPOINT = `http://host.docker.internal:${PORT}`;
const ROOT_USER = "smokeroot";
const ROOT_PASSWORD = "smoke-root-password-0123";
const WRITER = "smokewriter";
const WRITER_SECRET = "smoke-writer-secret-0123";
const apps: { id: string; folder: string }[] = [];
const started = Date.now();
const log = (text: string) =>
	console.log(`[${P} ${Math.round((Date.now() - started) / 1000)}s] ${text}`);

/** `mc` inside the MinIO container, as root. */
function mc(command: string): string {
	return docker([
		"exec",
		MINIO,
		"sh",
		"-c",
		`mc alias set m http://127.0.0.1:9000 ${ROOT_USER} ${ROOT_PASSWORD} >/dev/null && ${command}`,
	]);
}

/** Object names under a bucket (recursive), sorted. */
function objects(bucket: string): string[] {
	return mc(`mc ls --recursive m/${bucket}`)
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split(" ").pop() as string)
		.sort();
}

function psql(folder: string, sql: string): string {
	return docker(
		[
			"exec",
			"-i",
			`${folder}-db`,
			"psql",
			"-X",
			"-A",
			"-t",
			"-U",
			"app",
			"-d",
			"app",
		],
		{ input: sql },
	);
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
	mc("mc mb m/primary && mc mb m/secondary");
	// A key that may write, read and list the secondary bucket, not delete.
	const policy = JSON.stringify({
		Version: "2012-10-17",
		Statement: [
			{
				Effect: "Allow",
				Action: [
					"s3:PutObject",
					"s3:GetObject",
					"s3:ListBucket",
					"s3:GetBucketLocation",
				],
				Resource: ["arn:aws:s3:::secondary", "arn:aws:s3:::secondary/*"],
			},
		],
	});
	mc(
		`printf '%s' '${policy}' > /tmp/writeonly.json && mc admin policy create m writeonly /tmp/writeonly.json >/dev/null && mc admin user add m ${WRITER} ${WRITER_SECRET} >/dev/null && mc admin policy attach m writeonly --user ${WRITER} >/dev/null`,
	);
	log(`MinIO ${MINIO} on ${ENDPOINT}: buckets primary, secondary`);
});

afterAll(async () => {
	if (KEEP) {
		log("KEEP=1: left running");
		return;
	}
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

describe("secondary copies, append-only destinations, retention", () => {
	it("probes delete, copies, keeps drilled copies and deletes nothing append-only", async () => {
		const { createDestination, testDestination, updateDestination } =
			await import(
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
		const { startBackupDrill } = await import(
			"#/features/backups/drill.server.ts"
		);
		const { startRestore } = await import(
			"#/features/backups/restore.server.ts"
		);
		const { listBackups } = await import(
			"#/features/backups/backups.server.ts"
		);
		const { db } = await import("#/db/index.ts");
		const { apps: appsTable } = await import("#/db/schema/apps.ts");
		const { backupDrills, backups } = await import("#/db/schema/backups.ts");
		const { and, asc, eq, isNotNull } = await import("drizzle-orm");
		const { waitForJob } = await import(
			"#/features/deployments/deployments.server.ts"
		);

		// 1. Destinations: primary (root key, can delete), secondary
		// (append-only, write-only key), broken (wrong secret).
		const s3 = (bucket: string, key: string, secret: string, prefix = "") => ({
			endpoint: ENDPOINT,
			region: "us-east-1",
			bucket,
			prefix,
			accessKeyId: key,
			secretAccessKey: secret,
			pathStyle: true,
			privateEndpoint: true,
		});
		const primary = await createDestination(ctx.actor, {
			name: "Smoke primary",
			type: "s3",
			config: s3("primary", ROOT_USER, ROOT_PASSWORD),
		});
		const secondary = await createDestination(ctx.actor, {
			name: "Smoke secondary",
			type: "s3",
			config: s3("secondary", WRITER, WRITER_SECRET),
			appendOnly: true,
		});
		// The primary's bucket again, as another destination row.
		const primaryAgain = await createDestination(ctx.actor, {
			name: "Smoke primary again",
			type: "s3",
			config: s3("primary", ROOT_USER, ROOT_PASSWORD),
		});
		const broken = await createDestination(ctx.actor, {
			name: "Smoke broken",
			type: "s3",
			config: s3("secondary", WRITER, "not-the-secret-0123"),
		});

		// 2. The delete probe.
		const canDelete = await testDestination(ctx.actor, primary.id);
		log(`test primary: ${JSON.stringify(canDelete)}`);
		expect(canDelete).toMatchObject({ ok: true, canDelete: true, probeLeft: null });
		expect(objects("primary")).toEqual([]);
		const writeOnly = await testDestination(ctx.actor, secondary.id);
		log(`test secondary: ${JSON.stringify(writeOnly)}`);
		expect(writeOnly).toMatchObject({ ok: true, canDelete: false });
		expect(writeOnly.probeLeft).toMatch(/probe-/);
		expect(objects("secondary")).toEqual([writeOnly.probeLeft]);
		const probeLeft = writeOnly.probeLeft as string;

		// 3. A standalone Postgres with data.
		const created = await createDatabase(ctx.actor, {
			serverId: ctx.server.id,
			name: "Copies smoke",
			engine: "postgres",
			version: "16.15",
		} as never);
		const [row] = await db
			.select()
			.from(appsTable)
			.where(eq(appsTable.id, created.appId));
		apps.push({ id: row.id, folder: row.folder });
		await waitJob(created.deploymentId);
		for (let attempt = 0; attempt < 30; attempt++) {
			const ready = spawnSync("docker", [
				"exec",
				`${row.folder}-db`,
				"pg_isready",
				"-U",
				"app",
			]);
			if (ready.status === 0) break;
			await sleep(1000);
		}
		psql(
			row.folder,
			"CREATE TABLE smoke_rows (id int PRIMARY KEY); INSERT INTO smoke_rows SELECT generate_series(1, 4321);",
		);
		log(`database ${row.folder} seeded`);

		// 4. Policy: primary + append-only secondary, keep the last 1,
		// manual backups included. Paused first: no copy.
		const savePolicy = (secondaryDestinationId: string, enabled: boolean) =>
			saveAppPolicy(ctx.actor, {
				appId: row.id,
				destinationId: primary.id,
				secondaryDestinationId,
				cron: "0 3 * * *",
				keepLast: 1,
				keepDays: null,
				includeManual: true,
				enabled,
			});
		const policy = await savePolicy(secondary.id, false);
		expect(policy.secondaryDestinationId).toBe(secondary.id);
		await expect(savePolicy(primaryAgain.id, true)).rejects.toMatchObject({
			code: "BACKUP_SECONDARY_SAME_REMOTE",
		});
		// Editing the secondary into a folder of the primary's bucket is
		// refused too (nested prefix, checked for every policy using it).
		await expect(
			updateDestination(ctx.actor, {
				id: secondary.id,
				name: "Smoke secondary",
				type: "s3",
				config: s3("primary", WRITER, WRITER_SECRET, "nested/copies"),
			}),
		).rejects.toMatchObject({ code: "BACKUP_SECONDARY_SAME_REMOTE" });
		await expect(
			saveAppPolicy(ctx.actor, {
				appId: row.id,
				destinationId: primary.id,
				secondaryDestinationId: primary.id,
				cron: "0 3 * * *",
				keepLast: 1,
				keepDays: null,
				enabled: false,
			}),
		).rejects.toMatchObject({ code: "BACKUP_SECONDARY_SAME" });

		const backupOnce = async (destinationId = primary.id) => {
			const job = await startAppBackup(ctx.actor, {
				appId: row.id,
				destinationId,
			});
			await waitJob(job.deploymentId);
			const rows = await db
				.select()
				.from(backups)
				.where(eq(backups.deploymentId, job.deploymentId))
				.orderBy(asc(backups.copyOf));
			return { job, rows, log: await jobLog(job.deploymentId) };
		};

		const paused = await backupOnce();
		expect(paused.rows.map((item) => item.copyOf)).toEqual([null]);
		log("paused schedule: backup not copied");
		await savePolicy(secondary.id, true);

		// 5. Backup 1: stored on the primary, copied to the secondary.
		const first = await backupOnce();
		const p1 = first.rows.find((item) => !item.copyOf);
		const c1 = first.rows.find((item) => item.copyOf);
		if (!p1 || !c1) throw new Error(`rows: ${JSON.stringify(first.rows)}`);
		log(`backup 1: ${p1.path} on primary, copy ${c1.id} (${c1.status})`);
		expect(p1.status).toBe("success");
		expect(c1).toMatchObject({
			status: "success",
			copyOf: p1.id,
			destinationId: secondary.id,
			checksum: p1.checksum,
			encryption: p1.encryption,
			keyId: p1.keyId,
			sizeBytes: p1.sizeBytes,
		});
		expect(c1.members).toEqual(p1.members);
		// Its own object key, never the primary's.
		expect(c1.path).toBe(
			(p1.path as string).replace(".tar.zst.enc", `-copy-${c1.id.slice(0, 8)}.tar.zst.enc`),
		);
		const digest = (bucket: string, path: string) =>
			mc(`mc cat m/${bucket}/${path} | sha256sum`).split(" ")[0];
		expect(digest("primary", p1.path as string)).toBe(p1.checksum);
		expect(digest("secondary", c1.path as string)).toBe(p1.checksum);
		expect(first.log).toContain("Copy stored on Smoke secondary");

		// An unrelated manual backup stored on the secondary directly: the
		// secondary's retention must never touch it.
		const direct = await backupOnce(secondary.id);
		const m1 = direct.rows[0];
		expect(direct.rows).toHaveLength(1);
		expect(m1).toMatchObject({ status: "success", copyOf: null });

		// 6. A restore drill of the copy row.
		const drill = await startBackupDrill(ctx.actor, { backupId: c1.id });
		const status = await waitForJob(drill.deploymentId, 2000);
		const [drillRow] = await db
			.select()
			.from(backupDrills)
			.where(eq(backupDrills.id, drill.drillId));
		log(`drill of the copy: job ${status}, drill ${drillRow.status}`);
		if (drillRow.status !== "passed") {
			throw new Error(await jobLog(drill.deploymentId));
		}

		// 7. Backups 2 and 3: retention keepLast 1 on each destination.
		const second = await backupOnce();
		const third = await backupOnce();
		const p2 = second.rows.find((item) => !item.copyOf);
		const c2 = second.rows.find((item) => item.copyOf);
		const p3 = third.rows.find((item) => !item.copyOf);
		const c3 = third.rows.find((item) => item.copyOf);
		if (!p2 || !c2 || !p3 || !c3) throw new Error("missing rows");
		log(`retention, third backup:\n${third.log}`);
		// Primary (normal): only the newest is left, remotely and in rows.
		expect(objects("primary")).toEqual([p3.path]);
		const primaryRows = await db
			.select({ id: backups.id })
			.from(backups)
			.where(eq(backups.destinationId, primary.id));
		expect(primaryRows.map((item) => item.id)).toEqual([p3.id]);
		// Secondary (append-only): nothing deleted remotely; c2 expired,
		// c1 kept (its drill passed), c3 kept (newest).
		expect(objects("secondary")).toEqual(
			[probeLeft, m1.path, c1.path, c2.path, c3.path].sort(),
		);
		const secondaryRows = await db
			.select({ id: backups.id, expiredAt: backups.expiredAt })
			.from(backups)
			.where(eq(backups.destinationId, secondary.id));
		const expired = secondaryRows
			.filter((item) => item.expiredAt)
			.map((item) => item.id);
		expect(expired).toEqual([c2.id]);
		expect(third.log).toContain("is append-only");
		const listed = await listBackups(ctx.actor, { appId: row.id });
		const reasons = Object.fromEntries(
			listed.map((item) => [item.id, item.keptBecause]),
		);
		log(`kept because: ${JSON.stringify(reasons)}`);
		expect(reasons[c1.id]).toEqual(["drill"]);
		expect(reasons[c3.id]).toEqual(["newest", "last"]);

		// 8. Restore as a new app from the copy whose primary is gone.
		expect(
			await db.select().from(backups).where(eq(backups.id, p1.id)),
		).toEqual([]);
		const clone = await startRestore(ctx.actor, {
			id: c1.id,
			mode: "clone",
			serverId: ctx.server.id,
			name: "Copies smoke clone",
		});
		const [cloneRow] = await db
			.select()
			.from(appsTable)
			.where(eq(appsTable.id, clone.appId));
		apps.push({ id: cloneRow.id, folder: cloneRow.folder });
		await waitJob(clone.deploymentId);
		const cloneCount = psql(cloneRow.folder, "select count(*) from smoke_rows");
		log(`clone ${cloneRow.folder} restored from copy ${c1.id}: ${cloneCount} rows`);
		expect(cloneCount).toBe("4321");

		// 8b. Append-only off: the expired copy is judged again. The
		// write-only key cannot delete: warnings, rows kept, m1 untouched.
		await updateDestination(ctx.actor, {
			id: secondary.id,
			name: "Smoke secondary",
			type: "s3",
			config: s3("secondary", WRITER, WRITER_SECRET),
			appendOnly: false,
		});
		const [c2After] = await db
			.select({ expiredAt: backups.expiredAt })
			.from(backups)
			.where(eq(backups.id, c2.id));
		expect(c2After.expiredAt).toBeNull();
		const again = await backupOnce();
		log(`append-only off, next backup:\n${again.log}`);
		expect(again.log).toContain(`could not delete ${c2.path}`);
		expect(again.log).toContain(`could not delete ${c3.path}`);
		expect(again.log).not.toContain(`could not delete ${m1.path}`);
		expect(again.log).not.toContain(`could not delete ${c1.path}`);

		// 9. A failed copy (wrong secret): the backup stays successful.
		await savePolicy(broken.id, true);
		const fourth = await backupOnce();
		const p4 = fourth.rows.find((item) => !item.copyOf);
		const c4 = fourth.rows.find((item) => item.copyOf);
		log(`failed copy: ${JSON.stringify({ primary: p4?.status, copy: c4?.status, code: c4?.errorCode, params: c4?.errorParams })}`);
		expect(p4?.status).toBe("success");
		expect(c4).toMatchObject({ status: "failed", errorCode: "BACKUP_COPY_FAILED" });
		expect(fourth.log).toContain("the copy to Smoke broken failed");
		const verified = await db
			.select({ id: backups.id })
			.from(backups)
			.where(and(eq(backups.appId, row.id), isNotNull(backups.copyOf)));
		expect(verified.length).toBeGreaterThanOrEqual(4);
		expect(projectResources(row.folder).containers.length).toBeGreaterThan(0);
	});
});
