import { describe, expect, it } from "vitest";
import {
	dayBucket,
	hasRetentionRule,
	isoWeekBucket,
	monthBucket,
	ownedBy,
	type RetentionCandidate,
	type RetentionRule,
	retentionByPolicy,
	retentionReasons,
	selectExpired,
} from "./retention";

const now = new Date("2026-10-10T00:00:00Z");
const day = 24 * 60 * 60 * 1000;
const backup = (
	id: string,
	daysAgo: number,
	status: "success" | "failed" | "corrupt" | "running" = "success",
	extra: Partial<RetentionCandidate> = {},
): RetentionCandidate => ({
	id,
	status,
	createdAt: new Date(now.getTime() - daysAgo * day),
	...extra,
});
const at = (id: string, iso: string, extra: Partial<RetentionCandidate> = {}) =>
	({ id, status: "success", createdAt: new Date(iso), ...extra }) as const;
const all = [
	backup("a", 0),
	backup("b", 1),
	backup("c", 2),
	backup("d", 10),
	backup("e", 30),
	backup("f", 3, "failed"),
];
const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
const none: RetentionRule = { keepLast: null, keepDays: null };
const rule = (partial: Partial<RetentionRule>): RetentionRule => ({
	...none,
	...partial,
});

describe("selectExpired", () => {
	it("keeps everything without rules", () => {
		expect(selectExpired(all, none, now)).toEqual([]);
		expect(
			selectExpired(
				all,
				{ ...none, keepDaily: null, keepWeekly: null, keepMonthly: null },
				now,
			),
		).toEqual([]);
	});
	it("keeps the newest N", () => {
		expect(ids(selectExpired(all, rule({ keepLast: 2 }), now))).toEqual([
			"c",
			"d",
			"e",
		]);
	});
	it("keeps the last D days", () => {
		expect(ids(selectExpired(all, rule({ keepDays: 7 }), now))).toEqual([
			"d",
			"e",
		]);
	});
	it("keeps the union of both rules and never touches failed rows", () => {
		expect(ids(selectExpired(all, { keepLast: 4, keepDays: 1 }, now))).toEqual([
			"e",
		]);
	});
	it("never prunes the newest successful backup", () => {
		expect(
			ids(selectExpired([backup("old", 100)], rule({ keepDays: 1 }), now)),
		).toEqual([]);
	});
	it("ignores failed, running and corrupt rows, even when they are newer", () => {
		const rows = [
			backup("failed", 0, "failed"),
			backup("running", 0, "running"),
			backup("corrupt", 0, "corrupt"),
			backup("ok1", 5),
			backup("ok2", 6),
		];
		// keepLast 1 counts successful backups only: ok1 is the newest.
		expect(ids(selectExpired(rows, rule({ keepLast: 1 }), now))).toEqual([
			"ok2",
		]);
	});
	it("keeps the newest drill-passed backup on top of the other rules", () => {
		const rows = [
			backup("a", 0),
			backup("b", 1),
			backup("c", 2, "success", { drillPassed: true }),
			backup("d", 3, "success", { drillPassed: true }),
		];
		expect(ids(selectExpired(rows, rule({ keepLast: 1 }), now))).toEqual([
			"b",
			"d",
		]);
	});
	it("keeps the newest verified backup", () => {
		const rows = [
			backup("a", 0),
			backup("b", 1),
			backup("c", 2, "success", { verifiedAt: new Date(now) }),
			backup("d", 3, "success", { verifiedAt: new Date(now) }),
		];
		expect(ids(selectExpired(rows, rule({ keepLast: 1 }), now))).toEqual([
			"b",
			"d",
		]);
	});
	it("a drill or verification of a failed row keeps nothing", () => {
		const rows = [
			backup("a", 0),
			backup("b", 1),
			backup("x", 2, "corrupt", { drillPassed: true }),
		];
		expect(ids(selectExpired(rows, rule({ keepLast: 1 }), now))).toEqual(["b"]);
	});
	it("judges copies like any other row of their destination", () => {
		// The caller passes one destination's rows: a copy is just a row.
		const rows = [
			{ ...backup("copy1", 0), copyOf: "p1" },
			{ ...backup("copy2", 1), copyOf: "p2" },
			{ ...backup("copy3", 2), copyOf: "p3" },
		];
		const expired = selectExpired(rows, rule({ keepLast: 2 }), now);
		expect(ids(expired)).toEqual(["copy3"]);
		expect(expired[0].copyOf).toBe("p3");
	});
	it("is deterministic for backups made at the same instant", () => {
		const rows = [
			at("b", "2026-10-09T03:00:00Z"),
			at("a", "2026-10-09T03:00:00Z"),
		];
		expect(ids(selectExpired(rows, rule({ keepLast: 1 }), now))).toEqual(["b"]);
	});
});

