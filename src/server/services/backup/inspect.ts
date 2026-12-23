import type { DrillCheck } from "#/config/backup-drill.ts";
import { coded } from "#/utils/error.ts";

/**
 * Row-level restore drill checks of the SQL strategies (wired in the
 * strategy registry, #/server/services/backup/db-strategies.ts):
 *
 * - expected facts are read from the dump itself (its own snapshot, no
 *   race with a live database), streaming, by awk in the tools image;
 * - actual facts come from the restored database's catalog: tables to
 *   count are named by the catalog only (never by text from the dump),
 *   and names travel back hex-encoded, so no output can be misread;
 * - the comparison is pure TypeScript (tested).
 *
 * Only tables the dump holds are compared: objects an image creates on
 * its own (extensions, init scripts) are not the backup's.
 */

/** Decode `hex` (UTF-8 bytes) to text; null if it is not hex. */
function fromHex(hex: string): string | null {
	if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) return null;
	return Buffer.from(hex, "hex").toString("utf8");
}

/**
 * Parse one identifier at the start of `text`: `"quoted ""name"""` (SQL)
 * or `` `quoted ``name``` `` (MySQL), else a bare word.
 */
function readIdentifier(
	text: string,
	quote: '"' | "`",
): { name: string; rest: string } | null {
	if (text.startsWith(quote)) {
		let name = "";
		let index = 1;
		while (index < text.length) {
			const char = text[index];
			if (char === quote) {
				if (text[index + 1] === quote) {
					name += quote;
					index += 2;
					continue;
				}
				return { name, rest: text.slice(index + 1) };
			}
			name += char;
			index += 1;
		}
		return null;
	}
	const bare = /^[^\s."`(;]+/.exec(text);
	return bare ? { name: bare[0], rest: text.slice(bare[0].length) } : null;
}

/** `a.b.c` → parts (each quoted or bare). */
export function readQualifiedName(
	text: string,
	quote: '"' | "`",
): { parts: string[]; rest: string } | null {
	const parts: string[] = [];
	let rest = text;
	for (;;) {
		const ident = readIdentifier(rest, quote);
		if (!ident) return null;
		parts.push(ident.name);
		rest = ident.rest;
		if (!rest.startsWith(".")) return { parts, rest };
		rest = rest.slice(1);
	}
}

/** A backtick (MySQL's identifier quote) inside template strings. */
const BT = "`";

const tableKey = (db: string, schema: string, table: string) =>
	JSON.stringify([db, schema, table]);

// ---------------------------------------------------------------------------
// Postgres

/**
 * Rows per table of a plain dump: `COPY <table> (...) FROM stdin;` up to
 * `\.` (COPY data escapes newlines and backslashes, so one row is one
 * line and `\.` alone only ends the data). `\connect` switches database
 * (cluster dumps). Prints `D <connect args>`, `C <rows> <copy target>`,
 * and `U` if the dump ends inside a COPY.
 */
export const POSTGRES_EXPECTED_SCRIPT = String.raw`awk '
incopy { if ($0 == "\\.") { print "C " n " " copy; incopy = 0 } else n++; next }
/^\\connect / { print "D " substr($0, 10); next }
/^COPY .* FROM stdin;$/ { incopy = 1; n = 0; copy = substr($0, 6); next }
END { if (incopy) print "U" }' "$1"`;

/**
 * Exact rows of every base table of the connected database. `ONLY`: a
 * dump's COPY of an inheritance parent (or TimescaleDB hypertable) holds
 * its own rows, its children have their own COPY.
 */
const POSTGRES_COUNTS_SQL = `SELECT encode(convert_to(current_database(), 'UTF8'), 'hex') || ' ' || encode(convert_to(n.nspname, 'UTF8'), 'hex') || ' ' || encode(convert_to(c.relname, 'UTF8'), 'hex') || ' ' || (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM ONLY %I.%I', n.nspname, c.relname), false, true, '')))[1]::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' ORDER BY 1;`;

/**
 * Actual facts, run in the database container (`$1` user, `$2` database
 * to connect to). Cluster: every database that accepts connections,
 * entered by oid (`\connect :"name"` quotes the catalog's name).
 */
export function postgresActualScript(mode: "cluster" | "database"): string {
	if (mode === "database") {
		return `psql -X -A -t -q -U "$1" -d "$2" -v ON_ERROR_STOP=1 <<'SQL'
${POSTGRES_COUNTS_SQL}
SQL`;
	}
	return String.raw`oids=$(psql -X -A -t -U "$1" -d "$2" -v ON_ERROR_STOP=1 -c "SELECT oid FROM pg_database WHERE NOT datistemplate AND datallowconn ORDER BY oid") || exit 1
for oid in $oids; do
  case "$oid" in ''|*[!0-9]*) exit 1 ;; esac
  psql -X -A -t -q -U "$1" -d "$2" -v ON_ERROR_STOP=1 -v oid="$oid" <<'SQL' || exit 1
SELECT datname AS drill_db FROM pg_database WHERE oid = :oid \gset
\connect :"drill_db"
${POSTGRES_COUNTS_SQL}
SQL
done`;
}

interface ExpectedTable {
	db: string | null;
	schema: string;
	table: string;
	rows?: number;
	hasRows?: boolean;
}

export function parsePostgresExpected(
	output: string,
	defaultDb: string,
): { tables: ExpectedTable[]; complete: boolean } {
	const tables: ExpectedTable[] = [];
	let db: string | null = defaultDb;
	let complete = true;
	for (const line of output.split("\n")) {
		if (line === "U") {
			complete = false;
		} else if (line.startsWith("D ")) {
			const args = line.slice(2).trim();
			// Options or a connection string: which database is unknown.
			const ident = args.startsWith("-") ? null : readIdentifier(args, '"');
			db = ident && ident.rest.trim() === "" ? ident.name : null;
		} else if (line.startsWith("C ")) {
			const match = /^C (\d+) (.*)$/.exec(line);
			const name = match && readQualifiedName(match[2], '"');
			if (!match || !name || name.parts.length !== 2) {
				complete = false;
				continue;
			}
			tables.push({
				db,
				schema: name.parts[0],
				table: name.parts[1],
				rows: Number(match[1]),
			});
		}
	}
	return { tables, complete };
}

/** `<hex db> <hex schema> <hex table> <rows>` lines → rows by table. */
export function parsePostgresActual(output: string): Map<string, number> {
	const out = new Map<string, number>();
	for (const line of output.split("\n")) {
		const match = /^([0-9a-f]*) ([0-9a-f]+) ([0-9a-f]+) (\d+)$/.exec(
			line.trim(),
		);
		if (!match) continue;
		const [db, schema, table] = [match[1], match[2], match[3]].map(fromHex);
		if (db === null || schema === null || table === null) continue;
		out.set(tableKey(db, schema, table), Number(match[4]));
	}
	return out;
}

/** Each dumped table: present, and with the dump's row count. */
export function compareTables(
	expected: { tables: ExpectedTable[]; complete: boolean },
	actual: Map<string, number>,
	options: { scoped: boolean },
): DrillCheck[] {
	const checks: DrillCheck[] = [];
	const seen = new Set<string>();
	for (const table of expected.tables) {
		const name = `${table.schema}.${table.table}`;
		const scope = options.scoped && table.db !== null ? table.db : undefined;
		const base = { kind: "table" as const, name, ...(scope ? { scope } : {}) };
		const facts =
			table.rows !== undefined
				? { rows: table.rows }
				: { hasRows: table.hasRows ?? false };
		if (table.db === null) {
			checks.push({
				...base,
				status: "skipped",
				expected: facts,
				reason: coded("DRILL_DUMP_UNPARSED"),
			});
			continue;
		}
		const key = tableKey(table.db, table.schema, table.table);
		if (seen.has(key)) continue;
		seen.add(key);
		const rows = actual.get(key);
		if (rows === undefined) {
			checks.push({
				...base,
				status: "failed",
				expected: facts,
				reason: coded("DRILL_TABLE_MISSING"),
			});
			continue;
		}
		const same =
			table.rows !== undefined
				? rows === table.rows
				: !table.hasRows || rows > 0;
		checks.push({
			...base,
			status: same ? "passed" : "failed",
			expected: facts,
			actual: { rows },
			...(same ? {} : { reason: coded("DRILL_ROWS_MISMATCH") }),
		});
	}
	if (!expected.complete) {
		checks.push({
			kind: "database",
			name: "dump",
			status: "warning",
			reason: coded("DRILL_DUMP_UNPARSED"),
		});
	}
	return checks;
}

// ---------------------------------------------------------------------------
// MySQL / MariaDB

/**
 * Tables a dump creates (`USE`, `CREATE TABLE`) and the rows of every
 * `INSERT INTO` line (mysqldump writes one statement per line: extended
 * inserts of up to `net_buffer_length`, strings with `\n` escaped). Rows
 * are counted without parsing values one by one:
 *
 * 1. the prefix must be exactly ``INSERT INTO `t` [(`c`,...)] VALUES ``;
 * 2. every backslash escape pair (`\'`, `\\`, `\n`...) is removed, then
 *    every `'...'` string (with `''` doubling it is two strings): what
 *    is left holds no quote, so a `),(` inside a string cannot count;
 * 3. the rest must then be exactly `(...),(...),...;` with no parenthesis
 *    or quote inside a tuple (mysqldump writes literals only: numbers,
 *    NULL, 0x.., strings): the rows are its `(`s.
 *
 * MariaDB 11 `mariadb-dump` writes the same statement over several lines:
 * a bare ``INSERT INTO `t` VALUES`` and then one `(...),` per line, the
 * last ending in `;`. Each of those lines gets the same steps 2 and 3.
 *
 * Any line that does not fit is printed as unparsed (`X`): that table
 * falls back to "has rows" rather than a count that could be wrong. So is
 * any other `INSERT`/`REPLACE` (`INSERT IGNORE`, `REPLACE INTO`): `X ?`
 * when its table name cannot be read, and then no table of that database
 * claims an exact count (`complete` is false).
 * Prints `U <USE line>`, `T <CREATE line>`, `R <rows> <table>`, `X <table>`.
 * No single quote in the program (it is inside `sh` quotes): `\047`.
 */
export const MYSQL_EXPECTED_SCRIPT = String.raw`awk '
BEGIN { sq = "\047"; str = sq "[^" sq "]*" sq; tuples = "^\\([^()\047]*\\)(,\\([^()\047]*\\))*" }
pend != "" && /^\(/ {
  rest = $0
  gsub(/\\./, "", rest)
  gsub(str, "", rest)
  if (rest !~ (tuples "[,;]$")) { print "X " pend; pend = ""; next }
  rows += gsub(/\(/, "", rest)
  if (rest ~ /;$/) { print "R " rows " " pend; pend = "" }
  next
}
pend != "" { print "X " pend; pend = "" }
/^USE ${BT}/ { print "U " $0; next }
/^CREATE TABLE / { print "T " $0; next }
/^INSERT INTO ${BT}/ {
  if (!match($0, /^INSERT INTO ${BT}([^${BT}]|${BT}${BT})*${BT}/)) { print "X " substr($0, 13, 400); next }
  name = substr($0, 13, RLENGTH - 12)
  if (!match($0, /^INSERT INTO ${BT}([^${BT}]|${BT}${BT})*${BT}( \(${BT}([^${BT}]|${BT}${BT})*${BT}(, ?${BT}([^${BT}]|${BT}${BT})*${BT})*\))? VALUES( |$)/)) { print "X " name; next }
  rest = substr($0, RLENGTH + 1)
  if (rest == "") { pend = name; rows = 0; next }
  gsub(/\\./, "", rest)
  gsub(str, "", rest)
  if (rest !~ (tuples ";$")) { print "X " name; next }
  print "R " gsub(/\(/, "", rest) " " name
  next
}
/^(INSERT|REPLACE)/ {
  if (match($0, /INTO ${BT}([^${BT}]|${BT}${BT})*${BT}/)) print "X " substr($0, RSTART + 5, RLENGTH - 5)
  else print "X ?"
}
END { if (pend != "") print "X " pend }' "$1"`;

/** Not compared: the server's own schemas (MySQL 8 refuses to replace some). */
const MYSQL_SYSTEM_SCHEMAS = new Set([
	"mysql",
	"sys",
	"information_schema",
	"performance_schema",
]);

/** Rows of every base table outside the system schemas, names from the catalog. */
export const MYSQL_COUNTS_SQL = `SET SESSION group_concat_max_len = 1073741824;
SELECT IFNULL(GROUP_CONCAT(CONCAT('SELECT ''', HEX(TABLE_SCHEMA), ''', ''', HEX(TABLE_NAME), ''', COUNT(*) FROM ${BT}', REPLACE(TABLE_SCHEMA, '${BT}', '${BT}${BT}'), '${BT}.${BT}', REPLACE(TABLE_NAME, '${BT}', '${BT}${BT}'), '${BT}') SEPARATOR ' UNION ALL '), 'SELECT 1, 1, 1 FROM DUAL WHERE FALSE') INTO @drill FROM information_schema.TABLES WHERE TABLE_TYPE IN ('BASE TABLE', 'SYSTEM VERSIONED') AND TABLE_SCHEMA NOT IN ('mysql', 'sys', 'information_schema', 'performance_schema');
PREPARE drill FROM @drill;
EXECUTE drill;`;

export function parseMysqlExpected(output: string): {
	tables: ExpectedTable[];
	complete: boolean;
} {
	const byKey = new Map<string, ExpectedTable>();
	/** Rows inserted per table; null once a line could not be counted. */
	const inserted = new Map<string, number | null>();
	/** Databases holding rows of a table whose name could not be read. */
	const unnamedRows = new Set<string>();
	let db: string | null = null;
	let complete = true;
	for (const line of output.split("\n")) {
		if (line.startsWith("U ")) {
			const ident = readIdentifier(line.slice(2).replace(/^USE /, ""), "`");
			db = ident && /^;?\s*$/.test(ident.rest) ? ident.name : null;
			if (!ident) complete = false;
		} else if (line.startsWith("T ")) {
			const ident = readIdentifier(
				line.slice(2).replace(/^CREATE TABLE (IF NOT EXISTS )?/, ""),
				"`",
			);
			if (!ident) {
				complete = false;
				continue;
			}
			const key = tableKey(db ?? "", "", ident.name);
			if (!byKey.has(key)) {
				byKey.set(key, { db, schema: db ?? "", table: ident.name });
			}
		} else if (line.startsWith("R ") || line.startsWith("X ")) {
			const match = /^R (\d+) (.*)$/.exec(line);
			const ident =
				line === "X ?"
					? null
					: readIdentifier(match ? match[2] : line.slice(2), "`");
			if (!ident) {
				unnamedRows.add(db ?? "");
				complete = false;
				continue;
			}
			const key = tableKey(db ?? "", "", ident.name);
			const before = inserted.has(key) ? inserted.get(key) : 0;
			inserted.set(
				key,
				match && before !== null && before !== undefined
					? before + Number(match[1])
					: null,
			);
		}
	}
	const tables = [...byKey.entries()]
		.filter(([, table]) => !MYSQL_SYSTEM_SCHEMAS.has(table.db ?? ""))
		.map(([key, table]) => {
			const rows = inserted.has(key) ? inserted.get(key) : 0;
			// A line that could not be counted: "has rows", not a guess.
			if (rows === null || rows === undefined) {
				return { ...table, hasRows: true };
			}
			// Rows of some table of this database were not read: no exact
			// count (presence only).
			if (unnamedRows.has(table.db ?? "")) {
				return rows > 0 ? { ...table, hasRows: true } : table;
			}
			return { ...table, rows };
		});
	return { tables, complete };
}

/** `<HEX db>\t<HEX table>\t<rows>` lines → rows by table. */
export function parseMysqlActual(output: string): Map<string, number> {
	const out = new Map<string, number>();
	for (const line of output.split("\n")) {
		const match = /^([0-9A-Fa-f]+)\t([0-9A-Fa-f]+)\t(\d+)$/.exec(line.trim());
		if (!match) continue;
		const db = fromHex(match[1]);
		const table = fromHex(match[2]);
		if (db === null || table === null) continue;
		out.set(tableKey(db, db, table), Number(match[3]));
	}
	return out;
}
