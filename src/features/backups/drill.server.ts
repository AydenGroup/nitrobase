import {
	and,
	desc,
	eq,
	inArray,
	isNotNull,
	isNull,
	lt,
	ne,
	or,
} from "drizzle-orm";
import type { BackupDrillStatus, DrillCheck } from "#/config/backup-drill.ts";
import { destinationCapabilities } from "#/config/backup-drivers.ts";
import { DATABASE_TEMPLATE_ID } from "#/config/database-engines.ts";
import { jobTitle } from "#/config/job-titles.ts";
import { databaseRowRequirements } from "#/config/permissions.ts";
import { getConfig, hostPaths } from "#/config/server.ts";
import { db } from "#/db/index.ts";
import { apps } from "#/db/schema/apps.ts";
import { backupDrills, backups } from "#/db/schema/backups.ts";
import { deployments } from "#/db/schema/server.ts";
import {
	type CommandFailure,
	run,
	teardownApp,
} from "#/features/apps/app-jobs.server.ts";
import {
	createAppRecord,
	getAppRow,
	getAppServer,
} from "#/features/apps/apps.server.ts";
import type { AppRow } from "#/features/apps/schema.ts";
import {
	type Actor,
	assertCanAccess,
	systemActor,
} from "#/features/auth/access.ts";
import {
	type JobContext,
	type JobOutcome,
	redactingContext,
	registerJobRecovery,
	startJob,
} from "#/features/deployments/deployments.server.ts";
import type { ServerRow } from "#/features/servers/schema.ts";
import { getExecutor } from "#/features/servers/servers.server.ts";
import { requireInstanceId } from "#/features/settings/instance-identity.server.ts";
import type { CodedValue, ErrorInfo } from "#/libs/coded.ts";
import { clip } from "#/libs/format.ts";
import { audit } from "#/server/services/audit.ts";
import { toolsCommand } from "#/server/services/backup/archive.ts";
import { DOCKER_ROOT_COMMAND } from "#/server/services/backup/disk-space.ts";
import {
	capChecks,
	drillStatus,
	estimatedNeed,
	fileCheck,
	memberStatsCommand,
	notComparedCheck,
	parseFileStats,
	restoredBytes,
	targetStatsCommand,
} from "#/server/services/backup/drill.ts";
import {
	parseSqliteFiles,
	SQLITE_FILES_SCRIPT,
} from "#/server/services/backup/inspect-nosql.ts";
import {
	errorColumns,
	errorInfoOf,
	redactError,
} from "#/server/services/error-info.ts";
import { emitEvent } from "#/server/services/events/bus.ts";
import type { Executor } from "#/server/services/executor.ts";
import { schedule } from "#/server/services/scheduler.ts";
import { assertServerOwned } from "#/server/services/server-setup.ts";
import { TemplateError } from "#/server/services/templates/naming.ts";
import { AppError, coded } from "#/utils/error.ts";
import { getBackupRow, toolsImage } from "./backups.server";
import { getDestinationRow, pickServer } from "./destinations.server";
import { assertFreeSpace } from "./disk-space.server";
import { newWorkDir, openRclone, type RcloneSession } from "./rclone.server";
import {
	ArchiveIntegrityError,
	cloneSource,
	deployArchive,
	fetchArchive,
	markCorrupt,
	type RestoreReport,
	restoreData,
} from "./restore.server";
import type { BackupDrillDTO, BackupRow, DestinationRow } from "./schema";

/**
 * Restore drills: prove a backup restores, without touching the app.
 *
 * The backup is restored exactly like "restore as a new app" (same fetch,
 * archive state and `restoreData` step) into a throwaway copy: its own app
 * row (marked `drill_id`, hidden everywhere), folder, compose project and
 * volumes, no routes, no published ports. Only the database service runs
 * (as in any restore, before `up`); `runDeploy`'s data-only mode stops
 * there, so app services (web, workers, cron, mail) never start. What was
 * restored is compared with the archive (files and bytes per volume and
 * path, rows per table where the strategy can inspect), then the copy is
 * removed, also on failure and cancel. The production app is never
 * locked, read or changed: the job belongs to the copy.
 */

const DRILL_NAME_SUFFIX = " (restore drill)";

/** What a drill restores from: a backup, or (validating a schedule) the app. */
type DrillSource = Pick<
	BackupRow,
	"templateId" | "version" | "customSpecEncrypted" | "appId" | "serverId"
