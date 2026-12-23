import type { DrillCheck } from "#/config/backup-drill.ts";
import type { BackupSourceCounts } from "#/config/backup-members.ts";
import { coded } from "#/utils/error.ts";

/**
 * Restore drill checks of the non-SQL strategies (wired in the strategy
 * registry, #/server/services/backup/db-strategies.ts). Commands only
 * read; names travel hex-encoded; comparisons are pure (tested).
 *
 * - Valkey/Redis: the restored RDB file is read by the server's own
 *   `*-check-rdb` (keys in the snapshot, those with a TTL, those already
 *   expired) and compared with the keys the restarted server holds in all
 *   its numbered databases (`INFO keyspace`). Works for every backup: the
 *   RDB file is the dump.
 * - MongoDB: an `--archive` dump does not say how many documents each
 *   collection holds (and parsing BSON in a shell is not robust), so the
 *   backup counts them around the dump (`BackupSourceCounts`); the drill
 *   counts the restored collections exactly. Older backups (no counts):
 *   presence only.
 * - SQLite: `PRAGMA integrity_check` must answer `ok`, and table rows
 *   match the dump file's (virtual tables skipped: their module may not
 *   be in the binary). No sqlite3 binary: skipped, never failed.
 */

function fromHex(hex: string): string | null {
	if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) return null;
	return Buffer.from(hex, "hex").toString("utf8");
}

// ---------------------------------------------------------------------------
// Valkey / Redis

/**
 * In the database container, after the restart: wait until the server has
 * loaded (PING answers PONG, not LOADING), then print the check of the
 * restored RDB (`R` lines) and the keyspace: `KS` once `INFO keyspace`
 * answered (its header), then its `K` lines. No `KS`: the keyspace could
 * not be read (never "0 keys"). `$1`: the data dir, `$2`: the check
 * binary; `cli` is defined by the strategy's prelude.
 */
export const REDIS_ACTUAL_SCRIPT = String.raw`i=0
until cli PING 2>/dev/null | grep -q PONG; do
  i=$((i + 1)); [ "$i" -ge 120 ] && break; sleep 1
done
if command -v "$2" >/dev/null 2>&1 && [ -f "$1/dump.rdb" ]; then
  "$2" "$1/dump.rdb" 2>&1 | grep -E '^\[info\]|RDB looks OK' | sed 's/^/R /'
fi
if info=$(cli INFO keyspace 2>/dev/null) && printf '%s\n' "$info" | grep -q '^# Keyspace'; then
  echo KS
  printf '%s\n' "$info" | tr -d '\r' | grep -E '^db[0-9]+:' | sed 's/^/K /'
fi
echo END`;

interface RdbFacts {
	keys: number;
	/** Keys with a TTL (those already expired included). */
	expires: number;
	alreadyExpired: number;
}

export function parseRedisActual(output: string): {
	rdb: RdbFacts | null;
	keys: number | null;
} {
	const lines = output.split("\n").map((line) => line.trim());
	const info = (label: string) => {
		for (const line of lines) {
			const match = new RegExp(`^R \\[info\\] (\\d+) ${label}$`).exec(line);
			if (match) return Number(match[1]);
		}
		return null;
	};
	const ok = lines.some((line) => /^R .*RDB looks OK/.test(line));
	const keysRead = info("keys read");
	const rdb =
		ok && keysRead !== null
			? {
					keys: keysRead,
					expires: info("expires") ?? 0,
					alreadyExpired: info("already expired") ?? 0,
				}
			: null;
	if (!lines.includes("END") || !lines.includes("KS"))
		return { rdb, keys: null };
	let keys = 0;
	for (const line of lines) {
		const match = /^K db\d+:keys=(\d+)/.exec(line);
		if (match) keys += Number(match[1]);
	}
	return { rdb, keys };
}

/**
 * The keys a restored server may hold, given its snapshot: the check and
 * the load run at different moments, so every key with a TTL may be gone
 * (expired and reclaimed) or still counted (expired, not yet reclaimed:
 * `INFO keyspace` counts those). Keys without a TTL must all be there.
 */
export function expectedRedisKeys(rdb: RdbFacts): { min: number; max: number } {
	const withTtl = Math.min(rdb.keys, Math.max(rdb.expires, rdb.alreadyExpired));
	return { min: rdb.keys - withTtl, max: rdb.keys };
}

