import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	backupStopPhases,
	type TemplateBackup,
	TemplateBackupSchema,
} from "#/features/templates/schema.ts";

/**
 * Backup step order (OneDev #14, BUG-017): with `[backup] stop` and
 * `[backup.database]`, the writers stop BEFORE the dump (the database keeps
 * running for it), the database stops after it, then the volumes are
 * copied and the stopped services start again. Before the fix the dump ran
 * first, so writes acknowledged during the dump were in the volumes but not
 * in the dump. Stops go dependents first (`depends_on`); the restart starts
 * exactly what the backup stopped, dependencies first. `performAppBackup`
 * runs for real against a fake executor that records each step.
 */

vi.mock("@lingui/core/macro", () => ({
	msg: (descriptor: { id: string }) => descriptor,
}));

const state = vi.hoisted(() => ({
	services: [] as string[],
	backup: {} as unknown,
	status: "running",
	/** Services with a running container (default: all of `services`). */
	running: null as string[] | null,
	/** Running containers of the project the deployed compose does not name. */
	extra: [] as string[],
	/** `depends_on` of the resolved compose model. */
	dependsOn: {} as Record<string, string[]>,
	/** Template has a dump strategy (`[backup.database]`). */
	strategy: true,
	/** Step whose command fails (`dump`, `stop:<service>`, `archive:<volume>`). */
	failAt: null as string | null,
	/** Recorded steps, in order. */
	steps: [] as string[],
	/** Job log events, in order. */
	events: [] as { code: string; params?: unknown }[],
	/** Services recorded as stopped and not started again. */
	recorded: new Set<string>(),
	/** Free KiB `df` reports on the staging filesystem. */
	freeKb: 100 * 1024 * 1024,
	/** KiB `du` reports per measured source (first backup). */
	duKb: 1024,
	/** Member sizes of the app's previous successful backups. */
	history: [] as { path: string; kind: string; size: number }[][],
	/** When the last successful backup was made (default: now). */
	lastAt: null as Date | null,
	/** The backup key cannot be read ("db"), or the pointer dangles ("missing"). */
	keyFails: null as null | "db" | "missing",
	/** Exit status of the openssl probe (3: no openssl in the image). */
	opensslExit: 0,
	/** Members of the archive being built (`buildManifest`). */
	members: [] as { path: string; kind: string; size: number }[],
	/** Commands run, in order (disk checks included). */
	commands: [] as string[],
	/** Stdin given to commands, by command. */
	inputs: [] as (string | undefined)[],
	/** Row columns set by updates, in order. */
	updates: [] as Record<string, unknown>[],
	/** Notification events emitted. */
	emitted: [] as { id: string; params: unknown }[],
	/**
	 * What policy queries answer: none, a policy whose retention query
	 * then breaks ("retention"), a policy with a secondary ("copy"), or a
	 * failing query ("throw").
	 */
	policies: "none" as "none" | "retention" | "copy" | "throw",
}));

vi.mock("#/db/index.ts", async () => {
	const { apps } = await import("#/db/schema/apps.ts");
	const { backupPolicies } = await import("#/db/schema/backups.ts");
	const policyRows = () => {
		if (state.policies === "throw") throw new Error("connection lost");
		if (state.policies === "retention") {
			// The policy is found, then retention's own query breaks.
			state.policies = "throw";
			return [{ id: "policy-1" }];
		}
		if (state.policies === "copy") {
			return [
				{
					id: "policy-1",
					enabled: true,
					// Manual backups are copied only with includeManual.
					includeManual: true,
					destinationId: "dest-1",
					secondaryDestinationId: "dest-2",
				},
			];
		}
		return [];
	};
	const app = () => ({
		id: "app-1",
		teamId: "team-1",
		serverId: "server-1",
		name: "Demo",
		templateId: "demo",
		folder: "demo",
		version: "1.0.0",
		commitSha: "abc",
		status: state.status,
		composeDeployed: "services: {}",
		customSpecEncrypted: null,
	});
	const row = {
		id: "backup-0123456789",
		appId: "app-1",
		teamId: "team-1",
		serverId: "server-1",
		createdAt: new Date("2026-12-01T00:00:00Z"),
	};
	return {
		db: {
			select: () => ({
				from: (table: unknown) => ({
					where: () => ({
						limit: async () =>
							table === apps
								? [app()]
								: table === backupPolicies
									? policyRows()
									: [],
					}),
				}),
			}),
			insert: () => ({
				values: () => ({ returning: async () => [row] }),
			}),
			update: () => ({
				set: (values: Record<string, unknown>) => {
					state.updates.push(values);
					return {
						where: () =>
							Object.assign(Promise.resolve(), {
								returning: async () => [{ ...row, ...values }],
							}),
					};
				},
			}),
		},
	};
});

