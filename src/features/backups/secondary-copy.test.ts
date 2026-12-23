import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Secondary copies (3-2-1) and retention per destination: the staged
 * archive is uploaded again to the policy's secondary destination as a
 * `copyOf` row with the same checksum, encryption, key and members; a
 * failed copy never fails the backup (failed copy row, job warning,
 * `backup.copy_failed`). Retention judges each destination on its own,
 * keeps the newest drill-passed backup, and deletes nothing on an
 * append-only destination (rows are marked expired instead).
 */

vi.mock("@lingui/core/macro", () => ({
	msg: (descriptor: { id: string }) => descriptor,
}));

const state = vi.hoisted(() => ({
	/** Rows `select` returns, by table name. */
	rows: {} as Record<string, unknown[]>,
	inserted: [] as Record<string, unknown>[],
	updates: [] as Record<string, unknown>[],
	deleted: 0,
	/** rclone invocations (args), in order, per session folder. */
	rclone: [] as { workDir: string; args: string[] }[],
	/** Shell commands run on the server. */
	commands: [] as string[],
	/** Exit status of rclone uploads to the secondary. */
	uploadExit: 0,
	emitted: [] as { id: string; params: Record<string, unknown> }[],
	events: [] as { code: string; params?: unknown }[],
	warnings: 0,
	/** Tables whose queries fail (a database hiccup). */
	failTables: [] as string[],
}));

vi.mock("#/db/index.ts", async () => {
	const { getTableName } = await import("drizzle-orm");
	// A query: a promise of its rows, chainable (filters are not applied:
	// tests put only the rows a query would return in `state.rows`).
	const builder = (result: () => unknown): Promise<unknown> => {
		const query: Promise<unknown> = Object.assign(
			Promise.resolve().then(result),
			{
				from: (table: unknown) =>
					builder(() => {
						const name = getTableName(table as never);
						if (state.failTables.includes(name)) {
							throw new Error(`${name}: connection lost`);
						}
						return state.rows[name] ?? [];
					}),
				where: () => query,
				limit: () => query,
				orderBy: () => query,
			},
		);
		return query;
	};
	return {
		db: {
			select: () => builder(() => []),
			selectDistinct: () => builder(() => []),
			insert: () => ({
				values: (values: Record<string, unknown>) => {
					state.inserted.push(values);
					return { returning: async () => [{ id: "copy-1", ...values }] };
				},
			}),
			update: () => ({
				set: (values: Record<string, unknown>) => {
					state.updates.push(values);
					return {
						where: () =>
							Object.assign(Promise.resolve(), {
								returning: async () => [{ id: "copy-1", ...values }],
							}),
					};
				},
			}),
			delete: () => ({
				where: async () => {
					state.deleted += 1;
				},
			}),
		},
	};
});

vi.mock("#/config/server.ts", () => ({
	getConfig: () => ({ BACKUP_JOB_TIMEOUT_MS: 60_000 }),
}));
vi.mock("#/features/deployments/deployments.server.ts", () => ({
	redactingContext: (ctx: unknown) => ctx,
	registerJobRecovery: () => {},
}));
vi.mock("#/features/apps/apps.server.ts", () => ({}));
vi.mock("#/features/apps/app-jobs.server.ts", () => ({ run: vi.fn() }));
vi.mock("#/features/servers/servers.server.ts", () => ({
	getExecutor: async () => ({}),
}));
vi.mock("#/features/settings/instance-identity.server.ts", () => ({
	requireInstanceId: async () => "inst-1",
}));
vi.mock("#/server/services/server-setup.ts", () => ({
	assertServerOwned: async () => {},
}));
vi.mock("#/server/services/audit.ts", () => ({ audit: () => {} }));
vi.mock("#/server/services/events/bus.ts", () => ({
	emitEvent: (event: { id: string; params: Record<string, unknown> }) => {
		state.emitted.push(event);
	},
}));
vi.mock("#/plugins/server.ts", () => ({ databaseStrategyFor: () => null }));
vi.mock("./backup-key.server", () => ({ ensureBackupKey: async () => null }));
vi.mock("./destinations.server", () => ({
	getDestinationRow: async () => ({}),
	pickServer: async () => ({}),
}));
vi.mock("./rclone.server", () => ({
	newWorkDir: (prefix: string) => `/staging/${prefix}`,
	openRclone: async (
		_executor: unknown,
		_destination: unknown,
		workDir: string,
	) => session(workDir),
}));