/** Keys in the snapshot vs keys loaded (within the TTL range above). */
export function compareRedis(output: string): DrillCheck[] {
	const { rdb, keys } = parseRedisActual(output);
	if (keys === null) {
		return [
			{
				kind: "database",
				name: "keys",
				status: "failed",
				reason: coded("DRILL_INSPECT_UNREADABLE"),
			},
		];
	}
	if (!rdb) {
		return [
			{
				kind: "database",
				name: "keys",
				status: "skipped",
				actual: { keys },
				reason: coded("DRILL_RDB_UNREADABLE"),
			},
		];
	}
	const { min, max } = expectedRedisKeys(rdb);
	const same = keys >= min && keys <= max;
	return [
		{
			kind: "database",
			name: "keys",
			status: same ? "passed" : "failed",
			// The snapshot's keys (fewer passes while only TTL keys are gone).
			expected: { keys: max },
			actual: { keys },
			...(same ? {} : { reason: coded("DRILL_KEYS_MISMATCH") }),
		},
	];
}

// ---------------------------------------------------------------------------
// MongoDB

const MONGO_SYSTEM_DATABASES = ["admin", "config", "local"];

/**
 * mongosh script printing `C <hex db> <hex collection> <count>[ ttl]` for
 * every collection (not views, not `system.*`) of every database but
 * admin, config and local, then `END`. `ttl`: the collection has an index
 * with `expireAfterSeconds` (its documents expire on their own). Logs in as the root user from the
 * container's environment (`process.env`: no secret on a command line).
 */
export function mongoCountsScript(input: {
	userEnv: string;
	passwordEnv: string;
	method: BackupSourceCounts["method"];
}): string {
	const count =
		input.method === "exact"
			? "coll.countDocuments({})"
			: "coll.estimatedDocumentCount()";
	return [
		`const admin = db.getSiblingDB("admin");`,
		`admin.auth(process.env[${JSON.stringify(input.userEnv)}], process.env[${JSON.stringify(input.passwordEnv)}]);`,
		`const hex = (text) => Buffer.from(text, "utf8").toString("hex");`,
		`const skip = ${JSON.stringify(MONGO_SYSTEM_DATABASES)};`,
		"for (const entry of admin.adminCommand({ listDatabases: 1, nameOnly: true }).databases) {",
		"  if (skip.includes(entry.name)) continue;",
		"  const database = admin.getSiblingDB(entry.name);",
		`  for (const info of database.getCollectionInfos({ type: "collection" }, { nameOnly: true })) {`,
		`    if (info.name.startsWith("system.")) continue;`,
		"    const coll = database.getCollection(info.name);",
		`    const ttl = coll.getIndexes().some((index) => index.expireAfterSeconds !== undefined) ? " ttl" : "";`,
		`    print("C " + hex(entry.name) + " " + hex(info.name) + " " + ${count} + ttl);`,
		"  }",
		"}",
		`print("END");`,
	].join("\n");
}

/** `C` lines up to `END`; null when the list is not complete. */
export function parseMongoCounts(
	output: string,
): BackupSourceCounts["items"] | null {
	const items: BackupSourceCounts["items"] = [];
	let complete = false;
	for (const raw of output.split("\n")) {
		const line = raw.trim();
		if (line === "END") {
			complete = true;
			continue;
		}
		const match = /^C ([0-9a-f]+) ([0-9a-f]+) (\d+)( ttl)?$/.exec(line);
		if (!match) continue;
		const scope = fromHex(match[1]);
		const name = fromHex(match[2]);
		if (scope === null || name === null) return null;
		items.push({
			scope,
			name,
			count: Number(match[3]),
			...(match[4] ? { ttl: true } : {}),
		});
	}
	return complete ? items : null;
}

/**
 * Counts before and after the dump: items that did not change are what
 * the dump holds; the others are listed as changed (not compared).
 */
export function stableCounts(
	method: BackupSourceCounts["method"],
	before: BackupSourceCounts["items"],
	after: BackupSourceCounts["items"],
): BackupSourceCounts {
	const key = (item: { scope: string; name: string }) =>
		JSON.stringify([item.scope, item.name]);
	const first = new Map(before.map((item) => [key(item), item.count]));
	const items: BackupSourceCounts["items"] = [];
	const changed: BackupSourceCounts["changed"] = [];
	for (const item of after) {
		if (first.get(key(item)) === item.count) items.push(item);
		else changed.push({ scope: item.scope, name: item.name });
	}
	// Dropped during the dump: it may or may not be in it.
	const seen = new Set(after.map(key));
	for (const item of before) {
		if (!seen.has(key(item))) {
			changed.push({ scope: item.scope, name: item.name });
		}
	}
	return { method, items, changed };
}

