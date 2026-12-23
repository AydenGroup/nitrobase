import { describe, expect, it } from "vitest";
import {
	freeSpaceCommand,
	membersBytes,
	parseFreeSpace,
	parseSourcesSize,
	sourcesSizeCommand,
	spaceNeed,
} from "./disk-space";

describe("free space", () => {
	it("measures each path (or its nearest parent) and keeps the smallest", () => {
		const command = freeSpaceCommand([
			"/opt/nitrobase/backup-work",
			"/var/lib/docker",
		]);
		expect(command).toContain("'/opt/nitrobase/backup-work' '/var/lib/docker'");
		expect(command).toContain("df -Pk");
		expect(parseFreeSpace("2048\n1024\n")).toBe(1024 * 1024);
		expect(() => parseFreeSpace("")).toThrow();
		expect(() => parseFreeSpace("df: error")).toThrow();
	});
});

describe("backup space estimate", () => {
	it("sizes app paths and volumes as root, read-only, in the tools image", () => {
		const command = sourcesSizeCommand("tools:3", {
			root: "/apps/demo",
			paths: ["data dir", "db"],
			volumes: ["demo_db"],
		});
		// The existence test and du both run as root in the container (a
		// 0700 folder is counted, not taken as missing); paths go as
		// arguments; a du failure is never masked; a missing app root or
		// volume counts 0 and is never created (docker run -v would).
		expect(command).toContain("if [ -d '/apps/demo' ]; then docker run");
		expect(command).toContain("-v '/apps/demo:/app:ro'");
		expect(command).toContain(
			"sh 'data dir' 'db' || exit 1; else echo 0; echo 0; fi",
		);
		expect(command).toContain('if err=$(stat -- "/app/$p"');
		expect(command).toContain('*"No such file or directory"*) echo 0');
		expect(command).not.toContain("[ -e '/apps/demo");
		expect(command).toContain("docker volume inspect -- 'demo_db'");
		expect(command).toContain("-v 'demo_db:/src:ro'");
		expect(command).toContain("--network none");
		expect(command).toContain("set -o pipefail");
		expect(command).toContain("set -o pipefail; du -sk /src | cut -f1");
		expect(
			sourcesSizeCommand("t", { root: "/a", paths: [], volumes: [] }),
		).toBe("true");
		expect(parseSourcesSize("10\n0\n5\n")).toBe(15 * 1024);
		expect(parseSourcesSize("")).toBe(0);
		expect(() => parseSourcesSize("du: cannot read")).toThrow();
	});

	it("needs data × factor + headroom, from recorded member sizes", () => {
		expect(spaceNeed({ dataBytes: 1000, factor: 2.2, headroomBytes: 10 })).toBe(
			2210,
		);
		expect(membersBytes([{ size: 5 }, { size: 100 }, { size: 20 }])).toBe(125);
		expect(membersBytes(null)).toBe(0);
		expect(membersBytes(undefined)).toBe(0);
	});
});
