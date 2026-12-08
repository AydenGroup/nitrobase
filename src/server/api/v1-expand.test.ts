import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type Permission,
	presetPermissions,
	tokenPresets,
	withImplied,
} from "#/config/permissions.ts";
import type { Actor } from "#/features/auth/access.ts";

/**
 * Expanded `/api/v1` and `/api/mcp` surface (42 routes across Env/Ports,
 * Domains, Git apps and Standalone databases): route matching, OpenAPI 3.1,
 * MCP tool generation/annotations, permission gates, convenience defaults
 * and secret-masking invariants.
 */

const calls = vi.hoisted(() => [] as { fn: string; args: unknown[] }[]);
const state = vi.hoisted(() => ({
	preflightOk: true,
	domains: [
		{
			id: "00000000-0000-4000-8000-000000000010",
			host: "blog.sslip.io",
			service: "web",
			port: 3000,
			primary: true,
		},
	] as Array<{
		id: string;
		host: string;
		service: string;
		port: number;
		primary: boolean;
	}>,
	dbEngine: "valkey" as "postgres" | "valkey",
	tokens: new Map<string, Permission[]>(),
}));

const SECRET = "top-secret-password-value";
const APP_ID = "00000000-0000-4000-8000-000000000001";
const SERVER_ID = "00000000-0000-4000-8000-000000000002";
const DB_ID = "00000000-0000-4000-8000-000000000003";
const DOMAIN_ID = "00000000-0000-4000-8000-000000000004";
const LINK_ID = "00000000-0000-4000-8000-000000000005";
const RELEASE_ID = "00000000-0000-4000-8000-000000000006";
const CRED_ID = "00000000-0000-4000-8000-000000000007";
const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

const record =
	(fn: string, result: unknown = null) =>
	async (...args: unknown[]) => {
		calls.push({ fn, args });
		return typeof result === "function" ? result(...args) : result;
	};

vi.mock("#/config/server.ts", async (importOriginal) => ({
	...(await importOriginal<object>()),
	appBaseUrl: () => null,
	getConfig: () => ({ API_RATE_LIMIT: 10_000, API_RATE_WINDOW_MS: 60_000 }),
}));
vi.mock("#/server/services/request-info.ts", () => ({
	currentRequestInfo: () => ({ ip: "203.0.113.7" }),
}));
vi.mock("#/server/services/audit.ts", () => ({ audit: () => {} }));

vi.mock("#/features/tokens/tokens.server.ts", () => ({
	tokenPublicPart: (token: string) =>
		token.startsWith("nbk_") ? token.slice(0, 8) : null,
	authenticateToken: async (bearer: string): Promise<Actor | null> => {
		const granted = state.tokens.get(bearer);
		if (!granted) return null;
		return {
			userId: "u-1",
			teamId: "t-1",
			role: null,
			permissions: new Set(withImplied(granted)),
			instanceAdmin: false,
			via: "token",
			tokenId: bearer,
		};
	},
}));

vi.mock("#/features/apps/app-jobs.server.ts", () => ({
	startAppAction: record("startAppAction", { deploymentId: "job-action" }),
	createAndDeployApp: record("createAndDeployApp", {
		appId: APP_ID,
		deploymentId: "job-create",
	}),
	rotateAppVariable: record("rotateAppVariable", {
		deploymentId: "job-rotate",
	}),
	rerunRotateHook: record("rerunRotateHook", {
		deploymentId: "job-rotate-hook",
	}),
	updateServiceEnv: record("updateServiceEnv", {
		deploymentId: "job-service-env",
	}),
}));

vi.mock("#/features/apps/apps.server.ts", () => ({
	getAppOverview: record("getAppOverview", { id: APP_ID }),
	listApps: record("listApps", []),
	listAppDeployments: record("listAppDeployments", []),
	getAppRow: record("getAppRow", async (_actor: unknown, appId: string) => ({
		id: appId,
	})),
	listAppDomains: record("listAppDomains", () => state.domains),
	getAppEnvForApi: record("getAppEnvForApi", {
		text: "PUBLIC='ok'\nDB_PASS='••••••••'",
		variables: [],
		needsRedeploy: false,
		version: "v1",
	}),
	updateAppEnvForApi: record("updateAppEnvForApi", {
		text: "PUBLIC='updated'\nDB_PASS='••••••••'",
		variables: [],
		needsRedeploy: true,
		version: "v2",
		kept: [],
		changed: ["PUBLIC"],
	}),
	// Must never be called by API routes.
	revealAppEnv: record("revealAppEnv", `DB_PASS=${SECRET}`),
	listServiceEnv: record("listServiceEnv", {
		names: ["OPENAI_API_KEY"],
		applied: true,
	}),
	setPublishedPorts: record("setPublishedPorts", undefined),
}));

