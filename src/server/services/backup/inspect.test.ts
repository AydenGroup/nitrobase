import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { databaseStrategies } from "./db-strategies";
import {
	compareTables,
	MYSQL_EXPECTED_SCRIPT,
	parseMysqlActual,
	parseMysqlExpected,
	parsePostgresActual,
	parsePostgresExpected,
	readQualifiedName,
} from "./inspect";
import { postgresStrategy } from "./strategy";

const fixture = (name: string) =>
	fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url));
const hex = (text: string) => Buffer.from(text, "utf8").toString("hex");
const row = (db: string, schema: string, table: string, rows: number) =>
	`${hex(db)} ${hex(schema)} ${hex(table)} ${rows}`;

describe("readQualifiedName", () => {
	it("unquotes SQL identifiers, doubled quotes included", () => {
		expect(readQualifiedName('"public"."Mixed ""Case"" t" ("a")', '"')).toEqual(
			{ parts: ["public", 'Mixed "Case" t'], rest: ' ("a")' },
		);
		expect(readQualifiedName("public.t  FROM stdin;", '"')).toEqual({
			parts: ["public", "t"],
			rest: "  FROM stdin;",
		});
		expect(readQualifiedName('"a.b"."c"', '"')?.parts).toEqual(["a.b", "c"]);
	});

	it("unquotes MySQL identifiers", () => {
		expect(readQualifiedName("`we``ird` VALUES", "`")?.parts).toEqual([
			"we`ird",
		]);
	});

	it("refuses an unterminated quote", () => {
		expect(readQualifiedName('"open', '"')).toBeNull();
	});
});

describe("postgres dump facts", () => {
	// What the awk script prints for a cluster dump.
	const expected = [
		'D "postgres"',
		'D "app"',
		'C 2 "public"."users" ("id", "name") FROM stdin;',
		'C 0 "public"."empty" ("id") FROM stdin;',
		'C 3 "Sales"."Mixed ""Case""" ("id") FROM stdin;',
		'D "other"',
		'C 1 "public"."users" ("id") FROM stdin;',
	].join("\n");

	it("counts rows per database, schema and table", () => {
		const parsed = parsePostgresExpected(expected, "postgres");
		expect(parsed.complete).toBe(true);
		expect(parsed.tables).toEqual([
			{ db: "app", schema: "public", table: "users", rows: 2 },
			{ db: "app", schema: "public", table: "empty", rows: 0 },
			{ db: "app", schema: "Sales", table: 'Mixed "Case"', rows: 3 },
			{ db: "other", schema: "public", table: "users", rows: 1 },
		]);
	});

	it("uses the configured database without \\connect (database mode)", () => {
		const parsed = parsePostgresExpected(
			'C 4 "public"."t" ("a") FROM stdin;',
			"n8n",
		);
		expect(parsed.tables[0]).toMatchObject({ db: "n8n", rows: 4 });
	});

	it("marks tables after an unreadable \\connect as unknown", () => {
		const parsed = parsePostgresExpected(
			"D -reuse-previous=on \"dbname='x'\"\nC 1 public.t (a) FROM stdin;",
			"postgres",
		);
		expect(parsed.tables[0].db).toBeNull();
		const checks = compareTables(parsed, new Map(), { scoped: true });
		expect(checks[0]).toMatchObject({
			status: "skipped",
			reason: { code: "DRILL_DUMP_UNPARSED" },
		});
	});

	it("flags a dump that ends inside a COPY", () => {
		const parsed = parsePostgresExpected("U", "postgres");
		expect(parsed.complete).toBe(false);
		expect(compareTables(parsed, new Map(), { scoped: true })).toEqual([
			expect.objectContaining({ kind: "database", status: "warning" }),
		]);
	});

	it("passes when every dumped table has its rows, ignoring extra tables", () => {
		const actual = parsePostgresActual(
			[
				row("app", "public", "users", 2),
				row("app", "public", "empty", 0),
				row("app", "Sales", 'Mixed "Case"', 3),
				row("other", "public", "users", 1),
				row("app", "extensions", "created_by_image", 9),
			].join("\n"),
		);
		const checks = compareTables(
			parsePostgresExpected(expected, "postgres"),
			actual,
			{ scoped: true },
		);
		expect(checks.map((check) => check.status)).toEqual([
			"passed",
			"passed",
			"passed",
			"passed",
		]);
		expect(checks[0]).toMatchObject({
			kind: "table",
			name: "public.users",
			scope: "app",
			expected: { rows: 2 },
			actual: { rows: 2 },
		});
	});

	it("fails a missing table and a row count mismatch", () => {
		const actual = parsePostgresActual(
			[row("app", "public", "users", 1), row("app", "public", "empty", 0)].join(
				"\n",
			),
		);
		const checks = compareTables(
			parsePostgresExpected(expected, "postgres"),
			actual,
			{ scoped: true },
		);
		expect(checks[0]).toMatchObject({
			status: "failed",
			reason: { code: "DRILL_ROWS_MISMATCH" },
		});
		expect(checks[2]).toMatchObject({
			status: "failed",
			reason: { code: "DRILL_TABLE_MISSING" },
		});
	});

	it("ignores actual lines that are not hex", () => {
		expect(parsePostgresActual("zz 00 00 1\nnot a line").size).toBe(0);
	});
});

