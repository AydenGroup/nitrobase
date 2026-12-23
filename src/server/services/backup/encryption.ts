import { createHash, randomBytes } from "node:crypto";
import { internalError } from "#/utils/error.ts";

/**
 * App backup archive encryption (pure). The packed archive
 * (`archive.tar.zst`) is streamed through
 *
 *   openssl enc -aes-256-cbc -pbkdf2 -md sha256 -iter <N> -salt
 *
 * with the instance **backup key** (256 random bits, hex) as the password,
 * so stock openssl decrypts it without Nitrobase (recovery kit, README).
 * The key reaches the throwaway tools container on its stdin and lives
 * there in an environment variable (`-pass env:`): never on a command line,
 * in a file on the server, or in a log.
 *
 * CBC has no MAC: integrity is the archive sha256 recorded in the panel
 * database (computed on the encrypted file) plus the member hashes of
 * `manifest.json` inside.
 *
 * Each scheme fixes every parameter (cipher, digest, iterations): a stored
 * archive names its scheme on its row (`backups.encryption`) and stays
 * readable whatever the configuration becomes. A new format = a new entry.
 */

export interface ArchiveEncryptionScheme {
	/** openssl cipher name. */
	cipher: string;
	/** PBKDF2 digest (openssl `-md`). */
	digest: string;
	/** PBKDF2 iterations (openssl `-iter`). */
	iterations: number;
	/** Appended to the archive file name (`.tar.zst` + this). */
	extension: string;
}

export const ARCHIVE_ENCRYPTION_SCHEMES = {
	"aes-256-cbc-pbkdf2-v1": {
		cipher: "aes-256-cbc",
		digest: "sha256",
		// The password is a random 256-bit key, not a passphrase: the KDF
		// adds nothing to its strength, the count only has to stay fixed.
		iterations: 100_000,
		extension: ".enc",
	},
} as const satisfies Record<string, ArchiveEncryptionScheme>;

export type ArchiveEncryptionId = keyof typeof ARCHIVE_ENCRYPTION_SCHEMES;

/** Scheme of new archives. */
export const CURRENT_ARCHIVE_ENCRYPTION: ArchiveEncryptionId =
	"aes-256-cbc-pbkdf2-v1";

export function isArchiveEncryptionId(
	value: string,
): value is ArchiveEncryptionId {
	return Object.hasOwn(ARCHIVE_ENCRYPTION_SCHEMES, value);
}

/** Environment variable holding the key inside the tools container. */
export const BACKUP_KEY_ENV = "NITROBASE_BACKUP_KEY";

const KEY_PATTERN = /^[a-f0-9]{64}$/;

/** A new instance backup key: 256 random bits, lowercase hex. */
export function generateBackupKey(): string {
	return randomBytes(32).toString("hex");
}

export function isBackupKey(value: unknown): value is string {
	return typeof value === "string" && KEY_PATTERN.test(value);
}

/**
 * Public id of a key (stored on each encrypted backup row, shown in the
 * recovery kit): a domain-separated sha256 prefix, so it names the key
 * without revealing anything usable about it.
 */
export function backupKeyId(key: string): string {
	return createHash("sha256")
		.update(`nitrobase-backup-key:${key}`)
		.digest("hex")
		.slice(0, 16);
}

/** Suffix of a stored archive's object name. */
export function archiveExtension(
	encryption: ArchiveEncryptionId | null,
): string {
	return `.tar.zst${encryption ? ARCHIVE_ENCRYPTION_SCHEMES[encryption].extension : ""}`;
}

/** Staging file name of the packed archive. */
export function archiveFileName(
	encryption: ArchiveEncryptionId | null,
): string {
	return `archive${archiveExtension(encryption)}`;
}

/** `openssl enc` arguments shared by encryption and decryption. */
function opensslArgs(id: ArchiveEncryptionId): string {
	const scheme = ARCHIVE_ENCRYPTION_SCHEMES[id];
	return `-${scheme.cipher} -pbkdf2 -md ${scheme.digest} -iter ${scheme.iterations} -pass env:${BACKUP_KEY_ENV}`;
}

/**
 * Tools-container script prelude: read the key from stdin into the
 * environment (one line, refused when empty or not hex) and make a
 * pipeline fail when any of its stages fails.
 */
export function keyFromStdinPrelude(): string {
	return [
		"set -o pipefail",
		`IFS= read -r ${BACKUP_KEY_ENV} || exit 64`,
		`case "$${BACKUP_KEY_ENV}" in *[!a-f0-9]*|"") exit 64;; esac`,
		`export ${BACKUP_KEY_ENV}`,
	].join("; ");
}

/** Pipeline stage encrypting stdin to stdout (key from the environment). */
export function encryptStage(id: ArchiveEncryptionId): string {
	return `openssl enc ${opensslArgs(id)} -salt`;
}

/** Pipeline stage decrypting `inFile` to stdout (key from the environment). */
export function decryptStage(id: ArchiveEncryptionId, inFile: string): string {
	return `openssl enc -d ${opensslArgs(id)} -in ${inFile}`;
}

/** What the tools container reads on stdin (`keyFromStdinPrelude`). */
export function keyInput(key: string): string {
	if (!isBackupKey(key)) throw internalError("invalid backup key");
	return `${key}\n`;
}

/**
 * Commands that decrypt and unpack a downloaded archive with stock tools
 * (recovery kit, README). The key goes in the NITROBASE_BACKUP_KEY
 * environment variable, never on the command line. Needs `-pbkdf2`/`-iter`:
 * OpenSSL 1.1.1+ or LibreSSL 3.x (macOS's /usr/bin/openssl, LibreSSL
 * 3.3.6, decrypts these archives; checked).
 */
export function recoveryCommands(
	id: ArchiveEncryptionId,
	file = `backup${archiveExtension(id)}`,
): {
	checksum: string;
	checksumMac: string;
	setKey: string;
	decrypt: string;
	list: string;
	extract: string;
} {
	const plain = file.endsWith(ARCHIVE_ENCRYPTION_SCHEMES[id].extension)
		? file.slice(0, -ARCHIVE_ENCRYPTION_SCHEMES[id].extension.length)
		: `${file}.tar.zst`;
	return {
		checksum: `sha256sum ${file}`,
		checksumMac: `shasum -a 256 ${file}`,
		setKey: `read -rs ${BACKUP_KEY_ENV} && export ${BACKUP_KEY_ENV}`,
		decrypt: `openssl enc -d ${opensslArgs(id)} -in ${file} -out ${plain}`,
		list: `zstd -dc ${plain} | tar -tvf -`,
		extract: `mkdir -p restored && zstd -dc ${plain} | tar -xf - -C restored`,
	};
}
