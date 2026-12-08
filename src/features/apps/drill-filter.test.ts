import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Restore drill copies (`apps.drill_id`) must stay out of every listing,
 * count and background scan. This scans the server code for queries over
 * `apps` and fails when one neither filters them (`notDrillApp()`) nor
 * reads by id, unless it was reviewed below: add `notDrillApp()` to a new
 * query, or list it here with the reason.
 */
const REVIEWED: Record<string, string> = {
	// Server delete check: a leftover copy still holds the server (FK
	// restrict); the delete waits for the drill sweep.
	"src/features/servers/servers.server.ts#.where(eq(apps.serverId, serverId))":
		"a copy is ours",
	// "Has any app" (unclaimed Traefik) and bootstrap's own folders: a
	// copy is Nitrobase's.
	"src/features/servers/servers.server.ts#.where(eq(apps.serverId, server.id))":
		"a copy is ours",
	"src/features/servers/servers.server.ts#.where(eq(apps.serverId, row.id))":
		"a copy's folder is ours",
	// Orphans are data without an app row: a running copy is not one and
	// must never be offered for wiping.
	"src/features/servers/orphans.server.ts#select({ folder: apps.folder })":
		"a copy is not an orphan",
	// Server limit totals: a running copy uses real memory and CPU.
	"src/features/apps/resources.server.ts#.where(eq(apps.serverId, server.id))":
		"copies consume resources",
	// Published port clash: copies publish none.
	"src/features/apps/apps.server.ts#inputs: apps.inputs":
		"copies publish nothing",
	// Link networks to keep: through database links (copies have none).
	"src/features/databases/links.server.ts#.innerJoin(apps, eq(apps.id, databaseLinks.databaseAppId))":
		"copies have no links",
	// Job history: drill jobs are real jobs on the server (name only).
	"src/features/deployments/jobs.server.ts#.leftJoin(apps, eq(apps.id, deployments.appId))":
		"job history",
	// Alerts' app names (copies are not monitored: no alerts).
	"src/features/monitoring/monitoring.server.ts#.leftJoin(apps, eq(apps.id, alerts.appId))":
		"no alerts",
	// Folder clash of a move: folders hold the app id, never clash.
	"src/features/apps/move.server.ts#eq(apps.folder, app.folder)":
		"unique folders",
};

const ROOT = path.resolve(__dirname, "../../..");

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const full = path.join(dir, name);
		if (statSync(full).isDirectory()) return sourceFiles(full);
		return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
	});
}

/** The statement around each query over `apps`. */
function appQueries(file: string): string[] {
	const text = readFileSync(file, "utf8");
	const out: string[] = [];
	const pattern =
		/\.(from|innerJoin|leftJoin|rightJoin|update)\(\s*apps\b[,)]/g;
	for (const match of text.matchAll(pattern)) {
		const index = match.index ?? 0;
		const start = Math.max(
			text.lastIndexOf(";", index),
			text.lastIndexOf("{\n", index),
		);
		const end = text.indexOf(";", index);
		out.push(text.slice(start, end === -1 ? undefined : end));
	}
	return out;
}

const BY_ID =
	/eq\(\s*apps\.id,|inArray\(\s*apps\.id,|eq\(\s*appsTable\.id,|eq\(apps\.id, NO_APP\)/;

describe("drill copies are filtered out of app queries", () => {
	it("every query over apps filters them, reads by id, or is reviewed", () => {
		const unreviewed: string[] = [];
		for (const file of [
			...sourceFiles(path.join(ROOT, "src/features")),
			...sourceFiles(path.join(ROOT, "src/server")),
		]) {
			const relative = path.relative(ROOT, file);
			for (const query of appQueries(file)) {
				// By id in the filter (a join on apps.id is not a lookup).
				const where = query.includes(".where(")
					? query.slice(query.indexOf(".where("))
					: "";
				if (
					query.includes("notDrillApp()") ||
					// The drill sweep: drill copies only, on purpose.
					query.includes("isNotNull(apps.drillId)") ||
					BY_ID.test(where)
				) {
					continue;
				}
				const reviewed = Object.keys(REVIEWED).some((key) => {
					const [keyFile, marker] = [
						key.slice(0, key.indexOf("#")),
						key.slice(key.indexOf("#") + 1),
					];
					return keyFile === relative && query.includes(marker);
				});
				if (!reviewed) {
					unreviewed.push(`${relative}: ${query.trim().slice(0, 160)}`);
				}
			}
		}
		expect(unreviewed).toEqual([]);
	});
});
