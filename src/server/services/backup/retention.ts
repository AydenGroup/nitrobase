/**
 * Retention of the successful backups of one app (or the self-backup) on
 * ONE destination: copies on a secondary destination are judged there, on
 * their own. A backup is kept when ANY rule keeps it:
 *
 * - `newest`: the newest successful backup (always);
 * - `last`: one of the newest `keepLast`;
 * - `days`: younger than `keepDays`;
 * - `daily` / `weekly` / `monthly` (GFS): the newest backup of its UTC day,
 *   ISO week (UTC) or UTC month, for the newest `keepDaily` / `keepWeekly` /
 *   `keepMonthly` such periods that have a backup;
 * - `drill`: the newest backup whose restore drill passed;
 * - `verified`: the newest backup whose archive was verified.
 *
 * With no count, age or GFS rule at all, everything is kept. Failed,
 * running and corrupt rows are never selected (no archive to prune; failed
 * rows are cleaned with their policy). Pure.
 */
export interface RetentionRule {
	keepLast: number | null;
	keepDays: number | null;
	keepDaily?: number | null;
	keepWeekly?: number | null;
	keepMonthly?: number | null;
}

export interface RetentionCandidate {
	id: string;
	createdAt: Date;
	status: string;
	/** Last successful archive verification (null: never verified). */
	verifiedAt?: Date | null;
	/**
	 * A restore drill of this backup passed. Only `passed`: a drill that
	 * ended `warning` (restored, but with SQL errors) does not prove a clean
	 * restore, so it never protects a backup from retention.
	 */
	drillPassed?: boolean;
}

export const RETENTION_REASONS = [
	"newest",
	"last",
	"days",
	"daily",
	"weekly",
	"monthly",
	"drill",
	"verified",
] as const;
export type RetentionReason = (typeof RETENTION_REASONS)[number];

const DAY_MS = 24 * 60 * 60 * 1000;

/** UTC day `YYYY-MM-DD`. */
export function dayBucket(at: Date): string {
	return at.toISOString().slice(0, 10);
}

/** UTC month `YYYY-MM`. */
export function monthBucket(at: Date): string {
	return at.toISOString().slice(0, 7);
}

/**
 * ISO 8601 week of the UTC date, `GGGG-Www` (weeks start on Monday; week 1
 * holds the year's first Thursday, so Dec 29-31 may be week 1 of the next
 * year and Jan 1-3 week 52/53 of the previous one).
 */
export function isoWeekBucket(at: Date): string {
	const date = new Date(
		Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()),
	);
	const weekday = date.getUTCDay() || 7; // Monday 1 … Sunday 7
	// The Thursday of this week decides the ISO year.
	date.setUTCDate(date.getUTCDate() + 4 - weekday);
	const year = date.getUTCFullYear();
	const week = Math.ceil(
		((date.getTime() - Date.UTC(year, 0, 1)) / DAY_MS + 1) / 7,
	);
	return `${year}-W${String(week).padStart(2, "0")}`;
}

const GFS_RULES = [
	["daily", "keepDaily", dayBucket],
	["weekly", "keepWeekly", isoWeekBucket],
	["monthly", "keepMonthly", monthBucket],
] as const satisfies readonly [
	RetentionReason,
	keyof RetentionRule,
	(at: Date) => string,
][];

/** A rule that limits retention is set (else everything is kept). */
export function hasRetentionRule(rule: RetentionRule): boolean {
	return [
		rule.keepLast,
		rule.keepDays,
		rule.keepDaily,
		rule.keepWeekly,
		rule.keepMonthly,
	].some((value) => value !== null && value !== undefined);
}

/**
 * Why each successful backup is kept (an empty list: it is past
 * retention). Only successful rows are in the map. It ignores "no rule at
 * all keeps everything": `selectExpired` checks `hasRetentionRule` first.
 */
