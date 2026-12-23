import { z } from "zod";
import { appSourceKindOf } from "#/config/app-sources.ts";
import { databaseEngines } from "#/config/database-engines.ts";
import type { Permission } from "#/config/permissions.ts";
import { APP_NAME } from "#/config/shared.ts";
import {
	createAndDeployApp,
	rerunRotateHook,
	rotateAppVariable,
	startAppAction,
	updateServiceEnv,
} from "#/features/apps/app-jobs.server.ts";
import {
	getAppEnvForApi,
	getAppOverview,
	getAppRow,
	listAppDeployments,
	listAppDomains,
	listApps,
	listServiceEnv,
	setPublishedPorts,
	updateAppEnvForApi,
} from "#/features/apps/apps.server.ts";
import {
	addDomain,
	checkDomains,
	listAllDomains,
	removeDomain,
	setPrimaryDomain,
} from "#/features/apps/domains.server.ts";
import { readAppLogs } from "#/features/apps/logs.server.ts";
import { runPreflight } from "#/features/apps/preflight.server.ts";
import {
	CreateAppSchema,
	PreflightInputSchema,
	serviceName,
} from "#/features/apps/schema.ts";
import type { Actor } from "#/features/auth/access.ts";
import { listBackups } from "#/features/backups/backups.server.ts";
import { listDestinations } from "#/features/backups/destinations.server.ts";
import {
	getDrill,
	listDrills,
	startBackupDrill,
} from "#/features/backups/drill.server.ts";
import { startAppBackup } from "#/features/backups/jobs.server.ts";
import {
	createDatabase,
	createManagedDatabase,
	createManagedUser,
	databaseSize,
	dropManaged,
	getDatabaseOverview,
	grantDatabase,
	linkDatabase,
	listAppDatabaseLinks,
	listDatabases,
	listDatabaseUsers,
	runConsole,
	unlinkDatabase,
	upgradeDatabase,
} from "#/features/databases/databases.server.ts";
import { listJobs } from "#/features/deployments/jobs.server.ts";
import { JobFiltersSchema } from "#/features/deployments/schema.ts";
import {
	createGitCredential,
	deployCommit,
	editBuildSecrets,
	getGitApp,
	inspectRepository,
	listDeliveries,
	listReleases,
	rollbackToRelease,
	rotateWebhookSecret,
	setWebhookEnabled,
	updateBuildSettings,
	updateGitSource,
} from "#/features/git/git.server.ts";
import { serverHistory } from "#/features/monitoring/monitoring.server.ts";
import { ServerHistoryInputSchema } from "#/features/monitoring/schema.ts";
import {
	getDeployment,
	getServer,
	listServerSummaries,
	listServers,
} from "#/features/servers/servers.server.ts";
import { TemplateVersionsInputSchema } from "#/features/templates/schema.ts";
import {
	getTemplateManifest,
	getTemplateVersions,
	listTemplates,
} from "#/features/templates/templates.server.ts";
import { serverI18n } from "#/server/services/i18n.ts";
import { AppError } from "#/utils/error.ts";
import {
	addDomainBody,
	appDomainParams,
	createDatabaseBody,
	createGitAppBody,
	createGitDeployKeyBody,
	createGitTokenBody,
	createManagedDatabaseBody,
	createManagedUserBody,
	databaseConsoleBody,
	databaseLinkParams,
	databaseParams,
	deployGitCommitBody,
	dropDatabaseItemBody,
	grantDatabaseUserBody,
	inspectGitRepoBody,
	linkDatabaseBody,
	listApiDatabaseEngines,
	preflightGitAppBody,
	rerunRotateHookBody,
	rollbackGitReleaseBody,
	rotateVariableBody,
	serviceEnvParams,
	setGitWebhookBody,
	setPortsBody,
	unlinkDatabaseBody,
	updateAppEnvBody,
	updateGitBuildBody,
	updateGitBuildSecretsBody,
	updateGitSourceBody,
	updateServiceEnvBody,
	upgradeDatabaseBody,
} from "./v1-schemas";

/**
 * Versioned REST surface (`/api/v1`, `Authorization: Bearer nbk_…`). One
 * registry entry per operation: method, path template, the permission it
 * needs (checked before the handler), zod schemas for path params and the
 * JSON body (validated, and turned into the OpenAPI document). Add an
 * endpoint = add an entry; it is gated, documented and exposed as an MCP
 * tool (#/server/api/mcp.ts) automatically.
 */
export interface ApiContext<P, B> {
	actor: Actor;
	params: P;
	body: B;
	/**
	 * The incoming request, for its headers only: its body is already read
	 * (REST: the JSON body; MCP: the JSON-RPC message of the tool call).
	 */
	request: Request;
}

export interface ApiRoute<P = unknown, B = unknown> {
	id: string;
	method: "GET" | "POST";
	/** `/apps/{appId}` style template, relative to /api/v1. */
	path: string;
	permission: Permission;
	summary: string;
	params: z.ZodType<P>;
	body?: z.ZodType<B>;
	/** Server-sent events instead of JSON (not exposed as an MCP tool). */
	stream?: boolean;
	/**
	 * MCP tool hints, overriding the defaults derived from the method (GET:
	 * read-only; POST: destructive, not idempotent). `readOnly` marks a POST
	 * that only reads (it takes a body). See #/server/api/mcp.ts.
	 */
	mcp?: { readOnly?: boolean; destructive?: boolean; idempotent?: boolean };
	handler: (ctx: ApiContext<P, B>) => Promise<unknown>;
}

const route = <P, B>(definition: ApiRoute<P, B>) =>
	definition as unknown as ApiRoute;

const id = z.guid();
const none = z.object({});

