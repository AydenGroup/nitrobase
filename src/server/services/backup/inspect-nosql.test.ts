import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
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
	SQLITE_FILES_SCRIPT,
	sqliteFactsScript,
	stableCounts,
} from "./inspect-nosql";

const hex = (text: string) => Buffer.from(text, "utf8").toString("hex");

/** What REDIS_ACTUAL_SCRIPT prints (valkey-check-rdb 9.1.2 lines, prefixed). */
const redisOutput = (
	rdb: { keys: number; expires: number; gone: number } | null,
	/** null: `INFO keyspace` did not answer. */
	keyspace: string[] | null,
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
		...(keyspace ? ["KS", ...keyspace.map((line) => `K ${line}`)] : []),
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

	it("passes the snapshot's keys, already expired ones gone or not", () => {
		const snapshot = { keys: 5, expires: 2, gone: 2 };
		for (const loaded of [3, 4, 5]) {
			expect(
				compareRedis(
					redisOutput(snapshot, [`db0:keys=${loaded},expires=0`]),
				)[0],
			).toMatchObject({
				status: "passed",
				expected: { keys: 5 },
				actual: { keys: loaded },
			});
		}
	});

	// Short TTLs: the check-rdb run and the load are seconds apart, so any
	// key with a TTL may be expired on one side and counted on the other.
	it("keys with a TTL may be reclaimed or not yet; keys without one must all be there", () => {
		const snapshot = { keys: 10, expires: 2, gone: 0 };
		for (const loaded of [8, 9, 10]) {
			expect(
				compareRedis(redisOutput(snapshot, [`db0:keys=${loaded}`]))[0].status,
			).toBe("passed");
		}
		for (const loaded of [7, 11]) {
			expect(
				compareRedis(redisOutput(snapshot, [`db0:keys=${loaded}`]))[0],
			).toMatchObject({
				status: "failed",
				reason: { code: "DRILL_KEYS_MISMATCH" },
			});
		}
		// All keys short-lived: all of them may be gone.
		expect(
			compareRedis(
				redisOutput({ keys: 20, expires: 20, gone: 20 }, ["db0:keys=0"]),
			)[0].status,
		).toBe("passed");
		expect(
			compareRedis(redisOutput({ keys: 20, expires: 20, gone: 20 }, []))[0]
				.status,
		).toBe("passed");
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

	it("an unanswered INFO keyspace is unreadable, never 0 keys", () => {
		expect(
			compareRedis(redisOutput({ keys: 4, expires: 0, gone: 0 }, null))[0],
		).toMatchObject({
			status: "failed",
			reason: { code: "DRILL_INSPECT_UNREADABLE" },
		});
		expect(
			compareRedis(redisOutput({ keys: 0, expires: 0, gone: 0 }, []))[0],
		).toMatchObject({ status: "passed", actual: { keys: 0 } });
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

	it("TTL collections: recorded at backup time, fewer documents later pass", () => {
		expect(
			parseMongoCounts(
				[
					`${line("app", "sessions", 40)} ttl`,
					line("app", "users", 3),
					"END",
				].join("\n"),
			),
		).toEqual([
			{ scope: "app", name: "sessions", count: 40, ttl: true },
			{ scope: "app", name: "users", count: 3 },
		]);
		const withTtl = {
			method: "estimated" as const,
			items: [
				{ scope: "app", name: "sessions", count: 40, ttl: true },
				{ scope: "app", name: "users", count: 3 },
			],
			changed: [],
		};
		const statuses = (sessions: number, users: number) =>
			compareMongo(
				[
					line("app", "sessions", sessions),
					line("app", "users", users),
					"END",
				].join("\n"),
				withTtl,
			).map((check) => check.status);
		// The copy's TTL monitor removed what expired since the backup.
		expect(statuses(31, 3)).toEqual(["passed", "passed"]);
		expect(statuses(0, 3)).toEqual(["passed", "passed"]);
		// More than at backup time, or a collection without a TTL short: failed.
		expect(statuses(41, 3)).toEqual(["failed", "passed"]);
		expect(statuses(40, 2)).toEqual(["passed", "failed"]);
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

	it("virtual tables are skipped; a table that cannot be counted fails alone", () => {
		const dump = [
			`T ${hex("users")} 2`,
			`V ${hex("docs_fts")}`,
			`T ${hex("broken")} 4`,
			`E ${hex("source_err")}`,
			`U ${hex("line\nbreak")}`,
			"I ok",
			"END",
		].join("\n");
		const copy = [
			`T ${hex("users")} 2`,
			`V ${hex("docs_fts")}`,
			`E ${hex("broken")}`,
			`T ${hex("source_err")} 7`,
			"I ok",
			"END",
		].join("\n");
		expect(
			compareSqlite(dump, copy).map((check) => [
				check.name,
				check.status,
				check.reason?.code,
			]),
		).toEqual([
			["integrity", "passed", undefined],
			["users", "passed", undefined],
			["docs_fts", "skipped", "DRILL_SQLITE_VIRTUAL_TABLE"],
			["broken", "failed", "DRILL_SQLITE_TABLE_UNREADABLE"],
			["source_err", "skipped", "DRILL_SQLITE_TABLE_UNREADABLE"],
			["line\nbreak", "skipped", "DRILL_SQLITE_TABLE_NAME"],
		]);
	});

	it("no sqlite3 binary: skipped, never failed", () => {
		expect(compareSqlite("MISSING\nEND", "MISSING\nEND")).toEqual([
			{
				kind: "database",
				name: "sqlite",
				status: "skipped",
				reason: { code: "DRILL_SQLITE_UNAVAILABLE", params: {}, text: null },
			},
		]);
		expect(
			parseSqliteFiles(
				[`M ${hex("data.db")}`, `W ${hex("wal.db")}`, "END"].join("\n"),
				"pb_data",
			)?.map((check) => [check.name, check.status, check.reason?.code]),
		).toEqual([
			["pb_data/data.db", "skipped", "DRILL_SQLITE_UNAVAILABLE"],
			["pb_data/wal.db", "skipped", "DRILL_SQLITE_WAL_COPY"],
		]);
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
					[
						"-c",
						sqliteFactsScript('"$2"', { wal: true }),
						"sh",
						file,
						"sqlite3",
					],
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

	const hasSqlite = spawnSync("sh", ["-c", "command -v sqlite3"]).status === 0;
	const sqlite = (file: string, ...commands: string[]) => {
		const made = spawnSync("sqlite3", [file, ...commands], {
			encoding: "utf8",
		});
		expect(made.stderr).toBe("");
		expect(made.status).toBe(0);
	};
	/** A WAL database whose rows are only in its `-wal` (not checkpointed). */
	const walOnly = (file: string) =>
		sqlite(
			file,
			"PRAGMA journal_mode=wal;",
			".dbconfig no_ckpt_on_close on",
			"CREATE TABLE t (x); INSERT INTO t VALUES (1), (2), (3);",
		);
	const runFacts = (file: string, wal: boolean, bin = "sqlite3") =>
		spawnSync(
			"sh",
			["-c", sqliteFactsScript('"$2"', { wal }), "sh", file, bin],
			{
				encoding: "utf8",
			},
		);

	it.skipIf(!hasSqlite)(
		"a virtual table whose module is missing does not stop the others",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "bh3-sqlite-"));
			try {
				const file = join(dir, "app.db");
				sqlite(
					file,
					".dbconfig defensive off",
					`CREATE TABLE users (id INTEGER); INSERT INTO users VALUES (1), (2);
					 CREATE TABLE sqlitex (a); INSERT INTO sqlitex VALUES (1);
					 PRAGMA writable_schema = ON;
					 INSERT INTO sqlite_master (type, name, tbl_name, rootpage, sql)
					   VALUES ('table', 'vec', 'vec', 0, 'CREATE VIRTUAL TABLE vec USING vec0(x)');`,
				);
				const run = runFacts(file, false);
				expect(run.status).toBe(0);
				expect(
					compareSqlite(run.stdout, run.stdout).map((check) => [
						check.name,
						check.status,
						check.reason?.code,
					]),
				).toEqual([
					["integrity", "passed", undefined],
					// `sqlite\_%` with ESCAPE: `sqlitex` is an app table.
					["sqlitex", "passed", undefined],
					["users", "passed", undefined],
					["vec", "skipped", "DRILL_SQLITE_VIRTUAL_TABLE"],
				]);
				expect(runFacts(file, false, "no-such-sqlite3").stdout).toBe(
					"MISSING\nEND\n",
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!hasSqlite)(
		"a WAL database is read with its -wal, from a copy (nothing written beside it)",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "bh3-sqlite-"));
			try {
				const file = join(dir, "app.db");
				walOnly(file);
				const before = readdirSync(dir).sort();
				expect(before).toEqual(["app.db", "app.db-shm", "app.db-wal"]);
				// Immutable alone misses the table (it is only in the WAL).
				expect(runFacts(file, false).stdout).not.toContain(
					`T ${hex("t").toUpperCase()}`,
				);
				const run = runFacts(file, true);
				expect(run.status).toBe(0);
				expect(compareSqlite(run.stdout, run.stdout)).toEqual([
					{ kind: "database", name: "integrity", status: "passed" },
					{
						kind: "table",
						name: "t",
						status: "passed",
						expected: { rows: 3 },
						actual: { rows: 3 },
					},
				]);
				expect(readdirSync(dir).sort()).toEqual(before);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!hasSqlite)(
		"restored folders: WAL files are checked from a copy, others immutable",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "bh3-sqlite-"));
			try {
				walOnly(join(dir, "wal?.db"));
				sqlite(
					join(dir, "plain.db"),
					"CREATE TABLE t (x); INSERT INTO t VALUES (1);",
				);
				sqlite(join(dir, "odd%.db"), "CREATE TABLE t (x);");
				const before = readdirSync(dir).sort();
				const run = spawnSync(
					"sh",
					["-c", SQLITE_FILES_SCRIPT.replaceAll("/dst", dir)],
					{ encoding: "utf8" },
				);
				expect(run.status).toBe(0);
				expect(
					parseSqliteFiles(run.stdout, "data")?.map((check) => [
						check.name,
						check.status,
					]),
				).toEqual([
					["data/odd%.db", "skipped"],
					["data/plain.db", "passed"],
					// A `?` in the path is fine once copied.
					["data/wal?.db", "passed"],
				]);
				expect(readdirSync(dir).sort()).toEqual(before);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);
});