vi.mock("#/config/server.ts", () => ({
	getConfig: () => ({
		BACKUP_JOB_TIMEOUT_MS: 60_000,
		BACKUP_TOOLS_IMAGE: "tools",
		BACKUP_TOOLS_BASE_IMAGE: "alpine",
		BACKUP_ZSTD_LEVEL: 3,
		BACKUP_ENCRYPTION: true,
		BACKUP_SPACE_FACTOR: 2,
		BACKUP_HEADROOM_MB: 1,
		BACKUP_SIZE_HISTORY: 5,
		BACKUP_SHRINK_RATIO: 0.5,
		BACKUP_SHRINK_FLOOR_MB: 0,
		BACKUP_SPACE_REMEASURE_DAYS: 7,
	}),
}));

vi.mock("./backup-history.server", () => ({
	recentBackupMembers: async (_appId: string, limit: number) =>
		state.history.slice(0, limit),
	lastBackupSizes: async () =>
		state.history[0]
			? { members: state.history[0], createdAt: state.lastAt ?? new Date() }
			: null,
}));
vi.mock("./backup-key.server", () => ({
	ensureBackupKey: async () => {
		if (state.keyFails === "db") throw new Error("settings table unreachable");
		if (state.keyFails === "missing") {
			const { AppError } = await import("#/utils/error.ts");
			throw new AppError("BACKUP_KEY_CURRENT_MISSING", { keyId: "gone" });
		}
		return {
			key: "ab".repeat(32),
			id: "key-id-1",
			createdAt: "",
			source: "generated",
		};
	},
}));

vi.mock("#/features/apps/app-jobs.server.ts", () => ({
	run: async (
		executor: {
			exec: (
				command: string,
				options?: { input?: string },
			) => Promise<{ exitCode: number }>;
		},
		_ctx: unknown,
		command: string,
		failure: string | ((detail: string, exitCode: number) => Error),
		options: { input?: string } = {},
	) => {
		const result = (await executor.exec(command, {
			input: options.input,
		})) as {
			exitCode: number;
			stdout: string;
			stderr?: string;
		};
		if (result.exitCode !== 0) {
			throw typeof failure === "function"
				? failure(result.stderr || "failed", result.exitCode)
				: new Error(failure);
		}
		return result.stdout;
	},
}));

vi.mock("#/features/apps/apps.server.ts", () => ({
	appInputs: () => ({ publishedPorts: {} }),
	appOverrides: () => ({}),
	appLocation: (app: { folder: string }) => ({
		folder: app.folder,
		appRoot: `/apps/${app.folder}`,
	}),
	containerName: (folder: string, service: string) => `${folder}-${service}`,
	deployedServices: () => state.services,
	getAppManifest: async () => ({ backup: state.backup }),
	getAppServer: async () => ({ id: "server-1" }),
	listAppDomains: async () => [],
	readCustomSpec: () => null,
	readEnvValues: () => ({}),
	readServiceEnv: () => ({}),
}));

vi.mock("#/features/deployments/deployments.server.ts", () => ({
	redactingContext: (ctx: unknown) => ctx,
	registerJobRecovery: () => {},
}));

vi.mock("#/features/servers/servers.server.ts", () => ({
	getExecutor: async () => fakeExecutor,
}));
vi.mock("#/features/settings/instance-identity.server.ts", () => ({
	requireInstanceId: async () => "inst-1",
}));
vi.mock("#/server/services/server-setup.ts", () => ({
	assertServerOwned: async () => {},
}));
vi.mock("#/server/services/audit.ts", () => ({ audit: () => {} }));
vi.mock("#/server/services/events/bus.ts", () => ({
	emitEvent: (event: { id: string; params: unknown }) => {
		state.emitted.push(event);
	},
}));
vi.mock("#/utils/crypto.ts", () => ({ encrypt: (value: string) => value }));

vi.mock("#/plugins/server.ts", () => ({
	databaseStrategyFor: () =>
		state.strategy
			? {
					id: "postgres",
					file: "dump.sql",
					dumpCommand: (container: string) => `DUMP ${container}`,
				}
			: null,
}));

vi.mock("#/server/services/apps/commands.ts", async (importOriginal) => ({
	parseServiceStatus: (
		await importOriginal<typeof import("#/server/services/apps/commands.ts")>()
	).parseServiceStatus,
	appContainerCheckScript: () => "CHECK",
	bindSourcesCheckScript: () => "BINDCHECK",
	composeConfigCommand: () => "CONFIG",
	composeStatusCommand: () => "STATUS",
	projectStatusCommand: () => "STATUS",
	composeServiceCommand: (
		_location: unknown,
		action: string,
		service?: string,
	) => `COMPOSE ${action}${service ? ` ${service}` : ""}`,
	composeStartServicesCommand: (_location: unknown, services: string[]) =>
		`COMPOSE start-services ${services.join(",")}`,
}));