vi.mock("#/features/apps/domains.server.ts", () => ({
	listAllDomains: record("listAllDomains", []),
	addDomain: record("addDomain", (_actor: unknown, input: unknown) => ({
		domain: input,
		deploymentId: "job-routes",
		dns: null,
		limitation: null,
	})),
	removeDomain: record("removeDomain", { deploymentId: "job-routes-rm" }),
	setPrimaryDomain: record("setPrimaryDomain", { limitation: null }),
	checkDomains: record("checkDomains", []),
}));

vi.mock("#/features/apps/logs.server.ts", () => ({
	readAppLogs: record("readAppLogs", {
		service: null,
		tail: 100,
		text: "",
		truncated: false,
	}),
}));

vi.mock("#/features/apps/preflight.server.ts", () => ({
	runPreflight: record("runPreflight", () => ({
		ok: state.preflightOk,
		checks: [],
	})),
}));

vi.mock("#/features/git/git.server.ts", () => ({
	inspectRepository: record("inspectRepository", {
		commitSha: SHA,
		detection: { builder: "dockerfile", port: 8080 },
	}),
	createGitCredential: record(
		"createGitCredential",
		(_actor: unknown, input: { kind: string; username?: string }) => ({
			id: CRED_ID,
			kind: input.kind,
			publicKey:
				input.kind === "deploy_key" ? "ssh-ed25519 AAAAC3Nza..." : null,
			fingerprint: input.kind === "deploy_key" ? "SHA256:abc" : null,
			username: input.username ?? null,
			createdAt: new Date("2026-01-01T00:00:00Z"),
		}),
	),
	getGitApp: record("getGitApp", {
		buildSecretNames: ["NPM_TOKEN"],
		webhook: { enabled: true, path: "/api/hooks/git/h1", providers: [] },
	}),
	listReleases: record("listReleases", []),
	listDeliveries: record("listDeliveries", []),
	deployCommit: record("deployCommit", { deploymentId: "job-git-deploy" }),
	rollbackToRelease: record("rollbackToRelease", {
		deploymentId: "job-git-rollback",
	}),
	updateGitSource: record("updateGitSource", undefined),
	updateBuildSettings: record("updateBuildSettings", undefined),
	editBuildSecrets: record("editBuildSecrets", ["NPM_TOKEN", "SENTRY_TOKEN"]),
	setWebhookEnabled: record("setWebhookEnabled", undefined),
	rotateWebhookSecret: record("rotateWebhookSecret", "/api/hooks/git/h2"),
	// Must never be exposed on API/MCP.
	revealWebhookSecret: record("revealWebhookSecret", SECRET),
}));

vi.mock("#/features/databases/databases.server.ts", () => ({
	listDatabases: record("listDatabases", []),
	getDatabaseOverview: record("getDatabaseOverview", () => ({
		id: DB_ID,
		name: "Cache",
		engine: state.dbEngine,
		tag: state.dbEngine === "valkey" ? "9.1.2" : "18.6",
		internal: {
			host: "db",
			port: 6379,
			url: "redis://db:6379",
			command: "cli",
		},
		external: null,
		links: [],
		upgradeTargets: [],
		sizeBytes: null,
	})),
	databaseSize: record("databaseSize", { sizeBytes: 4096 }),
	createDatabase: record("createDatabase", {
		appId: DB_ID,
		deploymentId: "job-db-create",
	}),
	upgradeDatabase: record("upgradeDatabase", {
		deploymentId: "job-db-upgrade",
	}),
	listAppDatabaseLinks: record("listAppDatabaseLinks", []),
	linkDatabase: record(
		"linkDatabase",
		async (actor: Actor, input: { username?: string }) => {
			if (!input.username) {
				const { assertCanAccess } = await import("#/features/auth/access.ts");
				assertCanAccess(actor, "database.write");
			}
			return { linkId: LINK_ID, deploymentId: "job-db-link" };
		},
	),
	unlinkDatabase: record("unlinkDatabase", { deploymentId: "job-db-unlink" }),
	runConsole: record("runConsole", {
		kind: "grid",
		columns: ["ok"],
		rows: [["1"]],
		text: "",
		truncated: false,
		error: null,
		durationMs: 4,
	}),
	listDatabaseUsers: record("listDatabaseUsers", { databases: [], users: [] }),
	createManagedDatabase: record("createManagedDatabase", undefined),
	createManagedUser: record("createManagedUser", {
		password: "generated-once",
	}),
	grantDatabase: record("grantDatabase", undefined),
	dropManaged: record("dropManaged", undefined),
	// Must never be exposed on API/MCP.
	revealDatabaseConnection: record("revealDatabaseConnection", {
		url: `postgres://app:${SECRET}@db:5432/app`,
		password: SECRET,
	}),
}));

