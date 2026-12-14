import { eq } from "drizzle-orm";
import { db } from "#/db/index.ts";
import { settings } from "#/db/schema/settings.ts";
import type { Actor } from "#/features/auth/access.ts";
import { assertCanAccess } from "#/features/auth/access.ts";
import { audit } from "#/server/services/audit.ts";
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

/**
 * The instance backup key: 256 random bits generated once (first
 * encrypted backup) and stored in the `settings` table as
 * `{ encrypted: <ENCRYPTION_KEY ciphertext> }`. That shape is registered in
 * #/db/encrypted-columns.ts, so a rotation of ENCRYPTION_KEY re-encrypts it
 * and archives made before stay readable; the self-backup (panel database
 * dump) carries it, so ENCRYPTION_KEY alone still recovers every archive.
 */
export const BACKUP_KEY_SETTING = "backup.archiveKey";

interface StoredKey {
	key: string;
	createdAt: string;
}

export interface BackupKey {
	key: string;
	id: string;
	createdAt: string;
}

async function readStoredKey(): Promise<BackupKey | null> {
	const [row] = await db
		.select({ value: settings.value })
		.from(settings)
		.where(eq(settings.key, BACKUP_KEY_SETTING))
		.limit(1);
	if (!row) return null;
	const stored = row.value as { encrypted?: unknown };
	if (typeof stored.encrypted !== "string") {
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
	};
}

/**
 * The instance backup key, generated and stored on first use. Concurrent
 * first uses agree: the first insert wins, the others read it back.
 */
export async function getOrCreateBackupKey(): Promise<BackupKey> {
	const existing = await readStoredKey();
	if (existing) return existing;
	const fresh: StoredKey = {
		key: generateBackupKey(),
		createdAt: new Date().toISOString(),
	};
	await db
		.insert(settings)
		.values({
			key: BACKUP_KEY_SETTING,
			value: { encrypted: encrypt(JSON.stringify(fresh)) },
			updatedAt: new Date(),
		})
		.onConflictDoNothing({ target: settings.key });
	const stored = await readStoredKey();
	if (!stored) throw internalError("backup key was not stored");
	return stored;
}

/**
 * The key that decrypts an archive of `scheme` made with key `keyId`, or a
 * coded error: an unknown scheme (newer version), or a key this instance
 * does not hold (e.g. a backup of another instance's destination).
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
	const current = await readStoredKey();
	if (!current || (backup.keyId && backup.keyId !== current.id)) {
		throw new AppError("BACKUP_KEY_UNKNOWN", { keyId: backup.keyId ?? "" });
	}
	return { scheme: backup.encryption, key: current.key };
}

export interface RecoveryKit {
	key: string;
	keyId: string;
	createdAt: string;
	scheme: ArchiveEncryptionId;
	cipher: string;
	digest: string;
	iterations: number;
	commands: ReturnType<typeof recoveryCommands>;
}

/**
 * Recovery kit (instance admins): the backup key and the stock commands
 * that decrypt an archive without Nitrobase. Generates the key when no
 * backup used it yet (so it can be kept before the first one). Audited.
 */
export async function revealRecoveryKit(actor: Actor): Promise<RecoveryKit> {
	assertCanAccess(actor, "instance.manage");
	const current = await getOrCreateBackupKey();
	audit({
		actor,
		action: "backup.key.reveal",
		targetType: "setting",
		targetId: BACKUP_KEY_SETTING,
		meta: { keyId: current.id },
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

/** Recovery kit status without the key (who can see it, which id). */
export async function backupKeyStatus(
	actor: Actor,
): Promise<{ keyId: string | null; createdAt: string | null }> {
	assertCanAccess(actor, "instance.manage");
	const current = await readStoredKey();
	return {
		keyId: current?.id ?? null,
		createdAt: current?.createdAt ?? null,
	};
}