vi.mock("#/server/services/backup/archive.ts", async () => ({
	opensslProbeFailure: (
		await vi.importActual<typeof import("#/server/services/backup/archive.ts")>(
			"#/server/services/backup/archive.ts",
		)
	).opensslProbeFailure,
	archiveSourceCommand: (_image: string, source: string) => `ARCHIVE ${source}`,
	buildManifest: () => ({ members: state.members }),
	toolsCommand: (_image: string, _mounts: unknown, script: string) =>
		`TOOLS ${script}`,
	COMPOSE_FILE: "compose.yml",
	checksumsCommand: () => "NOOP",
	ENV_FILE: "env.enc",
	ensureToolsImageCommand: () => "NOOP",
	fileDigestCommand: () => "NOOP",
	hookCommand: (container: string) => `HOOK ${container}`,
	MANIFEST_FILE: "manifest.json",
	opensslProbeCommand: () => "OPENSSL?",
	packCommand: (
		_image: string,
		_work: string,
		_level: number,
		encryption: string | null,
	) => `PACK ${encryption ?? "plain"}`,
	parseChecksums: () => new Map(),
	parseFileDigest: () => ({ size: 1, sha256: "f".repeat(64) }),
	parseSizes: () => new Map(),
	sizesCommand: () => "NOOP",
}));

// Post-upload verification has its own tests (upload-verify.test.ts).
vi.mock("./upload-verify.server", () => ({ verifyUpload: async () => null }));
vi.mock("./rclone.server", () => ({
	newWorkDir: () => "/work",
	openRclone: async () => ({
		workDir: "/work",
		redact: (value: string) => value,
		remotePath: (key: string) => key,
		run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
		close: async () => {},
	}),
}));
vi.mock("./destinations.server", () => ({
	getDestinationRow: async () => ({}),
	pickServer: async () => ({}),
}));

/**
 * Records each step. `CONFIG` answers with every volume named and the
 * `depends_on` map form; `STATUS` with the running containers.
 */
const fakeExecutor = {
	kind: "ssh" as const,
	async exec(command: string, options: { input?: string } = {}) {
		const ok = (stdout = "") => ({ stdout, stderr: "", exitCode: 0 });
		state.commands.push(command);
		state.inputs.push(options.input);
		let step: string | null = null;
		if (command.includes("df -Pk")) {
			return ok(String(state.freeKb));
		}
		if (command.includes("du -sk")) {
			const lines = command
				.split("\n")
				.filter((line) => line.includes("du -sk"));
			return ok(lines.map(() => String(state.duKb)).join("\n"));
		}
		if (command.startsWith("PACK ")) return ok();
		if (command === "OPENSSL?") {
			return state.opensslExit
				? {
						stdout: "",
						stderr: "docker: no such image",
						exitCode: state.opensslExit,
					}
				: ok();
		}
		if (command === "CONFIG") {
			const volumes = (state.backup as TemplateBackup).volumes;
			return ok(
				JSON.stringify({
					services: Object.fromEntries(
						state.services.map((service) => [
							service,
							{
								depends_on: Object.fromEntries(
									(state.dependsOn[service] ?? []).map((target) => [
										target,
										{ condition: "service_healthy" },
									]),
								),
							},
						]),
					),
					volumes: Object.fromEntries(
						volumes.map((volume) => [volume, { name: volume }]),
					),
				}),
			);
		}
		if (command === "STATUS") {
			if (state.failAt === "status") {
				return { stdout: "", stderr: "boom", exitCode: 1 };
			}
			const running = state.running ?? state.services;
			return ok(
				[...state.services, ...state.extra]
					.map(
						(service) =>
							`${service}\t${running.includes(service) || state.extra.includes(service) ? "running" : "exited"}\t0\t0\t`,
					)
					.join("\n"),
			);
		}
		if (command.startsWith("DUMP ")) step = "dump";
		else if (command.startsWith("COMPOSE stop ")) {
			step = `stop:${command.slice("COMPOSE stop ".length)}`;
		} else if (command.startsWith("COMPOSE start-services ")) {
			step = `start:${command.slice("COMPOSE start-services ".length)}`;
		} else if (command.startsWith("COMPOSE start")) step = "start-all";
		else if (command.startsWith("ARCHIVE ")) {
			step = `archive:${command.slice("ARCHIVE ".length)}`;
		} else if (command.startsWith("HOOK ")) step = "pre_hook";
		if (!step) return ok();
		state.steps.push(step);
		return state.failAt === step
			? { stdout: "", stderr: "boom", exitCode: 1 }
			: ok();
	},
	async upload() {},
	close() {},
};

const ctx = {
	deploymentId: "dep-1",
	event: (code: string, params?: unknown) => {
		state.events.push({ code, params });
	},
	log: () => {},
	servicesStopped: async (services: string[]) => {
		for (const service of services) state.recorded.add(service);
	},
	servicesStarted: async (services: string[] | "all") => {
		if (services === "all") state.recorded.clear();
		else for (const service of services) state.recorded.delete(service);
	},
	setWorkDir: async () => {},
	setCancelState: () => {},
};

const { performAppBackup } = await import("./backups.server");

