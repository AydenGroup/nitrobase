import { describe, expect, it } from "vitest";
import { databaseStrategies } from "./db-strategies";
import {
	compareTables,
	parseMysqlActual,
	parseMysqlExpected,
	parsePostgresActual,
	parsePostgresExpected,
	readQualifiedName,
} from "./inspect";
import { postgresStrategy } from "./strategy";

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
		"I `orders`",
		"T CREATE TABLE `empty` (",
		"T CREATE TABLE IF NOT EXISTS `we``ird` (",
		"I `we``ird`",
		"U USE `mysql`;",
		"T CREATE TABLE `user` (",
		"I `user`",
	].join("\n");

	it("lists created tables and those with inserts, system schemas left out", () => {
		expect(parseMysqlExpected(expected).tables).toEqual([
			{ db: "shop", schema: "shop", table: "orders", hasRows: true },
			{ db: "shop", schema: "shop", table: "empty", hasRows: false },
			{ db: "shop", schema: "shop", table: "we`ird", hasRows: true },
		]);
	});

	it("fails a table with inserts but no rows, and a missing one", () => {
		const actual = parseMysqlActual(
			[`${hex("shop").toUpperCase()}\t${hex("orders").toUpperCase()}\t0`].join(
				"\n",
			),
		);
		const checks = compareTables(parseMysqlExpected(expected), actual, {
			scoped: false,
		});
		expect(checks.map((check) => [check.name, check.status])).toEqual([
			["shop.orders", "failed"],
			["shop.empty", "failed"],
			["shop.we`ird", "failed"],
		]);
	});

	it("passes when tables exist and filled ones have rows", () => {
		const line = (table: string, rows: number) =>
			`${hex("shop").toUpperCase()}\t${hex(table).toUpperCase()}\t${rows}`;
		const checks = compareTables(
			parseMysqlExpected(expected),
			parseMysqlActual(
				[line("orders", 5), line("empty", 0), line("we`ird", 1)].join("\n"),
			),
			{ scoped: false },
		);
		expect(checks.every((check) => check.status === "passed")).toBe(true);
		expect(checks[0]).toMatchObject({
			expected: { hasRows: true },
			actual: { rows: 5 },
		});
	});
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

	it("sqlite, redis and mongodb have no row-level inspection (v1)", () => {
		for (const type of ["sqlite", "redis", "mongodb"] as const) {
			const definition = databaseStrategies[type];
			const params = definition.params.parse(
				type === "sqlite" ? { path: "/data/app.db" } : {},
			);
			expect(definition.build(params).inspect).toBeUndefined();
		}
	});
});
