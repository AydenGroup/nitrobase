import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A new app made from a backup (restore as a new app, restore drill) must
 * never restore into a volume it does not own: an `external` backup volume
 * resolves to the original app's, and a restore wipes its target first.
 * Refused before anything is created (from the original's deployed
 * compose); overwriting the app itself is unchanged.
 */

vi.mock("@lingui/core/macro", () => ({
	msg: (descriptor: { id: string }) => descriptor,
}));

const state = vi.hoisted(() => ({
	compose: "",
	created: 0,
}));

vi.mock("#/db/index.ts", () => ({ db: {} }));
vi.mock("#/server/services/audit.ts", () => ({ audit: () => {} }));
vi.mock("./backups.server", async (importOriginal) => ({
	...(await importOriginal<typeof import("./backups.server")>()),
	getBackupRow: async () => ({
		id: "b1",
		status: "success",
		kind: "full",
		appId: "app-1",
		serverId: "srv",
		templateId: "demo",
		version: "1.0.0",
		customSpecEncrypted: null,
	}),
}));
vi.mock("./destinations.server", () => ({
	getDestinationRow: async () => ({ id: "dest", type: "s3" }),
	pickServer: async () => null,
}));
vi.mock("#/features/templates/templates.server.ts", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("#/features/templates/templates.server.ts")
	>()),
	getTemplateManifest: async () => ({
		id: "demo",
		name: "Demo",
		source: { type: "github", versions: "releases" },
		variables: {},
	}),
}));
vi.mock("#/features/apps/apps.server.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#/features/apps/apps.server.ts")>()),
	getAppRow: async () => ({
		id: "app-1",
		folder: "demo-0123abcd",
		templateId: "demo",
		composeDeployed: state.compose,
	}),
	readCustomSpec: () => null,
	getAppManifest: async () => ({
		variables: {},
		backup: { volumes: ["data"], reset_volumes: ["db"], paths: [] },
	}),
	createAppRecord: async () => {
		state.created++;
		return { id: "app-2", serverId: "srv" };
	},
}));
vi.mock("#/features/apps/app-jobs.server.ts", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("#/features/apps/app-jobs.server.ts")
	>()),
	startAppJob: async () => ({ deploymentId: "dep-1" }),
}));

const { startRestore, cloneSource } = await import("./restore.server");
const { foreignVolumes } = await import("#/server/services/backup/archive.ts");

const actor = { teamId: "team" } as never;
const clone = {
	id: "b1",
	mode: "clone" as const,
	serverId: "00000000-0000-4000-8000-0000000000ab",
	name: "Restored",
};
const backup = {
	templateId: "demo",
	version: "1.0.0",
	customSpecEncrypted: null,
	appId: "app-1",
};

beforeEach(() => {
	state.created = 0;
	state.compose = "services: {}\nvolumes:\n  data: {}\n  db: {}\n";
});

describe("restoring into a new app never touches a volume it does not own", () => {
	it("refuses an external backup volume before creating anything", async () => {
		state.compose =
			"services: {}\nvolumes:\n  data:\n    external: true\n    name: shared-data\n  db: {}\n";
		await expect(startRestore(actor, clone)).rejects.toMatchObject({
			code: "RESTORE_VOLUME_NOT_OWNED",
			params: { volumes: { $list: ["data"] } },
		});
		expect(state.created).toBe(0);
		// The restore drill goes through the same check.
		await expect(cloneSource(actor, backup)).rejects.toMatchObject({
			code: "RESTORE_VOLUME_NOT_OWNED",
		});
	});

	it("refuses an external reset volume too (a restore empties it)", async () => {
		state.compose =
			"services: {}\nvolumes:\n  data: {}\n  db:\n    external: true\n";
		await expect(cloneSource(actor, backup)).rejects.toMatchObject({
			params: { volumes: { $list: ["db"] } },
		});
	});

	it("lets project volumes through", async () => {
		await expect(cloneSource(actor, backup)).resolves.toMatchObject({
			templateId: "demo",
		});
		await startRestore(actor, clone);
		expect(state.created).toBe(1);
	});
});

describe("foreignVolumes", () => {
	const model = {
		volumes: {
			own: { name: "demo-1_own" },
			shared: { external: true, name: "prod_data" },
			legacy: { external: { name: "old" } },
			elsewhere: { name: "other-app_data" },
		},
	};

	it("flags external volumes, and with a project those named outside it", () => {
		expect(
			foreignVolumes(model, ["own", "shared", "legacy", "elsewhere", "gone"]),
		).toEqual(["shared", "legacy"]);
		expect(
			foreignVolumes(model, ["own", "shared", "legacy", "elsewhere"], "demo-1"),
		).toEqual(["shared", "legacy", "elsewhere"]);
	});
});
