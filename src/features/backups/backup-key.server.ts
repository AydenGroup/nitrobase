import { eq, like } from "drizzle-orm";
import { db } from "#/db/index.ts";
import { settings } from "#/db/schema/settings.ts";
import type { Actor } from "#/features/auth/access.ts";
import { assertCanAccess } from "#/features/auth/access.ts";
import { auditOrRefuse } from "#/server/services/audit.ts";
import {
	ARCHIVE_ENCRYPTION_SCHEMES,
	type ArchiveEncryptionId,
	backupKeyId,
	CURRENT_ARCHIVE_ENCRYPTION,
	generateBackupKey,
	isArchiveEncryptionId,
	isBackupKey,
	recoveryCommands,
} from "#/server/services/backup/encryption.ts";
import { decrypt, encrypt } from "#/utils/crypto.ts";
import { AppError, internalError } from "#/utils/error.ts";
import type { BackupKeyStatus, RecoveryKit } from "./schema";

/**
 * The instance backup **keyring**: keys that encrypt app backup archives.
 * One `settings` row per key, `backup.archiveKeys.<keyId>` =
 * `{ encrypted: <ENCRYPTION_KEY ciphertext of {key, createdAt, source}> }`,
 * inserted once and never overwritten or deleted (append-only), and a
 * pointer row `backup.archiveKeys.current` = `{ plain: keyId }` naming the
 * key new archives use. The `{ encrypted }` shape is registered in
 * #/db/encrypted-columns.ts: a rotation of ENCRYPTION_KEY re-encrypts every
 * key, and the self-backup (panel database dump) carries them all, so
 * ENCRYPTION_KEY alone still recovers every archive.
 *
 * The current key is generated at boot (`ensureBackupKey`), so the next
 * self-backup holds it before any app backup uses it. Older keys (another
 * instance's, a lost database's) are imported from their recovery kit
 * (`importBackupKey`); an import never changes the current key.
 *
 * Read as a legacy entry: `backup.archiveKey` (one key, the first format).
 */
const KEY_PREFIX = "backup.archiveKeys.";
const CURRENT_SETTING = `${KEY_PREFIX}current`;
/** Which key's recovery kit an admin last revealed (UI notice until then). */
const KIT_SETTING = "backup.recoveryKit";
export const LEGACY_KEY_SETTING = "backup.archiveKey";

const keySetting = (id: string) => `${KEY_PREFIX}${id}`;

interface StoredKey {
	key: string;
	createdAt: string;
	/** How the key got here. */
	source?: "generated" | "imported" | "legacy";
}

export interface BackupKey {
	key: string;
	id: string;
	createdAt: string;
	source: NonNullable<StoredKey["source"]>;
}

function decodeKey(value: unknown, source: BackupKey["source"]): BackupKey {
	const stored = value as { encrypted?: unknown };
	if (typeof stored?.encrypted !== "string") {
		throw internalError("backup key setting is not encrypted");
	}
	const parsed = JSON.parse(decrypt(stored.encrypted)) as Partial<StoredKey>;
	if (!isBackupKey(parsed.key)) {
		throw internalError("stored backup key is malformed");
	}
	return {
		key: parsed.key,
		id: backupKeyId(parsed.key),
		createdAt: parsed.createdAt ?? "",
		source: parsed.source ?? source,
	};
}

async function readSetting(key: string): Promise<unknown | undefined> {
	const [row] = await db
		.select({ value: settings.value })
		.from(settings)
		.where(eq(settings.key, key))
		.limit(1);
	return row?.value;
}

async function currentKeyId(): Promise<string | null> {
	const value = (await readSetting(CURRENT_SETTING)) as
		| { plain?: unknown }
		| undefined;
	return typeof value?.plain === "string" ? value.plain : null;
}

/** Every key of the keyring (legacy single-key row included). */
export async function listBackupKeys(): Promise<BackupKey[]> {
	const rows = await db
		.select({ key: settings.key, value: settings.value })
		.from(settings)
		.where(like(settings.key, `${KEY_PREFIX}%`));
	const keys = rows
		.filter((row) => row.key !== CURRENT_SETTING)
		.map((row) => ({ row, key: decodeKey(row.value, "generated") }))
		// A row is named after its key's id: anything else is ignored.
		.filter(({ row, key }) => row.key === keySetting(key.id))
		.map(({ key }) => key);
	const legacy = await readSetting(LEGACY_KEY_SETTING);
	if (legacy !== undefined) {
		const key = decodeKey(legacy, "legacy");
		if (!keys.some((item) => item.id === key.id)) keys.push(key);
	}
	return keys;
}

/** Store a key once (never overwrites an existing entry). */
async function storeKey(entry: StoredKey): Promise<string> {
	const id = backupKeyId(entry.key);
	await db
		.insert(settings)
		.values({
			key: keySetting(id),
			value: { encrypted: encrypt(JSON.stringify(entry)) },
			updatedAt: new Date(),
		})
		.onConflictDoNothing({ target: settings.key });
	return id;
}

/**
 * The current backup key, created when there is none (idempotent; the
 * legacy single key becomes the current one). Concurrent callers agree:
 * entries and the pointer are inserted once, then read back. Called at
 * boot, before a self-backup and before an app backup stops anything.
 */
