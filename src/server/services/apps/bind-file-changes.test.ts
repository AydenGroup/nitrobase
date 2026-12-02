import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	contentDigest,
	fileDigestsScript,
	fileMtimesScript,
	filesToWrite,
	parseFileDigests,
	parseFileMtimes,
	staleFileBinds,
} from "./bind-file-changes";
import { composeRecreateServicesCommand } from "./commands";
import { parseContainerIdentities } from "./dependents";

vi.mock("@lingui/core/macro", () => ({
	msg: (descriptor: { id: string }) => descriptor,
}));

const location = {
	folder: "demo-1234abcd",
	appRoot: "/etc/nitrobase/apps/demo-1234abcd",
	appId: "1a2b3c4d-0000-4000-8000-000000000001",
};

describe("per-file scripts (run in sh)", () => {
	it("read digests and mtimes of regular files only, in one script", () => {
		const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bf-digest-")));
		try {
			const app = { folder: "demo-1234abcd", appRoot: root };
			writeFileSync(path.join(root, "kong.yml"), "a: 1\n");
			utimesSync(path.join(root, "kong.yml"), 1_700_000_000, 1_700_000_000);
			mkdirSync(path.join(root, "conf"));
			writeFileSync(path.join(root, "outside"), "x");
			symlinkSync(path.join(root, "outside"), path.join(root, "conf", "link"));
			mkdirSync(path.join(root, "dir.sql"));
			// `it's.conf`: quoted like any other path.
			writeFileSync(path.join(root, "it's.conf"), "");
			const files = [
				"kong.yml",
				"missing.sh",
				"conf/link",
				"dir.sql",
				"it's.conf",
			];
			const sh = (script: string) =>
				execFileSync("sh", ["-c", script], { encoding: "utf8" });
			expect(
				parseFileDigests(sh(fileDigestsScript(app, files)), files),
			).toEqual(
				new Map([
					["kong.yml", contentDigest("a: 1\n")],
					["it's.conf", contentDigest("")],
				]),
			);
			const mtimes = parseFileMtimes(sh(fileMtimesScript(app, files)), files);
			expect([...mtimes.keys()]).toEqual(["kong.yml", "it's.conf"]);
			expect(mtimes.get("kong.yml")).toBe(1_700_000_000);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("never read outside the app folder", () => {
		expect(fileDigestsScript(location, ["../other/x"])).toBe("true");
		expect(fileMtimesScript(location, ["../other/x"])).toBe("true");
	});

	it("ignore noise and unknown indexes", () => {
		const sha = "a".repeat(64);
		expect(
			parseFileDigests(`warning\n0 ${sha}\n7 ${sha}\n1 nothex\n`, ["x"]),
		).toEqual(new Map([["x", sha]]));
		expect(parseFileMtimes("0 12\n0 x\n", ["x"])).toEqual(new Map([["x", 12]]));
	});
});

describe("files to write", () => {
	it("leaves files whose server copy has the rendered content", () => {
		const files = [
			{ path: "same.yml", content: Buffer.from("same") },
			{ path: "changed.yml", content: Buffer.from("new") },
			{ path: "added.yml", content: Buffer.from("added") },
		];
		const current = new Map([
			["same.yml", contentDigest("same")],
			["changed.yml", contentDigest("old")],
		]);
		expect(filesToWrite(files, current).map((file) => file.path)).toEqual([
			"changed.yml",
			"added.yml",
		]);
	});
});

describe("stale single-file binds", () => {
	const binds = [
		{ service: "kong", path: "kong.yml" },
		{ service: "auth", path: "kong.yml" },
		{ service: "db", path: "roles.sql" },
		{ service: "migrate", path: "roles.sql" },
		{ service: "web", path: "missing.conf" },
	];
	// kong.yml written at 12:00:10, roles.sql at 12:00:00.
	const mtimes = new Map([
		["kong.yml", Date.parse("2026-01-01T12:00:10Z") / 1000],
		["roles.sql", Date.parse("2026-01-01T12:00:00Z") / 1000],
	]);
	const identities = parseContainerIdentities(
		[
			// Started before kong.yml changed: stale.
			"kong\tk1\t2026-01-01T11:00:00.123456789Z\trunning",
			// Recreated by `up` after the write: fresh.
			"auth\ta2\t2026-01-01T12:00:20.5Z\trunning",
			// Started in the very second roles.sql was written: taken as read.
			"db\td1\t2026-01-01T12:00:00.900000000Z\trunning",
			// A one-shot job that exited: never recreated.
			"migrate\tm1\t2026-01-01T10:00:00Z\texited",
			"web\tw1\t2026-01-01T10:00:00Z\trunning",
		].join("\n"),
	);

	it("are running containers started before their file changed", () => {
		expect(staleFileBinds({ binds, mtimes, identities })).toEqual({
			services: ["kong"],
			files: ["kong.yml"],
		});
	});

	it("are none without containers or with an unreadable start time", () => {
		expect(
			staleFileBinds({ binds, mtimes, identities: new Map() }).services,
		).toEqual([]);
		expect(
			staleFileBinds({
				binds,
				mtimes,
				identities: parseContainerIdentities(
					"kong\tk1\t0001-01-01T00:00:00Z\trunning",
				),
			}).services,
		).toEqual([]);
	});

	it("are recreated by one force-recreate without dependencies", () => {
		const command = composeRecreateServicesCommand(location, ["auth", "kong"]);
		// Recreated detached from the shared networks, attached, then started
		// (`--force-recreate` only in the first phase: composeLifecycleCommand).
		expect(command).toContain(
			"up --no-start --no-deps --no-build --force-recreate 'auth' 'kong'",
		);
		expect(command).toContain("up -d --no-deps --no-build 'auth' 'kong'");
		expect(command.match(/--force-recreate/g)).toHaveLength(1);
		expect(() => composeRecreateServicesCommand(location, [])).toThrow();
		expect(() =>
			composeRecreateServicesCommand(location, ["kong; reboot"]),
		).toThrow();
	});
});