export function retentionReasons<T extends RetentionCandidate>(
	backups: T[],
	rule: RetentionRule,
	now: Date,
): Map<string, RetentionReason[]> {
	const done = backups
		.filter((backup) => backup.status === "success")
		.sort(
			(a, b) =>
				b.createdAt.getTime() - a.createdAt.getTime() ||
				// Same instant: a stable, deterministic order.
				a.id.localeCompare(b.id),
		);
	const reasons = new Map<string, RetentionReason[]>(
		done.map((backup) => [backup.id, []]),
	);
	const keep = (backup: T | undefined, reason: RetentionReason) => {
		if (backup) reasons.get(backup.id)?.push(reason);
	};
	keep(done[0], "newest");
	const cutoff =
		rule.keepDays === null || rule.keepDays === undefined
			? null
			: now.getTime() - rule.keepDays * DAY_MS;
	for (const [index, backup] of done.entries()) {
		if (rule.keepLast !== null && index < rule.keepLast) keep(backup, "last");
		if (cutoff !== null && backup.createdAt.getTime() >= cutoff) {
			keep(backup, "days");
		}
	}
	for (const [reason, key, bucketOf] of GFS_RULES) {
		const limit = rule[key];
		if (limit === null || limit === undefined || limit <= 0) continue;
		const seen = new Set<string>();
		for (const backup of done) {
			if (seen.size >= limit) break;
			const bucket = bucketOf(backup.createdAt);
			if (seen.has(bucket)) continue;
			seen.add(bucket);
			keep(backup, reason);
		}
	}
	keep(
		done.find((backup) => backup.drillPassed),
		"drill",
	);
	keep(
		done.find((backup) => backup.verifiedAt),
		"verified",
	);
	return reasons;
}

/** Successful backups no rule keeps (see the module comment). */
export function selectExpired<T extends RetentionCandidate>(
	backups: T[],
	rule: RetentionRule,
	now: Date,
): T[] {
	if (!hasRetentionRule(rule)) return [];
	const reasons = retentionReasons(backups, rule, now);
	return backups
		.filter((backup) => reasons.get(backup.id)?.length === 0)
		.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

/** What `ownedBy` / `retentionByPolicy` need of a backup row. */
export interface OwnedCandidate extends RetentionCandidate {
	appId: string | null;
	policyId: string | null;
	destinationId: string;
	trigger: string;
	/** A secondary-destination copy (id of the backup it copies). */
	copyOf?: string | null;
	expiredAt?: Date | null;
}

/** What `ownedBy` / `retentionByPolicy` need of a policy. */
export interface RetentionPolicy extends RetentionRule {
	id: string;
	appId: string | null;
	destinationId: string;
	secondaryDestinationId?: string | null;
	includeManual: boolean;
}

/**
 * The backups a policy's retention judges on `destinationId` (what
 * `applyRetention` prunes, and "kept because"):
 *
 * - on its primary destination: the policy's own backups (plus the app's
 *   manual ones with `includeManual`), never secondary copies;
 * - on its secondary destination: only copies (`copyOf` set) of those,
 *   never other backups that happen to live there;
 * - on any other destination: nothing.
 *
 * Rows already marked expired (append-only destinations) are left out,
 * unless `includeExpired` (the destination is no longer append-only: they
 * are ordinary candidates again).
 */
export function ownedBy<T extends OwnedCandidate>(
	policy: RetentionPolicy,
	destinationId: string,
	backups: T[],
	options: { includeExpired?: boolean } = {},
): T[] {
	const role =
		destinationId === policy.destinationId
			? "primary"
			: destinationId === policy.secondaryDestinationId
				? "secondary"
				: null;
	if (!role) return [];
	return backups.filter(
		(backup) =>
			backup.destinationId === destinationId &&
			(options.includeExpired || !backup.expiredAt) &&
			(role === "secondary" ? !!backup.copyOf : !backup.copyOf) &&
			(backup.policyId === policy.id ||
				(policy.includeManual &&
					policy.appId !== null &&
					backup.appId === policy.appId &&
					backup.trigger === "manual")),
	);
}

/**
 * Why each listed backup is kept by its policy's retention ("kept
 * because"), on the primary and the secondary destination. Backups no
 * policy with a rule judges are absent. The list must hold every newer
 * backup of each one (rules only look at newer ones): newest first, cut
 * at any length, is fine.
 */
export function retentionByPolicy<T extends OwnedCandidate>(
	backups: T[],
	policies: RetentionPolicy[],
	now: Date,
): Map<string, RetentionReason[]> {
	const result = new Map<string, RetentionReason[]>();
	for (const policy of policies) {
		if (!hasRetentionRule(policy)) continue;
		const destinations = [
			policy.destinationId,
			...(policy.secondaryDestinationId ? [policy.secondaryDestinationId] : []),
		];
		for (const destinationId of new Set(destinations)) {
			const reasons = retentionReasons(
				ownedBy(policy, destinationId, backups),
				policy,
				now,
			);
			for (const [id, list] of reasons) result.set(id, list);
		}
	}
	return result;
}