/** Field docs of a new app (pre-flight and create bodies). */
const newAppDocs = {
	templateId: "Template id from listTemplates (marketplace templates only)",
	serverId: "A ready server of the team (listServers)",
	version: "A `ref` from listTemplateVersions; omitted: the template's default",
	domain:
		"Primary host name pointing to the server; empty or omitted: a free generated domain",
	inputs:
		"Template variable values by name (the template's `inputs`); empty values keep the default",
	name: "Display name of the app",
	acknowledged:
		"Set true to accept the warnings of an `advanced` template or one needing extra security permissions (else TEMPLATE_ACK_REQUIRED); recorded in the audit log",
} as const;

function describeFields<S extends z.ZodRawShape>(shape: S): S {
	return Object.fromEntries(
		Object.entries(shape).map(([name, schema]) => {
			const text = newAppDocs[name as keyof typeof newAppDocs];
			return [name, text ? (schema as z.ZodType).describe(text) : schema];
		}),
	) as S;
}

/** A new app as the deploy wizard sends it to the pre-flight. */
const preflightBody = z.object(describeFields(PreflightInputSchema.shape));

/**
 * The wizard's create input (same constraints) for marketplace templates:
 * databases, git and custom compose have their own fields and flows.
 * Validation messages are the source (English) ones.
 */
const createAppBody = z.object(
	describeFields(
		CreateAppSchema(serverI18n()).omit({
			custom: true,
			git: true,
			database: true,
		}).shape,
	),
);

/** Only marketplace templates are created through the API. */
async function assertApiTemplate(templateId: string): Promise<void> {
	const manifest = await getTemplateManifest(templateId);
	if (appSourceKindOf(manifest.source.type) !== "template") {
		throw new AppError("TEMPLATE_API_UNSUPPORTED", { template: templateId });
	}
}