function backup(input: {
	services: string[];
	plan: Record<string, unknown>;
	dependsOn?: Record<string, string[]>;
	strategy?: boolean;
	keepStopped?: boolean;
	secondaryCopy?: boolean;
}) {
	state.services = input.services;
	state.backup = TemplateBackupSchema.parse(input.plan);
	state.dependsOn = input.dependsOn ?? {};
	state.strategy = input.strategy ?? true;
	return performAppBackup(
		{
			appId: "app-1",
			actor: { userId: "user-1", teamId: "team-1" } as never,
			destination: { id: "dest-1", name: "Local" } as never,
			trigger: "manual",
			deploymentId: "dep-1",
			keepStopped: input.keepStopped,
			secondaryCopy: input.secondaryCopy,
		},
		ctx as never,
	);
}

/** Appwrite-like: the API and a worker need MongoDB and PostgreSQL. */
const appwrite = {
	services: ["mongodb", "postgresql", "appwrite", "appwrite-worker-builds"],
	dependsOn: {
		appwrite: ["mongodb", "postgresql"],
		"appwrite-worker-builds": ["appwrite", "postgresql"],
	},
	plan: {
		volumes: ["appwrite-uploads"],
		stop: true,
		hooks: [{ when: "pre", service: "appwrite", command: ["sync"] }],
		database: {
			type: "postgres",
			service: "postgresql",
			mode: "cluster",
			user: "appwrite",
			database: "appwrite",
		},
	},
};
const APPWRITE_WRITERS = ["appwrite-worker-builds", "appwrite", "mongodb"];

/** Plausible: compose order puts ClickHouse before the app using it. */
const plausible = {
	services: ["plausible_db", "plausible_events_db", "plausible"],
	dependsOn: { plausible: ["plausible_db", "plausible_events_db"] },
	plan: {
		volumes: ["event-data", "plausible-data"],
		stop: ["plausible", "plausible_events_db"],
		database: {
			type: "postgres",
			mode: "database",
			user: "postgres",
			database: "plausible_db",
			service: "plausible_db",
		},
	},
};

const database = {
	type: "postgres",
	mode: "database",
	user: "postgres",
	database: "app",
};

beforeEach(() => {
	state.policies = "none";
	state.freeKb = 100 * 1024 * 1024;
	state.duKb = 1024;
	state.history = [];
	state.lastAt = null;
	state.keyFails = null;
	state.opensslExit = 0;
	state.members = [];
	state.commands = [];
	state.inputs = [];
	state.updates = [];
	state.emitted = [];
	state.status = "running";
	state.running = null;
	state.extra = [];
	state.failAt = null;
	state.steps = [];
	state.events = [];
	state.recorded = new Set();
});

describe("backupStopPhases", () => {
	const plan = (stop: TemplateBackup["stop"]) => ({ stop });

	it("keeps the dumped service running until after the dump", () => {
		expect(backupStopPhases(plan(true), ["app", "worker", "db"], "db")).toEqual(
			{ beforeDump: ["app", "worker"], afterDump: ["db"] },
		);
	});

	it("keeps the template's list order, not the compose order", () => {
		expect(
			backupStopPhases(
				plan(["plausible", "plausible_events_db", "gone"]),
				["plausible_db", "plausible_events_db", "plausible"],
				"plausible_db",
			),
		).toEqual({
			beforeDump: ["plausible", "plausible_events_db"],
			afterDump: [],
		});
	});

	it("stops dependents before what they depend on, list order as tiebreak", () => {
		expect(
			backupStopPhases(
				plan(["cache", "events", "web", "worker"]),
				["cache", "events", "web", "worker", "db"],
				"db",
				{
					web: ["events", "cache", "db"],
					worker: ["web"],
				},
			),
		).toEqual({
			beforeDump: ["worker", "web", "cache", "events"],
			afterDump: [],
		});
	});

	it("follows depends_on through services outside the stop set", () => {
		expect(
			backupStopPhases(plan(["store", "web"]), ["store", "api", "web"], null, {
				web: ["api"],
				api: ["store"],
			}),
		).toEqual({ beforeDump: ["web", "store"], afterDump: [] });
	});

	it("survives a depends_on cycle (list order)", () => {
		expect(
			backupStopPhases(plan(true), ["a", "b"], null, { a: ["b"], b: ["a"] }),
		).toEqual({ beforeDump: ["a", "b"], afterDump: [] });
	});

	it("stops only running services", () => {
		expect(backupStopPhases(plan(true), ["app"], "db")).toEqual({
			beforeDump: ["app"],
			afterDump: [],
		});
	});

	it("stops nothing for an online backup", () => {
		expect(backupStopPhases(plan(false), ["app", "db"], "db")).toEqual({
			beforeDump: [],
			afterDump: [],
		});
	});

	it("stops everything first without a dump", () => {
		expect(backupStopPhases(plan(true), ["app", "db"], null)).toEqual({
			beforeDump: ["app", "db"],
			afterDump: [],
		});
	});
});

