import { describe, expect, it } from "vitest";
import type { DrillCheck } from "#/config/backup-drill.ts";
import {
	capChecks,
	drillStatus,
	estimatedNeed,
	fileCheck,
	freeSpaceCommand,
	memberStatsCommand,
	parseFileStats,
	parseFreeSpace,
	restoredBytes,
	targetStatsCommand,
} from "./drill";

const table = (name: string, status: DrillCheck["status"]): DrillCheck => ({
	kind: "table",
	name,
	status,
});

describe("drillStatus", () => {
	it("fails on any failed check, warns on a warning, else passes", () => {
		expect(drillStatus([table("a", "passed"), table("b", "skipped")])).toBe(
			"passed",
		);
		expect(drillStatus([table("a", "warning"), table("b", "passed")])).toBe(
			"warning",
		);
		expect(drillStatus([table("a", "warning"), table("b", "failed")])).toBe(
			"failed",
		);
		expect(drillStatus([])).toBe("passed");
	});
});

describe("capChecks", () => {
	it("keeps everything under the cap", () => {
		const checks = [table("a", "passed")];
		expect(capChecks(checks, 5)).toBe(checks);
	});

	it("keeps other kinds and failures first, then says how many were dropped", () => {
		const checks: DrillCheck[] = [
			{ kind: "archive", name: "x.tar.zst", status: "passed" },
			table("t1", "passed"),
			table("t2", "passed"),
			table("t3", "failed"),
			table("t4", "passed"),
		];
		const capped = capChecks(checks, 4);
		expect(capped.map((check) => check.name)).toEqual([
			"x.tar.zst",
			"t1",
			"t3",
			"…",
		]);
		expect(capped[3].reason).toMatchObject({
			code: "DRILL_CHECKS_TRUNCATED",
			params: { count: 2 },
		});
	});
});

describe("file checks", () => {
	it("passes on the same files and bytes, fails otherwise", () => {
		expect(
			fileCheck(
				"volume",
				"data",
				{ files: 2, bytes: 10 },
				{ files: 2, bytes: 10 },
			).status,
		).toBe("passed");
		const failed = fileCheck(
			"path",
			"pb_data",
			{ files: 2, bytes: 10 },
			{ files: 1, bytes: 10 },
		);
		expect(failed).toMatchObject({
			status: "failed",
			reason: { code: "DRILL_FILES_MISMATCH" },
		});
	});

	it("parses `<files> <bytes>`", () => {
		expect(parseFileStats("3 4096\n")).toEqual({ files: 3, bytes: 4096 });
		expect(() => parseFileStats("tar: error")).toThrow();
	});

	it("reads members and targets read-only in the tools container", () => {
		const member = memberStatsCommand(
			"tools:1",
			"/w/drill-ab12cd34",
			"volumes/0.tar",
		);
		expect(member).toContain("--network none");
		expect(member).toContain("-v '/w/drill-ab12cd34:/work:ro'");
		expect(member.endsWith("sh 'volumes/0.tar'")).toBe(true);
		expect(() =>
			memberStatsCommand("tools:1", "/w", "../etc/passwd"),
		).toThrow();
		const target = targetStatsCommand("tools:1", "app-1_data");
		expect(target).toContain("-v 'app-1_data:/dst:ro'");
		expect(target).toContain("-printf");
	});
});

describe("disk space", () => {
	it("measures each path (or its nearest parent) and keeps the smallest", () => {
		const command = freeSpaceCommand([
			"/opt/nitrobase/backup-work",
			"/var/lib/docker",
		]);
		expect(command).toContain("'/opt/nitrobase/backup-work' '/var/lib/docker'");
		expect(command).toContain("df -Pk");
		expect(parseFreeSpace("2048\n1024\n")).toBe(1024 * 1024);
		expect(() => parseFreeSpace("")).toThrow();
		expect(() => parseFreeSpace("df: error")).toThrow();
	});

	it("estimates before the archive is known, sums data members after", () => {
		expect(
			estimatedNeed({ archiveBytes: 1000, factor: 4, headroomBytes: 10 }),
		).toBe(4010);
		expect(
			restoredBytes({
				members: [
					{ path: "env.enc", kind: "env", sha256: "a", size: 5 },
					{ path: "db/x.sql", kind: "db", sha256: "a", size: 100 },
					{ path: "volumes/0.tar", kind: "volume", sha256: "a", size: 20 },
					{ path: "files/0.tar", kind: "path", sha256: "a", size: 3 },
				],
			}),
		).toBe(123);
	});
});