>;

/**
 * Where the copy runs: the requested server, else the app's own. A
 * server-folder backup lives on the server that made it: that one.
 */
async function drillServer(
	actor: Actor,
	source: DrillSource,
	destination: Pick<DestinationRow, "type">,
	requested: string | undefined,
): Promise<ServerRow> {
	const onServer = destinationCapabilities(destination.type).onServer;
	let serverId = requested;
	if (!serverId && onServer) serverId = source.serverId ?? undefined;
	if (!serverId && source.appId) {
		serverId = (await getAppRow(actor, source.appId).catch(() => null))
			?.serverId;
	}
	serverId ??= source.serverId ?? undefined;
	if (onServer && serverId !== source.serverId) {
		throw new AppError("BACKUP_RESTORE_LOCAL_ONLY");
	}
	return pickServer(actor, serverId);
}

/**
 * Everything a drill of `source` would be refused for, before anything
 * exists: the same rules as "restore as a new app" (template, version,
 * git, compose spec), the server (ready, server-folder backups stay on
 * their server) and the permissions (a drill creates an app there).
 */
export async function assertDrillable(
	actor: Actor,
	source: DrillSource,
	destination: Pick<DestinationRow, "type">,
	serverId: string | undefined,
): Promise<{
	templateId: string;
	custom: Awaited<ReturnType<typeof cloneSource>>["custom"];
	server: ServerRow;
}> {
	for (const permission of source.templateId === DATABASE_TEMPLATE_ID
		? databaseRowRequirements("backup.drill")
		: ["backup.drill" as const]) {
		assertCanAccess(actor, permission);
	}
	const { templateId, custom } = await cloneSource(actor, source);
	const server = await drillServer(actor, source, destination, serverId);
	assertCanAccess(actor, server, "app.deploy", "SERVER_NOT_FOUND");
	return { templateId, custom, server };
}

/**
 * Whether `actor` could schedule drills of `app` (the policy form prefills
 * a weekly drill only then): the checks a drill makes before anything
 * exists, read-only. Refused: the coded reason (shown as a hint).
 */
export async function drillAvailability(
	actor: Actor,
	app: Pick<
		AppRow,
		"id" | "templateId" | "version" | "customSpecEncrypted" | "serverId"
	>,
): Promise<{ available: boolean; reason: ErrorInfo | null }> {
	try {
		await assertDrillable(
			actor,
			{ ...app, appId: app.id },
			// Remote storage: the app's own server runs the drill either way.
			{ type: "" },
			undefined,
		);
		return { available: true, reason: null };
	} catch (error) {
		return { available: false, reason: errorInfoOf(error) };
	}
}

/** Finished time of the newest passed drill of an app's backups. */
export async function lastPassedDrillAt(appId: string): Promise<Date | null> {
	const [row] = await db
		.select({
			startedAt: backupDrills.startedAt,
			finishedAt: backupDrills.finishedAt,
		})
		.from(backupDrills)
		.where(
			and(eq(backupDrills.appId, appId), eq(backupDrills.status, "passed")),
		)
		.orderBy(desc(backupDrills.startedAt))
		.limit(1);
	return row ? (row.finishedAt ?? row.startedAt) : null;
}