describe("performAppBackup step order", () => {
	it("appwrite-like (stop = true): writers, dump, database, copy, start", async () => {
		await backup(appwrite);
		expect(state.steps).toEqual([
			"pre_hook",
			...APPWRITE_WRITERS.map((service) => `stop:${service}`),
			"dump",
			"stop:postgresql",
			"archive:appwrite-uploads",
			"start:postgresql,mongodb,appwrite,appwrite-worker-builds",
		]);
		const before = state.events.find(
			(event) => event.code === "backup.stopping_before_dump",
		);
		expect(before?.params).toEqual({
			services: { $list: APPWRITE_WRITERS },
			database: "postgresql",
		});
		expect(
			state.events.find((event) => event.code === "backup.stopping")?.params,
		).toEqual({ services: { $list: ["postgresql"] } });
		expect(state.recorded.size).toBe(0);
	});

	it('n8n-like (stop = ["n8n"]): n8n stops before the dump, Postgres keeps running', async () => {
		await backup({
			services: ["postgres", "n8n"],
			dependsOn: { n8n: ["postgres"] },
			plan: {
				volumes: ["n8n-data"],
				stop: ["n8n"],
				database: { ...database, service: "postgres" },
			},
		});
		expect(state.steps).toEqual([
			"stop:n8n",
			"dump",
			"archive:n8n-data",
			"start:n8n",
		]);
		expect(state.events.some((event) => event.code === "backup.stopping")).toBe(
			false,
		);
	});

	it("plausible-like (two-item list): Plausible stops before ClickHouse, both before the dump", async () => {
		await backup(plausible);
		expect(state.steps).toEqual([
			"stop:plausible",
			"stop:plausible_events_db",
			"dump",
			"archive:event-data",
			"archive:plausible-data",
			"start:plausible_events_db,plausible",
		]);
	});

	it("stop = false: online dump, nothing stopped or started", async () => {
		await backup({
			services: ["db", "app"],
			plan: {
				volumes: ["db-config"],
				stop: false,
				database: { ...database, service: "db" },
			},
		});
		expect(state.steps).toEqual(["dump", "archive:db-config"]);
	});

	it("without a dump strategy (database in the app): stops first, as before", async () => {
		await backup({
			services: ["app"],
			plan: { volumes: ["data"], stop: true, database: "app" },
			strategy: false,
		});
		expect(state.steps).toEqual(["stop:app", "archive:data", "start:app"]);
		expect(
			state.events.some(
				(event) => event.code === "backup.stopping_before_dump",
			),
		).toBe(false);
	});

	it("the dumped service is the app itself: dumped running, then stopped", async () => {
		await backup({
			services: ["app"],
			plan: { volumes: ["data"], stop: true, database: "app" },
		});
		expect(state.steps).toEqual([
			"dump",
			"stop:app",
			"archive:data",
			"start:app",
		]);
	});

	it("an app that isn't running is not stopped or started", async () => {
		state.status = "stopped";
		state.running = [];
		await backup(appwrite);
		expect(state.steps).toEqual([
			"pre_hook",
			"dump",
			"archive:appwrite-uploads",
		]);
	});

	it("never runs a bare compose start", async () => {
		state.failAt = "dump";
		await expect(backup(appwrite)).rejects.toThrow();
		state.failAt = null;
		await backup(plausible);
		expect(state.steps).not.toContain("start-all");
	});
});

describe("services that weren't running stay stopped", () => {
	// The owner stopped the worker; `migrate` is a finished one-shot.
	const withStopped = {
		...appwrite,
		services: [...appwrite.services, "migrate"],
	};
	const running = appwrite.services.filter(
		(service) => service !== "appwrite-worker-builds",
	);

	it("after a successful backup", async () => {
		state.running = running;
		await backup(withStopped);
		expect(state.steps).toEqual([
			"pre_hook",
			"stop:appwrite",
			"stop:mongodb",
			"dump",
			"stop:postgresql",
			"archive:appwrite-uploads",
			"start:postgresql,mongodb,appwrite",
		]);
	});

	it("after a failed backup", async () => {
		state.running = running;
		state.failAt = "archive:appwrite-uploads";
		await expect(backup(withStopped)).rejects.toThrow();
		expect(state.steps.at(-1)).toBe("start:postgresql,mongodb,appwrite");
		expect(state.recorded.size).toBe(0);
	});
});