describe("GFS rules", () => {
	it("keeps the newest backup of each of the last N days that have one", () => {
		const rows = [
			at("d10-late", "2026-10-09T23:30:00Z"),
			at("d10-early", "2026-10-09T01:00:00Z"),
			at("d9", "2026-10-08T03:00:00Z"),
			// a gap: Oct 7 has no backup, so it does not use up a slot
			at("d6", "2026-10-06T03:00:00Z"),
			at("d5", "2026-10-05T03:00:00Z"),
		];
		expect(ids(selectExpired(rows, rule({ keepDaily: 3 }), now))).toEqual([
			"d10-early",
			"d5",
		]);
	});
	it("buckets days in UTC", () => {
		// 23:30 UTC and 00:30 UTC the next day are different days.
		const rows = [
			at("next", "2026-10-09T00:30:00Z"),
			at("prev", "2026-10-08T23:30:00Z"),
			at("older", "2026-10-08T01:00:00Z"),
		];
		expect(ids(selectExpired(rows, rule({ keepDaily: 2 }), now))).toEqual([
			"older",
		]);
	});
	it("weeks start on Monday (ISO)", () => {
		const rows = [
			at("mon", "2026-10-05T03:00:00Z"), // Monday, W41
			at("sun", "2026-10-04T03:00:00Z"), // Sunday, W40
			at("sat", "2026-10-03T03:00:00Z"), // Saturday, W40
			at("prev-mon", "2026-09-28T03:00:00Z"), // Monday, W40
		];
		expect(ids(selectExpired(rows, rule({ keepWeekly: 2 }), now))).toEqual([
			"sat",
			"prev-mon",
		]);
	});
	it("ISO weeks across the year rollover", () => {
		// 2026-12-31 (Thu) and 2027-01-01 (Fri) are both 2026-W53;
		// 2027-01-04 (Mon) opens 2027-W01. 2020-12-31 … 2021-01-03 is 2020-W53.
		expect(isoWeekBucket(new Date("2026-12-31T12:00:00Z"))).toBe("2026-W53");
		expect(isoWeekBucket(new Date("2027-01-01T12:00:00Z"))).toBe("2026-W53");
		expect(isoWeekBucket(new Date("2027-01-03T23:59:59Z"))).toBe("2026-W53");
		expect(isoWeekBucket(new Date("2027-01-04T00:00:00Z"))).toBe("2027-W01");
		// 2025-12-29 (Mon) is 2026-W01.
		expect(isoWeekBucket(new Date("2025-12-29T00:00:00Z"))).toBe("2026-W01");
		expect(isoWeekBucket(new Date("2025-12-28T23:59:59Z"))).toBe("2025-W52");
		expect(isoWeekBucket(new Date("2021-01-03T10:00:00Z"))).toBe("2020-W53");
		expect(isoWeekBucket(new Date("2026-10-05T00:00:00Z"))).toBe("2026-W41");
		const later = new Date("2027-02-01T00:00:00Z");
		const rows = [
			at("jan4", "2027-01-04T03:00:00Z"),
			at("jan1", "2027-01-01T03:00:00Z"),
			at("dec31", "2026-12-31T03:00:00Z"),
			at("dec28", "2026-12-28T03:00:00Z"),
			at("dec27", "2026-12-27T03:00:00Z"),
		];
		// Two weeks: 2027-W01 (jan4) and 2026-W53 (jan1, newest of it).
		expect(ids(selectExpired(rows, rule({ keepWeekly: 2 }), later))).toEqual([
			"dec31",
			"dec28",
			"dec27",
		]);
	});
	it("months across the year rollover", () => {
		expect(monthBucket(new Date("2026-12-31T23:59:59Z"))).toBe("2026-12");
		expect(monthBucket(new Date("2027-01-01T00:00:00Z"))).toBe("2027-01");
		expect(dayBucket(new Date("2027-01-01T00:00:00Z"))).toBe("2027-01-01");
		const later = new Date("2027-03-01T00:00:00Z");
		const rows = [
			at("jan2", "2027-01-02T03:00:00Z"),
			at("jan1", "2027-01-01T03:00:00Z"),
			at("dec31", "2026-12-31T03:00:00Z"),
			at("dec1", "2026-12-01T03:00:00Z"),
			at("nov30", "2026-11-30T03:00:00Z"),
		];
		expect(ids(selectExpired(rows, rule({ keepMonthly: 2 }), later))).toEqual([
			"jan1",
			"dec1",
			"nov30",
		]);
	});
	it("a backup is kept when ANY rule keeps it", () => {
		const rows = [
			at("a", "2026-10-09T03:00:00Z"),
			at("b", "2026-10-08T03:00:00Z"),
			at("c", "2026-09-30T03:00:00Z"),
			at("d", "2026-09-15T03:00:00Z", { verifiedAt: new Date(now) }),
			at("e", "2026-08-31T03:00:00Z"),
			at("f", "2026-08-01T03:00:00Z", { drillPassed: true }),
			at("g", "2026-07-15T03:00:00Z"),
		];
		const reasons = retentionReasons(
			rows,
			rule({ keepLast: 1, keepDays: 3, keepMonthly: 3 }),
			now,
		);
		expect(Object.fromEntries(reasons)).toEqual({
			a: ["newest", "last", "days", "monthly"],
			b: ["days"],
			c: ["monthly"],
			d: ["verified"],
			e: ["monthly"],
			f: ["drill"],
			g: [],
		});
		expect(
			ids(
				selectExpired(
					rows,
					rule({ keepLast: 1, keepDays: 3, keepMonthly: 3 }),
					now,
				),
			),
		).toEqual(["g"]);
	});
	it("counts only successful backups in buckets", () => {
		const rows = [
			{ ...at("failed-today", "2026-10-09T05:00:00Z"), status: "failed" },
			at("ok-today", "2026-10-09T03:00:00Z"),
			at("yesterday", "2026-10-08T03:00:00Z"),
			at("before", "2026-10-07T03:00:00Z"),
		];
		expect(ids(selectExpired(rows, rule({ keepDaily: 2 }), now))).toEqual([
			"before",
		]);
	});
	it("a zero GFS count keeps nothing extra but still counts as a rule", () => {
		expect(hasRetentionRule(rule({ keepDaily: 0 }))).toBe(true);
		expect(hasRetentionRule(none)).toBe(false);
		expect(
			ids(
				selectExpired(
					[at("a", "2026-10-09T00:00:00Z"), at("b", "2026-10-08T00:00:00Z")],
					rule({ keepDaily: 0 }),
					now,
				),
			),
		).toEqual(["b"]);
	});
});

