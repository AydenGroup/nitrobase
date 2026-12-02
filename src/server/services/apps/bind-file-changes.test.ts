import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	chmodFilesScript,
	contentDigest,
	fileDigestsScript,
	fileMtimesScript,
	parseFileDigests,
	parseFileMtimes,
	planFileWrites,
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
	it("read, and chmod, regular files reached through real folders only", () => {
		const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bf-digest-")));
		try {
			// `realpath -m` stub (GNU option; macOS's realpath lacks -m).
			const bin = path.join(root, "bin");
			mkdirSync(bin);
			writeFileSync(
				path.join(bin, "realpath"),
				`#!/bin/sh\nmode=$1; shift; [ "$1" = "--" ] && shift\nexec "${process.execPath}" -e 'const fs=require("fs"),p=require("path");const [m,f]=process.argv.slice(-2);try{console.log(fs.realpathSync(f))}catch{if(m==="-e")process.exit(1);console.log(p.resolve(f))}' -- "$mode" "$1"\n`,
				{ mode: 0o755 },
			);
			const appRoot = path.join(root, "app");
			mkdirSync(appRoot);
			const app = { folder: "demo-1234abcd", appRoot };
			const at = (file: string) => path.join(appRoot, file);
			writeFileSync(at("kong.yml"), "a: 1\n", { mode: 0o600 });
			chmodSync(at("kong.yml"), 0o600);
			utimesSync(at("kong.yml"), 1_700_000_000, 1_700_000_000);
			mkdirSync(at("conf"));
			writeFileSync(path.join(root, "outside"), "x");
			symlinkSync(path.join(root, "outside"), at("conf/link"));
			// A folder a container swapped for a symlink: never followed.
			mkdirSync(path.join(root, "elsewhere"));
			writeFileSync(path.join(root, "elsewhere", "x.yml"), "secret");
			symlinkSync(path.join(root, "elsewhere"), at("planted"));
			mkdirSync(at("dir.sql"));
			// `it's.conf`: quoted like any other path.
			writeFileSync(at("it's.conf"), "");
			chmodSync(at("it's.conf"), 0o644);
			const files = [
				"kong.yml",
				"missing.sh",
				"conf/link",
				"planted/x.yml",
				"dir.sql",
				"it's.conf",
			];
			const sh = (script: string) =>
				execFileSync("sh", ["-c", script], {
					encoding: "utf8",
					env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
				});
			expect(
				parseFileDigests(sh(fileDigestsScript(app, files)), files),
			).toEqual(
				new Map([
					["kong.yml", { sha256: contentDigest("a: 1\n"), mode: "600" }],
					["it's.conf", { sha256: contentDigest(""), mode: "644" }],
				]),
			);
			const mtimes = parseFileMtimes(sh(fileMtimesScript(app, files)), files);
			expect([...mtimes.keys()]).toEqual(["kong.yml", "it's.conf"]);
			expect(mtimes.get("kong.yml")?.seconds).toBe(1_700_000_000);
			sh(
				chmodFilesScript(app, [
					{ path: "kong.yml", mode: "0644" },
					{ path: "planted/x.yml", mode: "0777" },
				]),
			);
			expect(statSync(at("kong.yml")).mode & 0o777).toBe(0o644);
			expect(
				statSync(path.join(root, "elsewhere", "x.yml")).mode & 0o777,
			).not.toBe(0o777);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("never touch anything outside the app folder", () => {
		expect(fileDigestsScript(location, ["../other/x"])).toBe("true");
		expect(fileMtimesScript(location, ["../other/x"])).toBe("true");
		expect(
			chmodFilesScript(location, [{ path: "../other/x", mode: "0644" }]),
		).toBe("true");
		expect(() =>
			chmodFilesScript(location, [{ path: "x", mode: "u+s; reboot" }]),
		).toThrow();
	});

	it("parse precise and whole-second mtimes, ignoring noise", () => {
		const sha = "a".repeat(64);
		expect(
			parseFileDigests(`warning\n0 ${sha} 644\n7 ${sha} 644\n1 nothex 644\n`, [
				"x",
				"y",
			]),
		).toEqual(new Map([["x", { sha256: sha, mode: "644" }]]));
		expect(parseFileMtimes("0 12.000000500\n1 13\n1 x\n", ["x", "y"])).toEqual(
			new Map([
				["x", { seconds: 12, nanos: 500 }],
				["y", { seconds: 13, nanos: null }],
			]),
		);
	});
});

describe("planned writes", () => {
	const files = [
		{ path: "same.yml", content: Buffer.from("same"), mode: "0644" },
		{ path: "changed.yml", content: Buffer.from("new"), mode: "0644" },
		{ path: "added.yml", content: Buffer.from("added"), mode: "0644" },
		{ path: "secret.env", content: Buffer.from("s"), mode: "0600" },
		{ path: "run.sh", content: Buffer.from("#!"), mode: "0755" },
		{ path: "plain.sh", content: Buffer.from("x"), mode: "0644" },
	];
	const server = (content: string, mode: string) => ({
		sha256: contentDigest(content),
		mode,
	});

	it("write changed files only and fix the mode of unchanged ones", () => {
		const current = new Map([
			["same.yml", server("same", "644")],
			["changed.yml", server("old", "644")],
			// Mode drift: a secret made readable, an executable bit lost and
			// one no longer wanted.
			["secret.env", server("s", "644")],
			["run.sh", server("#!", "644")],
			["plain.sh", server("x", "755")],
		]);
		const plan = planFileWrites(files, current, (file) => file.mode);
		expect(plan.write.map((file) => file.path)).toEqual([
			"changed.yml",
			"added.yml",
		]);
		expect(plan.chmod).toEqual([
			{ path: "secret.env", mode: "0600" },
			{ path: "run.sh", mode: "0755" },
			{ path: "plain.sh", mode: "0644" },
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
		{ service: "cache", path: "coarse.conf" },
	];
	const at = (iso: string, nanos: number | null) => ({
		seconds: Date.parse(iso) / 1000,
		nanos,
	});
	const mtimes = new Map([
		// Written at 12:00:10.
		["kong.yml", at("2026-01-01T12:00:10Z", 0)],
		// Written at 12:00:00.5.
		["roles.sql", at("2026-01-01T12:00:00Z", 500_000_000)],
		// Whole seconds only (busybox, BSD): 12:00:00.
		["coarse.conf", at("2026-01-01T12:00:00Z", null)],
	]);
	const identities = (db: string) =>
		parseContainerIdentities(
			[
				// Started before kong.yml changed: stale.
				"kong\tk1\t2026-01-01T11:00:00.123456789Z\trunning",
				// Recreated by `up` after the write: fresh.
				"auth\ta2\t2026-01-01T12:00:20.5Z\trunning",
				`db\td1\t${db}\trunning`,
				// A one-shot job that exited: never recreated.
				"migrate\tm1\t2026-01-01T10:00:00Z\texited",
				"web\tw1\t2026-01-01T10:00:00Z\trunning",
				// In the same whole second as its file: taken as stale.
				"cache\tc1\t2026-01-01T12:00:00.900000000Z\trunning",
			].join("\n"),
		);

	it("are running containers started before their file changed, to the nanosecond", () => {
		// db started 0.1 s before roles.sql was written in the same second.
		expect(
			staleFileBinds({
				binds,
				mtimes,
				identities: identities("2026-01-01T12:00:00.400000000Z"),
			}),
		).toEqual({
			services: ["cache", "db", "kong"],
			files: ["coarse.conf", "kong.yml", "roles.sql"],
		});
		// ...or just after it: it read the new file.
		expect(
			staleFileBinds({
				binds,
				mtimes,
				identities: identities("2026-01-01T12:00:00.500000001Z"),
			}).services,
		).toEqual(["cache", "kong"]);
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
					"kong\tk1\t0001-01-01T00:00:00Z\trunning\nauth\ta1\tsoon\trunning",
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
