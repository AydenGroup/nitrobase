import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { apps } from "./schema/apps.ts";
import { backupDestinations, backups } from "./schema/backups.ts";
import { cloudConnections } from "./schema/cloud-sync.ts";
import { databaseLinks } from "./schema/databases.ts";
import { appGitSources, gitCredentials } from "./schema/git.ts";
import { notificationChannels } from "./schema/platform.ts";
import { servers } from "./schema/server.ts";
import { settings } from "./schema/settings.ts";
import { sshKeys } from "./schema/ssh-keys.ts";
import { users } from "./schema/user.ts";

/**
 * Every place a value encrypted with ENCRYPTION_KEY (`#/utils/crypto.ts`) is
 * stored in the database. Key rotation and format upgrades
 * (`scripts/rotate-encryption-key.ts`) walk this list, and a test fails
 * when a `*_encrypted` column is missing from it.
 */
export interface EncryptedColumns {
	table: PgTable;
	/** Primary key column used to address rows. */
	id: AnyPgColumn;
	/** Text columns holding one encrypted value (nullable allowed). */
	columns: AnyPgColumn[];
	/**
	 * jsonb column whose `{ [key]: string }` shape holds one. `plainKey`:
	 * where rows from before the encryption keep the value as plain JSON;
	 * a rotation moves it into `key`, encrypted.
	 */
	jsonField?: { column: AnyPgColumn; key: string; plainKey?: string };
}

export const encryptedColumns: EncryptedColumns[] = [
	{
		table: sshKeys,
		id: sshKeys.id,
		columns: [sshKeys.privateKeyEncrypted, sshKeys.passphraseEncrypted],
	},
	{
		table: servers,
		id: servers.id,
		columns: [servers.passwordEncrypted, servers.tunnelTokenEncrypted],
	},
	{
		table: apps,
		id: apps.id,
		columns: [
			apps.envEncrypted,
			apps.envDeployedEncrypted,
			apps.serviceEnvEncrypted,
			apps.customSpecEncrypted,
		],
	},
	{
		// The env editor's / deploy form's values (`StoredAppInputs`).
		table: apps,
		id: apps.id,
		columns: [],
		jsonField: {
			column: apps.inputs,
			key: "overridesEncrypted",
			plainKey: "overrides",
		},
	},
	{
		table: databaseLinks,
		id: databaseLinks.id,
		columns: [databaseLinks.passwordEncrypted],
	},
	{
		table: gitCredentials,
		id: gitCredentials.id,
		columns: [gitCredentials.secretEncrypted],
	},
	{
		table: appGitSources,
		id: appGitSources.appId,
		columns: [
			appGitSources.buildSecretsEncrypted,
			appGitSources.webhookSecretEncrypted,
		],
	},
	{
		table: users,
		id: users.id,
		columns: [users.totpSecretEncrypted, users.totpPendingSecretEncrypted],
	},
	{
		table: backupDestinations,
		id: backupDestinations.id,
		columns: [backupDestinations.configEncrypted],
	},
	{
		table: cloudConnections,
		id: cloudConnections.id,
		columns: [cloudConnections.configEncrypted],
	},
	{
		table: backups,
		id: backups.id,
		columns: [backups.customSpecEncrypted],
	},
	{
		table: notificationChannels,
		id: notificationChannels.id,
		columns: [notificationChannels.configEncrypted],
	},
	{
		// Secret settings, and the backup keyring that encrypts app backup
		// archives (one `{encrypted}` row per key, `backup.archiveKeys.<id>`,
		// plus the legacy single-key row `backup.archiveKey`;
		// features/backups/backup-key): every row is re-encrypted on rotation,
		// so older archives stay readable. `{plain}` rows (the current-key
		// pointer, the recovery kit flag) are left as they are.
		table: settings,
		id: settings.key,
		columns: [],
		jsonField: { column: settings.value, key: "encrypted" },
	},
];
