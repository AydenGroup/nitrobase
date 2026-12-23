import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	compareMongo,
	compareRedis,
	compareSqlite,
	parseMongoCounts,
	parseRedisActual,
	parseSqliteFiles,
	sqliteFactsScript,
	stableCounts,
} from "./inspect-nosql";

const hex = (text: string) => Buffer.from(text, "utf8").toString("hex");

/** What REDIS_ACTUAL_SCRIPT prints (valkey-check-rdb 9.1.2 lines, prefixed). */
const redisOutput = (
	rdb: { keys: number; expires: number; gone: number } | null,
	keyspace: string[],
) =>
	[
		...(rdb
			? [
					"R [offset 206] \\o/ RDB looks OK! \\o/",
					`R [info] ${rdb.keys} keys read`,
					`R [info] ${rdb.expires} expires`,
					`R [info] ${rdb.gone} already expired`,
					"R [info] 0 functions",
				]
			: []),
		...keyspace.map((line) => `K ${line}`),
		"END",
	].join("\n");

describe("valkey / redis keys", () => {
	it("sums keys over numbered databases", () => {
		expect(
			parseRedisActual(
				redisOutput({ keys: 3, expires: 1, gone: 0 }, [
					"db0:keys=2,expires=1,avg_ttl=998069,keys_with_volatile_items=0",
					"db3:keys=1,expires=0,avg_ttl=0,keys_with_volatile_items=0",
				]),
			),
		).toEqual({ rdb: { keys: 3, expires: 1, alreadyExpired: 0 }, keys: 3 });
	});

	it("passes the snapshot's keys, already expired ones left out", () => {
		const [check] = compareRedis(
			redisOutput({ keys: 5, expires: 2, gone: 2 }, ["db0:keys=3,expires=0"]),
		);
		expect(check).toMatchObject({
			status: "passed",
			expected: { keys: 3 },
			actual: { keys: 3 },
		});
	});

	it("tolerates keys with a TTL expiring during the drill, not more", () => {
		const snapshot = { keys: 10, expires: 2, gone: 0 };
		expect(compareRedis(redisOutput(snapshot, ["db0:keys=8"]))[0].status).toBe(
			"passed",
		);
		expect(
			compareRedis(redisOutput(snapshot, ["db0:keys=7"]))[0],
		).toMatchObject({
			status: "failed",
			reason: { code: "DRILL_KEYS_MISMATCH" },
		});
	});

	it("fails an empty server when the snapshot had keys", () => {
		expect(
			compareRedis(redisOutput({ keys: 4, expires: 0, gone: 0 }, []))[0],
		).toMatchObject({
			status: "failed",
			expected: { keys: 4 },
			actual: { keys: 0 },
		});
	});

	it("without a check tool: loaded keys, not compared; no output: failed", () => {
		expect(compareRedis(redisOutput(null, ["db0:keys=4"]))[0]).toMatchObject({
			status: "skipped",
			actual: { keys: 4 },
			reason: { code: "DRILL_RDB_UNREADABLE" },
		});
		expect(compareRedis("")[0]).toMatchObject({
			status: "failed",
			reason: { code: "DRILL_INSPECT_UNREADABLE" },
		});
	});
});

describe("mongodb documents", () => {
	const line = (db: string, coll: string, count: number) =>
		`C ${hex(db)} ${hex(coll)} ${count}`;

	it("reads counts only from a complete list", () => {
		const output = [line("app", "users", 3), line("app", "we ird", 0), "END"];
		expect(parseMongoCounts(output.join("\n"))).toEqual([
			{ scope: "app", name: "users", count: 3 },
			{ scope: "app", name: "we ird", count: 0 },
		]);
		expect(parseMongoCounts(output.slice(0, 2).join("\n"))).toBeNull();
	});

	it("keeps what did not change around the dump", () => {
		expect(
			stableCounts(
				"estimated",
				[
					{ scope: "app", name: "a", count: 1 },
					{ scope: "app", name: "b", count: 5 },
					{ scope: "app", name: "dropped", count: 2 },
				],
				[
					{ scope: "app", name: "a", count: 1 },
					{ scope: "app", name: "b", count: 6 },
					{ scope: "app", name: "new", count: 1 },
				],
			),
		).toEqual({
			method: "estimated",
			items: [{ scope: "app", name: "a", count: 1 }],
			changed: [
				{ scope: "app", name: "b" },
				{ scope: "app", name: "new" },
				{ scope: "app", name: "dropped" },
			],
		});
	});

	const captured = {
		method: "estimated" as const,
		items: [
			{ scope: "app", name: "users", count: 3 },
			{ scope: "app", name: "orders", count: 1000 },
			{ scope: "shop", name: "gone", count: 1 },
		],
		changed: [{ scope: "app", name: "events" }],
	};

	it("compares each collection with the counts stored with the backup", () => {
		const checks = compareMongo(
			[
				line("app", "users", 3),
				line("app", "orders", 999),
				line("app", "events", 12),
				"END",
			].join("\n"),
			captured,
		);
		expect(
			checks.map((check) => [
				check.scope,
				check.name,
				check.status,
				check.reason?.code,
			]),
		).toEqual([
			["app", "users", "passed", undefined],
			["app", "orders", "failed", "DRILL_DOCUMENTS_MISMATCH"],
			["shop", "gone", "failed", "DRILL_COLLECTION_MISSING"],
			["app", "events", "skipped", "DRILL_CHANGED_DURING_BACKUP"],
		]);
		expect(checks.every((check) => check.kind === "collection")).toBe(true);
		expect(checks[1]).toMatchObject({
			expected: { documents: 1000 },
			actual: { documents: 999 },
		});
	});

	it("an older backup without counts: presence only", () => {
		expect(
			compareMongo(
				[line("app", "users", 3), line("app", "x", 2), "END"].join("\n"),
				null,
			),
		).toEqual([
			{
				kind: "database",
				name: "collections",
				status: "skipped",
				actual: { documents: 5 },
				reason: {
					code: "DRILL_NO_SOURCE_COUNTS",
					params: { count: 2 },
					text: null,
				},
			},
		]);
	});

	it("an unreadable restore fails", () => {
		expect(
			compareMongo("MongoServerError: auth failed", captured)[0],
		).toMatchObject({
			status: "failed",
			reason: { code: "DRILL_INSPECT_UNREADABLE" },
		});
	});
});