/** Start a restore drill of one backup (refused like a restore as a new app). */
export async function startBackupDrill(
	actor: Actor,
	input: { backupId: string; serverId?: string },
	options: { trigger: "manual" | "schedule"; policyId?: string } = {
		trigger: "manual",
	},
): Promise<{ drillId: string; deploymentId: string }> {
	const backup = await getBackupRow(actor, input.backupId);
	if (backup.status !== "success" || backup.kind === "panel") {
		throw new AppError("BACKUP_RESTORE_NOT_SUCCESSFUL");
	}
	if (!backup.path || !backup.checksum) {
		throw new AppError("BACKUP_NO_ARCHIVE");
	}
	const destination = await getDestinationRow(actor, backup.destinationId);
	const { templateId, custom, server } = await assertDrillable(
		actor,
		backup,
		destination,
		input.serverId,
	);
	const [drill] = await db
		.insert(backupDrills)
		.values({
			teamId: backup.teamId,
			userId: actor.userId,
			appId: backup.appId,
			backupId: backup.id,
			policyId: options.policyId ?? null,
			serverId: server.id,
			trigger: options.trigger,
			status: "running",
			appName: backup.appName,
			backupCreatedAt: backup.createdAt,
			backupPath: backup.path,
		})
		.returning();
	let copy: AppRow | null = null;
	let deploymentId: string;
	try {
		copy = await createAppRecord(
			actor,
			{
				templateId,
				serverId: server.id,
				name: `${clip(backup.appName ?? templateId, 40)}${DRILL_NAME_SUFFIX}`,
				version: backup.version ?? undefined,
				inputs: {},
				custom: custom ?? undefined,
				// The backed-up app was deployed with the template's warnings shown.
				acknowledged: true,
			},
			{ drillId: drill.id },
		);
		const copyId = copy.id;
		// Locks the copy only, not the server: a drill can take hours, and
		// the app's (and other apps') deploys and backups keep running. It
		// touches nothing shared: its own compose project, volumes, folder
		// and staging folder; no routes, no link networks. Server-level jobs
		// about no app (bootstrap, staging cleanup) still wait for it.
		({ deploymentId } = await startJob(
			{
				actor,
				serverId: copy.serverId,
				appId: copy.id,
				type: "backup_drill",
				title: jobTitle("backup_drill", { app: backup.appName ?? copy.name }),
				lock: "app",
			},
			(ctx) =>
				runDrill({ drillId: drill.id, backup, destination, copyId }, ctx),
		));
	} catch (error) {
		// The job never started, nothing reached the server: the rows go,
		// the caller sees why (a busy server is retried by the scheduler).
		if (copy) await db.delete(apps).where(eq(apps.id, copy.id));
		await db.delete(backupDrills).where(eq(backupDrills.id, drill.id));
		throw error;
	}
	// The job runs from here: its rows stay whatever happens below (the job
	// records its deployment id itself and always removes the copy).
	audit({
		actor,
		action: "backup.drill",
		targetType: "backup",
		targetId: backup.id,
		meta: {
			drillId: drill.id,
			serverId: server.id,
			trigger: options.trigger,
		},
	});
	await db
		.update(backupDrills)
		.set({ deploymentId })
		.where(eq(backupDrills.id, drill.id))
		.catch((error) =>
			console.warn(
				`[backups] drill ${drill.id}: deployment id not stored`,
				error,
			),
		);
	return { drillId: drill.id, deploymentId };
}

/**
 * A scheduled drill refused before it could start (the app became a git
 * app, the server is gone, a permission was revoked…): recorded as a
 * failed drill and notified, never only logged.
 */
export async function recordRefusedDrill(
	policy: {
		id: string;
		teamId: string;
		userId: string | null;
		appId: string | null;
	},
	backup: BackupRow | null,
	error: unknown,
): Promise<void> {
	const [app] = policy.appId
		? await db
				.select({ name: apps.name, serverId: apps.serverId })
				.from(apps)
				.where(eq(apps.id, policy.appId))
				.limit(1)
		: [];
	const now = new Date();
	const [drill] = await db
		.insert(backupDrills)
		.values({
			teamId: policy.teamId,
			userId: policy.userId,
			appId: policy.appId,
			backupId: backup?.id ?? null,
			policyId: policy.id,
			trigger: "schedule",
			status: "failed",
			appName: backup?.appName ?? app?.name ?? null,
			backupCreatedAt: backup?.createdAt ?? null,
			backupPath: backup?.path ?? null,
			...errorColumns(error),
			startedAt: now,
			finishedAt: now,
			durationMs: 0,
		})
		.returning({ id: backupDrills.id });
	emitEvent({
		id: "backup.drill_failed",
		teamId: policy.teamId,
		userId: null,
		subject: drill.id,
		serverId: null,
		appId: policy.appId,
		params: {
			target: backup?.appName ?? app?.name ?? "",
			date: backup ? { $date: backup.createdAt.toISOString() } : "",
			error: { $error: errorInfoOf(error) },
		},
	});
}

interface DrillInput {
	drillId: string;
	backup: BackupRow;
	destination: DestinationRow;
	copyId: string;
}