describe("mysql dump facts", () => {
	const expected = [
		"U USE `shop`;",
		"T CREATE TABLE `orders` (",
		"R 3 `orders`",
		"R 2 `orders`",
		"T CREATE TABLE `empty` (",
		"T CREATE TABLE IF NOT EXISTS `we``ird` (",
		"R 1 `we``ird`",
		"T CREATE TABLE `odd` (",
		"R 4 `odd`",
		"X `odd`",
		"U USE `mysql`;",
		"T CREATE TABLE `user` (",
		"R 2 `user`",
	].join("\n");

	it("counts rows per table; an uncounted line falls back to has rows", () => {
		expect(parseMysqlExpected(expected).tables).toEqual([
			{ db: "shop", schema: "shop", table: "orders", rows: 5 },
			{ db: "shop", schema: "shop", table: "empty", rows: 0 },
			{ db: "shop", schema: "shop", table: "we`ird", rows: 1 },
			{ db: "shop", schema: "shop", table: "odd", hasRows: true },
		]);
	});

	it("fails a wrong count, a missing table and an emptied one", () => {
		const line = (table: string, rows: number) =>
			`${hex("shop").toUpperCase()}\t${hex(table).toUpperCase()}\t${rows}`;
		const checks = compareTables(
			parseMysqlExpected(expected),
			parseMysqlActual(
				[line("orders", 4), line("empty", 1), line("odd", 0)].join("\n"),
			),
			{ scoped: false },
		);
		expect(checks.map((check) => [check.name, check.status])).toEqual([
			["shop.orders", "failed"],
			["shop.empty", "failed"],
			["shop.we`ird", "failed"],
			["shop.odd", "failed"],
		]);
		expect(checks[0]).toMatchObject({
			expected: { rows: 5 },
			actual: { rows: 4 },
		});
	});

	it("passes exact counts", () => {
		const line = (table: string, rows: number) =>
			`${hex("shop").toUpperCase()}\t${hex(table).toUpperCase()}\t${rows}`;
		const checks = compareTables(
			parseMysqlExpected(expected),
			parseMysqlActual(
				[
					line("orders", 5),
					line("empty", 0),
					line("we`ird", 1),
					line("odd", 9),
				].join("\n"),
			),
			{ scoped: false },
		);
		expect(checks.every((check) => check.status === "passed")).toBe(true);
	});

	// The real awk program over a dump with strings that look like tuples
	// (`),(`, escaped and doubled quotes, `_binary`, hex), a quoted
	// identifier with a column list, and lines it must refuse to count.
	it.skipIf(spawnSync("sh", ["-c", "command -v awk"]).status !== 0)(
		"awk counts tuples, never inside strings, and refuses what it cannot read",
		() => {
			const run = spawnSync(
				"sh",
				["-c", MYSQL_EXPECTED_SCRIPT, "sh", fixture("mysql-dump.sql")],
				{ encoding: "utf8" },
			);
			expect(run.status).toBe(0);
			expect(run.stdout.trim().split("\n")).toEqual([
				"U USE `shop`;",
				"T CREATE TABLE `orders` (",
				"R 9 `orders`",
				"R 1 `orders`",
				"T CREATE TABLE `empty` (`id` int);",
				"T CREATE TABLE `we``ird (x)` (`a` int);",
				"R 2 `we``ird (x)`",
				"T CREATE TABLE `bad` (`a` int);",
				"X `bad`",
				"X `bad`",
				"U USE `other`;",
				"T CREATE TABLE `orders` (`id` int);",
				"R 1 `orders`",
			]);
			expect(parseMysqlExpected(run.stdout).tables).toEqual([
				{ db: "shop", schema: "shop", table: "orders", rows: 10 },
				{ db: "shop", schema: "shop", table: "empty", rows: 0 },
				{ db: "shop", schema: "shop", table: "we`ird (x)", rows: 2 },
				{ db: "shop", schema: "shop", table: "bad", hasRows: true },
				{ db: "other", schema: "other", table: "orders", rows: 1 },
			]);
		},
	);

	it.skipIf(spawnSync("sh", ["-c", "command -v awk"]).status !== 0)(
		"counts MariaDB 11 inserts written one row per line",
		() => {
			const run = spawnSync(
				"sh",
				["-c", MYSQL_EXPECTED_SCRIPT, "sh", fixture("mariadb-dump.sql")],
				{ encoding: "utf8" },
			);
			expect(run.status).toBe(0);
			expect(
				run.stdout
					.trim()
					.split("\n")
					.filter((line) => !line.startsWith("T ")),
			).toEqual([
				"U USE `shop`;",
				"R 3 `items`",
				"R 1 `items`",
				"R 3 `we``ird (t)`",
				"X `bad`",
				"X `bad`",
				"R 1 `after`",
				// Column lists with or without a space after the comma.
				"R 2 `cols`",
				"R 1 `cols`",
				// INSERT IGNORE / REPLACE INTO: not counted, never silent.
				"X `ign`",
				"X `ign`",
			]);
			expect(parseMysqlExpected(run.stdout).tables).toEqual([
				{ db: "shop", schema: "shop", table: "items", rows: 4 },
				{ db: "shop", schema: "shop", table: "we`ird (t)", rows: 3 },
				{ db: "shop", schema: "shop", table: "bad", hasRows: true },
				{ db: "shop", schema: "shop", table: "after", rows: 1 },
				{ db: "shop", schema: "shop", table: "cols", rows: 3 },
				{ db: "shop", schema: "shop", table: "ign", hasRows: true },
			]);
		},
	);

	it.skipIf(spawnSync("sh", ["-c", "command -v awk"]).status !== 0)(
		"an insert whose table name cannot be read: no exact count in that database",
		() => {
			const run = spawnSync(
				"sh",
				["-c", MYSQL_EXPECTED_SCRIPT, "sh", fixture("mysql-unquoted.sql")],
				{ encoding: "utf8" },
			);
			expect(run.status).toBe(0);
			expect(run.stdout).toContain("X ?\n");
			const parsed = parseMysqlExpected(run.stdout);
			expect(parsed.complete).toBe(false);
			expect(parsed.tables).toEqual([
				{ db: "shop", schema: "shop", table: "named", hasRows: true },
				{ db: "shop", schema: "shop", table: "empty" },
				{ db: "other", schema: "other", table: "kept", rows: 1 },
			]);
		},
	);
});