describe("sqlite", () => {
	const facts = (tables: [string, number][], integrity: string[]) =>
		[
			...tables.map(([name, rows]) => `T ${hex(name).toUpperCase()} ${rows}`),
			...integrity.map((line) => `I ${line}`),
			"END",
		].join("\n");

	it("compares rows of the dump file and requires integrity ok", () => {
		const dump = facts(
			[
				["users", 2],
				['we"ird', 1],
			],
			["ok"],
		);
		expect(
			compareSqlite(
				dump,
				facts(
					[
						["users", 2],
						['we"ird', 1],
					],
					["ok"],
				),
			).map((check) => check.status),
		).toEqual(["passed", "passed", "passed"]);
		const broken = compareSqlite(
			dump,
			facts(
				[["users", 1]],
				[
					"*** in database main ***",
					"Page 3: btreeInitPage() returns error code 11",
				],
			),
		);
		expect(broken.map((check) => [check.name, check.status])).toEqual([
			["integrity", "failed"],
			["users", "failed"],
			['we"ird', "failed"],
		]);
		expect(broken[0].reason).toMatchObject({
			code: "DRILL_SQLITE_INTEGRITY",
			params: {
				detail:
					"*** in database main ***; Page 3: btreeInitPage() returns error code 11",
			},
		});
	});

	it("integrity of SQLite files found in a restored folder", () => {
		expect(
			parseSqliteFiles(
				[
					`S ${hex("data.db")}`,
					"I ok",
					`S ${hex("aux/x.db")}`,
					"I row 3 missing from index",
					`N ${hex("odd?.db")}`,
					"END",
				].join("\n"),
				"pb_data",
			)?.map((check) => [check.name, check.status]),
		).toEqual([
			["pb_data/data.db", "passed"],
			["pb_data/aux/x.db", "failed"],
			["pb_data/odd?.db", "skipped"],
		]);
		expect(parseSqliteFiles("", "pb_data")).toBeNull();
		expect(parseSqliteFiles("END", "pb_data")).toEqual([]);
	});

	it.skipIf(spawnSync("sh", ["-c", "command -v sqlite3"]).status !== 0)(
		"the facts script counts every table of a real file (quoted names too)",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "bh3-sqlite-"));
			try {
				const file = join(dir, "app.db");
				const made = spawnSync("sqlite3", [
					file,
					`CREATE TABLE users (id INTEGER); INSERT INTO users VALUES (1), (2);
					 CREATE TABLE "we""ird t" (x); INSERT INTO "we""ird t" VALUES ('),(');
					 CREATE TABLE empty (x);`,
				]);
				expect(made.status).toBe(0);
				const run = spawnSync(
					"sh",
					["-c", sqliteFactsScript('"$2"'), "sh", file, "sqlite3"],
					{ encoding: "utf8" },
				);
				expect(run.stderr).toBe("");
				expect(run.status).toBe(0);
				expect(compareSqlite(run.stdout, run.stdout)).toEqual([
					{ kind: "database", name: "integrity", status: "passed" },
					{
						kind: "table",
						name: "empty",
						status: "passed",
						expected: { rows: 0 },
						actual: { rows: 0 },
					},
					{
						kind: "table",
						name: "users",
						status: "passed",
						expected: { rows: 2 },
						actual: { rows: 2 },
					},
					{
						kind: "table",
						name: 'we"ird t',
						status: "passed",
						expected: { rows: 1 },
						actual: { rows: 1 },
					},
				]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);
});
