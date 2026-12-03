import { z } from "zod";
import {
	DATABASE_ENGINE_IDS,
	type DatabaseEngineId,
	databaseEngine,
} from "#/config/database-engines.ts";
import { NAME_MAX_LENGTH } from "#/config/shared.ts";
import {
	RerunRotateHookSchema,
	RotateVariableSchema,
	SetPublishedPortsSchema,
	serviceName,
	UpdateAppEnvSchema,
	UpdateServiceEnvSchema,
} from "#/features/apps/schema.ts";
import {
	ConsoleRunSchema,
	DropManagedSchema,
} from "#/features/databases/schema.ts";
import {
	BuildSecretsEditSchema,
	BuildSettingsSchema,
	DeployCommitInputSchema,
	GitAppSpecSchema,
	RuntimeSettingsSchema,
	UpdateGitSourceInputSchema,
} from "#/features/git/schema.ts";
import { ENV_NAME_PATTERN } from "#/libs/naming-rules.ts";
import {
	localeFromAcceptLanguage,
	serverI18n,
} from "#/server/services/i18n.ts";

/**
 * Pure Zod `z.object` parameter and body schemas for `/api/v1` and `/api/mcp`.
 *
 * Rules enforced by `mcpTools` (#/server/api/mcp.ts) and `openApiDocument`:
 * - Every `params` and `body` schema must be an instance of `z.ZodObject`.
 * - No key may appear in both `params` and `body` of the same route.
 * - Avoid `.transform()` / `.pipe()` so `z.toJSONSchema()` always succeeds.
 */

const id = z.guid();
const envVarName = z.string().regex(ENV_NAME_PATTERN);
const dbTag = z.string().regex(/^[0-9][A-Za-z0-9._-]{0,63}$/);
const dbInitIdentifier = z.string().regex(/^[a-z_][a-z0-9_]{0,30}$/);
const managedDbName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_$-]{0,63}$/);
const managedUserName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/);
const mysqlHost = z.string().regex(/^(%|localhost|[A-Za-z0-9_.:%-]{1,255})$/);

// ---------------------------------------------------------------------------
// App environment, service secrets & published ports

export const updateAppEnvBody = z.object({
	set: UpdateAppEnvSchema.shape.set.describe(
		"Variables to add or update (`NAME: value`); variables not listed keep their stored values",
	),
	remove: UpdateAppEnvSchema.shape.remove.describe(
		"Custom variable names to delete (template variables cannot be deleted)",
	),
	reset: UpdateAppEnvSchema.shape.reset.describe(
		"Template variable names whose custom overrides should be dropped",
	),
	version: UpdateAppEnvSchema.shape.version.describe(
		"Current `version` from `getAppEnv` (optimistic concurrency token)",
	),
});

export const rotateVariableBody = z.object({
	name: RotateVariableSchema.shape.name.describe(
		"Rotatable template variable name (see `getAppEnv` variables with `rotatable: true`)",
	),
	backupFirst: z
		.boolean()
		.default(false)
		.describe("Run a full backup to the policy destination before rotating"),
	runRotateHook: z
		.boolean()
		.optional()
		.describe(
			"Run the variable's template `on_rotate` step after redeploy; omitted: template default",
		),
});

export const rerunRotateHookBody = z.object({
	name: RerunRotateHookSchema.shape.name.describe(
		"Variable whose failed `on_rotate` step should be retried (see `getApp` `rotateHooksFailed`)",
	),
});

export const serviceEnvParams = z.object({
	appId: id,
	service: serviceName.describe(
		"Compose service declared in the template's `service_env`",
	),
});

export const updateServiceEnvBody = z.object({
	set: UpdateServiceEnvSchema.shape.set.describe(
		"Write-only secret variables to set on this service",
	),
	remove: UpdateServiceEnvSchema.shape.remove.describe(
		"Secret variable names to remove from this service",
	),
});

export const setPortsBody = z.object({
	ports: SetPublishedPortsSchema.shape.ports.describe(
		"Map of template port id to host port (1024-65535), or null to stop publishing it",
	),
	loopback: SetPublishedPortsSchema.shape.loopback.describe(
		"Port ids to bind on 127.0.0.1 only (reach via SSH tunnel)",
	),
	acknowledged: z
		.literal(true)
		.describe("Must be true to accept the host port exposure warning"),
});

// ---------------------------------------------------------------------------
// Domains

export const addDomainBody = z.object({
	host: z
		.string()
		.trim()
		.min(1)
		.max(253)
		.describe("Domain host name (e.g. api.example.com)"),
	service: serviceName
		.optional()
		.describe(
			"Target compose service; omitted: uses the app's primary domain service",
		),
	port: z
		.number()
		.int()
		.min(1)
		.max(65535)
		.optional()
		.describe(
			"Container port; omitted: uses the app's primary domain container port",
		),
	https: z
		.boolean()
		.default(true)
		.describe(
			"Serve over HTTPS with Let's Encrypt (ignored when `viaTunnel` is true)",
		),
	viaTunnel: z
		.boolean()
		.default(false)
		.describe(
			"Serve through the server's Cloudflare Tunnel instead of public ports 80/443",
		),
});