/** The drill job: restore into the copy, compare, always remove the copy. */
export async function runDrill(
	input: DrillInput,
	ctx: JobContext,
): Promise<JobOutcome> {
	const { backup } = input;
	const config = getConfig();
	const startedAt = Date.now();
	const checks: DrillCheck[] = [];
	let failure: unknown = null;
	ctx.setCancelState?.("drill_copy_removed");
	await db
		.update(backupDrills)
		.set({ deploymentId: ctx.deploymentId })
		.where(eq(backupDrills.id, input.drillId));
	const [copy] = await db
		.select()
		.from(apps)
		.where(eq(apps.id, input.copyId))
		.limit(1);
	if (!copy) {
		return finish(input, ctx, startedAt, checks, new AppError("APP_NOT_FOUND"));
	}
	let executor: Executor | null = null;
	let session: RcloneSession | null = null;
	try {
		executor = await getExecutor(await getAppServer(copy));
		const exec = (command: string, failed: CommandFailure, log = ctx) =>
			run(executor as Executor, log, command, failed, {
				quiet: true,
				timeoutMs: config.BACKUP_JOB_TIMEOUT_MS,
			});
		// Never restore onto a server another Nitrobase instance manages.
		await assertServerOwned(executor, await requireInstanceId());
		ctx.event("drill.starting", {
			app: backup.appName ?? "",
			date: { $date: backup.createdAt.toISOString() },
			copy: copy.folder,
		});

		// Disk space: before the download (estimated from the archive), and
		// with the real sizes once extracted.
		const dockerRoot = (await exec(DOCKER_ROOT_COMMAND, "DRILL_STATS_FAILED"))
			.trim()
			.split("\n")[0];
		const paths = [hostPaths().backupWork, hostPaths().apps];
		if (dockerRoot?.startsWith("/")) paths.push(dockerRoot);
		const headroom = config.BACKUP_DRILL_HEADROOM_MB * 1024 * 1024;
		const checkSpace = (needed: number) =>
			assertFreeSpace({
				read: (command) => exec(command, "DRILL_STATS_FAILED"),
				log: ctx,
				paths,
				needed,
				refusal: "DRILL_DISK_SPACE",
				event: "drill.disk_space",
			});
		await checkSpace(
			estimatedNeed({
				archiveBytes: backup.sizeBytes ?? 0,
				factor: config.BACKUP_DRILL_SPACE_FACTOR,
				headroomBytes: headroom,
			}),
		);

		const workDir = newWorkDir("drill");
		await ctx.setWorkDir?.(workDir);
		session = await openRclone(executor, input.destination, workDir);
		const redacting = redactingContext(ctx, session.redact);
		const fetched = await fetchArchive(executor, session, backup, redacting);
		checks.push({
			kind: "archive",
			name: backup.path?.split("/").pop() ?? backup.id,
			status: "passed",
		});
		await checkSpace(restoredBytes(fetched.manifest) + headroom);
		if (fetched.manifest.app.templateId !== copy.templateId) {
			throw new TemplateError("RESTORE_TEMPLATE_MISMATCH", {
				template: fetched.manifest.app.templateId,
			});
		}

		const tools = toolsImage();
		const work = session.workDir;
		const report: RestoreReport = {
			dataRestored: async ({ targets, skipped }) => {
				let failed = 0;
				for (const target of targets) {
					const expected = parseFileStats(
						await exec(
							memberStatsCommand(tools.image, work, target.member),
							"DRILL_STATS_FAILED",
							redacting,
						),
					);
					const actual = parseFileStats(
						await exec(
							targetStatsCommand(tools.image, target.target),
							"DRILL_STATS_FAILED",
							redacting,
						),
					);
					const check = fileCheck(
						target.volume ? "volume" : "path",
						target.source,
						expected,
						actual,
					);
					if (check.status === "failed") failed += 1;
					checks.push(check);
					// SQLite files in it (e.g. PocketBase's pb_data): intact?
					const sqlite = parseSqliteFiles(
						await exec(
							toolsCommand(
								tools.image,
								[{ source: target.target, target: "/dst", readOnly: true }],
								SQLITE_FILES_SCRIPT,
							),
							"DRILL_STATS_FAILED",
							redacting,
						),
						target.source,
					);
					if (sqlite?.length) {
						checks.push(...sqlite);
						redacting.event("drill.sqlite_checked", {
							count: sqlite.length,
							failed: sqlite.filter((item) => item.status === "failed").length,
						});
					}
				}
				for (const item of skipped) {
					checks.push({
						kind: item.volume ? "volume" : "path",
						name: item.source,
						status: "skipped",
						reason: coded("DRILL_MEMBER_SKIPPED"),
					});
				}
				redacting.event("drill.files_compared", {
					count: targets.length,
					failed,
				});
			},
			databaseLoaded: async ({
				strategy,
				container,
				dumpMember,
				sqlErrors,
			}) => {
				if (sqlErrors > 0) {
					checks.push({
						kind: "database",
						name: strategy.id,
						status: "warning",
						actual: { errors: sqlErrors },
						reason: coded("DRILL_DATABASE_SQL_ERRORS", { count: sqlErrors }),
					});
				}
				if (!strategy.inspect) {
					checks.push(notComparedCheck(strategy.id));
					redacting.event("drill.not_compared", { strategy: strategy.id });
					return;
				}
				if (sqlErrors === 0) {
					checks.push({
						kind: "database",
						name: strategy.id,
						status: "passed",
						actual: { errors: 0 },
					});
				}
				// The dump's own facts (read-only, no network), then the
				// restored catalog's; compared in TypeScript with the counts
				// stored with the backup, if any (older backups: none).
				const { expectedScript } = strategy.inspect;
				const expected = expectedScript
					? await exec(
							toolsCommand(
								tools.image,
								[{ source: work, target: "/work", readOnly: true }],
								expectedScript,
								[`/work/x/${dumpMember}`],
							),
							"DRILL_INSPECT_FAILED",
							redacting,
						)
					: "";
				const actual = await exec(
					strategy.inspect.actualCommand(container),
					"DRILL_INSPECT_FAILED",
					redacting,
				);
				const captured =
					backup.members?.find((member) => member.kind === "db")?.counts ??
					null;
				const tables = strategy.inspect.compare(expected, actual, captured);
				checks.push(...tables);
				const items = tables.filter(
					(check) => check.kind === "table" || check.kind === "collection",
				).length;
				const failedItems = tables.filter(
					(check) => check.status === "failed",
				).length;
				if (items > 0) {
					redacting.event("drill.tables_compared", {
						count: items,
						failed: failedItems,
					});
				} else {
					redacting.event("drill.database_compared", {
						count: tables.length,
						failed: failedItems,
					});
				}
			},
		};
		// The drill's cancel state stands: the deploy's own states describe
		// an app, not a copy that is removed anyway.
		const deployCtx: JobContext = { ...redacting, setCancelState: () => {} };
		const outcome = await deployArchive(
			copy,
			fetched,
			{
				clone: true,
				dataOnly: true,
				beforeUp: restoreData(session, fetched, deployCtx, {
					report,
					newApp: true,
				}),
			},
			deployCtx,
		);
		if (!outcome.success) throw outcome.error ?? new AppError("JOB_FAILED");
	} catch (error) {
		if (error instanceof ArchiveIntegrityError) {
			await markCorrupt(backup, error);
			checks.push({
				kind: "archive",
				name: backup.path?.split("/").pop() ?? backup.id,
				status: "failed",
				reason: errorInfoOf(error),
			});
		}
		failure = session ? redactError(error, session.redact) : error;
	} finally {
		// Whatever happened, and even after a cancel (no signal: the
		// teardown must not be aborted too).
		const cleanup = await removeCopy(executor, input.copyId, {
			...ctx,
			signal: undefined,
		});
		if (cleanup) checks.push(cleanup);
		await session?.close().catch(() => undefined);
		if (session) await ctx.setWorkDir?.(null);
		executor?.close();
	}
	return finish(input, ctx, startedAt, checks, failure);
}