export const apiRoutes: ApiRoute[] = [
	route({
		id: "listServers",
		method: "GET",
		path: "/servers",
		permission: "server.view",
		summary: "List the team's servers",
		params: none,
		handler: ({ actor }) => listServers(actor),
	}),
	route({
		id: "getServer",
		method: "GET",
		path: "/servers/{serverId}",
		permission: "server.view",
		summary: "Get one server",
		params: z.object({ serverId: id }),
		handler: async ({ actor, params }) => {
			const server = await getServer(actor, params.serverId);
			if (!server) throw new AppError("SERVER_NOT_FOUND");
			return server;
		},
	}),
	route({
		id: "listApps",
		method: "GET",
		path: "/apps",
		permission: "app.view",
		summary: "List the team's apps",
		params: none,
		handler: ({ actor }) => listApps(actor),
	}),
	route({
		id: "getApp",
		method: "GET",
		path: "/apps/{appId}",
		permission: "app.view",
		summary: "Get one app (domains, services; secrets masked)",
		params: z.object({ appId: id }),
		handler: ({ actor, params }) => getAppOverview(actor, params.appId),
	}),
	route({
		id: "deployApp",
		method: "POST",
		path: "/apps/{appId}/deploy",
		permission: "app.deploy",
		summary:
			"Deploy: without a version, redeploy the pinned commit; with one, update to it",
		params: z.object({ appId: id }),
		body: z.object({
			version: z
				.string()
				.regex(/^[\w][\w./@-]{0,199}$/)
				.optional(),
			backupFirst: z.boolean().optional(),
			confirmDowngrade: z
				.boolean()
				.optional()
				.describe(
					"Required (true) when `version` is older than the deployed one: data migrations may not be reversible, so restore a backup if the app fails. A downgrade without it is refused (APP_DOWNGRADE_UNCONFIRMED).",
				),
		}),
		handler: ({ actor, params, body }) =>
			startAppAction(
				actor,
				body.version
					? {
							appId: params.appId,
							action: "update",
							version: body.version,
							backupFirst: body.backupFirst ?? false,
							confirmDowngrade: body.confirmDowngrade ?? false,
						}
					: { appId: params.appId, action: "redeploy" },
			),
	}),
	route({
		id: "redeployApp",
		method: "POST",
		path: "/apps/{appId}/redeploy",
		permission: "app.deploy",
		summary: "Redeploy the app at its pinned commit",
		params: z.object({ appId: id }),
		handler: ({ actor, params }) =>
			startAppAction(actor, { appId: params.appId, action: "redeploy" }),
	}),
	route({
		id: "restartApp",
		method: "POST",
		path: "/apps/{appId}/restart",
		permission: "app.deploy",
		summary: "Restart the app, or one service of it",
		params: z.object({ appId: id }),
		body: z.object({
			service: z
				.string()
				.regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/)
				.optional(),
		}),
		handler: ({ actor, params, body }) =>
			startAppAction(actor, {
				appId: params.appId,
				action: "restart",
				service: body.service,
			}),
	}),
	route({
		id: "backupApp",
		method: "POST",
		path: "/apps/{appId}/backups",
		permission: "backup.create",
		summary:
			"Back up the app now (to `destinationId`, else its schedule's destination)",
		params: z.object({ appId: id }),
		body: z.object({ destinationId: id.optional() }),
		// Adds a backup; nothing is overwritten or removed.
		mcp: { destructive: false },
		handler: ({ actor, params, body }) =>
			startAppBackup(actor, {
				appId: params.appId,
				destinationId: body.destinationId,
			}),
	}),
	route({
		id: "getJob",
		method: "GET",
		path: "/jobs/{jobId}",
		permission: "server.view",
		summary: "Status of a job (deploy, backup...)",
		params: z.object({ jobId: id }),
		handler: ({ actor, params }) => getDeployment(actor, params.jobId),
	}),
	route({
		id: "streamJob",
		method: "GET",
		path: "/jobs/{jobId}/stream",
		permission: "server.view",
		summary:
			"Job log as server-sent events (`log` lines, then `complete`); resumes with Last-Event-ID",
		params: z.object({ jobId: id }),
		stream: true,
		// Handled by the route (needs the raw request and a streaming body).
		handler: async () => null,
	}),

	// Operating apps (also what AI agents get as tools): each entry calls the
	// feature function its UI server function calls, with the token's actor.
	route({
		id: "listAppDeployments",
		method: "GET",
		path: "/apps/{appId}/deployments",
		permission: "app.view",
		summary:
			"List the app's deployment history (newest first, last 50): job id, type, status, error, commit, timestamps. Use getJob for one job's details",
		params: z.object({ appId: id }),
		handler: ({ actor, params }) => listAppDeployments(actor, params.appId),
	}),
	route({
		id: "getAppLogs",
		method: "POST",
		path: "/apps/{appId}/logs",
		permission: "app.view",
		mcp: { readOnly: true },
		summary:
			"Read-only: the last `tail` container log lines of the app, or of one `service`, as text (not followed), with the app's secret values masked. Returns { service, tail, text, truncated }: at most APP_LOGS_API_MAX_BYTES of the newest lines (truncated: older lines were cut)",
		params: z.object({ appId: id }),
		body: z.object({
			service: serviceName
				.optional()
				.describe(
					"One compose service (see getApp's services); omitted: all services",
				),
			tail: z
				.number()
				.int()
				.min(1)
				.optional()
				.describe(
					"Lines to return; capped by the instance maximum (APP_LOGS_TAIL_MAX), default APP_LOGS_TAIL_DEFAULT",
				),
			timestamps: z
				.boolean()
				.optional()
				.describe("Prefix each line with its timestamp (default true)"),
		}),
		handler: ({ actor, params, body }) =>
			readAppLogs(actor, { appId: params.appId, ...body }),
	}),
	route({
		id: "startApp",
		method: "POST",
		path: "/apps/{appId}/start",
		permission: "app.deploy",
		summary:
			"Start the stopped app, or one `service` of it. Returns { deploymentId }: a job id; poll getJob",
		params: z.object({ appId: id }),
		body: z.object({
			service: serviceName.optional().describe("Only this compose service"),
		}),
		handler: ({ actor, params, body }) =>
			startAppAction(actor, {
				appId: params.appId,
				action: "start",
				service: body.service,
			}),
	}),
	route({
		id: "stopApp",
		method: "POST",
		path: "/apps/{appId}/stop",
		permission: "app.deploy",
		summary:
			"Stop the app (its containers; data is kept), or one `service` of it. Returns { deploymentId }: a job id; poll getJob",
		params: z.object({ appId: id }),
		body: z.object({
			service: serviceName.optional().describe("Only this compose service"),
		}),
		handler: ({ actor, params, body }) =>
			startAppAction(actor, {
				appId: params.appId,
				action: "stop",
				service: body.service,
			}),
	}),
	route({
		id: "getAppEnv",
		method: "GET",
		path: "/apps/{appId}/env",
		permission: "app.view",
		summary:
			"The app's environment variables with secret values masked (also copies of secrets and URL credentials): `.env` text plus per-variable metadata (secret, template, locked, needsRedeploy). Never returns secret values",
		params: z.object({ appId: id }),
		handler: ({ actor, params }) => getAppEnvForApi(actor, params.appId),
	}),
	route({
		id: "listTemplates",
		method: "GET",
		path: "/templates",
		permission: "app.view",
		summary:
			"List the app templates that can be deployed: id, name, description, category, editable inputs, requirements, `advanced` (createApp then needs acknowledged)",
		params: none,
		handler: () => listTemplates(),
	}),
	route({
		id: "listTemplateVersions",
		method: "GET",
		path: "/templates/{templateId}/versions",
		permission: "app.view",
		summary:
			"Stable versions a template can deploy, and the default one (`defaultRef`). Pass a `ref` as createApp's `version`",
		params: z.object({
			templateId: TemplateVersionsInputSchema.shape.templateId,
		}),
		handler: ({ params }) => getTemplateVersions(params.templateId),
	}),
	route({
		id: "preflightApp",
		method: "POST",
		path: "/apps/preflight",
		permission: "app.deploy",
		mcp: { readOnly: true },
		summary:
			"Read-only pre-flight of a new app (server ready, resources, ports, domain, version): returns { ok, checks }; createApp is refused while ok is false",
		params: none,
		body: preflightBody,
		handler: async ({ actor, body }) => {
			await assertApiTemplate(body.templateId);
			return runPreflight(actor, {
				...body,
				domain: body.domain || undefined,
			});
		},
	}),
	route({
		id: "createApp",
		method: "POST",
		path: "/apps",
		permission: "app.deploy",
		summary:
			"Create an app from a marketplace template on a server and deploy it (databases, git repositories and custom compose are refused: TEMPLATE_API_UNSUPPORTED). `acknowledged: true` means the caller accepts the template's security/advanced warnings (audited). Runs the pre-flight first: if a check fails nothing is created and { preflight } is returned. Otherwise returns { appId, deploymentId }: a job id; poll getJob",
		params: none,
		body: createAppBody,
		handler: async ({ actor, body }) => {
			await assertApiTemplate(body.templateId);
			const preflight = await runPreflight(actor, {
				...body,
				domain: body.domain || undefined,
			});
			if (!preflight.ok) return { preflight };
			return createAndDeployApp(actor, body);
		},
	}),
	route({
		id: "getServerHealth",
		method: "GET",
		path: "/servers/{serverId}/health",
		permission: "server.view",
		summary:
			"Latest health of one server (CPU, memory, disk, load, last sample time), its app and database counts, and the alert thresholds",
		params: z.object({ serverId: id }),
		handler: async ({ actor, params }) => {
			const server = await getServer(actor, params.serverId);
			if (!server) throw new AppError("SERVER_NOT_FOUND");
			const { servers, thresholds } = await listServerSummaries(actor);
			const summary = servers.find((item) => item.serverId === server.id);
			return { ...summary, thresholds };
		},
	}),
	route({
		id: "getServerMetrics",
		method: "GET",
		path: "/servers/{serverId}/metrics/{range}",
		permission: "monitoring.view",
		summary:
			"Metric history of one server over `range` (1h, 24h, 7d): binned CPU, load, memory, swap, network and disk series",
		params: ServerHistoryInputSchema,
		handler: async ({ actor, params }) => {
			const server = await getServer(actor, params.serverId);
			if (!server) throw new AppError("SERVER_NOT_FOUND");
			return serverHistory(server.id, params.range);
		},
	}),
	route({
		id: "listAppBackups",
		method: "GET",
		path: "/apps/{appId}/backups",
		permission: "backup.view",
		summary:
			"List the app's backups (newest first): id, status, kind, size, destination, timestamps. A secondary-destination copy has copyOf (the id of the backup it copies); expiredAt marks a backup past retention on an append-only destination (its archive may be gone); keptBecause lists the retention rules keeping it; drillPassed ({ id, at }) is the newest restore drill of it that passed (restore-tested), lastDrill the newest drill whatever its result; warnings holds coded warnings (smaller than usual, upload not checked). Start one with backupApp",
		params: z.object({ appId: id }),
		handler: async ({ actor, params }) => {
			// Unknown or foreign apps are APP_NOT_FOUND; databases need their view.
			await getAppRow(actor, params.appId, "backup.view");
			return listBackups(actor, { appId: params.appId });
		},
	}),
	route({
		id: "startBackupDrill",
		method: "POST",
		path: "/backups/{backupId}/drills",
		permission: "backup.drill",
		summary:
			"Restore drill: restore the backup into a throwaway copy (database service only, app services never start), compare volumes, folders and table rows with the archive, then remove the copy. The app itself is not touched. Runs on the app's server unless `serverId` is given. Returns { drillId, deploymentId }; poll getBackupDrill or getJob",
		params: z.object({ backupId: id }),
		body: z.object({
			serverId: id
				.optional()
				.describe("A ready server for the copy (default: the app's own)"),
		}),
		// Creates and removes only its own copy: the app and the backup stay.
		mcp: { destructive: false },
		handler: ({ actor, params, body }) =>
			startBackupDrill(actor, {
				backupId: params.backupId,
				serverId: body.serverId,
			}),
	}),
	route({
		id: "listBackupDrills",
		method: "GET",
		path: "/apps/{appId}/drills",
		permission: "backup.view",
		summary:
			"List the app's restore drills (newest first): status (running, passed, warning, failed, cancelled), backup, server and per-check results",
		params: z.object({ appId: id }),
		handler: ({ actor, params }) => listDrills(actor, { appId: params.appId }),
	}),
	route({
		id: "getBackupDrill",
		method: "GET",
		path: "/drills/{drillId}",
		permission: "backup.view",
		summary:
			"One restore drill with its checks: kind (archive, volume, path, database, table, cleanup), name, status (passed, warning, failed, skipped), expected and actual facts, coded reason",
		params: z.object({ drillId: id }),
		handler: ({ actor, params }) => getDrill(actor, params.drillId),
	}),
	route({
		id: "listBackupDestinations",
		method: "GET",
		path: "/backups/destinations",
		permission: "backup.view",
		summary:
			"List the team's backup destinations as { id, name, type, appendOnly } (no credentials; appendOnly: Nitrobase never deletes archives there). Pass an id as backupApp's destinationId",
		params: none,
		handler: async ({ actor }) =>
			(await listDestinations(actor)).map((row) => ({
				id: row.id,
				name: row.name,
				type: row.type,
				appendOnly: row.appendOnly,
			})),
	}),
	route({
		id: "listJobs",
		method: "GET",
		path: "/jobs",
		permission: "server.view",
		summary:
			"List the team's most recent jobs (deploys, backups, server actions; newest first) with status, app and server. Use getJob or streamJob for one",
		params: none,
		handler: ({ actor }) => listJobs(actor, JobFiltersSchema.parse({})),
	}),

	// Environment variables, service secrets & published ports
	route({
		id: "updateAppEnv",
		method: "POST",
		path: "/apps/{appId}/env",
		permission: "app.env.edit",
		summary:
			"Update the app's environment variables (`set`, `remove`, `reset`) against `version` from getAppEnv. Returns the updated masked view (`needsRedeploy: true` when a redeploy is needed to apply changes); never returns secret values",
		params: z.object({ appId: id }),
		body: updateAppEnvBody,
		handler: ({ actor, params, body }) =>
			updateAppEnvForApi(actor, params.appId, body),
	}),
	route({
		id: "rotateAppVariable",
		method: "POST",
		path: "/apps/{appId}/env/rotate",
		permission: "app.env.edit",
		summary:
			"Regenerate a rotatable template variable (and its dependents) and redeploy the app. Returns { deploymentId }; poll getJob",
		params: z.object({ appId: id }),
		body: rotateVariableBody,
		handler: ({ actor, params, body }) =>
			rotateAppVariable(actor, params.appId, body.name, {
				backupFirst: body.backupFirst,
				runRotateHook: body.runRotateHook,
			}),
	}),
	route({
		id: "rerunAppRotateHook",
		method: "POST",
		path: "/apps/{appId}/env/rotate-hook",
		permission: "app.env.edit",
		summary:
			"Retry a failed template `on_rotate` step without rotating the variable again. Returns { deploymentId }; poll getJob",
		params: z.object({ appId: id }),
		body: rerunRotateHookBody,
		handler: ({ actor, params, body }) =>
			rerunRotateHook(actor, params.appId, body.name),
	}),
	route({
		id: "getAppServiceEnv",
		method: "GET",
		path: "/apps/{appId}/services/{service}/env",
		permission: "app.view",
		summary:
			"List the secret variable names configured on one `service_env` service of the app (`{ names, applied }`); never returns secret values",
		params: serviceEnvParams,
		handler: ({ actor, params }) =>
			listServiceEnv(actor, params.appId, params.service),
	}),
	route({
		id: "updateAppServiceEnv",
		method: "POST",
		path: "/apps/{appId}/services/{service}/env",
		permission: "app.env.edit",
		summary:
			"Set or remove write-only secret variables on one `service_env` service of the app. Returns { deploymentId } (null when a redeploy is required first)",
		params: serviceEnvParams,
		body: updateServiceEnvBody,
		handler: ({ actor, params, body }) =>
			updateServiceEnv(actor, {
				appId: params.appId,
				service: params.service,
				set: body.set,
				remove: body.remove,
			}),
	}),
	route({
		id: "setAppPorts",
		method: "POST",
		path: "/apps/{appId}/ports",
		permission: "app.env.edit",
		summary:
			"Publish or unpublish opt-in template host ports (`[[ports]]`) and configure 127.0.0.1 loopback bindings (`acknowledged: true` required). Redeploy the app to apply",
		params: z.object({ appId: id }),
		body: setPortsBody,
		handler: async ({ actor, params, body }) => {
			await setPublishedPorts(actor, params.appId, body.ports, body.loopback);
			return { ok: true };
		},
	}),

	// Domains & DNS/TLS checks
	route({
		id: "listDomains",
		method: "GET",
		path: "/domains",
		permission: "app.view",
		summary:
			"List every domain across the team's apps with service, port, HTTPS, Cloudflare Tunnel mode and latest DNS/TLS check status",
		params: none,
		handler: ({ actor }) => listAllDomains(actor),
	}),
	route({
		id: "addAppDomain",
		method: "POST",
		path: "/apps/{appId}/domains",
		permission: "domain.manage",
		mcp: { destructive: false },
		summary:
			"Add a custom domain to the app (`service` and `port` default to the app's primary domain) and update Traefik routes. Returns { domain, deploymentId, dns, limitation }",
		params: z.object({ appId: id }),
		body: addDomainBody,
		handler: async ({ actor, params, body }) => {
			let service = body.service;
			let port = body.port;
			if (!service || port === undefined) {
				const app = await getAppRow(actor, params.appId);
				const existing = await listAppDomains(app.id);
				const primary = existing.find((row) => row.primary) ?? existing[0];
				if (!primary) throw new AppError("APP_NO_PRIMARY_DOMAIN");
				service ??= primary.service;
				port ??= primary.port;
			}
			return addDomain(actor, {
				appId: params.appId,
				host: body.host,
				service,
				port,
				https: body.https,
				viaTunnel: body.viaTunnel,
			});
		},
	}),
	route({
		id: "removeAppDomain",
		method: "POST",
		path: "/apps/{appId}/domains/{domainId}/remove",
		permission: "domain.manage",
		summary:
			"Remove a non-primary domain from the app and update Traefik routes. Returns { deploymentId }",
		params: appDomainParams,
		handler: ({ actor, params }) =>
			removeDomain(actor, params.appId, params.domainId),
	}),
	route({
		id: "setPrimaryAppDomain",
		method: "POST",
		path: "/apps/{appId}/domains/{domainId}/primary",
		permission: "domain.manage",
		summary:
			"Make a domain the app's primary domain (`needsRedeploy: true` so URL variables follow). Returns { ok, limitation }",
		params: appDomainParams,
		handler: async ({ actor, params }) => {
			const { limitation } = await setPrimaryDomain(
				actor,
				params.appId,
				params.domainId,
			);
			return { ok: true, limitation };
		},
	}),
	route({
		id: "checkAppDomains",
		method: "POST",
		path: "/apps/{appId}/domains/check",
		permission: "app.view",
		mcp: { readOnly: true },
		summary:
			"Read-only probe: run live DNS, TLS certificate and Cloudflare Tunnel checks on all domains of the app and return the updated domain records",
		params: z.object({ appId: id }),
		handler: ({ actor, params }) => checkDomains(actor, params.appId),
	}),

	// Git apps, credentials, builds, releases & webhooks
	route({
		id: "inspectGitRepo",
		method: "POST",
		path: "/git/inspect",
		permission: "app.deploy",
		mcp: { readOnly: true },
		summary:
			"Read-only probe: clone the repository branch on the server and detect the builder (`dockerfile`, `railpack` or `static`), suggested port and top-level files",
		params: none,
		body: inspectGitRepoBody,
		handler: ({ actor, body }) => inspectRepository(actor, body),
	}),
	route({
		id: "createGitDeployKey",
		method: "POST",
		path: "/git/credentials/deploy-key",
		permission: "app.deploy",
		mcp: { destructive: false },
		summary:
			"Generate a new Ed25519 SSH deploy key for a private Git repository. Returns { id, kind, publicKey, fingerprint, createdAt } (private key stays encrypted on the panel)",
		params: none,
		body: createGitDeployKeyBody,
		handler: ({ actor, body }) =>
			createGitCredential(actor, { kind: "deploy_key", appId: body.appId }),
	}),
	route({
		id: "createGitToken",
		method: "POST",
		path: "/git/credentials/token",
		permission: "app.deploy",
		mcp: { destructive: false },
		summary:
			"Store an encrypted HTTPS personal access or deploy token for a private Git repository. Returns { id, kind, username, createdAt } (token is never echoed back)",
		params: none,
		body: createGitTokenBody,
		handler: ({ actor, body }) =>
			createGitCredential(actor, {
				kind: "token",
				appId: body.appId,
				username: body.username,
				token: body.token,
			}),
	}),
	route({
		id: "preflightGitApp",
		method: "POST",
		path: "/git/apps/preflight",
		permission: "app.deploy",
		mcp: { readOnly: true },
		summary:
			"Read-only pre-flight check for a new Git app (server ready, Docker/Traefik, resources, domain): returns { ok, checks }",
		params: none,
		body: preflightGitAppBody,
		handler: ({ actor, body }) =>
			runPreflight(actor, {
				templateId: "git",
				serverId: body.serverId,
				domain: body.domain || undefined,
				name: body.name,
			}),
	}),
	route({
		id: "createGitApp",
		method: "POST",
		path: "/git/apps",
		permission: "app.deploy",
		summary:
			"Create a Git app (`acknowledged: true` required for BuildKit builds), run pre-flight first (returns { preflight } when ok is false), and start its first build and deploy job ({ appId, deploymentId })",
		params: none,
		body: createGitAppBody,
		handler: async ({ actor, body }) => {
			const preflight = await runPreflight(actor, {
				templateId: "git",
				serverId: body.serverId,
				domain: body.domain || undefined,
				name: body.name,
			});
			if (!preflight.ok) return { preflight };
			return createAndDeployApp(actor, {
				templateId: "git",
				serverId: body.serverId,
				name: body.name,
				domain: body.domain || undefined,
				inputs: {},
				git: body.git,
				acknowledged: body.acknowledged,
			});
		},
	}),
	route({
		id: "getGitApp",
		method: "GET",
		path: "/apps/{appId}/git",
		permission: "app.view",
		summary:
			"Get a Git app's source repository, build and runtime settings, BuildKit secret names (no values), credential metadata and push webhook path",
		params: z.object({ appId: id }),
		handler: ({ actor, params }) => getGitApp(actor, params.appId),
	}),
	route({
		id: "listGitReleases",
		method: "GET",
		path: "/apps/{appId}/git/releases",
		permission: "app.view",
		summary:
			"List built releases of a Git app (newest first, up to 50) with commit metadata, image status, `live` and `rollbackable` flags",
		params: z.object({ appId: id }),
		handler: ({ actor, params }) => listReleases(actor, params.appId),
	}),
	route({
		id: "listGitDeliveries",
		method: "GET",
		path: "/apps/{appId}/git/deliveries",
		permission: "app.view",
		summary:
			"List the most recent push webhook deliveries of a Git app with provider, branch, commit, status and reason",
		params: z.object({ appId: id }),
		handler: ({ actor, params }) => listDeliveries(actor, params.appId),
	}),
	route({
		id: "deployGitCommit",
		method: "POST",
		path: "/apps/{appId}/git/deploy",
		permission: "app.deploy",
		summary:
			"Build and deploy the latest commit on the Git app's branch, or a specific 40-char `commitSha`. Returns { deploymentId }; poll getJob",
		params: z.object({ appId: id }),
		body: deployGitCommitBody,
		handler: ({ actor, params, body }) =>
			deployCommit(actor, {
				appId: params.appId,
				commitSha: body.commitSha,
			}),
	}),
	route({
		id: "rollbackGitRelease",
		method: "POST",
		path: "/apps/{appId}/git/rollback",
		permission: "app.deploy",
		summary:
			"Roll a Git app back to a kept release image (`rollbackable: true`) without rebuilding. Returns { deploymentId }; poll getJob",
		params: z.object({ appId: id }),
		body: rollbackGitReleaseBody,
		handler: ({ actor, params, body }) =>
			rollbackToRelease(actor, {
				appId: params.appId,
				releaseId: body.releaseId,
			}),
	}),
	route({
		id: "updateGitSource",
		method: "POST",
		path: "/apps/{appId}/git/source",
		permission: "app.source.manage",
		summary:
			"Update the Git app's repository URL, branch, monorepo subdirectory, submodules flag and credential",
		params: z.object({ appId: id }),
		body: updateGitSourceBody,
		handler: async ({ actor, params, body }) => {
			await updateGitSource(actor, {
				appId: params.appId,
				source: body.source,
			});
			return { ok: true };
		},
	}),
	route({
		id: "updateGitBuild",
		method: "POST",
		path: "/apps/{appId}/git/build",
		permission: "app.source.manage",
		summary:
			"Update the Git app's builder settings, runtime port/health/volumes and kept image count",
		params: z.object({ appId: id }),
		body: updateGitBuildBody,
		handler: async ({ actor, params, body }) => {
			await updateBuildSettings(actor, {
				appId: params.appId,
				build: body.build,
				runtime: body.runtime,
				keepImages: body.keepImages ?? null,
			});
			return { ok: true };
		},
	}),
	route({
		id: "updateGitBuildSecrets",
		method: "POST",
		path: "/apps/{appId}/git/build-secrets",
		permission: "app.source.manage",
		summary:
			"Set or delete write-only BuildKit build secrets on a Git app. Returns { names } (values are never returned)",
		params: z.object({ appId: id }),
		body: updateGitBuildSecretsBody,
		handler: async ({ actor, params, body }) => ({
			names: await editBuildSecrets(actor, {
				appId: params.appId,
				set: body.set,
				remove: body.remove,
			}),
		}),
	}),
	route({
		id: "setGitWebhook",
		method: "POST",
		path: "/apps/{appId}/git/webhook",
		permission: "app.source.manage",
		mcp: { destructive: false, idempotent: true },
		summary:
			"Enable or disable automatic builds on push webhooks for a Git app",
		params: z.object({ appId: id }),
		body: setGitWebhookBody,
		handler: async ({ actor, params, body }) => {
			await setWebhookEnabled(actor, {
				appId: params.appId,
				enabled: body.enabled,
			});
			return { ok: true };
		},
	}),
	route({
		id: "rotateGitWebhook",
		method: "POST",
		path: "/apps/{appId}/git/webhook/rotate",
		permission: "app.source.manage",
		summary:
			"Rotate the Git app's push webhook secret and URL path (the previous webhook URL stops working). Returns { path }",
		params: z.object({ appId: id }),
		handler: async ({ actor, params }) => ({
			path: await rotateWebhookSecret(actor, params.appId),
		}),
	}),

	// Standalone databases, app links, console & managed users/databases
	route({
		id: "listDatabaseEngines",
		method: "GET",
		path: "/databases/engines",
		permission: "database.view",
		summary:
			"List supported standalone database engines (`postgres`, `mysql`, `mariadb`, `valkey`, `mongodb`), available versions, defaults and link env names",
		params: none,
		handler: async ({ request }) =>
			listApiDatabaseEngines(request.headers.get("accept-language")),
	}),
	route({
		id: "listDatabases",
		method: "GET",
		path: "/databases",
		permission: "database.view",
		summary:
			"List the team's standalone databases with engine, version tag, status, server and linked app count",
		params: none,
		handler: ({ actor }) => listDatabases(actor),
	}),
	route({
		id: "getDatabase",
		method: "GET",
		path: "/databases/{databaseId}",
		permission: "database.view",
		summary:
			"Get one standalone database: internal/external endpoints (passwords omitted), linked apps, in-place `upgradeTargets` and cached size",
		params: databaseParams,
		handler: ({ actor, params }) =>
			getDatabaseOverview(actor, params.databaseId),
	}),
	route({
		id: "getDatabaseSize",
		method: "GET",
		path: "/databases/{databaseId}/size",
		permission: "database.view",
		summary:
			"Measure or read the cached on-disk data size (`{ sizeBytes }`) of a standalone database",
		params: databaseParams,
		handler: ({ actor, params }) => databaseSize(actor, params.databaseId),
	}),
	route({
		id: "createDatabase",
		method: "POST",
		path: "/databases",
		permission: "database.manage",
		mcp: { destructive: false },
		summary:
			"Create and deploy a standalone database on a server (`version` defaults to the engine's `defaultVersion`). Returns { appId, deploymentId }; poll getJob",
		params: none,
		body: createDatabaseBody,
		handler: ({ actor, body }) =>
			createDatabase(actor, {
				serverId: body.serverId,
				name: body.name,
				engine: body.engine,
				version: body.version ?? databaseEngines[body.engine].defaultVersion,
				user: body.user,
				database: body.database,
				memoryMb: body.memoryMb,
			}),
	}),
	route({
		id: "upgradeDatabase",
		method: "POST",
		path: "/databases/{databaseId}/upgrade",
		permission: "database.manage",
		summary:
			"Upgrade a standalone database in place to a newer allowed tag (`backupFirst: true` by default). Returns { deploymentId }; poll getJob",
		params: databaseParams,
		body: upgradeDatabaseBody,
		handler: ({ actor, params, body }) =>
			upgradeDatabase(actor, {
				databaseId: params.databaseId,
				version: body.version,
				backupFirst: body.backupFirst,
			}),
	}),
	route({
		id: "listAppDatabaseLinks",
		method: "GET",
		path: "/apps/{appId}/databases",
		permission: "app.view",
		summary:
			"List standalone databases linked to an app and the environment variable names injected by each link",
		params: z.object({ appId: id }),
		handler: ({ actor, params }) => listAppDatabaseLinks(actor, params.appId),
	}),
	route({
		id: "linkDatabase",
		method: "POST",
		path: "/databases/{databaseId}/links",
		permission: "database.manage",
		summary:
			"Link a standalone database to an app on the same server over an isolated network and inject connection env vars (`urlEnv` defaults to the engine's URL var; omitting `username` uses the main login and also requires `database.write`). Returns { linkId, deploymentId }",
		params: databaseParams,
		body: linkDatabaseBody,
		handler: async ({ actor, params, body }) => {
			let urlEnv = body.urlEnv;
			if (!urlEnv) {
				const overview = await getDatabaseOverview(actor, params.databaseId);
				urlEnv = databaseEngines[overview.engine].linkEnv.url;
			}
			const parts = Object.fromEntries(
				Object.entries(body.parts ?? {}).filter(
					(entry): entry is [string, string] => typeof entry[1] === "string",
				),
			);
			return linkDatabase(actor, {
				databaseId: params.databaseId,
				appId: body.appId,
				urlEnv,
				parts,
				database: body.database,
				username: body.username,
				password: body.password,
				redeploy: body.redeploy,
			});
		},
	}),
	route({
		id: "unlinkDatabase",
		method: "POST",
		path: "/databases/links/{linkId}/unlink",
		permission: "database.manage",
		summary:
			"Remove a database link, disconnect the isolated network and drop the injected env vars. Returns { deploymentId }; poll getJob",
		params: databaseLinkParams,
		body: unlinkDatabaseBody,
		handler: ({ actor, params, body }) =>
			unlinkDatabase(actor, {
				linkId: params.linkId,
				redeploy: body.redeploy,
			}),
	}),
	route({
		id: "queryDatabase",
		method: "POST",
		path: "/databases/{databaseId}/query",
		permission: "database.manage",
		mcp: { readOnly: true },
		summary:
			"Read-only console query: run a reading SQL query, Valkey command or MongoDB command document inside a read-only session with timeout and row/byte caps",
		params: databaseParams,
		body: databaseConsoleBody,
		handler: ({ actor, params, body }) =>
			runConsole(actor, {
				databaseId: params.databaseId,
				input: body.input,
				database: body.database,
				write: false,
			}),
	}),
	route({
		id: "executeDatabase",
		method: "POST",
		path: "/databases/{databaseId}/execute",
		permission: "database.write",
		summary:
			"Write console execution: run a writing SQL statement, Valkey command or MongoDB command document as the main login (every statement is audited)",
		params: databaseParams,
		body: databaseConsoleBody,
		handler: ({ actor, params, body }) =>
			runConsole(actor, {
				databaseId: params.databaseId,
				input: body.input,
				database: body.database,
				write: true,
			}),
	}),
	route({
		id: "listDatabaseUsers",
		method: "POST",
		path: "/databases/{databaseId}/users/list",
		permission: "database.manage",
		mcp: { readOnly: true },
		summary:
			"Read-only: list databases and login users inside a PostgreSQL, MySQL or MariaDB server, with `protected` and `linked` flags",
		params: databaseParams,
		handler: ({ actor, params }) => listDatabaseUsers(actor, params.databaseId),
	}),
	route({
		id: "createManagedDatabase",
		method: "POST",
		path: "/databases/{databaseId}/databases",
		permission: "database.manage",
		mcp: { destructive: false },
		summary:
			"Create a new database inside a PostgreSQL, MySQL or MariaDB server",
		params: databaseParams,
		body: createManagedDatabaseBody,
		handler: async ({ actor, params, body }) => {
			await createManagedDatabase(actor, {
				databaseId: params.databaseId,
				name: body.name,
				owner: body.owner,
			});
			return { ok: true };
		},
	}),
	route({
		id: "createManagedUser",
		method: "POST",
		path: "/databases/{databaseId}/users",
		permission: "database.write",
		mcp: { destructive: false },
		summary:
			"Create a new login user inside a PostgreSQL, MySQL or MariaDB server with a generated password (returned once; pass to linkDatabase to scope an app)",
		params: databaseParams,
		body: createManagedUserBody,
		handler: ({ actor, params, body }) =>
			createManagedUser(actor, {
				databaseId: params.databaseId,
				name: body.name,
				grantDatabase: body.grantDatabase,
			}),
	}),
	route({
		id: "grantDatabaseUser",
		method: "POST",
		path: "/databases/{databaseId}/grants",
		permission: "database.write",
		mcp: { destructive: false, idempotent: true },
		summary:
			"Grant a login user full privileges on a database inside a PostgreSQL, MySQL or MariaDB server",
		params: databaseParams,
		body: grantDatabaseUserBody,
		handler: async ({ actor, params, body }) => {
			await grantDatabase(actor, {
				databaseId: params.databaseId,
				user: body.user,
				host: body.host,
				database: body.database,
			});
			return { ok: true };
		},
	}),
	route({
		id: "dropDatabaseItem",
		method: "POST",
		path: "/databases/{databaseId}/drop",
		permission: "database.write",
		summary:
			"Drop a managed database or user inside a PostgreSQL, MySQL or MariaDB server (`confirm` must match `name`; protected and linked items are refused)",
		params: databaseParams,
		body: dropDatabaseItemBody,
		handler: async ({ actor, params, body }) => {
			await dropManaged(actor, {
				databaseId: params.databaseId,
				kind: body.kind,
				name: body.name,
				host: body.host,
				confirm: body.confirm,
			});
			return { ok: true };
		},
	}),
];