/**
 * Restored collections vs the counts stored with the backup. A mismatch
 * fails even by one document: the stored counts are only kept when they
 * were the same before and after the dump, and collection metadata only
 * drifts after an unclean shutdown, which a drill should surface too.
 */
export function compareMongo(
	actualOutput: string,
	captured: BackupSourceCounts | null,
): DrillCheck[] {
	const actual = parseMongoCounts(actualOutput);
	if (!actual) {
		return [
			{
				kind: "database",
				name: "collections",
				status: "failed",
				reason: coded("DRILL_INSPECT_UNREADABLE"),
			},
		];
	}
	const restored = new Map(
		actual.map((item) => [JSON.stringify([item.scope, item.name]), item.count]),
	);
	if (!captured) {
		// An older backup: what was loaded, not compared.
		return [
			{
				kind: "database",
				name: "collections",
				status: "skipped",
				actual: {
					documents: actual.reduce((sum, item) => sum + item.count, 0),
				},
				reason: coded("DRILL_NO_SOURCE_COUNTS", { count: actual.length }),
			},
		];
	}
	const checks: DrillCheck[] = [];
	for (const item of captured.items) {
		const base = {
			kind: "collection" as const,
			name: item.name,
			scope: item.scope,
		};
		const count = restored.get(JSON.stringify([item.scope, item.name]));
		if (count === undefined) {
			checks.push({
				...base,
				status: "failed",
				expected: { documents: item.count },
				reason: coded("DRILL_COLLECTION_MISSING"),
			});
			continue;
		}
		// TTL collection: the copy's TTL monitor deletes what expired since
		// the backup, so fewer is expected; more never is.
		const same = item.ttl ? count <= item.count : count === item.count;
		checks.push({
			...base,
			status: same ? "passed" : "failed",
			expected: { documents: item.count },
			actual: { documents: count },
			...(same ? {} : { reason: coded("DRILL_DOCUMENTS_MISMATCH") }),
		});
	}
	for (const item of captured.changed) {
		const count = restored.get(JSON.stringify([item.scope, item.name]));
		checks.push({
			kind: "collection",
			name: item.name,
			scope: item.scope,
			status: "skipped",
			...(count !== undefined ? { actual: { documents: count } } : {}),
			reason: coded("DRILL_CHANGED_DURING_BACKUP"),
		});
	}
	return checks;
}

// ---------------------------------------------------------------------------
// SQLite

/**
 * Script printing the facts of the SQLite database file `$1`, opened
 * read-only:
 *
 * - `T <hex table> <rows>` for every table, each counted by its own
 *   `sqlite3` call (one table that cannot be read never hides the others):
 *   `E <hex table>` when its count failed;
 * - `V <hex table>` for a virtual table (FTS, vec0, spatialite...: its
 *   module may not be in this binary; not counted), `U <hex table>` for a
 *   name a line cannot carry (a newline in it);
 * - `I <integrity_check line>`s, then `END`.
 *
 * `MISSING` then `END`: no sqlite3 binary. Table names are quoted by SQL
 * (`replace`), never by the shell. `bin`: the binary as a shell word.
 *
 * The file is opened immutable (no lock, nothing written beside it). With
 * `wal` (a database file in place, not a dump file), a non-empty `$1-wal`
 * holds data not yet in the file, which immutable would ignore: the file,
 * its `-wal` and `-shm` are copied to a temp dir and that copy is opened
 * `mode=ro` (a read-only open in place could leave `-wal`/`-shm` files
 * owned by another user beside the app's database).
 */
export function sqliteFactsScript(
	bin: string,
	options: { wal: boolean },
): string {
	const open = options.wal
		? String.raw`db="file:$1?mode=ro&immutable=1"
if [ -s "$1-wal" ]; then
  t=$(mktemp -d) || exit 1
  trap 'rm -rf "$t"' EXIT
  cp "$1" "$t/d.db" && cp "$1-wal" "$t/d.db-wal" || exit 1
  [ ! -f "$1-shm" ] || cp "$1-shm" "$t/d.db-shm" || rm -f "$t/d.db-shm"
  db="file:$t/d.db?mode=ro"
fi`
		: String.raw`db="file:$1?mode=ro&immutable=1"`;
	return String.raw`command -v ${bin} >/dev/null 2>&1 || { echo MISSING; echo END; exit 0; }
${open}
list=$(${bin} -batch -noheader "$db" "SELECT CASE WHEN sql LIKE 'CREATE VIRTUAL TABLE%' THEN 'V ' WHEN instr(name, char(10)) OR instr(name, char(13)) THEN 'U ' ELSE 'Q ' END || hex(name) || ' SELECT count(*) FROM \"' || replace(name, '\"', '\"\"') || '\";' FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\_%' ESCAPE '\' ORDER BY name;") || exit 1
printf '%s\n' "$list" | while IFS=' ' read -r kind name sql; do
  [ -n "$kind" ] || continue
  if [ "$kind" = Q ]; then
    if n=$(${bin} -batch -noheader "$db" "$sql" 2>/dev/null); then echo "T $name $n"; else echo "E $name"; fi
  else
    echo "$kind $name"
  fi
done
${bin} -batch -noheader "$db" "PRAGMA integrity_check;" | head -n 20 | sed 's/^/I /'
echo END`;
}

