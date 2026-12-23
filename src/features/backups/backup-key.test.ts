import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The instance backup key: generated once, stored encrypted with
 * ENCRYPTION_KEY in a shape the key rotation re-encrypts (archives stay
 * readable after a rotation), revealed only to instance admins, audited.
 */

vi.mock("@lingui/core/macro", () => ({
	msg: (descriptor: { id: string }) => descriptor,
}));

const OLD = "old-encryption-key-0123456789abcdef0123";
const NEW = "new-encryption-key-0123456789abcdef0123";
const state = vi.hoisted(() => ({
	rows: new Map<string, unknown>(),
	inserts: 0,
	audits: [] as { action: string; meta?: unknown }[],
}));

vi.mock("#/db/index.ts", () => ({
	db: {
		select: () => ({
			from: () => ({
				where: () => ({
					limit: async () =>
						[...state.rows.entries()].map(([key, value]) => ({ key, value })),
				}),
			}),
		}),
		insert: () => ({
			values: (row: { key: string; value: unknown }) => ({
				onConflictDoNothing: async () => {
					state.inserts += 1;
					if (!state.rows.has(row.key)) state.rows.set(row.key, row.value);
				},
			}),
		}),
	},
}));
vi.mock("#/server/services/audit.ts", () => ({
	audit: (event: { action: string; meta?: unknown }) => {
		state.audits.push(event);
	},
}));

const {
	BACKUP_KEY_SETTING,
	backupKeyFor,
	getOrCreateBackupKey,
	revealRecoveryKit,
} = await import("./backup-key.server");
const { encryptedColumns } = await import("#/db/encrypted-columns.ts");
const { settings } = await import("#/db/schema/settings.ts");
const { reencryptJsonField } = await import("#/db/reencrypt.ts");

const actor = (permissions: string[]) =>
	({
		userId: "u-1",
		teamId: "t-1",
		role: "owner",
		permissions: new Set(permissions),
		instanceAdmin: permissions.includes("instance.manage"),
		via: "session",
	}) as never;

beforeEach(() => {
	vi.stubEnv("ENCRYPTION_KEY", OLD);
	state.rows.clear();
	state.inserts = 0;
	state.audits = [];
});

describe("instance backup key", () => {
	it("is generated once and stored encrypted, never in clear", async () => {
		const first = await getOrCreateBackupKey();
		const again = await getOrCreateBackupKey();
		expect(again).toEqual(first);
		expect(state.inserts).toBe(1);
		const stored = state.rows.get(BACKUP_KEY_SETTING) as Record<string, string>;
		expect(Object.keys(stored)).toEqual(["encrypted"]);
		expect(JSON.stringify(stored)).not.toContain(first.key);
	});

	it("survives an ENCRYPTION_KEY rotation (registered encrypted column)", async () => {
		const original = await getOrCreateBackupKey();
		const entry = encryptedColumns.find(
			(item) => item.table === settings && item.jsonField,
		);
		expect(entry?.jsonField?.key).toBe("encrypted");
		const rotated = reencryptJsonField(
			state.rows.get(BACKUP_KEY_SETTING) as Record<string, unknown>,
			entry?.jsonField ?? { key: "encrypted" },
			{ oldSecret: OLD, newSecret: NEW },
		);
		expect(rotated).toBeDefined();
		state.rows.set(BACKUP_KEY_SETTING, rotated);
		vi.stubEnv("ENCRYPTION_KEY", NEW);
		expect(await getOrCreateBackupKey()).toEqual(original);
	});

	it("decrypts archives of its own key only, with coded errors", async () => {
		const current = await getOrCreateBackupKey();
		await expect(
			backupKeyFor({ encryption: "aes-256-cbc-pbkdf2-v1", keyId: current.id }),
		).resolves.toEqual({ scheme: "aes-256-cbc-pbkdf2-v1", key: current.key });
		await expect(
			backupKeyFor({ encryption: "aes-256-cbc-pbkdf2-v1", keyId: "0000" }),
		).rejects.toMatchObject({ code: "BACKUP_KEY_UNKNOWN" });
		await expect(
			backupKeyFor({ encryption: "aes-999", keyId: current.id }),
		).rejects.toMatchObject({ code: "BACKUP_ENCRYPTION_UNKNOWN" });
	});

	it("an archive whose key is gone (no key stored) gets a coded error", async () => {
		await expect(
			backupKeyFor({ encryption: "aes-256-cbc-pbkdf2-v1", keyId: "abcd" }),
		).rejects.toMatchObject({ code: "BACKUP_KEY_UNKNOWN" });
	});
});

describe("recovery kit", () => {
	it("is for instance admins only", async () => {
		await expect(
			revealRecoveryKit(actor(["backup.view"])),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(state.audits).toEqual([]);
	});

	it("reveals the key with stock commands, and is audited", async () => {
		const kit = await revealRecoveryKit(actor(["instance.manage"]));
		expect(kit.key).toMatch(/^[a-f0-9]{64}$/);
		expect(kit.commands.decrypt).toContain("-pass env:NITROBASE_BACKUP_KEY");
		expect(kit.commands.decrypt).not.toContain(kit.key);
		expect(state.audits).toEqual([
			expect.objectContaining({
				action: "backup.key.reveal",
				meta: { keyId: kit.keyId },
			}),
		]);
		expect(JSON.stringify(state.audits)).not.toContain(kit.key);
	});
});
