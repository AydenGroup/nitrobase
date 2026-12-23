import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DrillCheck } from "#/config/backup-drill.ts";
import { sleep } from "#/libs/async.ts";
import {
	docker,
	jobLog,
	KEEP,
	P,
	removeEverything,
	seedPanel,
	startPanelDatabase,
	waitJob,
} from "./harness";

/**
 * Restore drills of MariaDB, Valkey, MongoDB database apps and of a
 * PocketBase app (SQLite files in a backed-up folder), through the panel's
 * own code on this machine's Docker, backups in the server folder:
 *
 * - MariaDB: exact row counts read from the dump's extended INSERTs, with
 *   strings that look like tuples (`),(`, quotes, backslashes);
 * - Valkey: keys of the restored RDB (check-rdb) vs keys loaded, over
 *   two numbered databases and keys with a TTL;
 * - MongoDB: per-collection counts recorded around the dump vs the
 *   restored copy, and a drill that must fail when the recorded count is
 *   wrong;
 * - PocketBase: PRAGMA integrity_check of pb_data's SQLite files.
 *
 * Run it alone: `SMOKE_PREFIX=bh3-smoke scripts/smoke/restore-drill/run.sh engine-drills`.
 * ENGINES=mariadb,valkey,mongodb,pocketbase picks a subset.
 */

type Ctx = Awaited<ReturnType<typeof seedPanel>>;
let ctx: Ctx;
const apps: { id: string; folder: string }[] = [];
const ENGINES = (
	process.env.ENGINES || "mariadb,valkey,mongodb,pocketbase"
).split(",");
const started = Date.now();
const log = (text: string) =>
	console.log(`[${P} ${Math.round((Date.now() - started) / 1000)}s] ${text}`);

beforeAll(async () => {
	log("panel database and migrations");
	await startPanelDatabase();
	ctx = await seedPanel();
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
		await removeEverything(apps.map((app) => app.folder));
	}
});

/** `sh -c` in the app's database container (secrets stay in its env). */
function inDb(folder: string, script: string, input?: string): string {
	return docker(
		[
			"exec",
			...(input !== undefined ? ["-i"] : []),
			`${folder}-db`,
			"sh",
			"-c",
			script,
		],
		input !== undefined ? { input } : undefined,
	);
}

async function until(what: string, check: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 90; attempt++) {
		if (check()) return;
		await sleep(1000);
	}
	throw new Error(`timed out waiting for ${what}`);
}

async function createDb(engine: string, version: string) {
	const { createDatabase } = await import(
		"#/features/databases/databases.server.ts"
	);
	const { db } = await import("#/db/index.ts");
	const { apps: appsTable } = await import("#/db/schema/apps.ts");
	const { eq } = await import("drizzle-orm");
	const created = await createDatabase(ctx.actor, {
		serverId: ctx.server.id,
		name: `Drill ${engine}`,
		engine,
		version,
	} as never);
	const [row] = await db
		.select()
		.from(appsTable)
		.where(eq(appsTable.id, created.appId));
	apps.push({ id: row.id, folder: row.folder });
	await waitJob(created.deploymentId);
	return row;
}

/** Back up to the server folder, drill that backup; the drill row and log. */
async function backupAndDrill(appId: string) {
	const { startAppBackup } = await import("#/features/backups/jobs.server.ts");
	const { startBackupDrill } = await import(
		"#/features/backups/drill.server.ts"
	);
	const { waitForJob } = await import(
		"#/features/deployments/deployments.server.ts"
	);
	const { db } = await import("#/db/index.ts");
	const { backupDrills, backups } = await import("#/db/schema/backups.ts");
	const { eq } = await import("drizzle-orm");
	const job = await startAppBackup(ctx.actor, {
		appId,
		destinationId: ctx.destination.id,
	});
	await waitJob(job.deploymentId);
	const [backup] = await db
		.select()
		.from(backups)
		.where(eq(backups.deploymentId, job.deploymentId));
	const drill = await drillOf(backup.id);
	return { backup, backupLog: await jobLog(job.deploymentId), ...drill };

	async function drillOf(backupId: string) {
		const started = await startBackupDrill(ctx.actor, { backupId });
		await waitForJob(started.deploymentId, 2000);
		const [row] = await db
			.select()
			.from(backupDrills)
			.where(eq(backupDrills.id, started.drillId));
		return { drill: row, drillLog: await jobLog(started.deploymentId) };
	}
}

