import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Destination "Test": write, read back, delete a probe object. The delete
 * is a probe: a key that cannot delete still passes (canDelete false, the
 * probe's key reported), a key that can delete never leaves the probe
 * behind, also when the read back fails.
 */

vi.mock("@lingui/core/macro", () => ({
	msg: (descriptor: { id: string }) => descriptor,
}));

const state = vi.hoisted(() => ({
	destination: { appendOnly: false } as Record<string, unknown>,
	/** Exit status per rclone verb. */
	exits: {} as Record<string, number>,
	calls: [] as string[][],
	saved: [] as Record<string, unknown>[],
}));

vi.mock("#/db/index.ts", () => ({
	db: {
		select: () => ({
			from: () => ({
				where: () => ({
					limit: async () => [
						{
							id: "dest-1",
							teamId: "team-1",
							name: "Bucket",
							type: "s3",
							...state.destination,
						},
					],
				}),
			}),
		}),
		update: () => ({
			set: (values: { lastTest: Record<string, unknown> }) => {
				state.saved.push(values.lastTest);
				return { where: async () => {} };
			},
		}),
	},
}));
vi.mock("#/features/servers/servers.server.ts", () => ({
	getExecutor: async () => ({
		upload: async () => {},
		close: () => {},
	}),
}));
vi.mock("#/server/services/audit.ts", () => ({ audit: () => {} }));
vi.mock("./rclone.server", () => ({
	newWorkDir: () => "/staging/test",
	openRclone: async () => ({
		workDir: "/staging/test",
		redact: (value: string) => value,
		remotePath: (key: string) => `dest:${key}`,
		run: async (args: string[]) => {
			state.calls.push(args);
			const verb = args[0];
			const exitCode = state.exits[verb] ?? 0;
			// `cat` reads back what was written (randomBytes is fixed below).
			const probe =
				verb === "cat" ? Buffer.from("0123456789abcdef").toString("hex") : "";
			return {
				exitCode,
				stdout: probe,
				stderr: exitCode ? `${verb}: AccessDenied: Access Denied` : "",
			};
		},
		close: async () => {},
	}),
}));

const { testDestination } = await import("./destinations.server");
const { withImplied } = await import("#/config/permissions.ts");
const actor = {
	teamId: "team-1",
	userId: "user-1",
	permissions: new Set(withImplied(["backup.view", "server.view"] as never)),
} as never;

beforeEach(() => {
	state.destination = { appendOnly: false };
	state.exits = {};
	state.calls = [];
	state.saved = [];
});

/** `cat` answers with what was written: patch the probe in. */
vi.mock("node:crypto", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:crypto")>()),
	randomBytes: () => Buffer.from("0123456789abcdef"),
}));

describe("testDestination delete probe", () => {
	it("a key that can delete: passes, canDelete, nothing left", async () => {
		state.exits = { cat: 0 };
		const result = await runWithProbe();
		expect(result.ok).toBe(true);
		expect(result.canDelete).toBe(true);
		expect(result.probeLeft).toBeNull();
		expect(result.steps).toEqual([
			{ step: "write", ok: true },
			{ step: "read", ok: true },
			{ step: "delete", ok: true },
		]);
	});

	it("a key that cannot delete: still passes, reports the probe left", async () => {
		state.exits = { deletefile: 1 };
		const result = await runWithProbe();
		expect(result.ok).toBe(true);
		expect(result.canDelete).toBe(false);
		expect(result.probeLeft).toMatch(/probe-/);
		expect(result.detail).toContain("AccessDenied");
		expect(result.steps.at(-1)).toEqual({ step: "delete", ok: false });
	});

	it("a failed read still deletes the probe", async () => {
		state.exits = { cat: 1 };
		const result = await runWithProbe();
		expect(result.ok).toBe(false);
		expect(state.calls.map((call) => call[0])).toEqual([
			"copyto",
			"cat",
			"deletefile",
		]);
		expect(result.canDelete).toBe(true);
		expect(result.probeLeft).toBeNull();
	});

	it("a failed write deletes nothing and leaves nothing", async () => {
		state.exits = { copyto: 1 };
		const result = await runWithProbe();
		expect(result.ok).toBe(false);
		expect(state.calls.map((call) => call[0])).toEqual(["copyto"]);
		expect(result.canDelete).toBeNull();
		expect(result.probeLeft).toBeNull();
	});
});

const runWithProbe = () => testDestination(actor, "dest-1");
