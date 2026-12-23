import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The instance backup keyring: the current key is generated once (boot),
 * every key is stored encrypted with ENCRYPTION_KEY in a shape the key
 * rotation re-encrypts (archives stay readable after a rotation), entries
 * are never overwritten, the first single-key row still counts, old keys
 * are imported from a recovery kit (id derived from the key, never the
 * current one replaced), and reveal/import happen only once audited.
 */

vi.mock("@lingui/core/macro", () => ({
	msg: (descriptor: { id: string }) => descriptor,
}));

const OLD = "old-encryption-key-0123456789abcdef0123";
const NEW = "new-encryption-key-0123456789abcdef0123";
const state = vi.hoisted(() => ({
	rows: new Map<string, unknown>(),
	audits: [] as { action: string; meta?: unknown }[],
	auditFails: false,
	locks: 0,
}));

vi.mock("drizzle-orm", async (importOriginal) => ({
	...(await importOriginal<typeof import("drizzle-orm")>()),
	eq: (_column: unknown, value: string) => ({ op: "eq", value }),
	like: (_column: unknown, value: string) => ({ op: "like", value }),
}));

function matching(condition: { op: string; value: string }) {
	return [...state.rows.entries()]
		.filter(([key]) =>
			condition.op === "eq"
				? key === condition.value
				: key.startsWith(condition.value.replace(/%$/, "")),
		)
		.map(([key, value]) => ({ key, value }));
}

vi.mock("#/db/index.ts", () => {
	const api = {
		select: () => ({
			from: () => ({
				where: (condition: { op: string; value: string }) =>
					Object.assign(Promise.resolve(matching(condition)), {
						limit: async () => matching(condition).slice(0, 1),
					}),
			}),
		}),
		insert: () => ({
			values: (row: { key: string; value: unknown }) => ({
				onConflictDoNothing: async () => {
					if (!state.rows.has(row.key)) state.rows.set(row.key, row.value);
				},
				onConflictDoUpdate: async () => {
					state.rows.set(row.key, row.value);
				},
				// A plain insert: the primary key is unique.
				// biome-ignore lint/suspicious/noThenProperty: drizzle inserts are awaited as is
				then: (resolve: () => void, reject: (error: Error) => void) => {
					if (state.rows.has(row.key)) {
						reject(new Error(`duplicate key ${row.key}`));
					} else {
						state.rows.set(row.key, row.value);
						resolve();
					}
				},
			}),
		}),
	};
	// pg_advisory_xact_lock: held from `execute` to the end of the transaction.
	let lockTail = Promise.resolve();
	return {
		db: {
			...api,
			transaction: async <T>(
				fn: (tx: typeof api & { execute: () => Promise<void> }) => Promise<T>,
			) => {
				let release = () => {};
				const tx = {
					...api,
					execute: async () => {
						state.locks += 1;
						const previous = lockTail;
						lockTail = new Promise<void>((resolve) => {
							release = resolve;
						});
						await previous;
					},
				};
				try {
					return await fn(tx);
				} finally {
					release();
				}
			},
		},
	};
});
vi.mock("#/server/services/audit.ts", () => ({
	auditOrRefuse: async (event: { action: string; meta?: unknown }) => {
		if (state.auditFails) throw new Error("audit insert failed");
		state.audits.push(event);
	},
}));

const {
	backupKeyFor,
	backupKeyStatus,
	ensureBackupKey,
	importBackupKey,
	LEGACY_KEY_SETTING,
	listBackupKeys,
	revealRecoveryKit,
} = await import("./backup-key.server");
const { encryptedColumns } = await import("#/db/encrypted-columns.ts");
const { settings } = await import("#/db/schema/settings.ts");
const { reencryptJsonField } = await import("#/db/reencrypt.ts");
const { backupKeyId, generateBackupKey } = await import(
	"#/server/services/backup/encryption.ts"
);
const { encrypt } = await import("#/utils/crypto.ts");

const actor = (permissions: string[]) =>
	({
		userId: "u-1",
		teamId: "t-1",
		role: "owner",
		permissions: new Set(permissions),
		instanceAdmin: permissions.includes("instance.manage"),
		via: "session",
	}) as never;
const admin = actor(["instance.manage"]);
const SCHEME = "aes-256-cbc-pbkdf2-v1";

