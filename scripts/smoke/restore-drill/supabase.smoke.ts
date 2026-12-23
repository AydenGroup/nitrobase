import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	docker,
	instanceContainers,
	jobLog,
	KEEP,
	NET,
	P,
	projectContainers,
	projectResources,
	ROOT,
	removeEverything,
	seedPanel,
	startPanelDatabase,
	treeDigest,
	volumeDigest,
	waitJob,
} from "./harness";

/**
 * A real restore drill of a real Supabase app, through the panel's own
 * code: registration, deploy (template fetched from GitHub), backup to a
 * server folder (encrypted with the instance backup key, the default),
 * drill, a restore of the encrypted backup as a new app, a verify of the
 * same archive stored the old (plaintext) way, and a drill of a corrupted
 * archive. Proves the drill passes on Supabase (exact Postgres row counts
 * included), leaves the production app untouched and unlocked, and removes
 * its copy.
 * How to run it: vitest.config.ts.
 */

type Ctx = Awaited<ReturnType<typeof seedPanel>>;
let ctx: Ctx;
let prod: { id: string; folder: string };
const projects: string[] = [];
const started = Date.now();
const elapsed = () => `${Math.round((Date.now() - started) / 1000)}s`;
const log = (text: string) => console.log(`[${P} ${elapsed()}] ${text}`);

/** Which containers run, since when (a recreate or restart changes it). */
function identities(project: string) {
	return projectContainers(project).map(({ id, name, startedAt, status }) => ({
		id,
		name,
		startedAt,
		status,
	}));
}

/** psql in the production database as the template's superuser. */
function psql(sql: string): string {
	return docker(
		[
			"exec",
			"-i",
			`${prod.folder}-db`,
			"psql",
			"-X",
			"-A",
			"-t",
			"-v",
			"ON_ERROR_STOP=1",
			"-U",
			"supabase_admin",
			"-d",
			"postgres",
		],
		{ input: sql },
	);
}

/** An HTTP call to the app's API gateway on the shared network. */
function api(
	method: string,
	path: string,
	key: string,
	body?: string,
	contentType = "application/json",
): string {
	return docker(
		[
			"run",
			"--rm",
			"-i",
			"--network",
			NET,
			"curlimages/curl:8.16.0",
			"-sS",
			"-f",
			"-X",
			method,
			"-H",
			`apikey: ${key}`,
			"-H",
			`Authorization: Bearer ${key}`,
			"-H",
			`Content-Type: ${contentType}`,
			...(body !== undefined ? ["--data-binary", "@-"] : []),
			`http://${prod.folder}-kong:8000${path}`,
		],
		{ input: body },
	);
}

beforeAll(async () => {
	log("panel database and migrations");
	await startPanelDatabase();
	ctx = await seedPanel();
	log(`instance ${ctx.instanceId}, server ${ctx.server.id} ready`);
});

afterAll(async () => {
	if (KEEP) {
		log(`KEEP=1: left running (${projects.join(", ")})`);
		return;
	}
	try {
		if (prod) {
			const { deleteApp } = await import("#/features/apps/app-jobs.server.ts");
			const deleted = await deleteApp(ctx.actor, {
				appId: prod.id,
				confirmName: prod.folder,
				wipeData: true,
				removeImages: false,
			});
			await waitJob(deleted.deploymentId);
		}
	} finally {
		// The pool goes before its database: no connection sees it die.
		const { db } = await import("#/db/index.ts");
		await (db.$client as { end: () => Promise<void> }).end().catch(() => {});
		await removeEverything(projects);
	}
});