export async function ensureBackupKey(): Promise<BackupKey> {
	const keys = await listBackupKeys();
	const pointer = await currentKeyId();
	const current = keys.find((key) => key.id === pointer);
	if (current) return current;
	const legacy = keys.find((key) => key.source === "legacy");
	const entry: StoredKey = legacy
		? { key: legacy.key, createdAt: legacy.createdAt, source: "legacy" }
		: {
				key: generateBackupKey(),
				createdAt: new Date().toISOString(),
				source: "generated",
			};
	const id = await storeKey(entry);
	await db
		.insert(settings)
		.values({
			key: CURRENT_SETTING,
			value: { plain: id },
			updatedAt: new Date(),
		})
		.onConflictDoNothing({ target: settings.key });
	const chosen = await currentKeyId();
	const stored = (await listBackupKeys()).find((key) => key.id === chosen);
	if (!stored) throw internalError("backup key was not stored");
	return stored;
}

/**
 * The key that decrypts an archive of `scheme` made with key `keyId`, or a
 * coded error: an unknown scheme (newer version), or a key the keyring
 * does not hold (import it from its recovery kit).
 */
export async function backupKeyFor(backup: {
	encryption: string;
	keyId: string | null;
}): Promise<{ scheme: ArchiveEncryptionId; key: string }> {
	if (!isArchiveEncryptionId(backup.encryption)) {
		throw new AppError("BACKUP_ENCRYPTION_UNKNOWN", {
			scheme: backup.encryption,
		});
	}
	const keys = await listBackupKeys();
	const pointer = await currentKeyId();
	const key = backup.keyId
		? keys.find((item) => item.id === backup.keyId)
		: // A row without a key id (never written so): the current key.
			keys.find((item) => item.id === pointer);
	if (!key) {
		throw new AppError("BACKUP_KEY_UNKNOWN", { keyId: backup.keyId ?? "" });
	}
	return { scheme: backup.encryption, key: key.key };
}

/**
 * Recovery kit (instance admins): the current backup key and the stock
 * commands that decrypt an archive without Nitrobase. The audit row is
 * written first: no audit, no key.
 */
export async function revealRecoveryKit(actor: Actor): Promise<RecoveryKit> {
	assertCanAccess(actor, "instance.manage");
	const current = await ensureBackupKey();
	await auditOrRefuse({
		actor,
		action: "backup.key.reveal",
		targetType: "setting",
		targetId: keySetting(current.id),
		meta: { keyId: current.id },
	});
	await db
		.insert(settings)
		.values({
			key: KIT_SETTING,
			value: { plain: { keyId: current.id, at: new Date().toISOString() } },
			updatedAt: new Date(),
		})
		.onConflictDoUpdate({
			target: settings.key,
			set: {
				value: { plain: { keyId: current.id, at: new Date().toISOString() } },
				updatedAt: new Date(),
			},
		});
	const scheme = ARCHIVE_ENCRYPTION_SCHEMES[CURRENT_ARCHIVE_ENCRYPTION];
	return {
		key: current.key,
		keyId: current.id,
		createdAt: current.createdAt,
		scheme: CURRENT_ARCHIVE_ENCRYPTION,
		cipher: scheme.cipher,
		digest: scheme.digest,
		iterations: scheme.iterations,
		commands: recoveryCommands(CURRENT_ARCHIVE_ENCRYPTION),
	};
}

/**
 * Import a key from a recovery kit (an older instance's, a lost
 * database's) so its archives restore here. Its id is derived from the
 * key, never taken from the caller; an existing entry is kept as is, and
 * the current key does not change. Audited first.
 */
export async function importBackupKey(
	actor: Actor,
	input: { key: string },
): Promise<{ keyId: string; added: boolean }> {
	assertCanAccess(actor, "instance.manage");
	const key = input.key.trim().toLowerCase();
	if (!isBackupKey(key)) throw new AppError("BACKUP_KEY_INVALID");
	const id = backupKeyId(key);
	const known = (await listBackupKeys()).some((item) => item.id === id);
	await auditOrRefuse({
		actor,
		action: "backup.key.import",
		targetType: "setting",
		targetId: keySetting(id),
		meta: { keyId: id, added: !known },
	});
	if (!known) {
		await storeKey({
			key,
			createdAt: new Date().toISOString(),
			source: "imported",
		});
	}
	return { keyId: id, added: !known };
}

/** Keyring status without any key (instance admins). */
export async function backupKeyStatus(actor: Actor): Promise<BackupKeyStatus> {
	assertCanAccess(actor, "instance.manage");
	const keys = await listBackupKeys();
	const pointer = await currentKeyId();
	const kit = (await readSetting(KIT_SETTING)) as
		| { plain?: { keyId?: string; at?: string } }
		| undefined;
	const current = keys.find((key) => key.id === pointer) ?? null;
	return {
		keyId: current?.id ?? null,
		createdAt: current?.createdAt ?? null,
		kitSaved: !!current && kit?.plain?.keyId === current.id,
		keys: keys.map((key) => ({
			keyId: key.id,
			createdAt: key.createdAt,
			source: key.source,
			current: key.id === pointer,
		})),
	};
}
