import { and, desc, eq, inArray, isNull, ne, or, type SQL } from "drizzle-orm";
import {
	destinationCapabilities,
	type UploadHash,
} from "#/config/backup-drivers.ts";
import type { BackupSourceCounts } from "#/config/backup-members.ts";
import { DATABASE_TEMPLATE_ID } from "#/config/database-engines.ts";
import { databaseRowRequirements } from "#/config/permissions.ts";
import { getConfig } from "#/config/server.ts";
import { TEXT_LIMITS } from "#/config/text-limits.ts";
import { db } from "#/db/index.ts";
import { apps } from "#/db/schema/apps.ts";
import {
	backupDestinations,
	backupDrills,
	backupPolicies,
	backups,
} from "#/db/schema/backups.ts";
import { servers } from "#/db/schema/server.ts";
import { type CommandFailure, run } from "#/features/apps/app-jobs.server.ts";
import {
	appInputs,
	appLocation,
	appOverrides,
	containerName,
	deployedServices,
	getAppManifest,
	getAppServer,
	listAppDomains,
	readCustomSpec,
	readEnvValues,
	readServiceEnv,
} from "#/features/apps/apps.server.ts";
import type { AppRow } from "#/features/apps/schema.ts";
import type { Actor } from "#/features/auth/access.ts";
import { assertCanAccess, can } from "#/features/auth/access.ts";
import type { JobLogger } from "#/features/deployments/deployments.server.ts";
import {
	type JobContext,
	redactingContext,
	registerJobRecovery,
} from "#/features/deployments/deployments.server.ts";
import { getExecutor } from "#/features/servers/servers.server.ts";
import { requireInstanceId } from "#/features/settings/instance-identity.server.ts";
import {
	backupDatabaseService,
	backupStopPhases,
	type CustomComposeSpec,
} from "#/features/templates/schema.ts";
import type { ErrorInfo } from "#/libs/coded.ts";
import { clip } from "#/libs/format.ts";
import { databaseStrategyFor } from "#/plugins/server.ts";
import {
	type AppLocation,
	appContainerCheckScript,
	bindSourcesCheckScript,
	composeConfigCommand,
	composeServiceCommand,
	composeStartServicesCommand,
	parseServiceStatus,
	projectStatusCommand,
} from "#/server/services/apps/commands.ts";
import { composeDependsOn } from "#/server/services/apps/dependents.ts";
import { audit } from "#/server/services/audit.ts";
import {
	detectSizeAnomalies,
	memberSizes,
} from "#/server/services/backup/anomaly.ts";
import {
	archiveSourceCommand,
	buildManifest,
	COMPOSE_FILE,
	checksumsCommand,
	ENV_FILE,
	ensureToolsImageCommand,
	fileDigestCommand,
	hookCommand,
	MANIFEST_FILE,
	opensslProbeCommand,
	opensslProbeFailure,
	packCommand,
	parseChecksums,
	parseFileDigest,
	parseSizes,
	sizesCommand,
	toolsCommand,
} from "#/server/services/backup/archive.ts";
import {
	membersBytes,
	parseSourcesSize,
	sourcesSizeCommand,
	spaceNeed,
} from "#/server/services/backup/disk-space.ts";
import {
	type ArchiveEncryptionId,
	archiveExtension,
	archiveFileName,
	CURRENT_ARCHIVE_ENCRYPTION,
	keyInput,
} from "#/server/services/backup/encryption.ts";
import { stableCounts } from "#/server/services/backup/inspect-nosql.ts";
import { rcloneFailure } from "#/server/services/backup/rclone.ts";
import {
	ownedBy,
	type RetentionReason,
	retentionByPolicy,
	selectExpired,
} from "#/server/services/backup/retention.ts";
import type { SourceCountsCapture } from "#/server/services/backup/strategy.ts";
import {
	localHashCommand,
	parseLocalHash,
} from "#/server/services/backup/upload-verify.ts";
import {
	errorColumns,
	errorInfoOf,
	redactError,
} from "#/server/services/error-info.ts";
import { emitEvent } from "#/server/services/events/bus.ts";
import { type Executor, shellQuote } from "#/server/services/executor.ts";
import { assertServerOwned } from "#/server/services/server-setup.ts";
import { encrypt } from "#/utils/crypto.ts";
import { AppError } from "#/utils/error.ts";
import { lastBackupSizes, recentBackupMembers } from "./backup-history.server";
import { ensureBackupKey } from "./backup-key.server";
import { getDestinationRow, pickServer } from "./destinations.server";
import { assertFreeSpace } from "./disk-space.server";
import { newWorkDir, openRclone, type RcloneSession } from "./rclone.server";
import type { BackupDTO, BackupRow, DestinationRow, PolicyRow } from "./schema";
import { verifyUpload } from "./upload-verify.server";

/** Decrypted content of `env.enc` (instance key). */
export interface EnvPayload {
	values: Record<string, string>;
	overrides: Record<string, string>;
	serviceEnv: Record<string, Record<string, string>>;
	publishedPorts: Record<string, number>;
	/** Primary domain at backup time (a clone drops overrides naming it). */
	primaryHost: string | null;
	/** Custom-compose apps: their compose, env and choices. */
	custom?: CustomComposeSpec;
}

/** Compose volume key -> real (project-scoped) volume name. */
export function composeVolumeNames(model: unknown): Record<string, string> {
	const volumes = (model as { volumes?: Record<string, { name?: string }> })
		?.volumes;
	return Object.fromEntries(
		Object.entries(volumes ?? {})
			.filter(([, volume]) => typeof volume?.name === "string")
			.map(([key, volume]) => [key, volume.name as string]),
	);
}

/**
 * Services of the app's compose project with a running (or restarting)
 * container, read by project label: the only ones a backup stops, so it
 * starts nothing that wasn't running (owner-stopped services, finished
 * one-shots), and none it would miss because the deployed compose does
 * not name it (services a failed update added). Known services first, in
 * `services` order.
 */
export async function runningServices(
	executor: Executor,
	ctx: JobContext,
	location: AppLocation,
	services: readonly string[],
): Promise<string[]> {
	const statuses = parseServiceStatus(
		await run(
			executor,
			ctx,
			projectStatusCommand(location.folder),
			"COMPOSE_PS_FAILED",
			{ quiet: true },
		),
	);
	const up = new Set(
		statuses
			.filter((item) => item.state === "running" || item.state === "restarting")
			.map((item) => item.service),
	);
	return [
		...services.filter((service) => up.has(service)),
		...[...up].filter((service) => !services.includes(service)).sort(),
	];
}

export async function resolvedComposeModel(
	executor: Executor,
	app: AppRow,
	ctx: JobContext,
): Promise<unknown> {
	const output = await run(
		executor,
		ctx,
		composeConfigCommand(appLocation(app)),
		"COMPOSE_CONFIG_FAILED",
		{ quiet: true },
	);
	return JSON.parse(output);
}