/** Tear the copy down (volumes and folder; images are shared: kept). */
async function removeCopy(
	executor: Executor | null,
	copyId: string,
	ctx: JobContext,
): Promise<DrillCheck | null> {
	try {
		const [copy] = await db
			.select()
			.from(apps)
			.where(and(eq(apps.id, copyId), isNotNull(apps.drillId)))
			.limit(1);
		if (!copy) return null;
		ctx.event("drill.teardown");
		const own = executor ?? (await getExecutor(await getAppServer(copy)));
		try {
			await teardownApp(
				own,
				copy,
				{ wipeData: true, removeImages: false },
				ctx,
			);
		} finally {
			if (!executor) own.close();
		}
		await db.delete(apps).where(eq(apps.id, copy.id));
		return null;
	} catch (error) {
		const reason = errorInfoOf(error);
		ctx.event("drill.teardown_failed", { error: { $error: reason } });
		// A copy of production data left on a server is never a pass: the
		// drill fails (and notifies); the drill sweep retries the removal.
		return {
			kind: "cleanup",
			name: "copy",
			status: "failed",
			reason: coded("DRILL_TEARDOWN_FAILED", { error: { $error: reason } }),
		};
	}
}

/** Store the result, log it, notify. */
async function finish(
	input: DrillInput,
	ctx: JobContext,
	startedAt: number,
	checks: DrillCheck[],
	failure: unknown,
): Promise<JobOutcome> {
	const config = getConfig();
	const leftover = checks.find(
		(check) => check.kind === "cleanup" && check.status === "failed",
	);
	// A copy left behind fails the drill even after a cancel: never silent.
	const cancelled = !!ctx.signal?.aborted && !leftover;
	const verdict = drillStatus(checks);
	const status: BackupDrillStatus = cancelled
		? "cancelled"
		: failure || leftover
			? "failed"
			: verdict;
	const failedCount = checks.filter(
		(check) => check.status === "failed",
	).length;
	const error =
		failure ??
		(leftover?.reason
			? new AppError(
					"DRILL_TEARDOWN_FAILED",
					leftover.reason.params as { error: CodedValue },
				)
			: null) ??
		(status === "failed"
			? new AppError("DRILL_CHECKS_FAILED", { count: failedCount })
			: null);
	await db
		.update(backupDrills)
		.set({
			status,
			checks: capChecks(checks, config.BACKUP_DRILL_MAX_CHECKS),
			...errorColumns(error),
			finishedAt: new Date(),
			durationMs: Date.now() - startedAt,
		})
		.where(eq(backupDrills.id, input.drillId));
	if (status === "passed") {
		ctx.event("drill.passed", { count: checks.length });
	} else if (status === "warning") {
		ctx.event("drill.passed_warnings", {
			count: checks.filter((check) => check.status === "warning").length,
		});
	} else if (status === "failed" && !failure) {
		ctx.event("drill.failed", { count: failedCount });
	}
	if (status !== "cancelled") {
		const { backup } = input;
		emitEvent({
			id: status === "failed" ? "backup.drill_failed" : "backup.drill_passed",
			teamId: backup.teamId,
			userId: null,
			subject: input.drillId,
			serverId: null,
			appId: backup.appId,
			params: {
				target: backup.appName ?? "",
				date: { $date: backup.createdAt.toISOString() },
				...(status === "failed"
					? { error: { $error: errorInfoOf(error) } }
					: { result: status }),
			},
		});
	}
	return status === "passed" || status === "warning"
		? { success: true }
		: { success: false, error: error ?? new AppError("JOB_CANCELLED") };
}

