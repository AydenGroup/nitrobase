import { describe, expect, it } from "vitest";
import type { BackupMemberSize } from "#/config/backup-members.ts";
import { detectSizeAnomalies, median, memberSizes } from "./anomaly";

const MiB = 1024 * 1024;
const options = { shrinkRatio: 0.5, floorBytes: 1 * MiB };
const db = (size: number): BackupMemberSize => ({
	path: "db/dump.sql",
	kind: "db",
	size,
});
const volume = (source: string, size: number, index = 0): BackupMemberSize => ({
	path: `volumes/${index}.tar`,
	kind: "volume",
	source,
	size,
});
const env: BackupMemberSize = { path: "env.enc", kind: "env", size: 100 };
const codes = (warnings: { code: string | null }[]) =>
	warnings.map((warning) => warning.code);

describe("median", () => {
	it("handles odd, even and empty lists", () => {
		expect(median([3, 1, 2])).toBe(2);
		expect(median([4, 1, 2, 3])).toBe(2.5);
		expect(median([])).toBe(0);
	});
});

describe("detectSizeAnomalies", () => {
	const usual = [env, db(100 * MiB), volume("uploads", 40 * MiB)];
	const history = [usual, usual, usual, usual, usual];

	it("is quiet without history, and when sizes are as usual or grow", () => {
		expect(detectSizeAnomalies([db(1)], [], options)).toEqual([]);
		// One previous backup is not a baseline (default minHistory 2).
		expect(detectSizeAnomalies([db(1)], [usual], options)).toEqual([]);
		expect(
			codes(
				detectSizeAnomalies([db(1)], [usual], { ...options, minHistory: 1 }),
			),
		).toContain("BACKUP_MEMBER_SHRANK");
		expect(detectSizeAnomalies(usual, history, options)).toEqual([]);
		expect(
			detectSizeAnomalies(
				[env, db(500 * MiB), volume("uploads", 41 * MiB)],
				history,
				options,
			),
		).toEqual([]);
	});

	it("warns when a member drops below the ratio of its median", () => {
		const warnings = detectSizeAnomalies(
			[env, db(10 * MiB), volume("uploads", 40 * MiB)],
			history,
			options,
		);
		expect(warnings).toEqual([
			{
				code: "BACKUP_MEMBER_SHRANK",
				params: {
					kind: { $terms: { set: "backup_member", ids: ["db"] } },
					member: "dump.sql",
					size: { $bytes: 10 * MiB },
					median: { $bytes: 100 * MiB },
				},
				text: null,
			},
		]);
	});

	it("uses the median: one odd backup in the history does not move it", () => {
		const noisy = [
			...history.slice(0, 4),
			[env, db(1 * MiB), volume("uploads", 40 * MiB)],
		];
		expect(
			codes(
				detectSizeAnomalies(
					[env, db(60 * MiB), volume("uploads", 40 * MiB)],
					noisy,
					options,
				),
			),
		).toEqual([]);
	});

	it("ignores drops under the floor (tiny members)", () => {
		const small = [
			[volume("cache", 900 * 1024)],
			[volume("cache", 900 * 1024)],
		];
		expect(detectSizeAnomalies([volume("cache", 10)], small, options)).toEqual(
			[],
		);
	});

	it("matches volumes by source, not by archive index", () => {
		const moved = [env, db(100 * MiB), volume("uploads", 40 * MiB, 3)];
		expect(detectSizeAnomalies(moved, history, options)).toEqual([]);
	});

	it("warns about a member every previous backup had", () => {
		expect(detectSizeAnomalies([env, db(100 * MiB)], history, options)).toEqual(
			[
				{
					code: "BACKUP_MEMBER_MISSING",
					params: {
						kind: { $terms: { set: "backup_member", ids: ["volume"] } },
						member: "uploads",
					},
					text: null,
				},
			],
		);
		// One that came and went is not a pattern.
		const once = [[...usual, volume("tmp", 50 * MiB, 1)], usual, usual];
		expect(detectSizeAnomalies(usual, once, options)).toEqual([]);
	});

	it("never compares env or compose members", () => {
		expect(
			detectSizeAnomalies(
				[{ ...env, size: 1 }, db(100 * MiB), volume("uploads", 40 * MiB)],
				[
					[{ ...env, size: 50 * MiB }, ...usual.slice(1)],
					[{ ...env, size: 50 * MiB }, ...usual.slice(1)],
				],
				options,
			),
		).toEqual([]);
	});
});

describe("memberSizes", () => {
	it("keeps path, kind, source and size, drops hashes", () => {
		expect(
			memberSizes({
				members: [
					{ path: "env.enc", kind: "env", sha256: "a".repeat(64), size: 3 },
					{
						path: "volumes/0.tar",
						kind: "volume",
						source: "data",
						sha256: "b".repeat(64),
						size: 9,
					},
				],
			}),
		).toEqual([
			{ path: "env.enc", kind: "env", size: 3 },
			{ path: "volumes/0.tar", kind: "volume", source: "data", size: 9 },
		]);
	});
});