function backupKey(
	app: Pick<AppRow, "folder">,
	id: string,
	at: Date,
	encryption: ArchiveEncryptionId | null,
) {
	const stamp = at.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "Z");
	return `${app.folder}/${stamp}-${id.slice(0, 8)}${archiveExtension(encryption)}`;
}

export function toolsImage() {
	const config = getConfig();
	return {
		image: config.BACKUP_TOOLS_IMAGE,
		baseImage: config.BACKUP_TOOLS_BASE_IMAGE,
	};
}

/**
 * Build a full backup of `app` on its server and upload it. Runs inside a
 * job that already holds the server lock (backup job, or "back up first"
 * before an update/delete/rotation).
 */
export async function performAppBackup(
	input: {
		appId: string;
		actor: Actor;
		destination: DestinationRow;
		trigger: "manual" | "schedule";
		policyId?: string;
		deploymentId: string;
		/**
		 * Leave the services the backup stopped stopped (a move freezes the
		 * source from here on; the job records them, so recovery restarts
		 * them if the job dies).
		 */
		keepStopped?: boolean;
		/**
		 * Copy to the policy's secondary destination (default true). Off for
		 * backups taken before another operation ("back up first", a move):
		 * the operation waits for the backup, so it must not wait for a
		 * second upload too. Never copied while `keepStopped` either.
		 */
		secondaryCopy?: boolean;
	},
	ctx: JobContext,
): Promise<BackupRow> {
	const config = getConfig();
	const [app] = await db
		.select()
		.from(apps)
		.where(eq(apps.id, input.appId))
		.limit(1);
	if (!app) throw new AppError("APP_NOT_FOUND");
	const services = deployedServices(app);
	if (services.length === 0) throw new AppError("APP_NOT_DEPLOYED");
	const manifest = await getAppManifest(app);
	const plan = manifest.backup;
	const databaseService = backupDatabaseService(plan);
	const strategy =
		databaseService && services.includes(databaseService)
			? databaseStrategyFor(app.templateId, manifest)
			: null;
	const startedAt = new Date();
	const [row] = await db
		.insert(backups)
		.values({
			teamId: app.teamId,
			userId: input.actor.userId,
			appId: app.id,
			serverId: app.serverId,
			destinationId: input.destination.id,
			policyId: input.policyId ?? null,
			deploymentId: input.deploymentId,
			kind: "full",
			status: "running",
			trigger: input.trigger,
			appName: app.name,
			templateId: app.templateId,
			folder: app.folder,
			version: app.version,
			commitSha: app.commitSha,
			customSpecEncrypted: app.customSpecEncrypted,
		})
		.returning();

	const location = appLocation(app);
	const executor = await getExecutor(await getAppServer(app));
	let session: RcloneSession | null = null;
	const stopped: string[] = [];
	ctx.setCancelState?.("backup_not_stored");
	try {
		const workDir = newWorkDir("backup");
		// Recorded first: a crash from here on leaves a folder to remove.
		await ctx.setWorkDir?.(workDir);
		session = await openRclone(executor, input.destination, workDir);
		const work = session.workDir;
		const redact = session.redact;
		const log = redactingContext(ctx, redact);
		const exec = (command: string, failure: CommandFailure, input?: string) =>
			run(executor, log, command, failure, {
				quiet: true,
				timeoutMs: config.BACKUP_JOB_TIMEOUT_MS,
				input,
			});
		const tools = toolsImage();

		log.event("backup.starting", {
			app: app.name,
			template: app.templateId,
			version: app.version,
			destination: input.destination.name,
		});
		await exec(ensureToolsImageCommand(tools), "BACKUP_TOOLS_FAILED");
		await assertServerOwned(executor, await requireInstanceId());
		// Hooks and dumps exec into the app's containers: they must be its own.
		await exec(
			appContainerCheckScript(
				services.map((service) => containerName(app.folder, service)),
				app.id,
			),
			"RESTORE_FOREIGN_CONTAINER",
		);
		const model = await resolvedComposeModel(executor, app, ctx);
		const volumeNames = composeVolumeNames(model);

		// Encryption key, before any hook or stop: a key that cannot be read
		// (or a tools image without openssl) must not cost the app downtime.
		const backupKeyInfo = config.BACKUP_ENCRYPTION
			? await ensureBackupKey().catch((error: unknown) => {
					if (error instanceof AppError) throw error;
					console.error("[backups] backup key unavailable", error);
					throw new AppError("BACKUP_KEY_UNAVAILABLE");
				})
			: null;
		if (backupKeyInfo) {
			await exec(
				opensslProbeCommand(tools.image),
				opensslProbeFailure(tools.image),
			);
		}

		// Disk space, before any hook or stop: members are written
		// uncompressed on this server, then packed (peak ≈ twice the data).
		// Sized from the previous backup's members; measured when there is
		// none, or when it is older than BACKUP_SPACE_REMEASURE_DAYS (the
		// larger estimate wins: data may have grown since).
		const headroom = config.BACKUP_HEADROOM_MB * 1024 * 1024;
		const checkSpace = (
			needed: number,
			refusal: "BACKUP_DISK_SPACE" | "BACKUP_DISK_SPACE_PACK",
		) =>
			assertFreeSpace({
				read: (command) => exec(command, "DISK_SPACE_READ_FAILED"),
				log,
				paths: [work],
				needed,
				refusal,
				event: "backup.disk_space",
			});
		const previous = await lastBackupSizes(app.id);
		let dataBytes = membersBytes(previous?.members);
		if (
			!previous ||
			Date.now() - previous.createdAt.getTime() >
				config.BACKUP_SPACE_REMEASURE_DAYS * 86_400_000
		) {
			// Read-only: `du` of the app paths and volumes it copies, and
			// of the database's own data as an upper bound of its dump.
			const withDump = !!(strategy && databaseService);
			const relativePaths = [...plan.paths, ...(withDump ? plan.reset : [])];
			const paths = relativePaths.map((item) => `${location.appRoot}/${item}`);
			if (paths.length) {
				await exec(
					bindSourcesCheckScript(location, paths),
					"BACKUP_UNSAFE_PATH",
				);
			}
			const measured = parseSourcesSize(
				await exec(
					sourcesSizeCommand(tools.image, {
						root: location.appRoot,
						paths: relativePaths,
						volumes: [
							...plan.volumes,
							...(withDump ? plan.reset_volumes : []),
						].flatMap((volume) => volumeNames[volume] ?? []),
					}),
					"BACKUP_SPACE_MEASURE_FAILED",
				),
			);
			dataBytes = Math.max(dataBytes, measured);
		}
		await checkSpace(
			spaceNeed({
				dataBytes,
				factor: config.BACKUP_SPACE_FACTOR,
				headroomBytes: headroom,
			}),
			"BACKUP_DISK_SPACE",
		);

		for (const hook of plan.hooks.filter((item) => item.when === "pre")) {
			log.event("backup.pre_hook", { service: hook.service });
			await exec(
				hookCommand(containerName(app.folder, hook.service), hook.command),
				"BACKUP_PRE_HOOK_FAILED",
			);
		}

		const stopServices = async (list: string[]) => {
			for (const service of list) {
				// Recorded before stopping: recovery restarts it if we die, and
				// a failed stop (maybe half done) is started again too.
				await ctx.servicesStopped?.([service]);
				stopped.push(service);
				await exec(
					composeServiceCommand(location, "stop", service),
					(detail) => new AppError("SERVICE_STOP_FAILED", { service, detail }),
				);
			}
		};
		const dumpService = strategy && databaseService ? databaseService : null;
		/** What the database held around its dump (engines that need it). */
		let sourceCounts: BackupSourceCounts | null = null;
		// What runs is read from the server (compose ps), never from
		// `apps.status`: an app left in `error` by a failed job may still run
		// every container, and copying its live volumes corrupts the archive
		// (BUG-020). A failed status read fails the backup (COMPOSE_PS_FAILED).
		const running =
			plan.stop !== false
				? await runningServices(executor, log, location, services)
				: [];
		if (plan.stop !== false && running.length === 0) {
			// A running app with no container up points at a project/label
			// mismatch: what runs is unknown, so nothing is copied. Any other
			// status with nothing running is a quiet state to copy from.
			if (app.status === "running") {
				throw new AppError("BACKUP_NO_RUNNING_CONTAINERS", { app: app.name });
			}
			log.event("backup.nothing_running", { status: app.status });
		}
		// Services the deployed compose does not name (a failed update added
		// them) stop too, first, whatever `[backup] stop` lists: their writes
		// are not covered otherwise.
		const unknown = running.filter((service) => !services.includes(service));
		const phases = backupStopPhases(
			plan,
			running.filter((service) => services.includes(service)),
			dumpService,
			composeDependsOn(model),
		);
		if (plan.stop !== false) phases.beforeDump.unshift(...unknown);
		let remaining = phases.beforeDump;
		if (strategy && dumpService) {
			// Writers stop before the dump (the database keeps running for
			// it): a write they acknowledged after the dump began would be in
			// the copied volumes but not in the dump (OneDev #14).
			if (phases.beforeDump.length) {
				log.event("backup.stopping_before_dump", {
					services: { $list: phases.beforeDump },
					database: dumpService,
				});
				await stopServices(phases.beforeDump);
			}
			const dumpContainer = containerName(app.folder, dumpService);
			const before = await readSourceCounts(
				executor,
				strategy.sourceCounts,
				dumpContainer,
			);
			log.event("backup.dumping", { strategy: strategy.id });
			await exec(
				`${strategy.dumpCommand(dumpContainer)} > ${shellQuote(`${work}/members/db/${strategy.file}`)}`,
				"BACKUP_DUMP_FAILED",
			);
			const after = before
				? await readSourceCounts(executor, strategy.sourceCounts, dumpContainer)
				: null;
			if (strategy.sourceCounts && before && after) {
				sourceCounts = stableCounts(
					strategy.sourceCounts.method,
					before,
					after,
				);
				log.event("backup.counts_recorded", {
					count: sourceCounts.items.length,
					changed: sourceCounts.changed.length,
				});
			} else if (strategy.sourceCounts) {
				log.event("backup.counts_skipped");
			}
			remaining = phases.afterDump;
		}
		if (remaining.length) {
			log.event("backup.stopping", { services: { $list: remaining } });
			await stopServices(remaining);
		}

		const sources: Record<string, string> = {};
		const absolute = plan.paths.map((item) => `${location.appRoot}/${item}`);
		if (absolute.length) {
			// A container may have replaced a folder with a symlink: refuse.
			await exec(
				bindSourcesCheckScript(location, absolute),
				"BACKUP_UNSAFE_PATH",
			);
		}
		for (const [index, item] of plan.paths.entries()) {
			log.event("backup.archiving_path", { path: item });
			const member = `files/${index}.tar`;
			await exec(
				archiveSourceCommand(
					tools.image,
					absolute[index],
					`${work}/members/${member}`,
				),
				(detail) =>
					new AppError("BACKUP_ARCHIVE_PATH_FAILED", { path: item, detail }),
			);
			sources[member] = item;
		}
		for (const [index, volume] of plan.volumes.entries()) {
			const name = volumeNames[volume];
			if (!name) {
				// An incomplete archive would restore without this data.
				throw new AppError("BACKUP_VOLUME_MISSING", { volume });
			}
			log.event("backup.archiving_volume", { volume });
			const member = `volumes/${index}.tar`;
			await exec(
				archiveSourceCommand(tools.image, name, `${work}/members/${member}`),
				(detail) =>
					new AppError("BACKUP_ARCHIVE_VOLUME_FAILED", { volume, detail }),
			);
			sources[member] = volume;
		}

		if (stopped.length && input.keepStopped) {
			// Kept in `stopped` until the archive is stored: a failure below
			// still starts them again (finally).
			log.event("backup.leaving_stopped", { services: { $list: stopped } });
		} else if (stopped.length) {
			// Exactly what this job stopped, dependencies first: services
			// the owner stopped and finished one-shots stay as they were.
			const restart = [...stopped].reverse();
			log.event("backup.restarting", { services: { $list: restart } });
			await exec(
				composeStartServicesCommand(location, restart),
				"APP_START_FAILED",
			);
			stopped.length = 0;
			await ctx.servicesStarted?.(restart);
		}
		for (const hook of plan.hooks.filter((item) => item.when === "post")) {
			log.event("backup.post_hook", { service: hook.service });
			await exec(
				hookCommand(containerName(app.folder, hook.service), hook.command),
				"BACKUP_POST_HOOK_FAILED",
			);
		}

		const env: EnvPayload = {
			values: readEnvValues(app),
			overrides: appOverrides(app),
			serviceEnv: readServiceEnv(app),
			publishedPorts: appInputs(app).publishedPorts ?? {},
			primaryHost:
				(await listAppDomains(app.id)).find((domain) => domain.primary)?.host ??
				null,
			custom: readCustomSpec(app) ?? undefined,
		};
		await executor.upload(
			encrypt(JSON.stringify(env)),
			`${work}/members/${ENV_FILE}`,
			"0600",
		);
		await executor.upload(
			app.composeDeployed ?? "",
			`${work}/members/${COMPOSE_FILE}`,
			"0600",
		);

		const checksums = parseChecksums(
			await exec(
				checksumsCommand(`${work}/members`),
				"ARCHIVE_CHECKSUM_FAILED",
			),
		);
		const sizes = parseSizes(
			await exec(sizesCommand(`${work}/members`), "BACKUP_SIZE_FAILED"),
		);
		const archiveManifest = buildManifest({
			createdAt: startedAt,
			app: {
				id: app.id,
				name: app.name,
				templateId: app.templateId,
				folder: app.folder,
			},
			template: { version: app.version, commitSha: app.commitSha ?? "" },
			database:
				strategy && databaseService
					? { strategy: strategy.id, service: databaseService }
					: null,
			sources,
			checksums,
			sizes,
		});
		await executor.upload(
			JSON.stringify(archiveManifest, null, 2),
			`${work}/members/${MANIFEST_FILE}`,
			"0600",
		);

		// Packing writes the archive beside the members: at most their size.
		await checkSpace(
			membersBytes(archiveManifest.members) + headroom,
			"BACKUP_DISK_SPACE_PACK",
		);

		const encryption = backupKeyInfo ? CURRENT_ARCHIVE_ENCRYPTION : null;
		if (backupKeyInfo) {
			log.event("backup.encrypting", { keyId: backupKeyInfo.id });
		} else {
			log.event("backup.compressing");
		}
		await exec(
			packCommand(tools.image, work, config.BACKUP_ZSTD_LEVEL, encryption),
			"BACKUP_PACK_FAILED",
			backupKeyInfo ? keyInput(backupKeyInfo.key) : undefined,
		);
		const archiveFile = archiveFileName(encryption);
		const digest = parseFileDigest(
			await exec(
				fileDigestCommand(`${work}/${archiveFile}`),
				"ARCHIVE_READ_FAILED",
			),
		);
		const key = backupKey(app, row.id, startedAt, encryption);
		log.event("backup.uploading", { size: { $bytes: digest.size } });
		const upload = await session.run(
			["copyto", `/work/${archiveFile}`, session.remotePath(key)],
			{
				workReadOnly: true,
				signal: ctx.signal,
			},
		);
		if (upload.exitCode !== 0) {
			throw rcloneFailure("upload", redact(upload.stderr), log);
		}
		const uploadWarning = await verifyUpload({
			session,
			destination: input.destination,
			key,
			size: digest.size,
			localHash: stagedHash(exec, `${work}/${archiveFile}`),
			log,
			signal: ctx.signal,
		});

		const [done] = await db
			.update(backups)
			.set({
				status: "success",
				path: key,
				sizeBytes: digest.size,
				checksum: digest.sha256,
				encryption,
				keyId: backupKeyInfo?.id ?? null,
				warnings: uploadWarning ? [uploadWarning] : null,
				members: memberSizes(archiveManifest).map((member) =>
					member.kind === "db" && sourceCounts
						? { ...member, counts: sourceCounts }
						: member,
				),
				durationMs: Date.now() - startedAt.getTime(),
				finishedAt: new Date(),
			})
			.where(eq(backups.id, row.id))
			.returning();
		log.event("backup.stored", {
			key,
			sha256: digest.sha256.slice(0, 16),
		});
		if (uploadWarning) {
			await reportUnverifiedUpload(done, uploadWarning, input.actor, ctx);
		}
		await reportSizeAnomalies(done, input.actor, log, ctx).catch(() => {
			// Best effort: the backup is stored and recorded already.
		});
		// Moving: the services stay stopped now that the copy is safe.
		if (input.keepStopped) stopped.length = 0;
		await retentionBestEffort(
			async () =>
				input.policyId ??
				(await manualRetentionPolicy(app.id, input.destination.id)),
			input.destination,
			session,
			app.serverId,
			log,
			ctx,
		);
		// Best effort: the backup is stored and recorded already. The
		// services this backup stopped are running again by now.
		const copySession = session;
		await copyPolicy(app.id, input.destination.id, input.policyId)
			.then((policy) => {
				if (!policy) return null;
				if (input.secondaryCopy === false || input.keepStopped) {
					log.event("backup.copy_skipped");
					return null;
				}
				return copyToSecondary(
					{
						executor,
						primary: done,
						primaryDestination: input.destination,
						primarySession: copySession,
						archiveFile,
						policy,
						actor: input.actor,
					},
					ctx,
				);
			})
			.catch((error: unknown) =>
				console.error("[backups] secondary copy failed", error),
			);
		return done;
	} catch (error) {
		const safe = session ? redactError(error, session.redact) : error;
		const failure = errorInfoOf(safe);
		await db
			.update(backups)
			.set({
				status: "failed",
				...errorColumns(safe),
				durationMs: Date.now() - startedAt.getTime(),
				finishedAt: new Date(),
			})
			.where(eq(backups.id, row.id));
		emitEvent({
			id: "backup.failed",
			teamId: app.teamId,
			userId: input.actor.userId,
			subject: row.id,
			serverId: app.serverId,
			appId: app.id,
			params: {
				destination: input.destination.name,
				error: { $error: failure },
			},
		});
		throw safe;
	} finally {
		if (stopped.length) {
			const restart = [...stopped].reverse();
			const started = await executor
				.exec(composeStartServicesCommand(location, restart))
				.catch(() => null);
			// Otherwise the job runner's recovery retries them.
			if (started?.exitCode === 0) await ctx.servicesStarted?.(restart);
		}
		await session?.close().catch(() => undefined);
		if (session) await ctx.setWorkDir?.(null);
		executor.close();
	}
}