vi.mock("#/features/backups/jobs.server.ts", () => ({
	startAppBackup: record("startAppBackup", { deploymentId: "job-backup" }),
}));
vi.mock("#/features/backups/backups.server.ts", () => ({
	listBackups: record("listBackups", []),
}));
vi.mock("#/features/backups/destinations.server.ts", () => ({
	listDestinations: record("listDestinations", []),
}));
vi.mock("#/features/deployments/jobs.server.ts", () => ({
	listJobs: record("listJobs", []),
}));
vi.mock("#/features/deployments/stream.server.ts", () => ({
	deploymentStreamResponse: async () => new Response(null),
}));
vi.mock("#/features/monitoring/monitoring.server.ts", () => ({
	serverHistory: record("serverHistory", { points: [] }),
}));
vi.mock("#/features/servers/servers.server.ts", () => ({
	getDeployment: record("getDeployment", null),
	getServer: record("getServer", { id: SERVER_ID }),
	listServers: record("listServers", []),
	listServerSummaries: record("listServerSummaries", {
		servers: [],
		thresholds: {},
	}),
}));
vi.mock("#/features/templates/templates.server.ts", () => ({
	getTemplateManifest: async () => ({ source: { type: "github" } }),
	listTemplates: record("listTemplates", []),
	getTemplateVersions: record("getTemplateVersions", {
		versions: [],
		defaultRef: null,
	}),
}));

const { apiRoutes, matchApiRoute, openApiDocument } = await import("./v1");
const { handleApiRequest } = await import("./v1-handler");
const { handleMcpRequest, mcpTools, mcpToolName } = await import("./mcp");
const { databaseEngines } = await import("#/config/database-engines.ts");

const actor = { userId: "u-1", teamId: "t-1" } as never;