describe("performAppBackup failure restarts what it stopped", () => {
	const stops = (services: string[]) =>
		services.map((service) => `stop:${service}`);
	it.each([
		[
			"dump",
			[...stops(APPWRITE_WRITERS)],
			"mongodb,appwrite,appwrite-worker-builds",
		],
		[
			// A failed stop may be half done: started again too.
			"stop:postgresql",
			[...stops(APPWRITE_WRITERS), "dump"],
			"postgresql,mongodb,appwrite,appwrite-worker-builds",
		],
		[
			"archive:appwrite-uploads",
			[...stops(APPWRITE_WRITERS), "dump", "stop:postgresql"],
			"postgresql,mongodb,appwrite,appwrite-worker-builds",
		],
		[
			"stop:appwrite",
			["stop:appwrite-worker-builds"],
			"appwrite,appwrite-worker-builds",
		],
	])("fails at %s: starts exactly the stopped services again", async (failAt, before, restarted) => {
		state.failAt = failAt;
		await expect(backup(appwrite)).rejects.toThrow();
		expect(state.steps).toEqual([
			"pre_hook",
			...before,
			failAt,
			`start:${restarted}`,
		]);
		// Started: nothing is left for the job recovery.
		expect(state.recorded.size).toBe(0);
	});

	it("a failed restart is left to the job recovery", async () => {
		state.failAt = "dump";
		const restart = "start:mongodb,appwrite,appwrite-worker-builds";
		const original = fakeExecutor.exec;
		fakeExecutor.exec = async (command: string) => {
			const result = await original(command);
			return state.steps.at(-1) === restart &&
				command.includes("start-services")
				? { stdout: "", stderr: "boom", exitCode: 1 }
				: result;
		};
		try {
			await expect(backup(appwrite)).rejects.toThrow();
		} finally {
			fakeExecutor.exec = original;
		}
		expect([...state.recorded]).toEqual(APPWRITE_WRITERS);
	});

	it("a failed pre hook stops nothing", async () => {
		state.failAt = "pre_hook";
		await expect(backup(appwrite)).rejects.toThrow();
		expect(state.steps).toEqual(["pre_hook"]);
	});
});

describe("what runs comes from the server, not apps.status (BUG-020)", () => {
	it("stops the running containers of an app left in error", async () => {
		// A failed update set `error`; every container still runs.
		state.status = "error";
		await backup(appwrite);
		expect(state.steps).toEqual([
			"pre_hook",
			"stop:appwrite-worker-builds",
			"stop:appwrite",
			"stop:mongodb",
			"dump",
			"stop:postgresql",
			"archive:appwrite-uploads",
			"start:postgresql,mongodb,appwrite,appwrite-worker-builds",
		]);
		expect(state.events.map((event) => event.code)).toContain(
			"backup.stopping",
		);
	});

	it("stops what runs even when the row says stopped", async () => {
		state.status = "stopped";
		state.running = ["mongodb"];
		await backup(appwrite);
		expect(state.steps).toContain("stop:mongodb");
		expect(state.steps.at(-1)).toBe("start:mongodb");
	});

	it("refuses to copy volumes when the container state is unknown", async () => {
		state.status = "error";
		state.failAt = "status";
		await expect(backup(appwrite)).rejects.toThrow("COMPOSE_PS_FAILED");
		expect(state.steps).not.toContain("archive:appwrite-uploads");
	});
});

describe("what the backup stops is read by project label", () => {
	it("stops a running service the deployed compose does not name", async () => {
		// A failed update added `appwrite-new`; composeDeployed is stale.
		state.status = "error";
		state.extra = ["appwrite-new"];
		await backup(appwrite);
		expect(state.steps.slice(0, 3)).toEqual([
			"pre_hook",
			"stop:appwrite-new",
			"stop:appwrite-worker-builds",
		]);
		expect(state.steps.at(-1)).toBe(
			"start:postgresql,mongodb,appwrite,appwrite-worker-builds,appwrite-new",
		);
	});

	it("refuses when a running app has no running container", async () => {
		state.status = "running";
		state.running = [];
		await expect(backup(appwrite)).rejects.toMatchObject({
			code: "BACKUP_NO_RUNNING_CONTAINERS",
		});
		expect(state.steps.some((step) => step.startsWith("archive:"))).toBe(false);
	});

	it("copies an app in any other status with nothing running, and says so", async () => {
		for (const status of ["error", "stopped", "deploying"]) {
			state.status = status;
			state.running = [];
			state.steps = [];
			state.events = [];
			await backup(appwrite);
			expect(state.steps).toEqual([
				"pre_hook",
				"dump",
				"archive:appwrite-uploads",
			]);
			expect(state.events).toContainEqual({
				code: "backup.nothing_running",
				params: { status },
			});
		}
	});
});