/** One read of the live database's counts (metadata only: seconds). */
const SOURCE_COUNTS_TIMEOUT_MS = 60_000;

/**
 * Counts of the live database (a strategy's `sourceCounts`), read only;
 * null when it cannot be read: the backup goes on without them (a drill
 * then checks presence only).
 */
async function readSourceCounts(
	executor: Executor,
	capture: SourceCountsCapture | undefined,
	container: string,
): Promise<BackupSourceCounts["items"] | null> {
	if (!capture) return null;
	// Read while the app may be stopped for the backup: keep it short.
	const result = await executor
		.exec(capture.command(container), { timeoutMs: SOURCE_COUNTS_TIMEOUT_MS })
		.catch(() => null);
	if (!result || result.exitCode !== 0) return null;
	return capture.parse(result.stdout);
}

/** Lazy hash of a staged archive on the server (upload verification). */
export function stagedHash(
	exec: (command: string, failure: CommandFailure) => Promise<string>,
	file: string,
): (hash: UploadHash) => Promise<string | null> {
	return async (hash) =>
		parseLocalHash(
			await exec(localHashCommand(file, hash), "ARCHIVE_READ_FAILED"),
			hash,
		);
}

/**
 * A stored backup or copy whose upload could not be checked: a job
 * warning (the row already carries the coded warning) and a
 * `backup.upload_unverified` notification.
 */
