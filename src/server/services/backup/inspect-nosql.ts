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
 *   match the dump file's.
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
 * restored RDB (`R` lines) and the keyspace (`K` lines). `$1`: the data
 * dir, `$2`: the check binary; `cli` is defined by the strategy's prelude.
 */
export const REDIS_ACTUAL_SCRIPT = String.raw`i=0
until cli PING 2>/dev/null | grep -q PONG; do
  i=$((i + 1)); [ "$i" -ge 120 ] && break; sleep 1
done
if command -v "$2" >/dev/null 2>&1 && [ -f "$1/dump.rdb" ]; then
  "$2" "$1/dump.rdb" 2>&1 | grep -E '^\[info\]|RDB looks OK' | sed 's/^/R /'
fi
cli INFO keyspace | tr -d '\r' | grep -E '^db[0-9]+:' | sed 's/^/K /'
echo END`;

interface RdbFacts {
	keys: number;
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
	if (!lines.includes("END")) return { rdb, keys: null };
	let keys = 0;
	for (const line of lines) {
		const match = /^K db\d+:keys=(\d+)/.exec(line);
		if (match) keys += Number(match[1]);
	}
	return { rdb, keys };
}

/**
 * Keys in the snapshot (minus those already expired, which a server does
 * not load) vs keys loaded. Keys with a TTL may expire during the drill:
 * up to `expires` fewer still passes.
 */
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
	const expected = Math.max(0, rdb.keys - rdb.alreadyExpired);
	const same =
		keys === expected ||
		(rdb.expires > 0 && keys <= expected && keys >= expected - rdb.expires);
	return [
		{
			kind: "database",
			name: "keys",
			status: same ? "passed" : "failed",
			expected: { keys: expected },
			actual: { keys },
			...(same ? {} : { reason: coded("DRILL_KEYS_MISMATCH") }),
		},
	];
}

// ---------------------------------------------------------------------------
// MongoDB

const MONGO_SYSTEM_DATABASES = ["admin", "config", "local"];

/**
 * mongosh script printing `C <hex db> <hex collection> <count>` for every
 * collection (not views, not `system.*`) of every database but admin,
 * config and local, then `END`. Logs in as the root user from the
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
		`    print("C " + hex(entry.name) + " " + hex(info.name) + " " + ${count});`,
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
		const match = /^C ([0-9a-f]+) ([0-9a-f]+) (\d+)$/.exec(line);
		if (!match) continue;
		const scope = fromHex(match[1]);
		const name = fromHex(match[2]);
		if (scope === null || name === null) return null;
		items.push({ scope, name, count: Number(match[3]) });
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

/** Restored collections vs the counts stored with the backup. */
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
		const same = count === item.count;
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
 * `sqlite3` pipeline printing `T <hex table> <rows>` for every table of
 * the database file `$1` (opened read-only, immutable: no lock, no
 * journal written), then `I <integrity_check line>`s and `END`. Table
 * names are quoted by SQL (`replace`), never by the shell. `bin`: the
 * sqlite3 binary as a shell word.
 */
export function sqliteFactsScript(bin: string): string {
	return String.raw`db="file:$1?mode=ro&immutable=1"
${bin} -batch -noheader "$db" "SELECT 'SELECT ''T '' || hex(' || quote(name) || ') || '' '' || count(*) FROM \"' || replace(name, '\"', '\"\"') || '\";' FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name;" | ${bin} -batch -noheader "$db" || exit 1
${bin} -batch -noheader "$db" "PRAGMA integrity_check;" | head -n 20 | sed 's/^/I /'
echo END`;
}

export function parseSqliteFacts(output: string): {
	tables: Map<string, number>;
	integrity: string[];
	complete: boolean;
} {
	const tables = new Map<string, number>();
	const integrity: string[] = [];
	let complete = false;
	for (const raw of output.split("\n")) {
		const line = raw.trimEnd();
		if (line === "END") complete = true;
		const table = /^T ([0-9A-Fa-f]*) (\d+)$/.exec(line);
		if (table) {
			const name = fromHex(table[1]);
			if (name !== null) tables.set(name, Number(table[2]));
		} else if (line.startsWith("I ")) {
			integrity.push(line.slice(2));
		}
	}
	return { tables, integrity, complete };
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
	for (const [name, rows] of dump.tables) {
		const count = restored.tables.get(name);
		if (count === undefined) {
			checks.push({
				kind: "table",
				name,
				status: "failed",
				expected: { rows },
				reason: coded("DRILL_TABLE_MISSING"),
			});
			continue;
		}
		const same = count === rows;
		checks.push({
			kind: "table",
			name,
			status: same ? "passed" : "failed",
			expected: { rows },
			actual: { rows: count },
			...(same ? {} : { reason: coded("DRILL_ROWS_MISMATCH") }),
		});
	}
	return checks;
}

/**
 * Restored app folders and volumes (tools container, mounted read-only at
 * `/dst`): every SQLite database file gets `PRAGMA integrity_check`,
 * opened immutable (nothing written). Files are picked by their usual
 * names (`*.db`, `*.sqlite`, `*.sqlite3`, `*.db3`: reading the header of
 * every file of a large volume would cost one process per file) and then
 * by their header. Prints `S <hex relative path>` then its `I` lines,
 * `N <hex path>` for a file whose path cannot be put in a URI, then `END`.
 */
export const SQLITE_FILES_SCRIPT = String.raw`command -v sqlite3 >/dev/null 2>&1 || { echo END; exit 0; }
find /dst -type f -size +99c \( -name '*.db' -o -name '*.sqlite' -o -name '*.sqlite3' -o -name '*.db3' \) | sort | while IFS= read -r f; do
  [ "$(head -c 15 "$f")" = "SQLite format 3" ] || continue
  rel=$(printf '%s' "$f" | sed 's|^/dst/||' | od -An -tx1 | tr -d ' \n')
  case "$f" in *[?#%]*) echo "N $rel"; continue ;; esac
  echo "S $rel"
  sqlite3 -batch -noheader "file:$f?mode=ro&immutable=1" "PRAGMA integrity_check;" 2>&1 | head -n 20 | sed 's/^/I /'
done
echo END`;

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
		const file = /^([SN]) ([0-9a-f]+)$/.exec(line);
		if (file) {
			flush();
			const name = `${prefix}/${fromHex(file[2]) ?? file[2]}`;
			if (file[1] === "N") {
				checks.push({
					kind: "database",
					name,
					status: "skipped",
					reason: coded("DRILL_SQLITE_PATH"),
				});
			} else {
				current = { name, lines: [] };
			}
		} else if (line.startsWith("I ") && current) {
			(current as { lines: string[] }).lines.push(line.slice(2));
		}
	}
	flush();
	return checks;
}