/** A table of a SQLite file and what could be read of it. */
type SqliteTable =
	| { status: "counted"; rows: number }
	/** Its count failed (`E`). */
	| { status: "unreadable" }
	/** A virtual table (`V`) or a name a line cannot carry (`U`). */
	| { status: "virtual" | "unnamed" };

export function parseSqliteFacts(output: string): {
	tables: Map<string, SqliteTable>;
	integrity: string[];
	complete: boolean;
	/** No sqlite3 binary where the script ran. */
	missing: boolean;
} {
	const tables = new Map<string, SqliteTable>();
	const integrity: string[] = [];
	let complete = false;
	let missing = false;
	for (const raw of output.split("\n")) {
		const line = raw.trimEnd();
		if (line === "END") complete = true;
		if (line === "MISSING") missing = true;
		const table = /^([TEVU]) ([0-9A-Fa-f]*)(?: (\d+))?$/.exec(line);
		if (table) {
			const name = fromHex(table[2]);
			if (name === null) continue;
			const kind = table[1];
			if (kind === "T" && table[3] !== undefined) {
				tables.set(name, { status: "counted", rows: Number(table[3]) });
			} else if (kind === "E") {
				tables.set(name, { status: "unreadable" });
			} else if (kind === "V") {
				tables.set(name, { status: "virtual" });
			} else if (kind === "U") {
				tables.set(name, { status: "unnamed" });
			}
		} else if (line.startsWith("I ")) {
			integrity.push(line.slice(2));
		}
	}
	return { tables, integrity, complete, missing };
}

/** Integrity of a restored SQLite file (`ok`, or the first problems). */
export function integrityCheck(name: string, lines: string[]): DrillCheck {
	const ok = lines.length === 1 && lines[0] === "ok";
	return {
		kind: "database",
		name,
		status: ok ? "passed" : "failed",
		...(ok
			? {}
			: {
					reason: coded("DRILL_SQLITE_INTEGRITY", {
						detail: lines.slice(0, 5).join("; ") || "no answer",
					}),
				}),
	};
}

/** The dump file's tables vs the restored file's, plus its integrity. */
export function compareSqlite(expected: string, actual: string): DrillCheck[] {
	const dump = parseSqliteFacts(expected);
	const restored = parseSqliteFacts(actual);
	if (dump.missing || restored.missing) {
		return [
			{
				kind: "database",
				name: "sqlite",
				status: "skipped",
				reason: coded("DRILL_SQLITE_UNAVAILABLE"),
			},
		];
	}
	if (!dump.complete || !restored.complete) {
		return [
			{
				kind: "database",
				name: "sqlite",
				status: "failed",
				reason: coded("DRILL_INSPECT_UNREADABLE"),
			},
		];
	}
	const checks: DrillCheck[] = [
		integrityCheck("integrity", restored.integrity),
	];
	for (const [name, source] of dump.tables) {
		const table = { kind: "table" as const, name };
		if (source.status === "virtual" || source.status === "unnamed") {
			checks.push({
				...table,
				status: "skipped",
				reason: coded(
					source.status === "virtual"
						? "DRILL_SQLITE_VIRTUAL_TABLE"
						: "DRILL_SQLITE_TABLE_NAME",
				),
			});
			continue;
		}
		const copy = restored.tables.get(name);
		if (!copy) {
			checks.push({
				...table,
				status: "failed",
				...(source.status === "counted"
					? { expected: { rows: source.rows } }
					: {}),
				reason: coded("DRILL_TABLE_MISSING"),
			});
			continue;
		}
		if (copy.status !== "counted") {
			checks.push({
				...table,
				status: "failed",
				...(source.status === "counted"
					? { expected: { rows: source.rows } }
					: {}),
				reason: coded("DRILL_SQLITE_TABLE_UNREADABLE"),
			});
			continue;
		}
		if (source.status !== "counted") {
			// The dump's own count failed: what was loaded, not compared.
			checks.push({
				...table,
				status: "skipped",
				actual: { rows: copy.rows },
				reason: coded("DRILL_SQLITE_TABLE_UNREADABLE"),
			});
			continue;
		}
		const same = copy.rows === source.rows;
		checks.push({
			...table,
			status: same ? "passed" : "failed",
			expected: { rows: source.rows },
			actual: { rows: copy.rows },
			...(same ? {} : { reason: coded("DRILL_ROWS_MISMATCH") }),
		});
	}
	return checks;
}