export async function reportUnverifiedUpload(
	backup: Pick<BackupRow, "id" | "teamId" | "serverId" | "appId" | "createdAt">,
	warning: ErrorInfo,
	actor: Pick<Actor, "userId">,
	ctx: JobContext,
	target?: string,
): Promise<void> {
	await ctx.addWarnings?.(1);
	emitEvent({
		id: "backup.upload_unverified",
		teamId: backup.teamId,
		userId: actor.userId,
		subject: backup.id,
		serverId: backup.serverId ?? undefined,
		appId: backup.appId ?? undefined,
		params: {
			...(target ? { target } : {}),
			destination: String(warning.params?.destination ?? ""),
			warning: { $error: warning },
		},
	});
}

/**
 * Compare a new backup's member sizes with the app's previous successful
 * backups: a member much smaller than usual, or gone, is stored as a
 * warning on the row (the backup stays successful) and notified.
 */
async function reportSizeAnomalies(
	backup: BackupRow,
	actor: Actor,
	log: JobLogger,
	ctx: JobContext,
): Promise<void> {
	const config = getConfig();
	if (!backup.appId || !backup.members) return;
	const history = await recentBackupMembers(
		backup.appId,
		config.BACKUP_SIZE_HISTORY,
		backup.id,
	);
	const warnings = detectSizeAnomalies(backup.members, history, {
		shrinkRatio: config.BACKUP_SHRINK_RATIO,
		floorBytes: config.BACKUP_SHRINK_FLOOR_MB * 1024 * 1024,
	});
	if (warnings.length === 0) return;
	// Kept beside warnings recorded earlier (an unverified upload).
	const all = [...(backup.warnings ?? []), ...warnings];
	await db
		.update(backups)
		.set({ warnings: all })
		.where(eq(backups.id, backup.id));
	backup.warnings = all;
	for (const warning of warnings) {
		log.event("job.warning", { warning: { $error: warning } });
	}
	await ctx.addWarnings?.(warnings.length);
	emitEvent({
		id: "backup.size_anomaly",
		teamId: backup.teamId,
		userId: actor.userId,
		subject: backup.id,
		serverId: backup.serverId ?? undefined,
		appId: backup.appId,
		params: {
			date: { $date: backup.createdAt.toISOString() },
			warning: { $error: warnings[0] },
			count: warnings.length,
		},
	});
}

