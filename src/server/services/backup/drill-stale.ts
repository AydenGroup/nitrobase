/**
 * Stale restore drill alert (pure rule, `backup.drill_stale`): an app
 * whose backup policy schedules restore drills, but none passed in the
 * last `days` days.
 *
 * - Only policies with a drill schedule are judged: an app without one
 *   has opted out (or was created before drills were the default), and
 *   its backup page already says "no passed restore drill yet"; alerting
 *   every such app daily would be noise nobody asked for.
 * - Only while scheduled backups are enabled: drills run only then.
 * - The window starts when drills were turned on, or the policy was
 *   turned on again after a pause (`drillEnabledAt`, see
 *   `drillWindowStart`; else the policy's creation): a schedule younger
 *   than the window cannot be late yet.
 * - Only `passed` counts: `warning` (restored with SQL errors) does not,
 *   as for the restore-tested badge and retention.
 */
export interface DrillStalePolicy {
	appId: string;
	enabled: boolean;
	drillCron: string | null;
	drillEnabledAt: Date | null;
	createdAt: Date;
}

export function isDrillStale(
	policy: DrillStalePolicy,
	lastPassedAt: Date | null,
	now: Date,
	days: number,
): boolean {
	if (!policy.enabled || !policy.drillCron) return false;
	const cutoff = now.getTime() - days * 86_400_000;
	const since = (policy.drillEnabledAt ?? policy.createdAt).getTime();
	if (since > cutoff) return false;
	return !lastPassedAt || lastPassedAt.getTime() <= cutoff;
}

/**
 * `drillEnabledAt` of a saved policy: now when drills get scheduled, or
 * when a policy with drills is turned on again after a pause (no drill ran
 * while it was off: the alert must not fire the next morning); kept
 * otherwise; null without drills.
 */
export function drillWindowStart(
	existing: Pick<
		DrillStalePolicy,
		"enabled" | "drillCron" | "drillEnabledAt" | "createdAt"
	> | null,
	next: { enabled: boolean; drillCron: string | null },
	now: Date,
): Date | null {
	if (!next.drillCron) return null;
	if (!existing?.drillCron) return now;
	if (next.enabled && !existing.enabled) return now;
	return existing.drillEnabledAt ?? existing.createdAt;
}