describe("disk space before a backup (BACKUP_DISK_SPACE)", () => {
	const GiB = 1024 * 1024 * 1024;
	const kib = (bytes: number) => Math.floor(bytes / 1024);

	it("refuses before any hook or stop when the disk is too small", async () => {
		state.freeKb = 10;
		await expect(backup(appwrite)).rejects.toMatchObject({
			code: "BACKUP_DISK_SPACE",
		});
		// Nothing ran on the app: no hook, no stop, no dump, no copy.
		expect(state.steps).toEqual([]);
		expect(state.recorded.size).toBe(0);
		expect(state.updates.at(-1)).toMatchObject({
			status: "failed",
			errorCode: "BACKUP_DISK_SPACE",
		});
		expect(state.emitted.map((event) => event.id)).toEqual(["backup.failed"]);
	});

	it("sizes the first backup by measuring paths and volumes read-only", async () => {
		state.duKb = kib(3 * GiB);
		// 3 GiB of volume × 2 + 1 MiB headroom > 5 GiB free.
		state.freeKb = kib(5 * GiB);
		await expect(backup(appwrite)).rejects.toMatchObject({
			code: "BACKUP_DISK_SPACE",
			params: {
				needed: { $bytes: 6 * GiB + 1024 * 1024 },
				free: { $bytes: 5 * GiB },
			},
		});
		const measure = state.commands.find((command) =>
			command.includes("du -sk"),
		);
		expect(measure).toContain("docker volume inspect -- 'appwrite-uploads'");
		expect(measure).toContain("TOOLS set -o pipefail; du -sk /src | cut -f1");
		expect(state.steps).toEqual([]);
	});

	it("sizes later backups from the previous backup's members (no du)", async () => {
		state.history = [
			[
				{ path: "db/dump.sql", kind: "db", size: 1 * GiB },
				{ path: "volumes/0.tar", kind: "volume", size: 1 * GiB },
			],
		];
		state.duKb = kib(100 * GiB);
		state.freeKb = kib(5 * GiB);
		await backup(appwrite);
		expect(state.commands.some((command) => command.includes("du -sk"))).toBe(
			false,
		);
		const checks = state.commands
			.map((command, index) => ({ command, index }))
			.filter(({ command }) => command.includes("df -Pk"));
		// Before anything ran on the app, then again before packing.
		expect(checks).toHaveLength(2);
		const firstHook = state.commands.findIndex((command) =>
			command.startsWith("HOOK "),
		);
		expect(checks[0].index).toBeLessThan(firstHook);
		const pack = state.commands.findIndex((command) =>
			command.startsWith("PACK "),
		);
		expect(checks[1].index).toBeLessThan(pack);
		expect(state.events).toContainEqual({
			code: "backup.disk_space",
			params: {
				free: { $bytes: 5 * GiB },
				needed: { $bytes: 4 * GiB + 1024 * 1024 },
			},
		});
	});

	it("measures again when the last backup is older than BACKUP_SPACE_REMEASURE_DAYS (larger wins)", async () => {
		state.history = [
			[{ path: "volumes/0.tar", kind: "volume", size: 1 * GiB }],
		];
		state.lastAt = new Date(Date.now() - 8 * 86_400_000);
		state.duKb = kib(3 * GiB);
		state.freeKb = kib(5 * GiB);
		await expect(backup(appwrite)).rejects.toMatchObject({
			code: "BACKUP_DISK_SPACE",
			params: { needed: { $bytes: 6 * GiB + 1024 * 1024 } },
		});
		expect(state.steps).toEqual([]);
		// A fresh measurement smaller than the history keeps the history.
		state.commands = [];
		state.duKb = 1;
		state.history = [
			[{ path: "volumes/0.tar", kind: "volume", size: 3 * GiB }],
		];
		await expect(backup(appwrite)).rejects.toMatchObject({
			code: "BACKUP_DISK_SPACE",
			params: { needed: { $bytes: 6 * GiB + 1024 * 1024 } },
		});
		expect(state.commands.some((command) => command.includes("du -sk"))).toBe(
			true,
		);
	});

	it("checks again with the real member sizes before packing (its own code)", async () => {
		state.history = [[{ path: "volumes/0.tar", kind: "volume", size: 1024 }]];
		state.members = [{ path: "volumes/0.tar", kind: "volume", size: 20 * GiB }];
		state.freeKb = kib(10 * GiB);
		await expect(backup(appwrite)).rejects.toMatchObject({
			code: "BACKUP_DISK_SPACE_PACK",
		});
		// The hooks and stops did run: the message must not say otherwise.
		expect(state.steps).toContain("pre_hook");
		expect(state.steps).toContain("stop:postgresql");
		// ...and what the backup stopped was started again, before failing.
		expect(state.steps.at(-1)).toBe(
			"start:postgresql,mongodb,appwrite,appwrite-worker-builds",
		);
		expect(state.commands.some((command) => command.startsWith("PACK "))).toBe(
			false,
		);
		// What the backup stopped runs again.
		expect(state.recorded.size).toBe(0);
	});
});