export const appDomainParams = z.object({
	appId: id,
	domainId: id,
});

// ---------------------------------------------------------------------------
// Git apps, credentials, builds, releases & webhooks

export const inspectGitRepoBody = z.object({
	serverId: id.describe("Ready server of the team to run the repository probe"),
	source: GitAppSpecSchema.shape.source.describe(
		"Repository URL, branch, optional monorepo subdir and credential",
	),
	build: BuildSettingsSchema.optional().describe(
		"Optional build settings to evaluate builder detection against",
	),
});

export const createGitDeployKeyBody = z.object({
	appId: id
		.optional()
		.describe(
			"Existing git app id when replacing its deploy key; omit when creating a key for a new app",
		),
});

export const createGitTokenBody = z.object({
	appId: id
		.optional()
		.describe(
			"Existing git app id when replacing its token; omit when creating a token for a new app",
		),
	username: z
		.string()
		.trim()
		.regex(/^[A-Za-z0-9._@-]{1,100}$/)
		.describe("HTTPS Git username (e.g. `x-access-token` or account name)"),
	token: z
		.string()
		.trim()
		.min(1)
		.max(2000)
		.describe(
			"HTTPS personal access token or deploy token (write-only, encrypted at rest)",
		),
});

export const preflightGitAppBody = z.object({
	serverId: id.describe("Ready server of the team"),
	domain: z
		.string()
		.trim()
		.max(253)
		.optional()
		.describe(
			"Primary host name pointing to the server; empty or omitted: free generated domain",
		),
	name: z
		.string()
		.trim()
		.max(NAME_MAX_LENGTH)
		.optional()
		.describe("Display name of the app"),
});

export const createGitAppBody = z.object({
	serverId: id.describe("Ready server of the team"),
	name: z
		.string()
		.trim()
		.min(1)
		.max(NAME_MAX_LENGTH)
		.describe("Display name of the git app"),
	domain: z
		.string()
		.trim()
		.max(253)
		.optional()
		.describe(
			"Primary host name pointing to the server; empty or omitted: free generated domain",
		),
	git: GitAppSpecSchema.describe(
		"Repository source, build settings, runtime settings, env and BuildKit secrets",
	),
	acknowledged: z
		.boolean()
		.default(false)
		.describe(
			"Set true to accept the privileged BuildKit build warning (else TEMPLATE_ACK_REQUIRED); audited",
		),
});

export const deployGitCommitBody = z.object({
	commitSha: DeployCommitInputSchema.shape.commitSha.describe(
		"40-character hex commit SHA to build and deploy; omitted: latest branch tip",
	),
});

export const rollbackGitReleaseBody = z.object({
	releaseId: id.describe(
		"Release id from `listGitReleases` with `rollbackable: true`",
	),
});

export const updateGitSourceBody = z.object({
	source: UpdateGitSourceInputSchema.shape.source.describe(
		"Updated repository URL, branch, subdir, submodules and credential",
	),
});

export const updateGitBuildBody = z.object({
	build: BuildSettingsSchema.describe(
		"Builder choice, Dockerfile/static settings and build resource limits",
	),
	runtime: RuntimeSettingsSchema.describe(
		"Container port, HTTP health check path and persistent volumes",
	),
	keepImages: z
		.number()
		.int()
		.min(1)
		.nullable()
		.optional()
		.describe(
			"Built images kept on the server for rollback; null or omitted: instance default",
		),
});

export const updateGitBuildSecretsBody = z.object({
	set: BuildSecretsEditSchema.shape.set.describe(
		"BuildKit secrets to set or overwrite (write-only, never stored in image layers)",
	),
	remove: BuildSecretsEditSchema.shape.remove.describe(
		"BuildKit secret names to delete",
	),
});

export const setGitWebhookBody = z.object({
	enabled: z
		.boolean()
		.describe("Enable or disable automatic builds on push webhooks"),
});

// ---------------------------------------------------------------------------
// Standalone databases, links, console & managed users/databases

export const databaseParams = z.object({ databaseId: id });

export const createDatabaseBody = z.object({
	serverId: id.describe("Ready server of the team"),
	name: z
		.string()
		.trim()
		.min(1)
		.max(NAME_MAX_LENGTH)
		.describe("Display name of the standalone database"),
	engine: z
		.enum(DATABASE_ENGINE_IDS)
		.describe(
			"Database engine (`postgres`, `mysql`, `mariadb`, `valkey`, `mongodb`)",
		),
	version: dbTag
		.optional()
		.describe(
			"Image tag from `listDatabaseEngines`; omitted: engine `defaultVersion`",
		),
	user: dbInitIdentifier
		.optional()
		.describe(
			"Initial login username (engines with logins; omitted: engine default)",
		),
	database: dbInitIdentifier
		.optional()
		.describe(
			"Initial database name (engines with named databases; omitted: engine default)",
		),
	memoryMb: z
		.number()
		.int()
		.min(64)
		.max(1_048_576)
		.optional()
		.describe("Container memory limit in MiB; omitted: engine default"),
});