beforeEach(() => {
	vi.stubEnv("ENCRYPTION_KEY", OLD);
	state.rows.clear();
	state.audits = [];
	state.auditFails = false;
	state.locks = 0;
	vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("keyring", () => {
	it("generates the current key once, stored encrypted, never in clear", async () => {
		const first = await ensureBackupKey();
		const again = await ensureBackupKey();
		expect(again).toEqual(first);
		expect(first.source).toBe("generated");
		expect([...state.rows.keys()].sort()).toEqual(
			["backup.archiveKeys.current", `backup.archiveKeys.${first.id}`].sort(),
		);
		const stored = state.rows.get(`backup.archiveKeys.${first.id}`);
		expect(Object.keys(stored as object)).toEqual(["encrypted"]);
		expect(JSON.stringify([...state.rows.values()])).not.toContain(first.key);
	});

	it("adopts the legacy single-key row as the current key", async () => {
		const legacy = generateBackupKey();
		state.rows.set(LEGACY_KEY_SETTING, {
			encrypted: encrypt(JSON.stringify({ key: legacy, createdAt: "x" })),
		});
		const current = await ensureBackupKey();
		expect(current.key).toBe(legacy);
		expect(current.id).toBe(backupKeyId(legacy));
		await expect(
			backupKeyFor({ encryption: SCHEME, keyId: current.id }),
		).resolves.toEqual({ scheme: SCHEME, key: legacy });
	});

	it("survives an ENCRYPTION_KEY rotation (registered encrypted column)", async () => {
		const original = await ensureBackupKey();
		const imported = generateBackupKey();
		await importBackupKey(admin, { key: imported });
		const entry = encryptedColumns.find(
			(item) => item.table === settings && item.jsonField,
		);
		expect(entry?.jsonField?.key).toBe("encrypted");
		// What reencryptAll does to every settings row.
		for (const [key, value] of state.rows) {
			const next = reencryptJsonField(
				value as Record<string, unknown>,
				entry?.jsonField ?? { key: "encrypted" },
				{ oldSecret: OLD, newSecret: NEW },
			);
			if (key.endsWith(".current")) expect(next).toBeUndefined();
			else expect(next).toBeDefined();
			if (next) state.rows.set(key, next);
		}
		vi.stubEnv("ENCRYPTION_KEY", NEW);
		expect(await ensureBackupKey()).toEqual(original);
		await expect(
			backupKeyFor({ encryption: SCHEME, keyId: backupKeyId(imported) }),
		).resolves.toMatchObject({ key: imported });
	});

	it("picks the key by id, with coded errors otherwise", async () => {
		const current = await ensureBackupKey();
		await expect(
			backupKeyFor({ encryption: SCHEME, keyId: current.id }),
		).resolves.toEqual({ scheme: SCHEME, key: current.key });
		await expect(
			backupKeyFor({ encryption: SCHEME, keyId: "0000000000000000" }),
		).rejects.toMatchObject({ code: "BACKUP_KEY_UNKNOWN" });
		await expect(
			backupKeyFor({ encryption: "aes-999", keyId: current.id }),
		).rejects.toMatchObject({ code: "BACKUP_ENCRYPTION_UNKNOWN" });
	});

	it("creates one key when boots race (advisory lock, pointer in the same transaction)", async () => {
		const results = await Promise.all(
			Array.from({ length: 5 }, () => ensureBackupKey()),
		);
		expect(new Set(results.map((key) => key.id)).size).toBe(1);
		expect(
			[...state.rows.keys()].filter(
				(key) => key !== "backup.archiveKeys.current",
			),
		).toEqual([`backup.archiveKeys.${results[0].id}`]);
		expect(state.locks).toBeGreaterThan(0);
		// Later calls take the fast path: no lock, same key.
		state.locks = 0;
		expect((await ensureBackupKey()).id).toBe(results[0].id);
		expect(state.locks).toBe(0);
	});

	it("refuses a dangling current pointer without storing anything", async () => {
		const other = await ensureBackupKey();
		state.rows.set("backup.archiveKeys.current", { plain: "0123456789abcdef" });
		const before = new Map(state.rows);
		await expect(ensureBackupKey()).rejects.toMatchObject({
			code: "BACKUP_KEY_CURRENT_MISSING",
			params: { keyId: "0123456789abcdef" },
		});
		await expect(ensureBackupKey()).rejects.toMatchObject({
			code: "BACKUP_KEY_CURRENT_MISSING",
		});
		expect(state.rows).toEqual(before);
		// A pointer value that is not an id string names nothing either.
		state.rows.set("backup.archiveKeys.current", { plain: 42 });
		await expect(ensureBackupKey()).rejects.toMatchObject({
			code: "BACKUP_KEY_CURRENT_MISSING",
			params: { keyId: "?" },
		});
		// Importing the named key's kit fixes it; other keys still decrypt.
		const lost = generateBackupKey();
		state.rows.set("backup.archiveKeys.current", { plain: backupKeyId(lost) });
		await expect(
			backupKeyFor({ encryption: SCHEME, keyId: other.id }),
		).resolves.toMatchObject({ key: other.key });
		await importBackupKey(admin, { key: lost });
		expect(await ensureBackupKey()).toMatchObject({
			id: backupKeyId(lost),
			key: lost,
		});
	});

	it("skips an unreadable row (logged by name only) and keeps the others", async () => {
		const good = await ensureBackupKey();
		const secret = "plaintext-that-must-not-leak";
		state.rows.set("backup.archiveKeys.aaaaaaaaaaaaaaaa", {
			encrypted: encrypt(secret),
		});
		state.rows.set("backup.archiveKeys.bbbbbbbbbbbbbbbb", { plain: "x" });
		state.rows.set("backup.archiveKeys.cccccccccccccccc", {
			encrypted: "not-a-ciphertext",
		});
		state.rows.set("backup.archiveKeys.dddddddddddddddd", {
			encrypted: encrypt(JSON.stringify({ key: "short" })),
		});
		expect((await listBackupKeys()).map((key) => key.id)).toEqual([good.id]);
		expect((await ensureBackupKey()).id).toBe(good.id);
		await expect(
			backupKeyFor({ encryption: SCHEME, keyId: good.id }),
		).resolves.toMatchObject({ key: good.key });
		// Only the missing key fails.
		await expect(
			backupKeyFor({ encryption: SCHEME, keyId: "aaaaaaaaaaaaaaaa" }),
		).rejects.toMatchObject({ code: "BACKUP_KEY_UNKNOWN" });
		const logged = vi.mocked(console.error).mock.calls.flat().join(" ");
		expect(logged).toContain("backup.archiveKeys.aaaaaaaaaaaaaaaa");
		expect(logged).not.toContain(secret);
		expect(logged).not.toContain(good.key);
	});

	it("lists a migrated legacy key once", async () => {
		const legacy = generateBackupKey();
		state.rows.set(LEGACY_KEY_SETTING, {
			encrypted: encrypt(JSON.stringify({ key: legacy, createdAt: "x" })),
		});
		await ensureBackupKey();
		const keys = await listBackupKeys();
		expect(keys).toHaveLength(1);
		expect(keys[0]).toMatchObject({
			id: backupKeyId(legacy),
			source: "legacy",
		});
		expect((await backupKeyStatus(admin)).keys).toEqual([
			expect.objectContaining({ keyId: backupKeyId(legacy), current: true }),
		]);
	});

	it("ignores a row whose name does not match its key's id", async () => {
		const key = generateBackupKey();
		state.rows.set("backup.archiveKeys.0123456789abcdef", {
			encrypted: encrypt(JSON.stringify({ key, createdAt: "" })),
		});
		expect(await listBackupKeys()).toEqual([]);
	});
});

describe("importing a key from a recovery kit", () => {
	it("adds it under its own id, never replacing the current key", async () => {
		const current = await ensureBackupKey();
		const old = generateBackupKey();
		await expect(
			backupKeyFor({ encryption: SCHEME, keyId: backupKeyId(old) }),
		).rejects.toMatchObject({ code: "BACKUP_KEY_UNKNOWN" });
		const result = await importBackupKey(admin, {
			key: ` ${old.toUpperCase()} `,
		});
		expect(result).toEqual({ keyId: backupKeyId(old), added: true });
		expect((await ensureBackupKey()).id).toBe(current.id);
		await expect(
			backupKeyFor({ encryption: SCHEME, keyId: backupKeyId(old) }),
		).resolves.toMatchObject({ key: old });
		// Again: kept as is.
		const before = state.rows.get(`backup.archiveKeys.${backupKeyId(old)}`);
		expect(await importBackupKey(admin, { key: old })).toEqual({
			keyId: backupKeyId(old),
			added: false,
		});
		expect(state.rows.get(`backup.archiveKeys.${backupKeyId(old)}`)).toBe(
			before,
		);
		expect(state.audits.map((event) => event.action)).toEqual([
			"backup.key.import",
			"backup.key.import",
		]);
		expect(JSON.stringify(state.audits)).not.toContain(old);
	});

	it("refuses malformed keys, non-admins, and an unaudited import", async () => {
		await expect(
			importBackupKey(admin, { key: "not-hex" }),
		).rejects.toMatchObject({ code: "BACKUP_KEY_INVALID" });
		await expect(
			importBackupKey(actor(["backup.view"]), { key: generateBackupKey() }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		state.auditFails = true;
		const key = generateBackupKey();
		await expect(importBackupKey(admin, { key })).rejects.toThrow();
		expect(state.rows.has(`backup.archiveKeys.${backupKeyId(key)}`)).toBe(
			false,
		);
	});
});

describe("recovery kit", () => {
	it("is for instance admins only", async () => {
		await expect(
			revealRecoveryKit(actor(["backup.view"])),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(state.audits).toEqual([]);
	});

	it("is not returned when the audit row cannot be written", async () => {
		state.auditFails = true;
		await expect(revealRecoveryKit(admin)).rejects.toThrow(
			"audit insert failed",
		);
		expect((await backupKeyStatus(admin)).kitSaved).toBe(false);
	});

	it("reveals the key with stock commands, audited, and marks the kit saved", async () => {
		expect((await backupKeyStatus(admin)).kitSaved).toBe(false);
		const kit = await revealRecoveryKit(admin);
		expect(kit.key).toMatch(/^[a-f0-9]{64}$/);
		expect(kit.commands.decrypt).toContain("-pass env:NITROBASE_BACKUP_KEY");
		expect(kit.commands.decrypt).not.toContain(kit.key);
		expect(kit.commands.checksumMac).toContain("shasum -a 256");
		expect(state.audits).toEqual([
			expect.objectContaining({
				action: "backup.key.reveal",
				meta: { keyId: kit.keyId },
			}),
		]);
		expect(JSON.stringify(state.audits)).not.toContain(kit.key);
		const status = await backupKeyStatus(admin);
		expect(status).toMatchObject({ keyId: kit.keyId, kitSaved: true });
		expect(JSON.stringify(status)).not.toContain(kit.key);
	});
});