async function drillAgain(backupId: string) {
	const { startBackupDrill } = await import(
		"#/features/backups/drill.server.ts"
	);
	const { waitForJob } = await import(
		"#/features/deployments/deployments.server.ts"
	);
	const { db } = await import("#/db/index.ts");
	const { backupDrills } = await import("#/db/schema/backups.ts");
	const { eq } = await import("drizzle-orm");
	const started = await startBackupDrill(ctx.actor, { backupId });
	await waitForJob(started.deploymentId, 2000);
	const [row] = await db
		.select()
		.from(backupDrills)
		.where(eq(backupDrills.id, started.drillId));
	return { drill: row, drillLog: await jobLog(started.deploymentId) };
}

const summary = (checks: DrillCheck[]) =>
	checks
		.filter((check) => check.kind !== "archive")
		.map(
			(check) =>
				`${check.kind} ${check.scope ? `${check.scope}.` : ""}${check.name}: ${check.status} ${JSON.stringify(check.expected ?? {})} -> ${JSON.stringify(check.actual ?? {})}${check.reason ? ` (${check.reason.code})` : ""}`,
		)
		.join("\n");

describe("engine restore drills", () => {
	it.runIf(ENGINES.includes("mariadb"))(
		"MariaDB: exact row counts from extended INSERTs",
		async () => {
			const row = await createDb("mariadb", "11.8.9");
			const sql = (statement: string) =>
				inDb(
					row.folder,
					'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb -uroot -N -B',
					statement,
				);
			await until("mariadb", () => {
				try {
					return sql("SELECT 1;") === "1";
				} catch {
					return false;
				}
			});
			// 3000 rows of ~1 KB: several extended INSERT lines; strings
			// that look like tuple boundaries, quotes and backslashes.
			sql(String.raw`CREATE DATABASE shop;
USE shop;
CREATE TABLE shop.items (id INT PRIMARY KEY, note TEXT, pad TEXT);
INSERT INTO shop.items SELECT seq, CONCAT('x),(y \' \\ ''q'' ', seq, '),('), REPEAT('z', 1000) FROM seq_1_to_3000;
CREATE TABLE shop.empty (id INT);
CREATE TABLE shop.` + "`we``ird (t)`" + String.raw` (id INT, s VARCHAR(20));
INSERT INTO shop.` + "`we``ird (t)`" + String.raw` VALUES (1, '),('), (2, '\\'), (3, NULL);`);
			const { backup, backupLog, drill, drillLog } = await backupAndDrill(
				row.id,
			);
			log(`mariadb backup ${backup.path} ${backup.sizeBytes} B`);
			log(`mariadb drill ${drill.status}:\n${summary(drill.checks ?? [])}`);
			if (drill.status !== "passed") throw new Error(drillLog);
			expect(backupLog).toContain("Backup stored as");
			const tables = (drill.checks ?? []).filter((c) => c.kind === "table");
			const byName = Object.fromEntries(tables.map((c) => [c.name, c]));
			expect(byName["shop.items"]).toMatchObject({
				status: "passed",
				expected: { rows: 3000 },
				actual: { rows: 3000 },
			});
			expect(byName["shop.empty"]).toMatchObject({
				status: "passed",
				expected: { rows: 0 },
			});
			expect(byName["shop.we`ird (t)"]).toMatchObject({
				status: "passed",
				expected: { rows: 3 },
				actual: { rows: 3 },
			});
		},
	);

	it.runIf(ENGINES.includes("valkey"))(
		"Valkey: keys of the RDB vs keys loaded",
		async () => {
			const row = await createDb("valkey", "9.1.2");
			const cli = (commands: string) =>
				inDb(
					row.folder,
					'VALKEYCLI_AUTH="$VALKEY_PASSWORD" exec valkey-cli --no-auth-warning "$@"',
					commands,
				);
			await until("valkey", () => {
				try {
					return cli("PING\n").includes("PONG");
				} catch {
					return false;
				}
			});
			const lines = [
				...Array.from({ length: 1500 }, (_, i) => `SET k${i} v${i}`),
				...Array.from({ length: 20 }, (_, i) => `SET ttl${i} x EX 86400`),
				// Short-lived: in the snapshot, expired (reclaimed or not) by
				// the time the drill's server counts its keys.
				...Array.from({ length: 30 }, (_, i) => `SET short${i} x EX 12`),
				"SELECT 2",
				...Array.from({ length: 250 }, (_, i) => `HSET h${i} f ${i}`),
			];
			cli(`${lines.join("\n")}\n`);
			const keyspace = cli("INFO keyspace\n");
			log(`valkey keyspace: ${keyspace.replace(/\s+/g, " ")}`);
			const { drill, drillLog } = await backupAndDrill(row.id);
			log(`valkey drill ${drill.status}:\n${summary(drill.checks ?? [])}`);
			if (drill.status !== "passed") throw new Error(drillLog);
			const keys = (drill.checks ?? []).find(
				(c) => c.kind === "database" && c.name === "keys",
			);
			expect(keys).toMatchObject({ status: "passed" });
			// 1770 keys without a short TTL must all be there; the 30 others
			// may or may not be.
			const loaded = keys?.actual?.keys ?? -1;
			expect(loaded).toBeGreaterThanOrEqual(1770);
			expect(loaded).toBeLessThanOrEqual(1800);
		},
	);

	it.runIf(ENGINES.includes("mongodb"))(
		"MongoDB: per-collection counts recorded around the dump",
		async () => {
			const row = await createDb("mongodb", "8.0.32");
			const mongosh = (script: string) =>
				inDb(
					row.folder,
					'exec mongosh --quiet --norc --host 127.0.0.1 -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --eval "$(cat)"',
					script,
				);
			await until("mongodb", () => {
				try {
					return mongosh("print(db.adminCommand({ping: 1}).ok)") === "1";
				} catch {
					return false;
				}
			});
			mongosh(`
const app = db.getSiblingDB("app");
app.items.insertMany(Array.from({ length: 3000 }, (_, i) => ({ i, s: "),(" })));
app.getCollection("we ird").insertMany([{ a: 1 }, { a: 2 }]);
app.createView("v", "items", [{ $match: { i: { $lt: 5 } } }]);
app.sessions.createIndex({ at: 1 }, { expireAfterSeconds: 0 });
app.sessions.insertMany(Array.from({ length: 50 }, () => ({ at: new Date(Date.now() + 3600000) })));
db.getSiblingDB("other").small.insertOne({ x: 1 });
print("seeded");`);
			const { backup, backupLog, drill, drillLog } = await backupAndDrill(
				row.id,
			);
			const counts = backup.members?.find((m) => m.kind === "db")?.counts;
			log(`mongodb recorded counts: ${JSON.stringify(counts)}`);
			log(`mongodb drill ${drill.status}:\n${summary(drill.checks ?? [])}`);
			if (drill.status !== "passed") throw new Error(drillLog);
			expect(backupLog).toContain("Counted 4 collections around the dump");
			expect(counts).toMatchObject({ method: "estimated", changed: [] });
			const collections = (drill.checks ?? []).filter(
				(c) => c.kind === "collection",
			);
			expect(
				collections.map((c) => [c.scope, c.name, c.status, c.actual?.documents]),
			).toEqual(
				expect.arrayContaining([
					["app", "items", "passed", 3000],
					["app", "we ird", "passed", 2],
					["other", "small", "passed", 1],
					["app", "sessions", "passed", 50],
				]),
			);
			expect(collections).toHaveLength(4);
			expect(counts?.items).toEqual(
				expect.arrayContaining([
					{ scope: "app", name: "sessions", count: 50, ttl: true },
					{ scope: "app", name: "items", count: 3000 },
				]),
			);

			// A recorded count that does not match: the drill fails.
			const { db } = await import("#/db/index.ts");
			const { backups } = await import("#/db/schema/backups.ts");
			const { eq } = await import("drizzle-orm");
			await db
				.update(backups)
				.set({
					members: (backup.members ?? []).map((member) =>
						member.kind === "db" && member.counts
							? {
									...member,
									counts: {
										...member.counts,
										// items: one more than restored (fails);
										// sessions (TTL): ten more, as if ten
										// expired since the backup (passes).
										items: member.counts.items.map((item) =>
											item.name === "items"
												? { ...item, count: 3001 }
												: item.name === "sessions"
													? { ...item, count: 60 }
													: item,
										),
									},
								}
							: member,
					),
				})
				.where(eq(backups.id, backup.id));
			const again = await drillAgain(backup.id);
			log(
				`mongodb drill with a wrong recorded count: ${again.drill.status}\n${summary(again.drill.checks ?? [])}`,
			);
			expect(again.drill.status).toBe("failed");
			expect(
				(again.drill.checks ?? []).find((c) => c.name === "items"),
			).toMatchObject({
				status: "failed",
				expected: { documents: 3001 },
				actual: { documents: 3000 },
				reason: { code: "DRILL_DOCUMENTS_MISMATCH" },
			});
			expect(
				(again.drill.checks ?? []).find((c) => c.name === "sessions"),
			).toMatchObject({
				status: "passed",
				expected: { documents: 60 },
				actual: { documents: 50 },
			});
		},
	);

	it.runIf(ENGINES.includes("pocketbase"))(
		"PocketBase: SQLite integrity of pb_data",
		async () => {
			const { createAndDeployApp } = await import(
				"#/features/apps/app-jobs.server.ts"
			);
			const { db } = await import("#/db/index.ts");
			const { apps: appsTable } = await import("#/db/schema/apps.ts");
			const { eq } = await import("drizzle-orm");
			const created = await createAndDeployApp(ctx.actor, {
				templateId: "pocketbase",
				serverId: ctx.server.id,
				name: "Drill PocketBase",
				domain: `${P}-pb.test`,
				inputs: {},
				acknowledged: true,
			} as never);
			const [row] = await db
				.select()
				.from(appsTable)
				.where(eq(appsTable.id, created.appId));
			apps.push({ id: row.id, folder: row.folder });
			await waitJob(created.deploymentId);
			log(`pocketbase ${row.folder} (${row.version}) deployed`);
			const { drill, drillLog } = await backupAndDrill(row.id);
			log(`pocketbase drill ${drill.status}:\n${summary(drill.checks ?? [])}`);
			if (drill.status !== "passed") throw new Error(drillLog);
			const sqlite = (drill.checks ?? []).filter(
				(c) => c.kind === "database" && c.name.startsWith("pb_data/"),
			);
			expect(sqlite.map((c) => [c.name, c.status])).toEqual(
				expect.arrayContaining([
					["pb_data/data.db", "passed"],
					["pb_data/auxiliary.db", "passed"],
				]),
			);
			expect(drillLog).toContain("Checked the integrity of");
			// The image the template built for this smoke.
			spawnSync("docker", ["image", "rm", `nitrobase/pocketbase:${row.version?.replace(/^v/, "")}`]);
		},
	);
});
