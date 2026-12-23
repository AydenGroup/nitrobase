import { describe, expect, it, vi } from "vitest";

/**
 * Two destination rows reach the same place when driver kind, endpoint (or
 * server folder), bucket and prefix match: a secondary there is refused.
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

const { remoteIdentity } = await import("./rclone.server");

const s3 = (config: Record<string, unknown>) =>
	({
		type: "s3",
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
	({ type: "local", configEncrypted: JSON.stringify({ path }) }) as never;

describe("remoteIdentity", () => {
	it("same endpoint, bucket and prefix with other keys: the same place", () => {
		expect(remoteIdentity(s3({}))).toBe(
			remoteIdentity(
				s3({
					endpoint: "https://S3.example.com/",
					accessKeyId: "key-b",
					secretAccessKey: "secret-b",
				}),
			),
		);
	});
	it("another bucket, prefix or endpoint: another place", () => {
		const base = remoteIdentity(s3({}));
		expect(remoteIdentity(s3({ bucket: "other" }))).not.toBe(base);
		expect(remoteIdentity(s3({ prefix: "copies" }))).not.toBe(base);
		expect(
			remoteIdentity(s3({ endpoint: "https://s3.elsewhere.com" })),
		).not.toBe(base);
	});
	it("server folders compare by folder; never with object storage", () => {
		expect(remoteIdentity(local("apps"))).toBe(remoteIdentity(local("apps")));
		expect(remoteIdentity(local("apps"))).not.toBe(
			remoteIdentity(local("copies")),
		);
		expect(remoteIdentity(local(""))).not.toBe(remoteIdentity(s3({})));
	});
	it("holds no secret", () => {
		expect(remoteIdentity(s3({}))).not.toContain("secret-a");
		expect(remoteIdentity(s3({}))).not.toContain("key-a");
	});
});
