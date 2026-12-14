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
	it("sizes app paths on the host and volumes read-only in the tools image", () => {
		const command = sourcesSizeCommand("tools:3", {
			paths: ["/apps/demo/data dir"],
			volumes: ["demo_db"],
		});
		// Paths: never followed through a symlink, missing ones count 0.
		expect(command).toContain(
			"if [ -e '/apps/demo/data dir' ]; then du -sk -- '/apps/demo/data dir'",
		);
		// Volumes: only existing ones (docker run would create a missing one),
		// mounted read-only, no network.
		expect(command).toContain("docker volume inspect -- 'demo_db'");
		expect(command).toContain("-v 'demo_db:/src:ro'");
		expect(command).toContain("--network none");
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