describe("restore drill of a Supabase app", () => {
	it("deploys Supabase, seeds it, backs it up, drills it, and leaves production alone", async () => {
		const { createAndDeployApp } = await import(
			"#/features/apps/app-jobs.server.ts"
		);
		const { readEnvValues } = await import("#/features/apps/apps.server.ts");
		const { startAppBackup } = await import(
			"#/features/backups/jobs.server.ts"
		);
		const { startBackupDrill } = await import(
			"#/features/backups/drill.server.ts"
		);
		const { startRoutesJob } = await import(
			"#/features/apps/app-jobs.server.ts"
		);
		const { db } = await import("#/db/index.ts");
		const { apps } = await import("#/db/schema/apps.ts");
		const { backupDrills, backups } = await import("#/db/schema/backups.ts");
		const { deployments } = await import("#/db/schema/server.ts");
		const { eq, isNotNull } = await import("drizzle-orm");
		const { appFolderName } = await import(
			"#/server/services/templates/naming.ts"
		);
		const { hostPaths } = await import("#/config/server.ts");

		// 1. Deploy the real Supabase template.
		log("deploying Supabase");
		const created = await createAndDeployApp(ctx.actor, {
			templateId: "supabase",
			serverId: ctx.server.id,
			name: "Drill smoke Supabase",
			domain: `${P}-supabase.test`,
			inputs: {},
			acknowledged: true,
		} as never);
		const [row] = await db
			.select()
			.from(apps)
			.where(eq(apps.id, created.appId));
		prod = { id: row.id, folder: row.folder };
		projects.push(row.folder);
		await waitJob(created.deploymentId);
		log(`deployed ${row.folder} (${row.version})`);

		// 2. Data in the database, the auth schema and storage (a backup path).
		psql(`
CREATE TABLE public.drill_many (id bigint PRIMARY KEY, note text);
INSERT INTO public.drill_many SELECT g, 'row ' || g FROM generate_series(1, 25000) g;
CREATE TABLE public.drill_empty (id int);
CREATE SCHEMA "Drill Mixed";
CREATE TABLE "Drill Mixed"."Odd ""Name""" (id int, body text);
INSERT INTO "Drill Mixed"."Odd ""Name""" VALUES (1, E'multi\\nline'), (2, 'back\\\\slash');
CREATE TABLE public.drill_parent (id int);
CREATE TABLE public.drill_child (extra text) INHERITS (public.drill_parent);
INSERT INTO public.drill_parent VALUES (1), (2);
INSERT INTO public.drill_child VALUES (3, 'c');
`);
		// The env is stored by the deploy: read the row after it.
		const [deployed] = await db.select().from(apps).where(eq(apps.id, prod.id));
		const values = readEnvValues(deployed);
		if (!values.SERVICE_ROLE_KEY) throw new Error("no SERVICE_ROLE_KEY");
		const service = values.SERVICE_ROLE_KEY;
		api(
			"POST",
			"/auth/v1/admin/users",
			service,
			JSON.stringify({
				email: "drill-user@drill-smoke.test",
				password: "drill-user-password-123",
				email_confirm: true,
			}),
		);
		api(
			"POST",
			"/storage/v1/bucket",
			service,
			JSON.stringify({ id: "drill", name: "drill", public: false }),
		);
		api(
			"POST",
			"/storage/v1/object/drill/hello.txt",
			service,
			"hello from the drill smoke\n",
			"text/plain",
		);
		expect(psql("select count(*) from auth.users")).toBe("1");
		expect(
			psql("select count(*) from storage.objects where bucket_id = 'drill'"),
		).toBe("1");
		log("seeded tables, an auth user and a storage object");

		// 3. A real backup to the server folder.
		const backup = await startAppBackup(ctx.actor, {
			appId: prod.id,
			destinationId: ctx.destination.id,
		});
		await waitJob(backup.deploymentId);
		const [stored] = await db
			.select()
			.from(backups)
			.where(eq(backups.deploymentId, backup.deploymentId));
		expect(stored.status).toBe("success");
		log(`backup ${stored.path} (${stored.sizeBytes} bytes)`);

		// Encrypted by default: openssl's salted format on the destination,
		// scheme and key id on the row, member sizes recorded.
		const { getOrCreateBackupKey } = await import(
			"#/features/backups/backup-key.server.ts"
		);
		const backupKey = await getOrCreateBackupKey();
		expect(stored).toMatchObject({
			encryption: "aes-256-cbc-pbkdf2-v1",
			keyId: backupKey.id,
		});
		expect(stored.path).toMatch(/\.tar\.zst\.enc$/);
		expect(stored.members?.some((member) => member.kind === "db")).toBe(true);
		const storedFile = `${ROOT}/backups/smoke/${stored.path}`;
		const encrypted = readFileSync(storedFile);
		expect(encrypted.subarray(0, 8).toString()).toBe("Salted__");
		expect(createHash("sha256").update(encrypted).digest("hex")).toBe(
			stored.checksum,
		);
		// No plain archive anywhere under the destination.
		expect(
			readdirSync(`${ROOT}/backups/smoke/${prod.folder}`).filter(
				(name) => !name.endsWith(".enc"),
			),
		).toEqual([]);
		log(`encrypted with backup key ${backupKey.id}`);

		// Production before the drill.
		const appRoot = `${hostPaths().apps}/${prod.folder}`;
		const before = {
			containers: identities(prod.folder),
			volumes: projectResources(prod.folder).volumes,
			dbConfig: volumeDigest(`${prod.folder}_db-config`),
			storage: treeDigest(`${appRoot}/volumes/storage`),
			files: treeDigest(`${appRoot}/volumes/functions`),
			compose: readFileSync(`${appRoot}/docker-compose.yml`, "utf8"),
			env: readFileSync(`${appRoot}/.env`, "utf8"),
		};
		expect(before.containers.length).toBeGreaterThan(5);

		// 4. The drill, and a job on the production app while it runs (the
		// drill locks only its copy).
		const drillStart = Date.now();
		const drill = await startBackupDrill(ctx.actor, { backupId: stored.id });
		const [job] = await db
			.select({ appId: deployments.appId })
			.from(deployments)
			.where(eq(deployments.id, drill.deploymentId));
		const copyFolder = appFolderName("supabase", job.appId as string);
		projects.push(copyFolder);
		log(`drill ${drill.drillId} started, copy ${copyFolder}`);
		const [prodNow] = await db.select().from(apps).where(eq(apps.id, prod.id));
		const routes = await startRoutesJob(ctx.actor, prodNow);
		await waitJob(routes.deploymentId);
		const [drillRunning] = await db
			.select({ status: backupDrills.status })
			.from(backupDrills)
			.where(eq(backupDrills.id, drill.drillId));
		log(
			`production routes job finished while the drill was ${drillRunning.status}`,
		);
		const { waitForJob } = await import(
			"#/features/deployments/deployments.server.ts"
		);
		const drillJob = await waitForJob(drill.deploymentId, 3000);
		const [result] = await db
			.select()
			.from(backupDrills)
			.where(eq(backupDrills.id, drill.drillId));
		log(
			`drill ${result.status} in ${Math.round((Date.now() - drillStart) / 1000)}s (job ${drillJob}, ${result.durationMs} ms)`,
		);
		for (const check of result.checks) {
			console.log(
				`  ${check.status.padEnd(7)} ${check.kind.padEnd(8)} ${check.scope ? `${check.scope}: ` : ""}${check.name} expected=${JSON.stringify(check.expected ?? null)} actual=${JSON.stringify(check.actual ?? null)}${check.reason ? ` reason=${check.reason.code} ${JSON.stringify(check.reason.params)}` : ""}`,
			);
		}
		if (result.status !== "passed") {
			console.log(await jobLog(drill.deploymentId));
		}
		expect(drillRunning.status).toBe("running");
		expect(result.status, result.error ?? "").toBe("passed");
		const tables = result.checks.filter((check) => check.kind === "table");
		expect(tables).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: "public.drill_many",
					expected: { rows: 25000 },
					actual: { rows: 25000 },
				}),
				expect.objectContaining({
					name: "public.drill_empty",
					actual: { rows: 0 },
				}),
				expect.objectContaining({
					name: "public.drill_parent",
					actual: { rows: 2 },
				}),
				expect.objectContaining({ name: "auth.users", actual: { rows: 1 } }),
				expect.objectContaining({
					name: "storage.objects",
					actual: { rows: 1 },
				}),
			]),
		);
		expect(
			result.checks.filter((check) => check.kind === "path").length,
		).toBeGreaterThan(0);

		// 5. Production untouched.
		const after = {
			containers: identities(prod.folder),
			volumes: projectResources(prod.folder).volumes,
			dbConfig: volumeDigest(`${prod.folder}_db-config`),
			storage: treeDigest(`${appRoot}/volumes/storage`),
			files: treeDigest(`${appRoot}/volumes/functions`),
			compose: readFileSync(`${appRoot}/docker-compose.yml`, "utf8"),
			env: readFileSync(`${appRoot}/.env`, "utf8"),
		};
		expect(after).toEqual(before);
		expect(
			projectContainers(prod.folder).filter(
				(item) => item.health === "unhealthy",
			),
		).toEqual([]);
		const [prodAfter] = await db.select().from(apps).where(eq(apps.id, prod.id));
		expect(prodAfter.status).toBe("running");

		// 6. The copy is gone: containers, volumes, networks, folder, row,
		// staging folder.
		expect(projectResources(copyFolder)).toEqual({
			containers: [],
			volumes: [],
			networks: [],
		});
		expect(existsSync(`${hostPaths().apps}/${copyFolder}`)).toBe(false);
		expect(
			await db.select({ id: apps.id }).from(apps).where(isNotNull(apps.drillId)),
		).toEqual([]);
		const work = hostPaths().backupWork;
		expect(
			existsSync(work)
				? readdirSync(work).filter((name) => name.startsWith("drill-"))
				: [],
		).toEqual([]);
		expect(await instanceContainers(ctx.instanceId)).toEqual(
			before.containers.map((item) => item.name),
		);

		// 7a. Restore the encrypted backup as a new app: the clone's database
		// holds the seeded rows. Then remove the clone.
		const { startRestore } = await import(
			"#/features/backups/restore.server.ts"
		);
		const { deleteApp } = await import("#/features/apps/app-jobs.server.ts");
		const clone = await startRestore(ctx.actor, {
			id: stored.id,
			mode: "clone",
			serverId: ctx.server.id,
			name: "Drill smoke clone",
			domain: `${P}-clone.test`,
		});
		const [cloneRow] = await db.select().from(apps).where(eq(apps.id, clone.appId));
		projects.push(cloneRow.folder);
		await waitJob(clone.deploymentId);
		const cloneRows = docker(
			[
				"exec",
				"-i",
				`${cloneRow.folder}-db`,
				"psql",
				"-X",
				"-A",
				"-t",
				"-U",
				"supabase_admin",
				"-d",
				"postgres",
			],
			{ input: "select count(*) from public.drill_many" },
		);
		log(`clone ${cloneRow.folder} restored from the encrypted backup: ${cloneRows} rows`);
		expect(cloneRows).toBe("25000");
		const removed = await deleteApp(ctx.actor, {
			appId: clone.appId,
			confirmName: cloneRow.folder,
			wipeData: true,
			removeImages: false,
		});
		await waitJob(removed.deploymentId);
		expect(projectResources(cloneRow.folder).containers).toEqual([]);

		// 7b. The same archive stored the old way (plaintext .tar.zst, a row
		// without encryption): Verify still reads it.
		const derived = pbkdf2Sync(
			backupKey.key,
			encrypted.subarray(8, 16),
			100_000,
			48,
			"sha256",
		);
		const decipher = createDecipheriv(
			"aes-256-cbc",
			derived.subarray(0, 32),
			derived.subarray(32, 48),
		);
		const plain = Buffer.concat([
			decipher.update(encrypted.subarray(16)),
			decipher.final(),
		]);
		const plainPath = stored.path?.replace(/\.enc$/, "") ?? "";
		writeFileSync(`${ROOT}/backups/smoke/${plainPath}`, plain);
		const { id: _id, ...copy } = stored;
		const [legacy] = await db
			.insert(backups)
			.values({
				...copy,
				path: plainPath,
				checksum: createHash("sha256").update(plain).digest("hex"),
				sizeBytes: plain.length,
				encryption: null,
				keyId: null,
				members: null,
				verifiedAt: null,
			})
			.returning();
		const { startVerifyBackup } = await import(
			"#/features/backups/restore.server.ts"
		);
		const verified = await startVerifyBackup(ctx.actor, legacy.id);
		await waitJob(verified.deploymentId);
		const [legacyAfter] = await db
			.select()
			.from(backups)
			.where(eq(backups.id, legacy.id));
		log(`plaintext archive ${plainPath}: verify ${legacyAfter.status}, verifiedAt ${legacyAfter.verifiedAt?.toISOString()}`);
		expect(legacyAfter.status).toBe("success");
		expect(legacyAfter.verifiedAt).not.toBeNull();
		// The encrypted one verifies too.
		const verifiedEnc = await startVerifyBackup(ctx.actor, stored.id);
		await waitJob(verifiedEnc.deploymentId);
		expect(
			(await db.select().from(backups).where(eq(backups.id, stored.id)))[0]
				.verifiedAt,
		).not.toBeNull();
		log("verify passed for the encrypted and the plaintext archive");

		// 7c. A corrupted archive: the drill fails on integrity, marks the
		// backup corrupt, and still leaves nothing behind.
		const archive = `${ROOT}/backups/smoke/${stored.path}`;
		const bytes = readFileSync(archive);
		bytes[Math.floor(bytes.length / 2)] ^= 0xff;
		writeFileSync(archive, bytes);
		const bad = await startBackupDrill(ctx.actor, { backupId: stored.id });
		const [badJob] = await db
			.select({ appId: deployments.appId })
			.from(deployments)
			.where(eq(deployments.id, bad.deploymentId));
		const badFolder = appFolderName("supabase", badJob.appId as string);
		projects.push(badFolder);
		await waitForJob(bad.deploymentId, 3000);
		const [badResult] = await db
			.select()
			.from(backupDrills)
			.where(eq(backupDrills.id, bad.drillId));
		const [corrupt] = await db
			.select()
			.from(backups)
			.where(eq(backups.id, stored.id));
		log(
			`corrupted archive: drill ${badResult.status} (${badResult.errorCode}), backup ${corrupt.status}`,
		);
		expect(badResult).toMatchObject({
			status: "failed",
			errorCode: "ARCHIVE_CORRUPT",
		});
		expect(corrupt.status).toBe("corrupt");
		expect(projectResources(badFolder)).toEqual({
			containers: [],
			volumes: [],
			networks: [],
		});
		expect(existsSync(`${hostPaths().apps}/${badFolder}`)).toBe(false);
		expect(
			await db.select({ id: apps.id }).from(apps).where(isNotNull(apps.drillId)),
		).toEqual([]);
		expect(identities(prod.folder)).toEqual(before.containers);
	});
});
