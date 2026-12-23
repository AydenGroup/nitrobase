import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `fetchArchive` (verify, restore over/as a new app, restore drill) reads
 * plaintext archives as before and encrypted ones through openssl in the
 * stream: the key goes on the tools container's stdin, never in a
 * command. An archive whose key this instance lacks fails with a coded
 * error before anything is downloaded, and is never marked corrupt.
 */

vi.mock("@lingui/core/macro", () => ({
	msg: (descriptor: { id: string }) => descriptor,
}));

const KEY = "cd".repeat(32);
const state = vi.hoisted(() => ({
	commands: [] as { command: string; input?: string }[],
	rclone: [] as string[][],
	keyId: "key-current",
	listFails: false,
	noOpenssl: false,
}));

vi.mock("#/db/index.ts", () => ({ db: {} }));
vi.mock("#/utils/crypto.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#/utils/crypto.ts")>()),
	decrypt: (text: string) => text,
}));
vi.mock("./backup-key.server", async () => {
	const { AppError } = await import("#/utils/error.ts");
	return {
		backupKeyFor: async (backup: { encryption: string; keyId: string }) => {
			if (backup.keyId !== state.keyId) {
				throw new AppError("BACKUP_KEY_UNKNOWN", { keyId: backup.keyId });
			}
			return { scheme: backup.encryption, key: KEY };
		},
	};
});
vi.mock("#/features/apps/app-jobs.server.ts", async () => {
	const { commandError } = await import("#/utils/error.ts");
	return {
		run: async (
			executor: {
				exec: (
					command: string,
					options: { input?: string },
				) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
			},
			_ctx: unknown,
			command: string,
			failure: string | ((detail: string, exitCode: number) => Error),
			options: { input?: string } = {},
		) => {
			const result = await executor.exec(command, { input: options.input });
			if (result.exitCode !== 0) {
				throw typeof failure === "function"
					? failure(result.stderr, result.exitCode)
					: commandError(failure as never, result.stderr);
			}
			return result.stdout;
		},
	};
});

const manifest = {
	format: 1,
	createdAt: "2026-12-01T00:00:00.000Z",
	app: { id: "a", name: "Demo", templateId: "demo", folder: "demo-1" },
	template: { version: "1.0.0", commitSha: "" },
	database: null,
	members: [{ path: "env.enc", kind: "env", sha256: "e".repeat(64), size: 2 }],
};

const executor = {
	kind: "ssh" as const,
	async exec(command: string, options: { input?: string } = {}) {
		state.commands.push({ command, input: options.input });
		const ok = (stdout: string) => ({ stdout, stderr: "", exitCode: 0 });
		if (command.includes("command -v openssl")) {
			return state.noOpenssl ? { stdout: "", stderr: "", exitCode: 3 } : ok("");
		}
		if (command.startsWith("stat -c %s")) return ok(`10\n${"a".repeat(64)}`);
		if (command.includes("tar -tvf")) {
			return state.listFails
				? { stdout: "", stderr: "bad decrypt", exitCode: 1 }
				: ok(
						[
							"drwx------ 0/0 0 2026-12-01 00:00 ./",
							"-rw------- 0/0 2 2026-12-01 00:00 ./env.enc",
							"-rw------- 0/0 9 2026-12-01 00:00 ./manifest.json",
						].join("\n"),
					);
		}
		if (command.includes("sha256sum")) {
			return ok(
				`${"e".repeat(64)}  ./env.enc\n${"f".repeat(64)}  ./manifest.json`,
			);
		}
		return ok("");
	},
	async readFile(path: string) {
		return path.endsWith("manifest.json") ? JSON.stringify(manifest) : "{}";
	},
	async upload() {},
	close() {},
};

const session = {
	workDir: "/w/restore-0a1b2c3d",
	redact: (text: string) => text,
	remotePath: (key: string) => `remote:${key}`,
	run: async (args: string[]) => {
		state.rclone.push(args);
		return { exitCode: 0, stdout: "", stderr: "" };
	},
	close: async () => {},
};

const ctx = { event: () => {}, log: () => {} };
const { fetchArchive } = await import("./restore.server");

const backupRow = (patch: Record<string, unknown>) =>
	({
		id: "b-1",
		path: "demo-1/x.tar.zst",
		checksum: "a".repeat(64),
		encryption: null,
		keyId: null,
		...patch,
	}) as never;

beforeEach(() => {
	state.commands = [];
	state.rclone = [];
	state.keyId = "key-current";
	state.listFails = false;
	state.noOpenssl = false;
});

describe("fetchArchive and archive encryption", () => {
	it("reads an old plaintext archive as before (no key, no openssl)", async () => {
		const fetched = await fetchArchive(
			executor as never,
			session as never,
			backupRow({}),
			ctx as never,
		);
		expect(fetched.manifest.app.name).toBe("Demo");
		expect(state.rclone[0]).toEqual([
			"copyto",
			"remote:demo-1/x.tar.zst",
			"/work/archive.tar.zst",
		]);
		expect(
			state.commands.some(({ command }) => command.includes("openssl enc")),
		).toBe(false);
		expect(state.commands.every(({ input }) => input === undefined)).toBe(true);
	});

	it("decrypts an encrypted archive in the stream, key on stdin only", async () => {
		await fetchArchive(
			executor as never,
			session as never,
			backupRow({
				path: "demo-1/x.tar.zst.enc",
				encryption: "aes-256-cbc-pbkdf2-v1",
				keyId: "key-current",
			}),
			ctx as never,
		);
		expect(state.rclone[0][2]).toBe("/work/archive.tar.zst.enc");
		const tools = state.commands.filter(({ command }) =>
			command.includes("openssl enc -d"),
		);
		// Listing and extraction, both decrypting /work/archive.tar.zst.enc.
		expect(tools).toHaveLength(2);
		for (const { command, input } of tools) {
			expect(input).toBe(`${KEY}\n`);
			expect(command).toContain("-in /work/archive.tar.zst.enc");
		}
		expect(state.commands.some(({ command }) => command.includes(KEY))).toBe(
			false,
		);
	});

	it("refuses an archive of another key before downloading it", async () => {
		state.keyId = "another";
		await expect(
			fetchArchive(
				executor as never,
				session as never,
				backupRow({
					encryption: "aes-256-cbc-pbkdf2-v1",
					keyId: "key-current",
				}),
				ctx as never,
			),
		).rejects.toMatchObject({ code: "BACKUP_KEY_UNKNOWN" });
		expect(state.rclone).toEqual([]);
	});

	it("reports a failed decryption as such, not as a corrupt archive", async () => {
		state.listFails = true;
		const error = await fetchArchive(
			executor as never,
			session as never,
			backupRow({
				encryption: "aes-256-cbc-pbkdf2-v1",
				keyId: "key-current",
			}),
			ctx as never,
		).catch((caught: unknown) => caught);
		expect(error).toMatchObject({ code: "ARCHIVE_DECRYPT_FAILED" });
		const { ArchiveIntegrityError } = await import("./restore.server");
		expect(error).not.toBeInstanceOf(ArchiveIntegrityError);
	});

	it("says to update BACKUP_TOOLS_IMAGE when its image has no openssl", async () => {
		state.noOpenssl = true;
		await expect(
			fetchArchive(
				executor as never,
				session as never,
				backupRow({
					encryption: "aes-256-cbc-pbkdf2-v1",
					keyId: "key-current",
				}),
				ctx as never,
			),
		).rejects.toMatchObject({ code: "BACKUP_TOOLS_NO_OPENSSL" });
		expect(
			state.commands.some(({ command }) => command.includes("openssl enc")),
		).toBe(false);
	});
});
