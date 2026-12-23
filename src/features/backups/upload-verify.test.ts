import { beforeEach, describe, expect, it, vi } from "vitest";

const state = {
	deleted: [] as string[],
	runs: [] as string[][],
	events: [] as { code: string; params?: Record<string, unknown> }[],
	listing: { exitCode: 0, stdout: "", stderr: "" },
	/** Answers of the next runs (then `listing`). */
	queue: [] as { exitCode: number; stdout: string; stderr: string }[],
};

vi.mock("./backups.server", () => ({
	deleteArchive: async (_session: unknown, path: string) => {
		state.deleted.push(path);
		return "deleted";
	},
}));

const { verifyUpload } = await import("./upload-verify.server");

const MD5 = "03fce2d3e675cf377bad16c686409830";
const OTHER = "ffffe2d3e675cf377bad16c686409830";

const session = {
	workDir: "/w",
	redact: (text: string) => text,
	remotePath: (key: string) => `dest:bucket/${key}`,
	run: async (args: string[]) => {
		state.runs.push(args);
		return state.queue.shift() ?? state.listing;
	},
	close: async () => {},
} as never;

const log = {
	event: (code: string, params?: Record<string, unknown>) =>
		state.events.push({ code, params }),
	log: () => {},
} as never;

const verify = (
	destination: { type: string; appendOnly: boolean },
	localHash = async () => MD5 as string | null,
) =>
	verifyUpload({
		session,
		destination: { name: "Offsite", ...destination },
		key: "app/x.tar.zst.enc",
		size: 3000,
		localHash,
		log,
		retryMs: 0,
	});

const listed = (size: number, md5: string) => ({
	exitCode: 0,
	stdout: JSON.stringify({ Size: size, IsDir: false, Hashes: { md5 } }),
	stderr: "",
});

beforeEach(() => {
	state.deleted = [];
	state.runs = [];
	state.events = [];
	state.queue = [];
	state.listing = listed(3000, MD5);
});

/** rclone against S3 for a key that is not there (yet). */
const placeholder = {
	exitCode: 0,
	stdout: JSON.stringify({ Path: "", Name: "", Size: -1, IsDir: true }),
	stderr: "",
};

describe("verifyUpload", () => {
	it("match: one lsjson call with the destination's hash", async () => {
		expect(await verify({ type: "s3", appendOnly: false })).toBeNull();
		expect(state.runs).toEqual([
			[
				"lsjson",
				"--stat",
				"--no-mimetype",
				"--hash",
				"--hash-type",
				"md5",
				"dest:bucket/app/x.tar.zst.enc",
			],
		]);
		expect(state.events).toEqual([
			{
				code: "backup.upload_verified",
				params: { destination: "Offsite", check: "size + md5" },
			},
		]);
	});

	it("server folders compare the size only (no local hash read)", async () => {
		const localHash = vi.fn(async () => MD5);
		state.listing = { exitCode: 0, stdout: '{"Size":3000}', stderr: "" };
		expect(await verify({ type: "local", appendOnly: false }, localHash)).toBe(
			null,
		);
		expect(localHash).not.toHaveBeenCalled();
		expect(state.runs[0]).not.toContain("--hash");
	});

	it("size mismatch: the object is deleted and the upload fails", async () => {
		state.listing = listed(10, MD5);
		await expect(
			verify({ type: "s3", appendOnly: false }),
		).rejects.toMatchObject({
			code: "BACKUP_UPLOAD_MISMATCH",
			params: { expected: `3000 B, md5 ${MD5}`, actual: `10 B, md5 ${MD5}` },
		});
		expect(state.deleted).toEqual(["app/x.tar.zst.enc"]);
	});

	it("hash mismatch on an append-only destination: failed, nothing deleted", async () => {
		state.listing = listed(3000, OTHER);
		await expect(
			verify({ type: "s3", appendOnly: true }),
		).rejects.toMatchObject({ code: "BACKUP_UPLOAD_MISMATCH" });
		expect(state.deleted).toEqual([]);
		expect(state.events.map((event) => event.code)).toEqual([
			"backup.upload_mismatch",
			"backup.upload_mismatch_kept",
		]);
	});

	it("an object not visible yet is listed once more before failing", async () => {
		state.queue = [placeholder];
		expect(await verify({ type: "s3", appendOnly: false })).toBeNull();
		expect(state.runs).toHaveLength(2);
		expect(state.events.map((event) => event.code)).toEqual([
			"backup.upload_verified",
		]);

		state.runs = [];
		state.events = [];
		state.listing = placeholder;
		await expect(
			verify({ type: "s3", appendOnly: false }),
		).rejects.toMatchObject({
			code: "BACKUP_UPLOAD_MISMATCH",
			params: { actual: "missing" },
		});
		expect(state.runs).toHaveLength(2);
		// Nothing there to delete.
		expect(state.deleted).toEqual([]);
	});

	it("a wrong size is not listed again", async () => {
		state.listing = listed(10, MD5);
		await expect(verify({ type: "s3", appendOnly: false })).rejects.toThrow();
		expect(state.runs).toHaveLength(1);
	});

	it("a listing failure is a warning, never a failure or a delete", async () => {
		state.listing = {
			exitCode: 1,
			stdout: "",
			stderr: "Failed to lsjson: dial tcp: i/o timeout",
		};
		expect(await verify({ type: "b2", appendOnly: false })).toEqual({
			code: "BACKUP_UPLOAD_UNVERIFIED",
			params: { destination: "Offsite" },
			text: null,
		});
		expect(state.deleted).toEqual([]);
		expect(state.runs[0]).toContain("sha1");
		expect(state.events[0].code).toBe("backup.upload_unverified");
	});

	it("an unreadable local hash falls back to the size", async () => {
		state.listing = listed(3000, OTHER);
		expect(
			await verify({ type: "s3", appendOnly: false }, async () => null),
		).toBeNull();
		expect(state.runs[0]).not.toContain("--hash");
	});
});