/**
 * The policy whose secondary destination a backup to `destinationId` is
 * copied to: the scheduled run's own, or (manual runs) the app's policy
 * when its primary destination is that one and it includes manual backups
 * (no app: the self-backup's).
 */
export async function copyPolicy(
	appId: string | null,
	destinationId: string,
	policyId?: string,
): Promise<PolicyRow | null> {
	const [policy] = await db
		.select()
		.from(backupPolicies)
		.where(
			policyId
				? eq(backupPolicies.id, policyId)
				: appId
					? eq(backupPolicies.appId, appId)
					: // The self-backup's policy (one per instance).
						and(
							eq(backupPolicies.target, "panel"),
							isNull(backupPolicies.appId),
						),
		)
		.limit(1);
	if (!policy?.secondaryDestinationId) return null;
	// A paused schedule copies nothing (manual backups included).
	if (!policy.enabled) return null;
	if (policy.destinationId !== destinationId) return null;
	if (policy.secondaryDestinationId === destinationId) return null;
	// A manual backup is copied only when the policy's retention judges it
	// (includeManual): the secondary owns every copy it makes, so a copy
	// retention would never prune is never made.
	if (!policyId && !policy.includeManual) return null;
	return policy;
}

/**
 * 3-2-1: copy the archive a backup just stored (still staged in the
 * primary session's folder, encrypted when it is) to the policy's
 * secondary destination, as a second row (`copyOf`) with the same
 * checksum, encryption, key and members, under its own key (`copyKey`:
 * even two destination rows that reach the same bucket never share an
 * object). Never fails the backup: a failed copy is a failed copy row, a
 * job warning and a `backup.copy_failed` notification. Then the policy's
 * retention runs on the secondary too (best effort, never failing the
 * stored copy).
 */
export async function copyToSecondary(
	input: {
		executor: Executor;
		primary: BackupRow;
		primaryDestination: Pick<DestinationRow, "name">;
		primarySession: RcloneSession;
		/** File name of the archive in the primary session's folder. */
		archiveFile: string;
		policy: PolicyRow | null;
		actor: Pick<Actor, "userId">;
		/** Notification target of a backup without app (self-backup). */
		target?: string;
	},
	ctx: JobContext,
): Promise<BackupRow | null> {
	const { primary, policy, executor } = input;
	if (!policy?.secondaryDestinationId || !primary.path) return null;
	const [destination] = await db
		.select()
		.from(backupDestinations)
		.where(eq(backupDestinations.id, policy.secondaryDestinationId))
		.limit(1);
	if (!destination) return null;
	const startedAt = Date.now();
	const [row] = await db
		.insert(backups)
		.values({
			teamId: primary.teamId,
			userId: primary.userId,
			appId: primary.appId,
			// The server that made it (and, for a server folder, stores it).
			serverId: primary.serverId,
			destinationId: destination.id,
			policyId: primary.policyId,
			deploymentId: primary.deploymentId,
			copyOf: primary.id,
			kind: primary.kind,
			status: "running",
			trigger: primary.trigger,
			appName: primary.appName,
			templateId: primary.templateId,
			folder: primary.folder,
			version: primary.version,
			commitSha: primary.commitSha,
			customSpecEncrypted: primary.customSpecEncrypted,
			// Same data, same moment: retention buckets it with its primary.
			createdAt: primary.createdAt,
		})
		.returning();
	let session: RcloneSession | null = null;
	const log = redactingContext(ctx, (text) =>
		input.primarySession.redact(session ? session.redact(text) : text),
	);
	const key = copyKey(primary.path, row.id);
	let stored: BackupRow | null = null;
	try {
		log.event("backup.copying", { destination: destination.name });
		// Inside the primary's staging folder: removed with it, also by the
		// crash sweep (the job records that folder), and on the same file
		// system, so the archive is hard-linked, never copied (no disk).
		session = await openRclone(
			executor,
			destination,
			`${input.primarySession.workDir}/copy-${row.id.slice(0, 8)}`,
		);
		// rclone mounts only its own session folder.
		await stageCopy(
			executor,
			input.primarySession.workDir,
			input.archiveFile,
			session.workDir,
			primary.sizeBytes ?? 0,
			log,
		);
		const upload = await session.run(
			["copyto", `/work/${input.archiveFile}`, session.remotePath(key)],
			{ workReadOnly: true, signal: ctx.signal },
		);
		if (upload.exitCode !== 0) {
			throw rcloneFailure("upload", session.redact(upload.stderr), log);
		}
		const copySession = session;
		const uploadWarning = await verifyUpload({
			session: copySession,
			destination,
			key,
			size: primary.sizeBytes ?? 0,
			localHash: stagedHash(
				(command, failure) =>
					run(executor, log, command, failure, {
						quiet: true,
						timeoutMs: getConfig().BACKUP_JOB_TIMEOUT_MS,
					}),
				// The same bytes (the copy is a link or copy of it).
				`${input.primarySession.workDir}/${input.archiveFile}`,
			),
			log,
			signal: ctx.signal,
		});
		const [copy] = await db
			.update(backups)
			.set({
				status: "success",
				path: key,
				warnings: uploadWarning ? [uploadWarning] : null,
				sizeBytes: primary.sizeBytes,
				checksum: primary.checksum,
				encryption: primary.encryption,
				keyId: primary.keyId,
				members: primary.members,
				durationMs: Date.now() - startedAt,
				finishedAt: new Date(),
			})
			.where(eq(backups.id, row.id))
			.returning();
		stored = copy;
		log.event("backup.copy_stored", { destination: destination.name, key });
		if (uploadWarning) {
			await reportUnverifiedUpload(
				copy,
				uploadWarning,
				input.actor,
				ctx,
				input.target,
			);
		}
	} catch (error) {
		const safe = redactError(
			error,
			session ? session.redact : input.primarySession.redact,
		);
		const failure = new AppError("BACKUP_COPY_FAILED", {
			destination: destination.name,
			reason: { $error: errorInfoOf(safe) },
		});
		await db
			.update(backups)
			.set({
				status: "failed",
				...errorColumns(failure),
				durationMs: Date.now() - startedAt,
				finishedAt: new Date(),
			})
			.where(eq(backups.id, row.id));
		log.event("backup.copy_failed", {
			destination: destination.name,
			error: { $error: errorInfoOf(safe) },
		});
		await ctx.addWarnings?.(1);
		emitEvent({
			id: "backup.copy_failed",
			teamId: primary.teamId,
			userId: input.actor.userId,
			subject: row.id,
			serverId: primary.serverId ?? undefined,
			appId: primary.appId ?? undefined,
			params: {
				...(input.target ? { target: input.target } : {}),
				primary: input.primaryDestination.name,
				destination: destination.name,
				error: { $error: errorInfoOf(safe) },
			},
		});
		return null;
	} finally {
		if (stored && session) {
			await retentionBestEffort(
				policy.id,
				destination,
				session,
				primary.serverId,
				log,
				ctx,
			);
		}
		await session?.close().catch(() => undefined);
	}
	return stored;
}