function session(workDir: string) {
	return {
		workDir,
		redact: (value: string) => value.replaceAll("SECRET", "[redacted]"),
		remotePath: (key: string) => `dest:${key}`,
		run: async (args: string[]) => {
			state.rclone.push({ workDir, args });
			if (args[0] === "copyto" && state.uploadExit) {
				return {
					exitCode: state.uploadExit,
					stdout: "",
					stderr: "AccessDenied SECRET",
				};
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		},
		close: async () => {},
	};
}

const executor = {
	exec: async (command: string) => {
		state.commands.push(command);
		return { exitCode: 0, stdout: "", stderr: "" };
	},
};
const ctx = {
	event: (code: string, params?: unknown) =>
		state.events.push({ code, params }),
	log: () => {},
	addWarnings: async (count: number) => {
		state.warnings += count;
	},
} as never;

const { applyRetention, copyKey, copyPolicy, copyToSecondary } = await import(
	"./backups.server"
);

const primary = {
	id: "primary-1",
	teamId: "team-1",
	userId: "user-1",
	appId: "app-1",
	serverId: "server-1",
	destinationId: "dest-a",
	policyId: "policy-1",
	deploymentId: "dep-1",
	copyOf: null,
	kind: "full",
	status: "success",
	trigger: "schedule",
	appName: "Demo",
	templateId: "demo",
	folder: "demo",
	version: "1.0.0",
	commitSha: "abc",
	customSpecEncrypted: null,
	path: "demo/20261201T000000Z-primary-.tar.zst.enc",
	sizeBytes: 1234,
	checksum: "c".repeat(64),
	encryption: "aes-256-cbc-pbkdf2-v1",
	keyId: "key-1",
	members: [{ path: "db/dump.sql", kind: "db", size: 99 }],
	createdAt: new Date("2026-12-01T00:00:00Z"),
	verifiedAt: null,
	expiredAt: null,
} as never;

const policy = {
	id: "policy-1",
	appId: "app-1",
	destinationId: "dest-a",
	secondaryDestinationId: "dest-b",
	includeManual: false,
	keepLast: 1,
	keepDays: null,
	keepDaily: null,
	keepWeekly: null,
	keepMonthly: null,
} as never;

const secondary = { id: "dest-b", name: "Offsite B", appendOnly: false };
const primarySession = session("/staging/backup");

beforeEach(() => {
	state.rows = {
		backup_destinations: [secondary],
		backup_policies: [policy],
		backups: [],
	};
	state.inserted = [];
	state.updates = [];
	state.deleted = 0;
	state.rclone = [];
	state.commands = [];
	state.uploadExit = 0;
	state.emitted = [];
	state.events = [];
	state.warnings = 0;
	state.failTables = [];
});

const copy = () =>
	copyToSecondary(
		{
			executor: executor as never,
			primary,
			primaryDestination: { name: "Primary A" },
			primarySession: primarySession as never,
			archiveFile: "archive.tar.zst.enc",
			policy,
			actor: { userId: "user-1" },
		},
		ctx,
	);

describe("copyToSecondary", () => {
	it("uploads the staged archive to the secondary as a copyOf row", async () => {
		const row = await copy();
		expect(state.inserted[0]).toMatchObject({
			copyOf: "primary-1",
			destinationId: "dest-b",
			serverId: "server-1",
			policyId: "policy-1",
			status: "running",
			createdAt: new Date("2026-12-01T00:00:00Z"),
		});
		// Hard-linked (never copied: no disk) into a folder inside the
		// primary's staging, so the crash sweep of that folder removes it.
		expect(state.commands[0]).toBe(
			"ln -- '/staging/backup/archive.tar.zst.enc' '/staging/backup/copy-copy-1/archive.tar.zst.enc'",
		);
		// Its own object key: never the primary's.
		expect(state.rclone[0]).toEqual({
			workDir: "/staging/backup/copy-copy-1",
			args: [
				"copyto",
				"/work/archive.tar.zst.enc",
				"dest:demo/20261201T000000Z-primary--copy-copy-1.tar.zst.enc",
			],
		});
		expect(state.updates[0]).toMatchObject({
			status: "success",
			path: "demo/20261201T000000Z-primary--copy-copy-1.tar.zst.enc",
			checksum: "c".repeat(64),
			encryption: "aes-256-cbc-pbkdf2-v1",
			keyId: "key-1",
			members: [{ path: "db/dump.sql", kind: "db", size: 99 }],
		});
		expect(row).toMatchObject({ status: "success" });
		expect(state.emitted).toEqual([]);
	});

	it("a failed copy is a failed copy row, a warning and a notification", async () => {
		state.uploadExit = 1;
		const row = await copy();
		expect(row).toBeNull();
		expect(state.updates[0]).toMatchObject({
			status: "failed",
			errorCode: "BACKUP_COPY_FAILED",
		});
		expect(JSON.stringify(state.updates[0])).not.toContain("SECRET");
		expect(state.warnings).toBe(1);
		expect(state.emitted).toHaveLength(1);
		expect(state.emitted[0]).toMatchObject({
			id: "backup.copy_failed",
			params: { primary: "Primary A", destination: "Offsite B" },
		});
		expect(state.events.map((event) => event.code)).toContain(
			"backup.copy_failed",
		);
	});

	it("a retention failure after the copy is stored keeps the copy successful", async () => {
		state.failTables = ["backup_policies"];
		const row = await copy();
		expect(row).toMatchObject({ status: "success" });
		expect(state.updates.map((update) => update.status)).toEqual(["success"]);
		expect(state.emitted).toEqual([]);
		expect(state.events.map((event) => event.code)).toContain(
			"backup.retention_error",
		);
		expect(state.warnings).toBe(1);
	});

	it("does nothing without a secondary destination", async () => {
		const row = await copyToSecondary(
			{
				executor: executor as never,
				primary,
				primaryDestination: { name: "Primary A" },
				primarySession: primarySession as never,
				archiveFile: "archive.tar.zst.enc",
				policy: null,
				actor: { userId: "user-1" },
			},
			ctx,
		);
		expect(row).toBeNull();
		expect(state.inserted).toEqual([]);
		expect(state.rclone).toEqual([]);
	});
});

const old = (id: string, daysAgo: number, extra: object = {}) => ({
	...(primary as object),
	id,
	destinationId: "dest-b",
	copyOf: `p-${id}`,
	path: `demo/${id}.tar.zst.enc`,
	createdAt: new Date(Date.now() - daysAgo * 86_400_000),
	...extra,
});

describe("applyRetention", () => {
	it("deletes what no rule keeps on a normal destination", async () => {
		state.rows.backups = [old("new", 0), old("mid", 1), old("old", 2)];
		await applyRetention(
			"policy-1",
			secondary,
			session("/staging/r") as never,
			ctx,
		);
		expect(state.rclone.map((call) => call.args)).toEqual([
			["deletefile", "dest:demo/mid.tar.zst.enc"],
			["deletefile", "dest:demo/old.tar.zst.enc"],
		]);
		expect(state.deleted).toBe(2);
	});

	it("deletes nothing on an append-only destination: rows are marked expired", async () => {
		state.rows.backups = [old("new", 0), old("mid", 1), old("old", 2)];
		await applyRetention(
			"policy-1",
			{ ...secondary, appendOnly: true },
			session("/staging/r") as never,
			ctx,
		);
		expect(state.rclone).toEqual([]);
		expect(state.deleted).toBe(0);
		expect(state.updates).toHaveLength(2);
		for (const update of state.updates) {
			expect(update.expiredAt).toBeInstanceOf(Date);
		}
		expect(
			state.events.filter((event) => event.code === "backup.retention_expired"),
		).toHaveLength(2);
	});

	it("keeps the newest backup whose drill passed", async () => {
		state.rows.backups = [old("new", 0), old("mid", 1), old("old", 2)];
		state.rows.backup_drills = [{ backupId: "old" }];
		await applyRetention(
			"policy-1",
			secondary,
			session("/staging/r") as never,
			ctx,
		);
		expect(state.rclone.map((call) => call.args)).toEqual([
			["deletefile", "dest:demo/mid.tar.zst.enc"],
		]);
	});

	it("keeps the newest verified backup", async () => {
		state.rows.backups = [
			old("new", 0),
			old("mid", 1, { verifiedAt: new Date() }),
			old("old", 2, { verifiedAt: new Date() }),
		];
		await applyRetention(
			"policy-1",
			secondary,
			session("/staging/r") as never,
			ctx,
		);
		expect(state.rclone.map((call) => call.args)).toEqual([
			["deletefile", "dest:demo/old.tar.zst.enc"],
		]);
	});
});

describe("copyKey", () => {
	it("marks the copy before the extension", () => {
		expect(
			copyKey("app/20261201T000000Z-1a2b3c4d.tar.zst.enc", "5e6f7a8b-0000"),
		).toBe("app/20261201T000000Z-1a2b3c4d-copy-5e6f7a8b.tar.zst.enc");
		expect(copyKey("nitrobase/x.tar.gz.enc", "abcdef012")).toBe(
			"nitrobase/x-copy-abcdef01.tar.gz.enc",
		);
		expect(copyKey("plain", "abcdef012")).toBe("plain-copy-abcdef01");
	});
});

describe("copyPolicy", () => {
	it("copies for an enabled policy whose primary is the destination", async () => {
		state.rows.backup_policies = [{ ...(policy as object), enabled: true }];
		expect(await copyPolicy("app-1", "dest-a")).toMatchObject({
			id: "policy-1",
		});
	});
	it("a paused policy copies nothing", async () => {
		state.rows.backup_policies = [{ ...(policy as object), enabled: false }];
		expect(await copyPolicy("app-1", "dest-a")).toBeNull();
	});
	it("a backup to another destination is not copied", async () => {
		state.rows.backup_policies = [{ ...(policy as object), enabled: true }];
		expect(await copyPolicy("app-1", "dest-other")).toBeNull();
	});
});

describe("applyRetention ownership", () => {
	it("on the secondary judges only this policy's copies", async () => {
		state.rows.backup_policies = [
			{ ...(policy as object), includeManual: true },
		];
		state.rows.backups = [
			old("new", 0),
			old("mid", 1),
			// Not copies: a manual backup of the app stored on the secondary
			// destination directly, and one of another policy.
			old("manual-here", 2, {
				copyOf: null,
				trigger: "manual",
				policyId: null,
			}),
			old("other-policy", 3, { copyOf: "x", policyId: "policy-2" }),
			// Already expired (append-only earlier): left alone.
			old("expired", 4, { expiredAt: new Date() }),
		];
		await applyRetention(
			"policy-1",
			secondary,
			session("/staging/r") as never,
			ctx,
		);
		expect(state.rclone.map((call) => call.args)).toEqual([
			["deletefile", "dest:demo/mid.tar.zst.enc"],
		]);
	});

	it("on the primary never touches copies", async () => {
		state.rows.backups = [
			{ ...old("p-new", 0), destinationId: "dest-a", copyOf: null },
			{ ...old("p-old", 1), destinationId: "dest-a", copyOf: null },
			// A copy stored on dest-a (it was the secondary once).
			{ ...old("c-old", 2), destinationId: "dest-a" },
		];
		await applyRetention(
			"policy-1",
			{ id: "dest-a", name: "Primary A", appendOnly: false },
			session("/staging/r") as never,
			ctx,
		);
		expect(state.rclone.map((call) => call.args)).toEqual([
			["deletefile", "dest:demo/p-old.tar.zst.enc"],
		]);
	});

	it("an archive already gone counts as deleted", async () => {
		state.rows.backups = [old("new", 0), old("gone", 1)];
		const gone = session("/staging/r");
		const r = {
			...gone,
			run: async (args: string[]) => {
				state.rclone.push({ workDir: "/staging/r", args });
				return {
					exitCode: 1,
					stdout: "",
					stderr: "Failed to deletefile: object not found",
				};
			},
		};
		await applyRetention("policy-1", secondary, r as never, ctx);
		expect(state.deleted).toBe(1);
	});
});