describe("retentionByPolicy", () => {
	const row = (
		id: string,
		destinationId: string,
		daysAgo: number,
		extra: Partial<Parameters<typeof retentionByPolicy>[0][number]> = {},
	) => ({
		...backup(id, daysAgo),
		appId: "app-1",
		policyId: "policy-1",
		destinationId,
		trigger: "schedule",
		expiredAt: null,
		...extra,
	});
	const policy = {
		id: "policy-1",
		appId: "app-1",
		destinationId: "primary",
		secondaryDestinationId: "secondary",
		includeManual: false,
		keepLast: 1,
		keepDays: null,
	};

	it("judges the primary and the secondary destination separately", () => {
		const rows = [
			row("p1", "primary", 0),
			row("c1", "secondary", 0, { copyOf: "p1" } as never),
			row("p2", "primary", 1),
			row("c2", "secondary", 1, { copyOf: "p2" } as never),
			row("manual", "primary", 0.5, { trigger: "manual", policyId: null }),
			row("expired", "secondary", 5, { expiredAt: new Date(now) }),
			row("elsewhere", "other", 3),
		];
		const reasons = retentionByPolicy(rows, [policy], now);
		expect(Object.fromEntries(reasons)).toEqual({
			p1: ["newest", "last"],
			p2: [],
			c1: ["newest", "last"],
			c2: [],
		});
		// Manual backups count only when the policy includes them.
		const withManual = retentionByPolicy(
			rows,
			[{ ...policy, includeManual: true }],
			now,
		);
		expect(withManual.get("manual")).toEqual([]);
		expect(withManual.get("p1")).toEqual(["newest", "last"]);
	});

	it("a policy without rules judges nothing", () => {
		const rows = [row("p1", "primary", 0)];
		expect(
			retentionByPolicy(rows, [{ ...policy, keepLast: null }], now).size,
		).toBe(0);
	});
});