export const upgradeDatabaseBody = z.object({
	version: dbTag.describe(
		"Target image tag from `getDatabase` `upgradeTargets`",
	),
	backupFirst: z
		.boolean()
		.default(true)
		.describe("Back up to the policy destination before upgrading"),
});

export const linkDatabaseBody = z.object({
	appId: id.describe("Target app on the same server to receive the connection"),
	urlEnv: envVarName
		.optional()
		.describe(
			"Environment variable name for the connection URL; omitted: engine default (e.g. `DATABASE_URL`, `REDIS_URL`, `MONGODB_URL`)",
		),
	parts: z
		.object({
			host: envVarName.optional(),
			port: envVarName.optional(),
			user: envVarName.optional(),
			password: envVarName.optional(),
			database: envVarName.optional(),
		})
		.optional()
		.describe(
			"Optional environment variable names for individual URL parts (host, port, user, password, database)",
		),
	database: managedDbName
		.optional()
		.describe("Specific database name to point the URL at; omitted: main one"),
	username: managedUserName
		.optional()
		.describe(
			"Dedicated login from `createManagedUser`; omitted: uses the main superuser login (requires `database.write`)",
		),
	password: z
		.string()
		.min(1)
		.max(200)
		.optional()
		.describe("Password of `username` (required when `username` is given)"),
	redeploy: z
		.boolean()
		.default(true)
		.describe(
			"Redeploy the running app immediately so it joins the link network and receives the env",
		),
});

export const databaseLinkParams = z.object({ linkId: id });

export const unlinkDatabaseBody = z.object({
	redeploy: z
		.boolean()
		.default(true)
		.describe("Redeploy the running app immediately to remove the link env"),
});

export const databaseConsoleBody = z.object({
	input: ConsoleRunSchema.shape.input.describe(
		"SQL statement, Valkey command line, or MongoDB command JSON document",
	),
	database: managedDbName
		.optional()
		.describe("Database to run against (SQL/MongoDB; omitted: main database)"),
});

export const createManagedDatabaseBody = z.object({
	name: managedDbName.describe("Name of the database to create"),
	owner: managedUserName
		.optional()
		.describe("Owner login role (PostgreSQL only; omitted: default)"),
});

export const createManagedUserBody = z.object({
	name: managedUserName.describe(
		"Login username to create (a generated password is returned once)",
	),
	grantDatabase: managedDbName
		.optional()
		.describe("Optional database name to grant privileges on right away"),
});

export const grantDatabaseUserBody = z.object({
	user: managedUserName.describe("Login username to grant privileges to"),
	host: mysqlHost
		.optional()
		.describe("MySQL/MariaDB account host pattern (default `%`)"),
	database: managedDbName.describe("Database name to grant privileges on"),
});

export const dropDatabaseItemBody = z.object({
	kind: z
		.enum(["database", "user"])
		.describe("Whether to drop a managed `database` or `user`"),
	name: DropManagedSchema.shape.name.describe(
		"Name of the database or user to drop (protected and linked names are refused)",
	),
	host: mysqlHost
		.optional()
		.describe("MySQL/MariaDB account host pattern when dropping a user"),
	confirm: z
		.string()
		.describe("Must match `name` exactly to confirm permanent deletion"),
});

export interface ApiDatabaseEngineView {
	id: DatabaseEngineId;
	name: string;
	description: string;
	license: string;
	licenseNote: string | null;
	image: string;
	versions: readonly { tag: string; major: string }[];
	defaultVersion: string;
	port: number;
	console: "sql" | "redis" | "mongo";
	manageUsers: boolean;
	databaseOwner: boolean;
	defaultUser: string | null;
	defaultDatabase: string | null;
	cli: string;
	linkEnv: {
		url: string;
		parts: Partial<
			Record<"host" | "port" | "user" | "password" | "database", string>
		>;
	};
	memoryMb: number;
	upgrade: "patch" | "forward";
	rollback: string;
}

/** Client-safe catalog of standalone database engines for `/databases/engines`. */
export function listApiDatabaseEngines(
	acceptLanguage: string | null,
): ApiDatabaseEngineView[] {
	const i18n = serverI18n(localeFromAcceptLanguage(acceptLanguage));
	return DATABASE_ENGINE_IDS.map((engineId) => {
		const def = databaseEngine(engineId);
		return {
			id: engineId,
			name: def.name,
			description: i18n._(def.description),
			license: def.license,
			licenseNote: def.licenseNote ? i18n._(def.licenseNote) : null,
			image: def.image,
			versions: def.versions,
			defaultVersion: def.defaultVersion,
			port: def.port,
			console: def.console,
			manageUsers: def.manageUsers,
			databaseOwner: def.databaseOwner,
			defaultUser: def.defaultUser,
			defaultDatabase: def.defaultDatabase,
			cli: def.cli,
			linkEnv: def.linkEnv,
			memoryMb: def.memoryMb,
			upgrade: def.upgrade,
			rollback: def.rollback,
		};
	});
}