// ---------------------------------------------------------------------------
// Queries

export function toDrillDTO(
	row: typeof backupDrills.$inferSelect,
): BackupDrillDTO {
	const { teamId: _team, userId: _user, ...rest } = row;
	return rest;
}

export async function listDrills(
	actor: Actor,
	filters: { appId?: string; backupId?: string },
): Promise<BackupDrillDTO[]> {
	// A database's drills need its permissions (the app row's gate).
	if (filters.appId) await getAppRow(actor, filters.appId, "backup.view");
	if (filters.backupId) await getBackupRow(actor, filters.backupId);
	const rows = await db
		.select()
		.from(backupDrills)
		.where(
			and(
				eq(backupDrills.teamId, actor.teamId),
				filters.appId ? eq(backupDrills.appId, filters.appId) : undefined,
				filters.backupId
					? eq(backupDrills.backupId, filters.backupId)
					: undefined,
			),
		)
		.orderBy(desc(backupDrills.startedAt))
		.limit(100);
	return rows.map(toDrillDTO);
}

export async function getDrill(
	actor: Actor,
	id: string,
): Promise<BackupDrillDTO> {
	const [row] = await db
		.select()
		.from(backupDrills)
		.where(eq(backupDrills.id, id))
		.limit(1);
	const drill = assertCanAccess(actor, row, "backup.view", "DRILL_NOT_FOUND");
	// The app's gate (databases need their permissions too).
	if (drill.appId) await getAppRow(actor, drill.appId, "backup.view");
	return toDrillDTO(drill);
}