describe("strategy inspect commands", () => {
	it("postgres cluster: counts in every database, entered by oid", () => {
		const inspect = postgresStrategy({
			id: "pg",
			user: "supabase_admin",
			database: "postgres",
		}).inspect;
		const command = inspect?.actualCommand("app-1-db") ?? "";
		expect(command.startsWith("docker exec 'app-1-db' sh -c ")).toBe(true);
		expect(command).toContain('\\connect :"drill_db"');
		expect(command).toContain("SELECT count(*) AS c FROM ONLY %I.%I");
		expect(command.endsWith("sh 'supabase_admin' 'postgres'")).toBe(true);
	});

	it("postgres database mode: only the configured database", () => {
		const strategy = databaseStrategies.postgres.build({
			user: "n8n",
			database: "n8n",
			mode: "database",
			maintenance_database: "postgres",
			strict: false,
		});
		const command = strategy.inspect?.actualCommand("app-1-postgres") ?? "";
		expect(command).not.toContain("\\connect");
		expect(command.endsWith("sh 'n8n' 'n8n'")).toBe(true);
	});

	it("mysql: password from the container env, counts named by the catalog", () => {
		const strategy = databaseStrategies.mariadb.build({
			user: "root",
			password_env: "MARIADB_ROOT_PASSWORD",
			databases: [],
			strict: false,
		});
		const command = strategy.inspect?.actualCommand("app-1-db") ?? "";
		expect(command).toContain("printenv MARIADB_ROOT_PASSWORD");
		expect(command).toContain("information_schema.TABLES");
		expect(command).toContain("PREPARE drill FROM @drill");
	});

	it("sqlite, redis and mongodb inspect too (v2)", () => {
		const build = (type: "sqlite" | "redis" | "mongodb") => {
			const definition = databaseStrategies[type];
			return definition.build(
				definition.params.parse(
					type === "sqlite" ? { path: "/data/app.db" } : {},
				),
			);
		};
		const sqlite = build("sqlite");
		// Read before the restart (the app's boot cannot change the counts).
		expect(sqlite.inspect?.afterRestart).toBeUndefined();
		expect(sqlite.inspect?.expectedScript).toContain("sqlite3 -batch");
		expect(sqlite.inspect?.expectedScript).not.toContain("-wal");
		expect(sqlite.inspect?.actualCommand("app-db")).toContain("-wal");
		// The replaced database's WAL is not left beside the restored file.
		expect(sqlite.restoreCommand?.("app-db")).toContain(
			"rm -f '\\''/data/app.db-wal'\\'' '\\''/data/app.db-shm'\\''",
		);
		expect(sqlite.inspect?.actualCommand("app-db")).toMatch(
			/^docker exec 'app-db' sh -c [\s\S]* sh '\/data\/app\.db' 'sqlite3'$/,
		);
		const redis = build("redis");
		expect(redis.inspect?.afterRestart).toBe(true);
		expect(redis.inspect?.expectedScript).toBeUndefined();
		expect(redis.inspect?.actualCommand("app-db")).toMatch(
			/ sh '\/data' 'valkey-check-rdb'$/,
		);
		// The password stays in the container's environment.
		expect(redis.inspect?.actualCommand("app-db")).toContain(
			"printenv VALKEY_PASSWORD",
		);
		const mongo = build("mongodb");
		expect(mongo.sourceCounts?.method).toBe("estimated");
		expect(mongo.sourceCounts?.command("app-db")).toContain(
			"estimatedDocumentCount()",
		);
		expect(mongo.inspect?.actualCommand("app-db")).toContain(
			"countDocuments({})",
		);
		expect(mongo.inspect?.actualCommand("app-db")).toContain(
			'process.env["MONGO_INITDB_ROOT_PASSWORD"]',
		);
	});
});