async function rest(
	token: string,
	method: string,
	path: string,
	body?: unknown,
	headers: Record<string, string> = {},
): Promise<{ status: number; json: unknown }> {
	const response = await handleApiRequest(
		new Request(`http://panel.test/api/v1${path}`, {
			method,
			headers: { authorization: `Bearer ${token}`, ...headers },
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
		path.slice(1),
	);
	return { status: response.status, json: await response.json() };
}

async function mcpClient(token: string) {
	const transport = new StreamableHTTPClientTransport(
		new URL("http://panel.test/api/mcp"),
		{
			requestInit: { headers: { authorization: `Bearer ${token}` } },
			fetch: (input, init) => handleMcpRequest(new Request(input, init)),
		},
	);
	const client = new Client({ name: "vitest", version: "1" });
	await client.connect(transport);
	return client;
}

const newRoutes: readonly [string, "GET" | "POST", string, Permission][] = [
	// Env, service secrets & ports (6)
	["updateAppEnv", "POST", `/apps/${APP_ID}/env`, "app.env.edit"],
	["rotateAppVariable", "POST", `/apps/${APP_ID}/env/rotate`, "app.env.edit"],
	[
		"rerunAppRotateHook",
		"POST",
		`/apps/${APP_ID}/env/rotate-hook`,
		"app.env.edit",
	],
	[
		"getAppServiceEnv",
		"GET",
		`/apps/${APP_ID}/services/functions/env`,
		"app.view",
	],
	[
		"updateAppServiceEnv",
		"POST",
		`/apps/${APP_ID}/services/functions/env`,
		"app.env.edit",
	],
	["setAppPorts", "POST", `/apps/${APP_ID}/ports`, "app.env.edit"],

	// Domains (5)
	["listDomains", "GET", "/domains", "app.view"],
	["addAppDomain", "POST", `/apps/${APP_ID}/domains`, "domain.manage"],
	[
		"removeAppDomain",
		"POST",
		`/apps/${APP_ID}/domains/${DOMAIN_ID}/remove`,
		"domain.manage",
	],
	[
		"setPrimaryAppDomain",
		"POST",
		`/apps/${APP_ID}/domains/${DOMAIN_ID}/primary`,
		"domain.manage",
	],
	["checkAppDomains", "POST", `/apps/${APP_ID}/domains/check`, "app.view"],

	// Git apps (15)
	["inspectGitRepo", "POST", "/git/inspect", "app.deploy"],
	["createGitDeployKey", "POST", "/git/credentials/deploy-key", "app.deploy"],
	["createGitToken", "POST", "/git/credentials/token", "app.deploy"],
	["preflightGitApp", "POST", "/git/apps/preflight", "app.deploy"],
	["createGitApp", "POST", "/git/apps", "app.deploy"],
	["getGitApp", "GET", `/apps/${APP_ID}/git`, "app.view"],
	["listGitReleases", "GET", `/apps/${APP_ID}/git/releases`, "app.view"],
	["listGitDeliveries", "GET", `/apps/${APP_ID}/git/deliveries`, "app.view"],
	["deployGitCommit", "POST", `/apps/${APP_ID}/git/deploy`, "app.deploy"],
	["rollbackGitRelease", "POST", `/apps/${APP_ID}/git/rollback`, "app.deploy"],
	[
		"updateGitSource",
		"POST",
		`/apps/${APP_ID}/git/source`,
		"app.source.manage",
	],
	["updateGitBuild", "POST", `/apps/${APP_ID}/git/build`, "app.source.manage"],
	[
		"updateGitBuildSecrets",
		"POST",
		`/apps/${APP_ID}/git/build-secrets`,
		"app.source.manage",
	],
	["setGitWebhook", "POST", `/apps/${APP_ID}/git/webhook`, "app.source.manage"],
	[
		"rotateGitWebhook",
		"POST",
		`/apps/${APP_ID}/git/webhook/rotate`,
		"app.source.manage",
	],

	// Databases (16)
	["listDatabaseEngines", "GET", "/databases/engines", "database.view"],
	["listDatabases", "GET", "/databases", "database.view"],
	["getDatabase", "GET", `/databases/${DB_ID}`, "database.view"],
	["getDatabaseSize", "GET", `/databases/${DB_ID}/size`, "database.view"],
	["createDatabase", "POST", "/databases", "database.manage"],
	["upgradeDatabase", "POST", `/databases/${DB_ID}/upgrade`, "database.manage"],
	["listAppDatabaseLinks", "GET", `/apps/${APP_ID}/databases`, "app.view"],
	["linkDatabase", "POST", `/databases/${DB_ID}/links`, "database.manage"],
	[
		"unlinkDatabase",
		"POST",
		`/databases/links/${LINK_ID}/unlink`,
		"database.manage",
	],
	["queryDatabase", "POST", `/databases/${DB_ID}/query`, "database.manage"],
	["executeDatabase", "POST", `/databases/${DB_ID}/execute`, "database.write"],
	[
		"listDatabaseUsers",
		"POST",
		`/databases/${DB_ID}/users/list`,
		"database.manage",
	],
	[
		"createManagedDatabase",
		"POST",
		`/databases/${DB_ID}/databases`,
		"database.manage",
	],
	["createManagedUser", "POST", `/databases/${DB_ID}/users`, "database.write"],
	["grantDatabaseUser", "POST", `/databases/${DB_ID}/grants`, "database.write"],
	["dropDatabaseItem", "POST", `/databases/${DB_ID}/drop`, "database.write"],
];

beforeEach(() => {
	calls.length = 0;
	state.preflightOk = true;
	state.dbEngine = "valkey";
	state.domains = [
		{
			id: DOMAIN_ID,
			host: "blog.sslip.io",
			service: "web",
			port: 3000,
			primary: true,
		},
	];
	state.tokens.clear();
	const readOnlyPreset = tokenPresets.find((p) => p.id === "agent-read-only");
	const operatorPreset = tokenPresets.find((p) => p.id === "agent-operator");
	if (readOnlyPreset) {
		state.tokens.set("nbk_readonly", presetPermissions(readOnlyPreset));
	}
	if (operatorPreset) {
		state.tokens.set("nbk_operator", presetPermissions(operatorPreset));
	}
	state.tokens.set("nbk_db_manage", ["database.manage", "app.env.edit"]);
});

describe("expanded REST & MCP registry (42 new routes)", () => {
	it("registers 69 REST operations and 68 MCP tools with valid OpenAPI 3.1 schemas", () => {
		expect(newRoutes).toHaveLength(42);
		expect(apiRoutes).toHaveLength(69);
		const tools = mcpTools();
		expect(tools).toHaveLength(68);
		const doc = openApiDocument("https://panel.example.com") as {
			paths: Record<string, Record<string, Record<string, unknown>>>;
		};
		expect(Object.keys(doc.paths).length).toBeGreaterThanOrEqual(45);
	});

	it.each(
		newRoutes,
	)("%s matches %s %s with permission %s and exposes an MCP tool", (routeId, method, path, permission) => {
		const matched = matchApiRoute(method, path);
		expect(matched).not.toBeNull();
		expect(matched).not.toBe("method");
		if (!matched || matched === "method") return;
		expect(matched.route.id).toBe(routeId);
		expect(matched.route.permission).toBe(permission);

		const doc = openApiDocument("https://panel.example.com") as {
			paths: Record<string, Record<string, Record<string, unknown>>>;
		};
		const op = doc.paths[matched.route.path]?.[method.toLowerCase()];
		expect(op?.operationId).toBe(routeId);
		expect(op?.["x-permission"]).toBe(permission);

		const tool = mcpTools().find((item) => item.name === mcpToolName(routeId));
		expect(tool).toBeDefined();
	});

	it("never exposes secret-reveal or destructive infrastructure permissions on API/MCP", () => {
		const forbiddenPermissions: Permission[] = [
			"app.env.reveal",
			"database.credentials.reveal",
			"ssh_key.reveal",
			"app.delete",
			"app.move",
			"backup.restore",
			"backup.download",
			"backup.delete",
			"server.manage",
			"server.terminal",
			"app.terminal",
			"tokens.manage",
			"members.manage",
			"team.manage",
		];
		for (const route of apiRoutes) {
			expect(forbiddenPermissions).not.toContain(route.permission);
		}
		const operator = state.tokens.get("nbk_operator") ?? [];
		for (const perm of forbiddenPermissions) {
			expect(operator).not.toContain(perm);
		}
	});

	it("exposes restore drills: start (not destructive), list and get (read-only)", () => {
		const routes = new Map(apiRoutes.map((route) => [route.id, route]));
		expect(routes.get("startBackupDrill")).toMatchObject({
			method: "POST",
			path: "/backups/{backupId}/drills",
			permission: "backup.drill",
		});
		expect(routes.get("listBackupDrills")).toMatchObject({
			method: "GET",
			path: "/apps/{appId}/drills",
			permission: "backup.view",
		});
		expect(routes.get("getBackupDrill")).toMatchObject({
			method: "GET",
			path: "/drills/{drillId}",
			permission: "backup.view",
		});
		const byName = new Map(mcpTools().map((tool) => [tool.name, tool]));
		expect(byName.get("start_backup_drill")?.annotations).toMatchObject({
			readOnlyHint: false,
			destructiveHint: false,
		});
		expect(byName.get("list_backup_drills")?.annotations).toEqual({
			readOnlyHint: true,
		});
		expect(byName.get("get_backup_drill")?.annotations).toEqual({
			readOnlyHint: true,
		});
	});

	it("marks read-only probes vs destructive writes accurately in MCP hints", () => {
		const byName = new Map(mcpTools().map((tool) => [tool.name, tool]));
		for (const readOnlyName of [
			"check_app_domains",
			"inspect_git_repo",
			"preflight_git_app",
			"query_database",
			"list_database_users",
			"list_database_engines",
			"get_app_service_env",
		]) {
			expect(byName.get(readOnlyName)?.annotations).toEqual({
				readOnlyHint: true,
			});
		}
		expect(byName.get("execute_database")?.annotations).toMatchObject({
			readOnlyHint: false,
			destructiveHint: true,
		});
		expect(byName.get("drop_database_item")?.annotations).toMatchObject({
			readOnlyHint: false,
			destructiveHint: true,
		});
		expect(byName.get("create_database")?.annotations).toMatchObject({
			readOnlyHint: false,
			destructiveHint: false,
		});
		expect(byName.get("add_app_domain")?.annotations).toMatchObject({
			readOnlyHint: false,
			destructiveHint: false,
		});
		expect(byName.get("set_git_webhook")?.annotations).toMatchObject({
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: true,
		});
	});
});

describe("handlers, defaults & secret-masking invariants", () => {
	it("updates app env through updateAppEnvForApi (masked), never revealAppEnv", async () => {
		const res = await rest("nbk_operator", "POST", `/apps/${APP_ID}/env`, {
			set: { PUBLIC: "updated" },
			version: "v1",
		});
		expect(res.status).toBe(200);
		expect(JSON.stringify(res.json)).not.toContain(SECRET);
		expect(calls.map((c) => c.fn)).toEqual(["updateAppEnvForApi"]);
		expect(calls[0]?.args[1]).toBe(APP_ID);
		expect(calls[0]?.args[2]).toEqual({
			set: { PUBLIC: "updated" },
			remove: [],
			reset: [],
			version: "v1",
		});
	});

	it("handles rotate, rerun rotate hook, service env and host ports", async () => {
		await rest("nbk_operator", "POST", `/apps/${APP_ID}/env/rotate`, {
			name: "JWT_SECRET",
			backupFirst: true,
			runRotateHook: false,
		});
		await rest("nbk_operator", "POST", `/apps/${APP_ID}/env/rotate-hook`, {
			name: "JWT_SECRET",
		});
		await rest("nbk_readonly", "GET", `/apps/${APP_ID}/services/functions/env`);
		await rest(
			"nbk_operator",
			"POST",
			`/apps/${APP_ID}/services/functions/env`,
			{
				set: { OPENAI_API_KEY: "sk-test" },
				remove: ["OLD_KEY"],
			},
		);
		await rest("nbk_operator", "POST", `/apps/${APP_ID}/ports`, {
			ports: { db: 5432 },
			loopback: ["db"],
			acknowledged: true,
		});

		expect(calls.map((c) => c.fn)).toEqual([
			"rotateAppVariable",
			"rerunRotateHook",
			"listServiceEnv",
			"updateServiceEnv",
			"setPublishedPorts",
		]);
		expect(calls[0]?.args.slice(1)).toEqual([
			APP_ID,
			"JWT_SECRET",
			{ backupFirst: true, runRotateHook: false },
		]);
		expect(calls[4]?.args.slice(1)).toEqual([APP_ID, { db: 5432 }, ["db"]]);
	});

	it("resolves primary domain service/port when omitted on addAppDomain, and refuses domainless apps", async () => {
		const auto = await rest("nbk_operator", "POST", `/apps/${APP_ID}/domains`, {
			host: "api.example.com",
		});
		expect(auto.status).toBe(200);
		expect(calls.at(-1)).toEqual({
			fn: "addDomain",
			args: [
				expect.objectContaining({ gate: "domain.manage" }),
				{
					appId: APP_ID,
					host: "api.example.com",
					service: "web",
					port: 3000,
					https: true,
					viaTunnel: false,
				},
			],
		});

		calls.length = 0;
		const explicit = await rest(
			"nbk_operator",
			"POST",
			`/apps/${APP_ID}/domains`,
			{
				host: "studio.example.com",
				service: "kong",
				port: 8000,
				https: false,
				viaTunnel: true,
			},
		);
		expect(explicit.status).toBe(200);
		// Explicit service & port do not need to look up existing domains first.
		expect(calls.map((c) => c.fn)).toEqual(["addDomain"]);

		state.domains = [];
		const noDomains = await rest(
			"nbk_operator",
			"POST",
			`/apps/${APP_ID}/domains`,
			{ host: "db.example.com" },
		);
		expect(noDomains.status).toBe(400);
		expect(noDomains.json).toMatchObject({ error: "APP_NO_PRIMARY_DOMAIN" });
	});

	it("lists database engines as plain localized DTOs without colliding with getDatabase", async () => {
		const en = await rest("nbk_readonly", "GET", "/databases/engines");
		expect(en.status).toBe(200);
		const engines = en.json as Array<{
			id: string;
			defaultVersion: string;
			description: unknown;
		}>;
		const pg = engines.find((e) => e.id === "postgres");
		expect(pg?.defaultVersion).toBe(databaseEngines.postgres.defaultVersion);
		expect(typeof pg?.description).toBe("string");

		const viRes = await rest(
			"nbk_readonly",
			"GET",
			"/databases/engines",
			undefined,
			{ "accept-language": "vi" },
		);
		const viPg = (
			viRes.json as Array<{ id: string; description: string }>
		).find((e) => e.id === "postgres");
		expect(viPg?.description).toBeTruthy();
		expect(viPg?.description).not.toBe(pg?.description);

		const one = await rest("nbk_readonly", "GET", `/databases/${DB_ID}`);
		expect(one.status).toBe(200);
		expect(calls.at(-1)?.fn).toBe("getDatabaseOverview");
	});

	it("defaults database version on createDatabase and urlEnv on linkDatabase", async () => {
		const created = await rest("nbk_operator", "POST", "/databases", {
			serverId: SERVER_ID,
			name: "Main Postgres",
			engine: "postgres",
		});
		expect(created.status).toBe(200);
		expect(calls.at(-1)).toEqual({
			fn: "createDatabase",
			args: [
				expect.objectContaining({ gate: "database.manage" }),
				{
					serverId: SERVER_ID,
					name: "Main Postgres",
					engine: "postgres",
					version: databaseEngines.postgres.defaultVersion,
					user: undefined,
					database: undefined,
					memoryMb: undefined,
				},
			],
		});

		// Valkey default URL env is REDIS_URL.
		state.dbEngine = "valkey";
		const linked = await rest(
			"nbk_operator",
			"POST",
			`/databases/${DB_ID}/links`,
			{
				appId: APP_ID,
				parts: { host: "CACHE_HOST" },
			},
		);
		expect(linked.status).toBe(200);
		expect(calls.at(-1)).toEqual({
			fn: "linkDatabase",
			args: [
				expect.objectContaining({ gate: "database.manage" }),
				{
					databaseId: DB_ID,
					appId: APP_ID,
					urlEnv: "REDIS_URL",
					parts: { host: "CACHE_HOST" },
					database: undefined,
					username: undefined,
					password: undefined,
					redeploy: true,
				},
			],
		});
	});

	it("separates read-only queryDatabase from write executeDatabase and enforces database.write on main-login links", async () => {
		const q = await rest("nbk_db_manage", "POST", `/databases/${DB_ID}/query`, {
			input: "SELECT 1",
		});
		expect(q.status).toBe(200);
		expect(calls.at(-1)?.args[1]).toEqual({
			databaseId: DB_ID,
			input: "SELECT 1",
			database: undefined,
			write: false,
		});

		// Token without database.write is blocked from executeDatabase at the gate.
		const deniedExec = await rest(
			"nbk_db_manage",
			"POST",
			`/databases/${DB_ID}/execute`,
			{ input: "DELETE FROM items" },
		);
		expect(deniedExec.status).toBe(403);
		expect(deniedExec.json).toMatchObject({
			error: "forbidden",
			permission: "database.write",
		});

		// Linking with the main superuser login (no username) requires database.write.
		const deniedMainLink = await rest(
			"nbk_db_manage",
			"POST",
			`/databases/${DB_ID}/links`,
			{ appId: APP_ID, urlEnv: "REDIS_URL" },
		);
		expect(deniedMainLink.status).toBe(403);
		expect(deniedMainLink.json).toMatchObject({ error: "FORBIDDEN" });

		// Linking with a dedicated login succeeds with database.manage alone.
		const dedicatedLink = await rest(
			"nbk_db_manage",
			"POST",
			`/databases/${DB_ID}/links`,
			{
				appId: APP_ID,
				urlEnv: "DATABASE_URL",
				username: "app_reader",
				password: "secret-password",
			},
		);
		expect(dedicatedLink.status).toBe(200);

		// Operator token has database.write, so executeDatabase passes with write: true.
		const allowedExec = await rest(
			"nbk_operator",
			"POST",
			`/databases/${DB_ID}/execute`,
			{ input: "CREATE TABLE t (id int)", database: "app" },
		);
		expect(allowedExec.status).toBe(200);
		expect(calls.at(-1)?.args[1]).toEqual({
			databaseId: DB_ID,
			input: "CREATE TABLE t (id int)",
			database: "app",
			write: true,
		});
	});

	it("runs pre-flight before createGitApp and supports full git lifecycle routes", async () => {
		const gitBody = {
			serverId: SERVER_ID,
			name: "API Service",
			git: {
				source: {
					repoUrl: "https://github.com/example/service.git",
					branch: "main",
				},
				build: {},
				runtime: { port: 8080 },
			},
			acknowledged: true,
		};

		state.preflightOk = false;
		const blocked = await rest("nbk_operator", "POST", "/git/apps", gitBody);
		expect(blocked.status).toBe(200);
		expect(blocked.json).toEqual({ preflight: { ok: false, checks: [] } });
		expect(calls.map((c) => c.fn)).toEqual(["runPreflight"]);

		calls.length = 0;
		state.preflightOk = true;
		const created = await rest("nbk_operator", "POST", "/git/apps", gitBody);
		expect(created.status).toBe(200);
		expect(created.json).toEqual({ appId: APP_ID, deploymentId: "job-create" });
		expect(calls.map((c) => c.fn)).toEqual([
			"runPreflight",
			"createAndDeployApp",
		]);
		expect(calls[1]?.args[1]).toMatchObject({
			templateId: "git",
			serverId: SERVER_ID,
			name: "API Service",
			acknowledged: true,
		});

		calls.length = 0;
		await rest("nbk_operator", "POST", "/git/credentials/deploy-key", {});
		await rest("nbk_operator", "POST", "/git/credentials/token", {
			username: "x-access-token",
			token: "ghp_example",
		});
		await rest("nbk_operator", "POST", `/apps/${APP_ID}/git/deploy`, {
			commitSha: SHA,
		});
		await rest("nbk_operator", "POST", `/apps/${APP_ID}/git/rollback`, {
			releaseId: RELEASE_ID,
		});
		const secretsRes = await rest(
			"nbk_operator",
			"POST",
			`/apps/${APP_ID}/git/build-secrets`,
			{ set: { SENTRY_TOKEN: "sntrys_123" }, remove: [] },
		);
		expect(secretsRes.json).toEqual({
			names: ["NPM_TOKEN", "SENTRY_TOKEN"],
		});
		await rest("nbk_operator", "POST", `/apps/${APP_ID}/git/webhook`, {
			enabled: false,
		});
		await rest("nbk_operator", "POST", `/apps/${APP_ID}/git/webhook/rotate`);

		expect(calls.map((c) => c.fn)).toEqual([
			"createGitCredential",
			"createGitCredential",
			"deployCommit",
			"rollbackToRelease",
			"editBuildSecrets",
			"setWebhookEnabled",
			"rotateWebhookSecret",
		]);
	});

	it("rejects malformed inputs with 400 bad_request before invoking handlers", async () => {
		const badCalls: Array<["GET" | "POST", string, unknown?]> = [
			[
				"POST",
				`/apps/${APP_ID}/ports`,
				{ ports: { db: 5432 }, acknowledged: false },
			],
			[
				"POST",
				`/apps/${APP_ID}/ports`,
				{ ports: { db: 80 }, acknowledged: true },
			],
			["POST", `/apps/${APP_ID}/env`, { set: { "1BAD": "x" }, version: "v1" }],
			["POST", `/apps/${APP_ID}/git/deploy`, { commitSha: "not-a-sha" }],
			["POST", "/git/credentials/token", { username: "bad space", token: "x" }],
			[
				"POST",
				"/databases",
				{ serverId: SERVER_ID, name: "DB", engine: "oracle" },
			],
			[
				"POST",
				`/databases/${DB_ID}/drop`,
				{ kind: "table", name: "x", confirm: "x" },
			],
			["GET", "/databases/not-a-uuid"],
		];
		for (const [method, path, body] of badCalls) {
			const res = await rest("nbk_operator", method, path, body);
			expect(res.status, `${method} ${path}`).toBe(400);
		}
		expect(calls).toEqual([]);
		void actor;
	});
});

describe("end-to-end MCP client workflow", () => {
	it("filters listed tools by token preset and runs multi-step database + git + domain tools", async () => {
		const readClient = await mcpClient("nbk_readonly");
		const readNames = (await readClient.listTools()).tools.map((t) => t.name);
		expect(readNames).toEqual(
			expect.arrayContaining([
				"list_databases",
				"get_database",
				"list_database_engines",
				"list_domains",
				"get_git_app",
				"check_app_domains",
			]),
		);
		expect(readNames).not.toContain("create_database");
		expect(readNames).not.toContain("execute_database");
		expect(readNames).not.toContain("update_app_env");

		const dbManageClient = await mcpClient("nbk_db_manage");
		const dbManageNames = (await dbManageClient.listTools()).tools.map(
			(t) => t.name,
		);
		expect(dbManageNames).toContain("query_database");
		expect(dbManageNames).toContain("create_database");
		expect(dbManageNames).not.toContain("execute_database");
		expect(dbManageNames).not.toContain("drop_database_item");

		const opClient = await mcpClient("nbk_operator");
		const opTools = (await opClient.listTools()).tools;
		expect(opTools).toHaveLength(68);

		const dbCreated = await opClient.callTool({
			name: "create_database",
			arguments: {
				serverId: SERVER_ID,
				name: "App Cache",
				engine: "valkey",
			},
		});
		expect(dbCreated.isError).toBeFalsy();
		expect(dbCreated.structuredContent).toEqual({
			appId: DB_ID,
			deploymentId: "job-db-create",
		});

		const dbLinked = await opClient.callTool({
			name: "link_database",
			arguments: {
				databaseId: DB_ID,
				appId: APP_ID,
			},
		});
		expect(dbLinked.isError).toBeFalsy();
		expect(dbLinked.structuredContent).toEqual({
			linkId: LINK_ID,
			deploymentId: "job-db-link",
		});

		const domainAdded = await opClient.callTool({
			name: "add_app_domain",
			arguments: {
				appId: APP_ID,
				host: "app.example.com",
			},
		});
		expect(domainAdded.isError).toBeFalsy();
		expect(domainAdded.structuredContent).toMatchObject({
			deploymentId: "job-routes",
		});
	});
});