/**
 * Put the staged archive into the copy session's folder (inside the
 * primary's staging folder). Done as root in a tools container: the
 * archive is root-owned (the tools container wrote it), and with
 * `fs.protected_hardlinks` a non-root SSH user may not link it. A hard
 * link costs no disk; when one is impossible, a real copy is made only
 * after a free-space check sized to the archive.
 */
async function stageCopy(
	executor: Executor,
	primaryWorkDir: string,
	archiveFile: string,
	copyWorkDir: string,
	sizeBytes: number,
	log: JobContext,
): Promise<void> {
	const tools = toolsImage();
	const exec = (command: string, failure: CommandFailure) =>
		run(executor, log, command, failure, {
			quiet: true,
			timeoutMs: getConfig().BACKUP_JOB_TIMEOUT_MS,
		});
	if (!copyWorkDir.startsWith(`${primaryWorkDir}/`)) {
		throw new AppError("BACKUP_COPY_STAGE_FAILED", {
			detail: "copy folder outside the staging folder",
		});
	}
	const inside = copyWorkDir.slice(primaryWorkDir.length + 1);
	await exec(ensureToolsImageCommand(tools), "BACKUP_TOOLS_FAILED");
	const mounts = [{ source: primaryWorkDir, target: "/w" }];
	const args = [`/w/${archiveFile}`, `/w/${inside}/${archiveFile}`];
	const linked = await executor.exec(
		toolsCommand(tools.image, mounts, 'ln -- "$1" "$2"', args),
	);
	if (linked.exitCode === 0) return;
	await assertFreeSpace({
		read: (command) => exec(command, "DISK_SPACE_READ_FAILED"),
		log,
		paths: [primaryWorkDir],
		needed: sizeBytes + getConfig().BACKUP_HEADROOM_MB * 1024 * 1024,
		refusal: "BACKUP_COPY_DISK_SPACE",
		event: "backup.disk_space",
	});
	const copied = await executor.exec(
		toolsCommand(tools.image, mounts, 'cp -- "$1" "$2"', args),
	);
	if (copied.exitCode !== 0) {
		throw new AppError("BACKUP_COPY_STAGE_FAILED", {
			detail: clip(copied.stderr || linked.stderr, TEXT_LIMITS.errorDetail),
		});
	}
}

/**
 * Object key of a secondary copy: the primary's, marked `-copy-<id>`
 * before the extension (`app/20261201T000000Z-1a2b3c4d-copy-5e6f7a8b.tar.zst.enc`).
 */
export function copyKey(primaryPath: string, copyId: string): string {
	const slash = primaryPath.lastIndexOf("/");
	const dot = primaryPath.indexOf(".", slash + 1);
	const at = dot === -1 ? primaryPath.length : dot;
	return `${primaryPath.slice(0, at)}-copy-${copyId.slice(0, 8)}${primaryPath.slice(at)}`;
}

/**
 * Retention after a stored backup or copy: a failure (database, rclone)
 * is a job warning, never a failure of what was just stored.
 */
export async function retentionBestEffort(
	/** The policy, or how to find it (null: no retention applies). */
	policy: string | (() => Promise<string | null>),
	destination: Pick<DestinationRow, "id" | "name">,
	session: RcloneSession,
	/** The server `session` runs on (server-folder archives live there). */
	sessionServerId: string | null,
	log: JobLogger,
	ctx: Pick<JobContext, "addWarnings">,
): Promise<void> {
	try {
		const policyId = typeof policy === "string" ? policy : await policy();
		if (!policyId) return;
		const kept = await applyRetention(
			policyId,
			destination,
			session,
			log,
			sessionServerId,
		);
		if (kept > 0) await ctx.addWarnings?.(kept);
	} catch (error) {
		log.event("backup.retention_error", {
			destination: destination.name,
			error: { $error: errorInfoOf(redactError(error, session.redact)) },
		});
		await ctx.addWarnings?.(1);
	}
}

/** The app's policy when it also prunes manual backups on `destinationId`. */
async function manualRetentionPolicy(
	appId: string,
	destinationId: string,
): Promise<string | null> {
	const [policy] = await db
		.select({ id: backupPolicies.id })
		.from(backupPolicies)
		.where(
			and(
				eq(backupPolicies.appId, appId),
				eq(backupPolicies.destinationId, destinationId),
				eq(backupPolicies.includeManual, true),
			),
		)
		.limit(1);
	return policy?.id ?? null;
}

/**
 * After deleting an archive, remove its per-app folder when it is now
 * empty (`rclone rmdir` refuses non-empty folders; object stores have no
 * real folders, so it is a no-op there). Best effort.
 */
async function removeEmptyParent(
	session: RcloneSession,
	archivePath: string,
): Promise<void> {
	const parent = archivePath.split("/").slice(0, -1).join("/");
	if (!parent) return;
	await session.run(["rmdir", session.remotePath(parent)]).catch(() => null);
}

/**
 * Retention of a policy on one destination (its primary, or its secondary
 * for the copies): delete the archives (and rows) no rule keeps. On an
 * append-only destination nothing is deleted: the rows are marked expired
 * and the bucket's lifecycle rules prune the objects. The destination is
 * read again from the database (the flag may have changed since the job
 * started), and once more before each decision.
 *
 * `session` runs on the server `sessionServerId`. Server-folder archives
 * live on the server that made them: those of another server (an app that
 * moved) are deleted through a session there, or kept (with a warning)
 * when that server is gone or not ready. Returns how many expired archives
 * were kept (each logged as a warning).
 */
