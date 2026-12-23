import { describe, expect, it, vi } from "vitest";

/**
 * Two destination rows are the same storage when they are both server
 * folders, or share driver kind and endpoint with one bucket/prefix the
 * other's or nested in it: a secondary there is refused.
 */

vi.mock("@lingui/core/macro", () => ({
	msg: (descriptor: { id: string }) => descriptor,
}));
vi.mock("#/db/index.ts", () => ({ db: {} }));
vi.mock("#/utils/crypto.ts", () => ({ decrypt: (value: string) => value }));
vi.mock("#/config/server.ts", () => ({
	getConfig: () => ({ BACKUP_LOCAL_ROOT: "/var/lib/nitrobase/backups" }),
	hostPaths: () => ({ backupWork: "/work" }),
}));

const { assertSeparateStorage, sameStorage, storageLocation } = await import(
	"./rclone.server"
);

const s3 = (config: Record<string, unknown>) =>
	({
		type: "s3",
		name: "s3",
		configEncrypted: JSON.stringify({
			endpoint: "https://s3.example.com",
			region: "",
			bucket: "backups",
			prefix: "",
			accessKeyId: "key-a",
			secretAccessKey: "secret-a",
			pathStyle: true,
			privateEndpoint: false,
			...config,
		}),
	}) as never;
const local = (path: string) =>
	({
		type: "local",
		name: "folder",
		configEncrypted: JSON.stringify({ path }),
	}) as never;
const same = (a: never, b: never) =>
	sameStorage(storageLocation(a), storageLocation(b));

describe("sameStorage", () => {
	it("same endpoint, bucket and prefix with other keys: the same place", () => {
		expect(
			same(
				s3({}),
				s3({
					endpoint: "https://S3.example.com/",
					accessKeyId: "key-b",
					secretAccessKey: "secret-b",
				}),
			),
		).toBe(true);
	});
	it("ignores the scheme and default ports", () => {
		expect(
			same(
				s3({}),
				s3({ endpoint: "http://s3.example.com", privateEndpoint: true }),
			),
		).toBe(true);
		expect(same(s3({}), s3({ endpoint: "https://s3.example.com:443" }))).toBe(
			true,
		);
		expect(
			same(
				s3({}),
				s3({ endpoint: "http://s3.example.com:80/", privateEndpoint: true }),
			),
		).toBe(true);
		expect(same(s3({}), s3({ endpoint: "https://s3.example.com:9000" }))).toBe(
			false,
		);
	});
	it("a prefix nested in the other (by path segment) is the same place", () => {
		expect(same(s3({}), s3({ prefix: "copies" }))).toBe(true);
		expect(
			same(s3({ prefix: "nitro" }), s3({ prefix: "nitro/copies/daily" })),
		).toBe(true);
		expect(same(s3({ prefix: "nitro" }), s3({ prefix: "nitro-old" }))).toBe(
			false,
		);
		expect(same(s3({ prefix: "a/b" }), s3({ prefix: "a/c" }))).toBe(false);
	});
	it("another bucket or endpoint: another place", () => {
		expect(same(s3({}), s3({ bucket: "other" }))).toBe(false);
		expect(same(s3({}), s3({ bucket: "backups-2" }))).toBe(false);
		expect(same(s3({}), s3({ endpoint: "https://s3.elsewhere.com" }))).toBe(
			false,
		);
	});
	it("any two server folders are one server's disk; never object storage", () => {
		expect(same(local("apps"), local("apps"))).toBe(true);
		expect(same(local("apps"), local("copies"))).toBe(true);
		expect(same(local(""), s3({}))).toBe(false);
		expect(same(s3({}), local(""))).toBe(false);
	});
	it("holds no secret", () => {
		const text = JSON.stringify(storageLocation(s3({})));
		expect(text).not.toContain("secret-a");
		expect(text).not.toContain("key-a");
	});
	it("assertSeparateStorage refuses with the coded error", () => {
		expect(() => assertSeparateStorage(s3({}), s3({ prefix: "x" }))).toThrow(
			expect.objectContaining({ code: "BACKUP_SECONDARY_SAME_REMOTE" }),
		);
		expect(() =>
			assertSeparateStorage(s3({}), s3({ bucket: "other" })),
		).not.toThrow();
	});
});