/** Match `/apps/123/deploy` against the registry; params as strings. */
export function matchApiRoute(
	method: string,
	path: string,
): { route: ApiRoute; params: Record<string, string> } | "method" | null {
	const parts = path.split("/").filter(Boolean);
	let methodMismatch = false;
	for (const candidate of apiRoutes) {
		const template = candidate.path.split("/").filter(Boolean);
		if (template.length !== parts.length) continue;
		const params: Record<string, string> = {};
		const ok = template.every((segment, index) => {
			const name = segment.match(/^\{(\w+)\}$/)?.[1];
			if (name) {
				params[name] = decodeURIComponent(parts[index]);
				return true;
			}
			return segment === parts[index];
		});
		if (!ok) continue;
		if (candidate.method !== method) {
			methodMismatch = true;
			continue;
		}
		return { route: candidate, params };
	}
	return methodMismatch ? "method" : null;
}

/** OpenAPI 3.1 document generated from the registry. */
export function openApiDocument(baseUrl: string): Record<string, unknown> {
	const paths: Record<string, Record<string, unknown>> = {};
	for (const entry of apiRoutes) {
		const params = z.toJSONSchema(entry.params) as {
			properties?: Record<string, unknown>;
		};
		const operation: Record<string, unknown> = {
			operationId: entry.id,
			summary: entry.summary,
			description: `Requires the \`${entry.permission}\` permission.`,
			"x-permission": entry.permission,
			security: [{ bearer: [] }],
			parameters: Object.entries(params.properties ?? {}).map(
				([name, schema]) => ({ name, in: "path", required: true, schema }),
			),
			responses: entry.stream
				? { "200": { description: "text/event-stream" } }
				: {
						"200": {
							description: "OK",
							content: { "application/json": { schema: {} } },
						},
						"401": {
							description: "Missing, invalid, revoked or expired token",
						},
						"403": { description: "The token lacks the permission" },
						"404": { description: "Not found in the token's team" },
						"429": { description: "Rate limited" },
					},
		};
		if (entry.body) {
			operation.requestBody = {
				required: false,
				content: {
					"application/json": { schema: z.toJSONSchema(entry.body) },
				},
			};
		}
		paths[entry.path] ??= {};
		paths[entry.path][entry.method.toLowerCase()] = operation;
	}
	return {
		openapi: "3.1.0",
		info: {
			title: `${APP_NAME} API`,
			version: "1",
			description:
				"Team-scoped automation API. Create tokens in Settings → API tokens.",
		},
		servers: [{ url: `${baseUrl}/api/v1` }],
		components: {
			securitySchemes: {
				bearer: { type: "http", scheme: "bearer", bearerFormat: "nbk_…" },
			},
		},
		paths,
	};
}