export async function applyRetention(
	policyId: string,
	destination: Pick<DestinationRow, "id">,
	session: RcloneSession,
	log: JobLogger,
	sessionServerId: string | null,
): Promise<number> {
	const [policy] = await db
		.select()
		.from(backupPolicies)
		.where(eq(backupPolicies.id, policyId))
		.limit(1);
	if (!policy) return 0;
	const current = await destinationRow(destination.id);
	if (!current) return 0;
	// Candidates on this destination, narrowed by `ownedBy` (the same rule
	// as "kept because"): on the primary the policy's backups (manual ones
	// with includeManual), never copies; on the secondary only its copies.
	// Rows marked expired are candidates again once the destination is no
	// longer append-only.
	const rows = ownedBy(
		policy,
		current.id,
		await db
			.select()
			.from(backups)
			.where(
				and(
					eq(backups.destinationId, current.id),
					policy.appId
						? or(
								eq(backups.policyId, policy.id),
								eq(backups.appId, policy.appId),
							)
						: eq(backups.policyId, policy.id),
				),
			),
		{ includeExpired: !current.appendOnly },
	);
	const drilled = await drillPassedIds(rows.map((row) => row.id));
	const expired = selectExpired(
		rows.map((row) => ({ ...row, drillPassed: drilled.has(row.id) })),
		policy,
		new Date(),
	);
	const onServer = destinationCapabilities(current.type).onServer;
	const others = new Map<string, RcloneSession | null>();
	const closers: (() => void)[] = [];
	let kept = 0;
	try {
		for (const backup of expired) {
			// Read again: append-only turned on mid-job must never delete.
			const now = await destinationRow(current.id);
			if (!now) break;
			if (now.appendOnly) {
				if (!backup.expiredAt) {
					await db
						.update(backups)
						.set({ expiredAt: new Date() })
						.where(eq(backups.id, backup.id));
					log.event("backup.retention_expired", {
						path: backup.path ?? "",
						destination: now.name,
					});
				}
				continue;
			}
			if (backup.path) {
				let target: RcloneSession | null = session;
				if (onServer && backup.serverId !== sessionServerId) {
					target = backup.serverId
						? await serverSession(backup.serverId, now, others, closers)
						: null;
				}
				if (!target) {
					log.event("backup.retention_server_missing", {
						path: backup.path,
					});
					kept++;
					continue;
				}
				const outcome = await deleteArchive(target, backup.path);
				if (typeof outcome === "object") {
					log.event("backup.retention_failed", {
						path: backup.path,
						detail: outcome.kept,
					});
					kept++;
					continue;
				}
			}
			await db.delete(backups).where(eq(backups.id, backup.id));
			log.event("backup.retention_removed", { path: backup.path ?? "" });
		}
	} finally {
		for (const other of others.values()) {
			await other?.close().catch(() => undefined);
		}
		for (const close of closers) close();
	}
	return kept;
}

async function destinationRow(id: string): Promise<DestinationRow | null> {
	const [row] = await db
		.select()
		.from(backupDestinations)
		.where(eq(backupDestinations.id, id))
		.limit(1);
	return row ?? null;
}

/**
 * An rclone session on another server (server-folder archives of an app
 * that moved), opened once per server; null when the server is gone or not
 * ready.
 */
async function serverSession(
	serverId: string,
	destination: DestinationRow,
	cache: Map<string, RcloneSession | null>,
	closers: (() => void)[],
): Promise<RcloneSession | null> {
	if (cache.has(serverId)) return cache.get(serverId) ?? null;
	let opened: RcloneSession | null = null;
	try {
		const [server] = await db
			.select()
			.from(servers)
			.where(eq(servers.id, serverId))
			.limit(1);
		if (server?.status === "ready") {
			const executor = await getExecutor(server);
			closers.push(() => executor.close());
			opened = await openRclone(executor, destination, newWorkDir("retention"));
		}
	} catch (error) {
		console.warn(
			`[backups] retention: no session on server ${serverId}`,
			error instanceof Error ? error.message : error,
		);
	}
	cache.set(serverId, opened);
	return opened;
}

/**
 * Delete one archive. A failed delete counts as "already gone" only when
 * listing its folder SUCCEEDS and the file is not in it: an error message
 * alone ("no such host", a 404 from a renamed bucket or an edited prefix)
 * never drops a row whose archive may still exist.
 */
export async function deleteArchive(
	session: RcloneSession,
	path: string,
): Promise<"deleted" | "gone" | { kept: string }> {
	const removed = await session.run(["deletefile", session.remotePath(path)]);
	if (removed.exitCode === 0) return "deleted";
	const kept = { kept: removed.stderr || `exit ${removed.exitCode}` };
	const slash = path.lastIndexOf("/");
	if (slash <= 0) return kept;
	const listed = await session.run([
		"lsf",
		"--files-only",
		session.remotePath(path.slice(0, slash)),
	]);
	if (listed.exitCode !== 0) return kept;
	const name = path.slice(slash + 1);
	const present = listed.stdout
		.split("\n")
		.some((line) => line.trim() === name);
	return present ? kept : "gone";
}

/**
 * Backups (of `ids`) with a passed restore drill. `warning` (restored with
 * SQL errors) deliberately does not count: only a clean restore protects a
 * backup from retention.
 */
async function drillPassedIds(ids: string[]): Promise<Set<string>> {
	if (ids.length === 0) return new Set();
	const rows = await db
		.selectDistinct({ backupId: backupDrills.backupId })
		.from(backupDrills)
		.where(
			and(
				inArray(backupDrills.backupId, ids),
				eq(backupDrills.status, "passed"),
			),
		);
	return new Set(rows.flatMap((row) => (row.backupId ? [row.backupId] : [])));
}

// ---------------------------------------------------------------------------
// Queries

const backupColumns = {
	id: backups.id,
	appId: backups.appId,
	serverId: backups.serverId,
	destinationId: backups.destinationId,
	policyId: backups.policyId,
	deploymentId: backups.deploymentId,
	kind: backups.kind,
	status: backups.status,
	trigger: backups.trigger,
	appName: backups.appName,
	templateId: backups.templateId,
	folder: backups.folder,
	version: backups.version,
	commitSha: backups.commitSha,
	path: backups.path,
	sizeBytes: backups.sizeBytes,
	checksum: backups.checksum,
	encryption: backups.encryption,
	keyId: backups.keyId,
	warnings: backups.warnings,
	durationMs: backups.durationMs,
	error: backups.error,
	errorCode: backups.errorCode,
	errorParams: backups.errorParams,
	createdAt: backups.createdAt,
	finishedAt: backups.finishedAt,
	verifiedAt: backups.verifiedAt,
	copyOf: backups.copyOf,
	expiredAt: backups.expiredAt,
	destinationName: backupDestinations.name,
	destinationAppendOnly: backupDestinations.appendOnly,
} as const;