describe("ownedBy", () => {
	const policy = {
		id: "policy-1",
		appId: "app-1",
		destinationId: "primary",
		secondaryDestinationId: "secondary",
		includeManual: true,
		keepLast: 1,
		keepDays: null,
	};
	const row = (
		id: string,
		destinationId: string,
		extra: Record<string, unknown> = {},
	) => ({
		...backup(id, 0),
		appId: "app-1",
		policyId: "policy-1",
		destinationId,
		trigger: "schedule",
		copyOf: null as string | null,
		expiredAt: null as Date | null,
		...extra,
	});
	const rows = [
		row("p", "primary"),
		row("p-manual", "primary", { policyId: null, trigger: "manual" }),
		row("p-other-app", "primary", {
			appId: "app-2",
			policyId: null,
			trigger: "manual",
		}),
		row("c-on-primary", "primary", { copyOf: "x" }),
		row("c", "secondary", { copyOf: "p" }),
		row("c-manual", "secondary", {
			copyOf: "p-manual",
			policyId: null,
			trigger: "manual",
		}),
		row("s-manual", "secondary", { policyId: null, trigger: "manual" }),
		row("c-other-policy", "secondary", { copyOf: "y", policyId: "policy-2" }),
		row("c-expired", "secondary", { copyOf: "z", expiredAt: new Date(now) }),
		row("elsewhere", "third"),
	];

	it("primary: the policy's backups and the app's manual ones, never copies", () => {
		expect(ids(ownedBy(policy, "primary", rows))).toEqual(["p", "p-manual"]);
	});
	it("secondary: only this policy's copies, never other backups stored there", () => {
		expect(ids(ownedBy(policy, "secondary", rows))).toEqual(["c", "c-manual"]);
	});
	it("without includeManual, manual backups and their copies are not judged", () => {
		const scheduledOnly = { ...policy, includeManual: false };
		expect(ids(ownedBy(scheduledOnly, "primary", rows))).toEqual(["p"]);
		expect(ids(ownedBy(scheduledOnly, "secondary", rows))).toEqual(["c"]);
	});
	it("another destination: nothing", () => {
		expect(ownedBy(policy, "third", rows)).toEqual([]);
	});
	it("rows marked expired count again once not append-only (includeExpired)", () => {
		expect(
			ids(ownedBy(policy, "secondary", rows, { includeExpired: true })),
		).toEqual(["c", "c-manual", "c-expired"]);
	});
});