describe("archive encryption (on by default)", () => {
	it("a backup key failure stops nothing", async () => {
		state.keyFails = "db";
		await expect(backup(appwrite)).rejects.toMatchObject({
			code: "BACKUP_KEY_UNAVAILABLE",
		});
		expect(state.steps).toEqual([]);
		expect(state.recorded.size).toBe(0);
		expect(
			state.commands.some((command) => command.startsWith("COMPOSE")),
		).toBe(false);
		// The row fails coded, without the raw cause.
		const last = state.updates.at(-1);
		expect(last).toMatchObject({
			status: "failed",
			errorCode: "BACKUP_KEY_UNAVAILABLE",
		});
		expect(JSON.stringify(state.updates)).not.toContain("settings table");
		expect(state.emitted.map((event) => event.id)).toEqual(["backup.failed"]);
	});

	it("a dangling current-key pointer fails coded before anything stops", async () => {
		state.keyFails = "missing";
		await expect(backup(appwrite)).rejects.toMatchObject({
			code: "BACKUP_KEY_CURRENT_MISSING",
			params: { keyId: "gone" },
		});
		expect(state.steps).toEqual([]);
		expect(state.updates.at(-1)).toMatchObject({
			status: "failed",
			errorCode: "BACKUP_KEY_CURRENT_MISSING",
		});
	});

	it("a tools image without openssl fails coded before anything stops", async () => {
		state.opensslExit = 3;
		await expect(backup(appwrite)).rejects.toMatchObject({
			code: "BACKUP_TOOLS_NO_OPENSSL",
			params: { image: "tools" },
		});
		expect(state.steps).toEqual([]);
		expect(state.updates.at(-1)).toMatchObject({
			errorCode: "BACKUP_TOOLS_NO_OPENSSL",
		});
	});

	it("any other probe failure is a tools failure with its detail, still before any stop", async () => {
		state.opensslExit = 125;
		await expect(backup(appwrite)).rejects.toMatchObject({
			code: "BACKUP_TOOLS_FAILED",
			params: { detail: expect.stringContaining("no such image") },
		});
		expect(state.steps).toEqual([]);
	});

	it("packs encrypted with the key on stdin only and records scheme and key id", async () => {
		const key = "ab".repeat(32);
		await backup(appwrite);
		const packAt = state.commands.findIndex((command) =>
			command.startsWith("PACK "),
		);
		expect(state.commands[packAt]).toBe("PACK aes-256-cbc-pbkdf2-v1");
		expect(state.inputs[packAt]).toBe(`${key}\n`);
		expect(state.commands.some((command) => command.includes(key))).toBe(false);
		expect(state.inputs.filter((input) => input?.includes(key))).toHaveLength(
			1,
		);
		const success = state.updates.find((update) => update.status === "success");
		expect(success).toMatchObject({
			encryption: "aes-256-cbc-pbkdf2-v1",
			keyId: "key-id-1",
		});
		expect(String(success?.path)).toMatch(/\.tar\.zst\.enc$/);
	});
});

describe("size anomalies after a successful backup", () => {
	const MiB = 1024 * 1024;
	const usual = [
		{ path: "db/dump.sql", kind: "db", size: 100 * MiB },
		{
			path: "volumes/0.tar",
			kind: "volume",
			source: "uploads",
			size: 50 * MiB,
		},
	];

	it("keeps the backup successful, stores warnings and notifies", async () => {
		state.history = [usual, usual, usual];
		state.members = [{ path: "db/dump.sql", kind: "db", size: 2 * MiB }];
		const done = await backup(appwrite);
		expect(done.status).toBe("success");
		const warned = state.updates.find((update) => update.warnings);
		expect(
			(warned?.warnings as { code: string }[]).map((item) => item.code),
		).toEqual(["BACKUP_MEMBER_SHRANK", "BACKUP_MEMBER_MISSING"]);
		expect(state.emitted.map((event) => event.id)).toEqual([
			"backup.size_anomaly",
		]);
		expect(
			state.events.filter((event) => event.code === "job.warning"),
		).toHaveLength(2);
	});

	it("stays quiet when sizes are as usual", async () => {
		state.history = [usual, usual];
		state.members = usual;
		await backup(appwrite);
		expect(state.updates.some((update) => update.warnings)).toBe(false);
		expect(state.emitted).toEqual([]);
	});
});

describe("after the backup is stored", () => {
	it("a retention failure keeps the backup successful (job warning)", async () => {
		state.policies = "retention";
		const done = await backup(appwrite);
		expect(done.status).toBe("success");
		expect(state.updates.some((update) => update.status === "failed")).toBe(
			false,
		);
		expect(state.events.map((event) => event.code)).toContain(
			"backup.retention_error",
		);
	});

	it("a failing secondary copy lookup keeps the backup successful", async () => {
		state.policies = "throw";
		const done = await backup(appwrite);
		expect(done.status).toBe("success");
		expect(state.updates.some((update) => update.status === "failed")).toBe(
			false,
		);
	});

	it("a pre-operation backup is not copied to the secondary", async () => {
		state.policies = "copy";
		await backup({ ...appwrite, secondaryCopy: false });
		expect(state.events.map((event) => event.code)).toContain(
			"backup.copy_skipped",
		);
		expect(state.events.map((event) => event.code)).not.toContain(
			"backup.copying",
		);
	});

	it("a backup that leaves services stopped (a move) is not copied", async () => {
		state.policies = "copy";
		await backup({ ...appwrite, keepStopped: true });
		const codes = state.events.map((event) => event.code);
		expect(codes).toContain("backup.copy_skipped");
		expect(codes).not.toContain("backup.copying");
	});
});