/**
 * Restored app folders and volumes (tools container, mounted read-only at
 * `/dst`): every SQLite database file gets `PRAGMA integrity_check`.
 * Files are picked by their usual names (`*.db`, `*.sqlite`, `*.sqlite3`,
 * `*.db3`: reading the header of every file of a large volume would cost
 * one process per file) and then by their header. A file with a non-empty
 * `-wal` (WAL mode, not checkpointed) is copied with its `-wal` and `-shm`
 * to a temp dir and opened `mode=ro` there (the WAL is part of the data;
 * `/dst` is read-only); any other file is opened immutable (nothing read
 * or written beside it). Prints `S <hex relative path>` then its `I`
 * lines, `N <hex path>` for a file whose path cannot be put in a URI,
 * `W <hex path>` for a WAL copy that failed, `M <hex path>` when there is
 * no sqlite3 (an older tools image), then `END`.
 */
export const SQLITE_FILES_SCRIPT = String.raw`have=1; command -v sqlite3 >/dev/null 2>&1 || have=0
t=$(mktemp -d) || exit 1
trap 'rm -rf "$t"' EXIT
find /dst -type f -size +99c \( -name '*.db' -o -name '*.sqlite' -o -name '*.sqlite3' -o -name '*.db3' \) | sort | while IFS= read -r f; do
  [ "$(head -c 15 "$f")" = "SQLite format 3" ] || continue
  rel=$(printf '%s' "$f" | sed 's|^/dst/||' | od -An -tx1 | tr -d ' \n')
  [ "$have" = 1 ] || { echo "M $rel"; continue; }
  if [ -s "$f-wal" ]; then
    rm -f "$t/d.db" "$t/d.db-wal" "$t/d.db-shm"
    if ! { cp "$f" "$t/d.db" && cp "$f-wal" "$t/d.db-wal"; }; then echo "W $rel"; continue; fi
    [ ! -f "$f-shm" ] || cp "$f-shm" "$t/d.db-shm" || rm -f "$t/d.db-shm"
    echo "S $rel"
    sqlite3 -batch -noheader "file:$t/d.db?mode=ro" "PRAGMA integrity_check;" 2>&1 | head -n 20 | sed 's/^/I /'
    continue
  fi
  case "$f" in *[?#%]*) echo "N $rel"; continue ;; esac
  echo "S $rel"
  sqlite3 -batch -noheader "file:$f?mode=ro&immutable=1" "PRAGMA integrity_check;" 2>&1 | head -n 20 | sed 's/^/I /'
done
echo END`;

const SKIPPED_FILE = {
	N: "DRILL_SQLITE_PATH",
	W: "DRILL_SQLITE_WAL_COPY",
	M: "DRILL_SQLITE_UNAVAILABLE",
} as const;

/** Integrity checks of the SQLite files a restored folder holds. */
export function parseSqliteFiles(
	output: string,
	prefix: string,
): DrillCheck[] | null {
	const lines = output.split("\n").map((line) => line.trimEnd());
	if (!lines.includes("END")) return null;
	const checks: DrillCheck[] = [];
	let current: { name: string; lines: string[] } | null = null;
	const flush = () => {
		if (current) checks.push(integrityCheck(current.name, current.lines));
		current = null;
	};
	for (const line of lines) {
		const file = /^([SNWM]) ([0-9a-f]+)$/.exec(line);
		if (file) {
			flush();
			const name = `${prefix}/${fromHex(file[2]) ?? file[2]}`;
			if (file[1] === "S") {
				current = { name, lines: [] };
			} else {
				checks.push({
					kind: "database",
					name,
					status: "skipped",
					reason: coded(SKIPPED_FILE[file[1] as "N" | "W" | "M"]),
				});
			}
		} else if (line.startsWith("I ") && current) {
			(current as { lines: string[] }).lines.push(line.slice(2));
		}
	}
	flush();
	return checks;
}