export async function listBackups(
	actor: Actor,
	filters: {
		appId?: string;
		destinationId?: string;
		status?: BackupRow["status"];
		kind?: BackupRow["kind"];
	},
): Promise<BackupDTO[]> {
	const where: SQL[] = [eq(backups.teamId, actor.teamId)];
	// Nitrobase self-backups hold every team's data: instance admins only.
	if (!can(actor, "instance.manage")) where.push(ne(backups.kind, "panel"));
	if (filters.appId) where.push(eq(backups.appId, filters.appId));
	if (filters.destinationId)
		where.push(eq(backups.destinationId, filters.destinationId));
	if (filters.status) where.push(eq(backups.status, filters.status));
	if (filters.kind) where.push(eq(backups.kind, filters.kind));
	const rows = await db
		.select(backupColumns)
		.from(backups)
		.leftJoin(
			backupDestinations,
			eq(backupDestinations.id, backups.destinationId),
		)
		.where(and(...where))
		.orderBy(desc(backups.createdAt))
		.limit(500);
	const drills = await lastDrills(rows.map((row) => row.id));
	const passed = await lastPassedDrills(rows.map((row) => row.id));
	const kept = await keptBecause(rows);
	return rows.map((row) => ({
		...row,
		drillPassed: passed.get(row.id) ?? null,
		lastDrill: drills.get(row.id) ?? null,
		keptBecause: kept.get(row.id) ?? null,
	}));
}

/**
 * "Kept because": the retention rules of the listed backups' policies
 * (as `applyRetention` judges them, per destination).
 */
async function keptBecause(
	rows: Pick<
		BackupRow,
		| "id"
		| "appId"
		| "kind"
		| "policyId"
		| "destinationId"
		| "trigger"
		| "status"
		| "createdAt"
		| "verifiedAt"
		| "expiredAt"
		| "copyOf"
	>[],
): Promise<Map<string, RetentionReason[]>> {
	const appIds = [
		...new Set(rows.flatMap((row) => (row.appId ? [row.appId] : []))),
	];
	const policyIds = [
		...new Set(rows.flatMap((row) => (row.policyId ? [row.policyId] : []))),
	];
	if (appIds.length === 0 && policyIds.length === 0) return new Map();
	const policies = await db
		.select()
		.from(backupPolicies)
		.where(
			or(
				appIds.length ? inArray(backupPolicies.appId, appIds) : undefined,
				policyIds.length ? inArray(backupPolicies.id, policyIds) : undefined,
			),
		);
	const drilled = await drillPassedIds(
		rows.filter((row) => row.status === "success").map((row) => row.id),
	);
	return retentionByPolicy(
		rows.map((row) => ({ ...row, drillPassed: drilled.has(row.id) })),
		policies,
		new Date(),
	);
}

/** Newest restore drill of each backup (shown next to "archive verified"). */
async function lastDrills(
	backupIds: string[],
): Promise<Map<string, NonNullable<BackupDTO["lastDrill"]>>> {
	if (backupIds.length === 0) return new Map();
	const rows = await db
		.selectDistinctOn([backupDrills.backupId], {
			backupId: backupDrills.backupId,
			id: backupDrills.id,
			status: backupDrills.status,
			startedAt: backupDrills.startedAt,
			finishedAt: backupDrills.finishedAt,
		})
		.from(backupDrills)
		.where(inArray(backupDrills.backupId, backupIds))
		.orderBy(backupDrills.backupId, desc(backupDrills.startedAt));
	return new Map(
		rows.flatMap(({ backupId, ...drill }) =>
			backupId ? [[backupId, drill] as const] : [],
		),
	);
}

/** Newest passed restore drill of each backup (the "restore-tested" badge). */
async function lastPassedDrills(
	backupIds: string[],
): Promise<Map<string, NonNullable<BackupDTO["drillPassed"]>>> {
	if (backupIds.length === 0) return new Map();
	const rows = await db
		.selectDistinctOn([backupDrills.backupId], {
			backupId: backupDrills.backupId,
			id: backupDrills.id,
			startedAt: backupDrills.startedAt,
			finishedAt: backupDrills.finishedAt,
		})
		.from(backupDrills)
		.where(
			and(
				inArray(backupDrills.backupId, backupIds),
				eq(backupDrills.status, "passed"),
			),
		)
		.orderBy(backupDrills.backupId, desc(backupDrills.startedAt));
	return new Map(
		rows.flatMap(({ backupId, id, startedAt, finishedAt }) =>
			backupId
				? [[backupId, { id, at: finishedAt ?? startedAt }] as const]
				: [],
		),
	);
}

export async function getBackupRow(
	actor: Actor,
	id: string,
): Promise<BackupRow> {
	const [row] = await db
		.select()
		.from(backups)
		.where(eq(backups.id, id))
		.limit(1);
	const backup = assertCanAccess(
		actor,
		row,
		row?.kind === "panel" ? "instance.manage" : "backup.view",
		"BACKUP_NOT_FOUND",
	);
	// A database's backup: the request's gate counts as on the database row
	// (restore also needs database.write, download database.credentials.reveal).
	if (backup.templateId === DATABASE_TEMPLATE_ID && actor.gate) {
		for (const required of databaseRowRequirements(actor.gate)) {
			assertCanAccess(actor, required);
		}
	}
	return backup;
}

/**
 * Delete one backup: the archive at the destination, then the row. On an
 * append-only destination only the row goes: Nitrobase never deletes
 * there (the bucket's lifecycle rules do).
 */
export async function deleteBackup(actor: Actor, id: string): Promise<void> {
	const row = await getBackupRow(actor, id);
	const destination = await getDestinationRow(actor, row.destinationId);
	if (row.path && !destination.appendOnly) {
		const server = await pickServer(actor, row.serverId ?? undefined);
		const executor = await getExecutor(server);
		const session = await openRclone(
			executor,
			destination,
			newWorkDir("delete"),
		);
		try {
			// Already gone (listing proves it) is fine; other errors keep the row.
			const outcome = await deleteArchive(session, row.path);
			if (typeof outcome === "object") {
				throw new AppError("BACKUP_DELETE_FAILED", {
					detail: clip(outcome.kept, TEXT_LIMITS.errorDetail),
				});
			}
			await removeEmptyParent(session, row.path);
		} finally {
			await session.close().catch(() => undefined);
			executor.close();
		}
	}
	await db.delete(backups).where(eq(backups.id, row.id));
	audit({
		actor,
		action: "backup.delete",
		targetType: "backup",
		targetId: row.id,
		...(destination.appendOnly && { meta: { archiveKept: true } }),
	});
}

// Backup rows of jobs a dead process left `running` can never finish.
registerJobRecovery("backups", {
	async onInterrupted(deploymentIds) {
		await db
			.update(backups)
			.set({
				status: "failed",
				...errorColumns(new AppError("JOB_INTERRUPTED")),
				finishedAt: new Date(),
			})
			.where(
				and(
					inArray(backups.deploymentId, deploymentIds),
					eq(backups.status, "running"),
				),
			);
	},
});
