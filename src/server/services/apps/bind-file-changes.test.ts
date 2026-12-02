import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	bindFileDigestsScript,
	changedFileBinds,
	contentDigest,
	parseBindFileDigests,
	servicesToRecreate,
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

describe("bind file digests", () => {
	it("prints index and sha256 of regular files only (runs in sh)", () => {
		const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bf-digest-")));
		try {
			const app = { folder: "demo-1234abcd", appRoot: root };
			writeFileSync(path.join(root, "kong.yml"), "a: 1\n");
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
			const output = execFileSync(
				"sh",
				["-c", bindFileDigestsScript(app, files)],
				{ encoding: "utf8" },
			);
			expect(parseBindFileDigests(output, files)).toEqual(
				new Map([
					["kong.yml", contentDigest("a: 1\n")],
					["it's.conf", contentDigest("")],
				]),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("never reads outside the app folder", () => {
		expect(bindFileDigestsScript(location, ["../other/x"])).toBe("true");
	});

	it("ignores noise and unknown indexes", () => {
		const sha = "a".repeat(64);
		expect(
			parseBindFileDigests(`warning\n0 ${sha}\n7 ${sha}\n1 nothex\n`, ["x"]),
		).toEqual(new Map([["x", sha]]));
	});
});

describe("changed single-file binds", () => {
	const binds = [
		{ service: "kong", path: "volumes/api/kong.yml" },
		{ service: "db", path: "volumes/db/roles.sql" },
		{ service: "db", path: "volumes/db/jwt.sql" },
		{ service: "auth", path: "volumes/api/kong.yml" },
	];
	const files = [
		{ path: "volumes/api/kong.yml", content: Buffer.from("new") },
		{ path: "volumes/db/roles.sql", content: Buffer.from("same") },
		{ path: "volumes/db/jwt.sql", content: Buffer.from("added") },
	];

	it("are those whose server file had another content", () => {
		const previous = new Map([
			["volumes/api/kong.yml", contentDigest("old")],
			["volumes/db/roles.sql", contentDigest("same")],
		]);
		// jwt.sql was not on the server: nothing running read it.
		expect(changedFileBinds({ binds, files, previous })).toEqual([
			{ service: "kong", path: "volumes/api/kong.yml" },
			{ service: "auth", path: "volumes/api/kong.yml" },
		]);
	});

	it("are none on a first deploy", () => {
		expect(changedFileBinds({ binds, files, previous: new Map() })).toEqual([]);
	});
});

describe("services to recreate", () => {
	const changed = [
		{ service: "kong", path: "kong.yml" },
		{ service: "db", path: "roles.sql" },
		{ service: "auth", path: "kong.yml" },
	];
	const ids = (rows: string[]) =>
		parseContainerIdentities(rows.map((row) => `${row}\trunning`).join("\n"));
	const before = ids(["kong\tk1\tt0", "db\td1\tt0", "auth\ta1\tt0"]);

	it("skips those `up` recreated or restarted", () => {
		// up recreated db (new id) and restarted auth (new start time).
		const after = ids(["kong\tk1\tt0", "db\td2\tt1", "auth\ta1\tt1"]);
		expect(servicesToRecreate(changed, before, after)).toEqual(["kong"]);
	});

	it("skips services without containers", () => {
		const after = ids(["db\td1\tt0", "auth\ta1\tt0"]);
		expect(servicesToRecreate(changed, before, after)).toEqual(["auth", "db"]);
	});

	it("recreates every one when the containers cannot be read", () => {
		expect(servicesToRecreate(changed, null, null)).toEqual([
			"auth",
			"db",
			"kong",
		]);
		expect(servicesToRecreate([], null, null)).toEqual([]);
	});

	it("builds one force-recreate without dependencies", () => {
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