/** Newest successful app backup of a policy's app on its destination. */
export async function newestDrillableBackup(policy: {
	appId: string | null;
	destinationId: string;
}): Promise<BackupRow | null> {
	if (!policy.appId) return null;
	const [row] = await db
		.select()
		.from(backups)
		.where(
			and(
				eq(backups.appId, policy.appId),
				eq(backups.destinationId, policy.destinationId),
				eq(backups.status, "success"),
				ne(backups.kind, "panel"),
				isNotNull(backups.path),
			),
		)
		.orderBy(desc(backups.createdAt))
		.limit(1);
	return row ?? null;
}

// ---------------------------------------------------------------------------
// Recovery: a panel that died mid-drill

registerJobRecovery("backup-drills", {
	async onInterrupted(deploymentIds) {
		await db
			.update(backupDrills)
			.set({
				status: "failed",
				...errorColumns(new AppError("DRILL_INTERRUPTED")),
				finishedAt: new Date(),
			})
			.where(
				and(
					inArray(backupDrills.deploymentId, deploymentIds),
					eq(backupDrills.status, "running"),
				),
			);
	},
});

/**
 * Remove drill copies no job is working on (left by a panel that died
 * mid-drill, or a teardown that failed), one cleanup job each, and close
 * drill rows whose job is gone. A busy server is retried next time.
 */
export async function sweepDrillCopies(): Promise<void> {
	const running = await db
		.select({ appId: deployments.appId })
		.from(deployments)
		.where(inArray(deployments.status, ["pending", "running"]));
	const busy = new Set(
		running.flatMap((row) => (row.appId ? [row.appId] : [])),
	);
	const copies = await db.select().from(apps).where(isNotNull(apps.drillId));
	// A copy is created a moment before its job: never race a starting drill.
	const settled = Date.now() - 10 * 60_000;
	for (const copy of copies) {
		if (busy.has(copy.id) || copy.createdAt.getTime() > settled) continue;
		await startJob(
			{
				actor: systemActor(copy.teamId, copy.userId),
				serverId: copy.serverId,
				appId: copy.id,
				type: "backup_drill_cleanup",
				title: jobTitle("backup_drill_cleanup", { app: copy.name }),
			},
			async (ctx) => {
				ctx.event("drill.cleanup_starting", { copy: copy.folder });
				const left = await removeCopy(null, copy.id, ctx);
				if (left) return { success: false, error: left.reason };
				ctx.event("drill.cleanup_done");
				return { success: true };
			},
		).catch((error) =>
			console.warn(
				`[backups] drill copy ${copy.id} not removed yet:`,
				error instanceof Error ? error.message : error,
			),
		);
	}
	// Drill rows still `running` without a live job (the request died
	// between the row and the job).
	const stale = await db
		.select({ id: backupDrills.id })
		.from(backupDrills)
		.leftJoin(deployments, eq(deployments.id, backupDrills.deploymentId))
		.where(staleDrillFilter(new Date(Date.now() - 10 * 60_000)));
	const ids = stale.map((row) => row.id);
	if (ids.length) {
		await db
			.update(backupDrills)
			.set({
				status: "failed",
				...errorColumns(new AppError("DRILL_INTERRUPTED")),
				finishedAt: new Date(),
			})
			.where(inArray(backupDrills.id, ids));
	}
}

/**
 * Drill rows `running` with no live job (joined to `deployments`): no job
 * yet, a job that ended, or a job whose row was pruned (join NULL). Older
 * than `before` only, so a drill being started is left alone.
 */
export function staleDrillFilter(before: Date) {
	return and(
		eq(backupDrills.status, "running"),
		or(
			isNull(backupDrills.deploymentId),
			isNull(deployments.id),
			inArray(deployments.status, ["success", "failed"]),
		),
		lt(backupDrills.startedAt, before),
	);
}

/** Boot (after the job recovery) and with the staging sweep. */
export function registerDrillSweep(): void {
	const sweep = () =>
		sweepDrillCopies().catch((error) =>
			console.error("[backups] drill copy sweep failed", error),
		);
	schedule("backup:drill-sweep", getConfig().BACKUP_WORK_SWEEP_CRON, sweep);
	setTimeout(
		() => void sweep(),
		getConfig().WORK_SWEEP_BOOT_DELAY_MS,
	).unref?.();
}
