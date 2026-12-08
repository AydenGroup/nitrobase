import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { sleep } from "#/libs/async.ts";

/**
 * Restore drill smoke helpers: the throwaway panel database, the panel's
 * first account and its local server, job waits and logs, and inventories
 * of what exists on Docker (to prove the production app is untouched and
 * the drill's copy is gone). See vitest.config.ts for how to run it.
 */

export const P = process.env.SMOKE_PREFIX ?? "drill-smoke";
export const ROOT = `/private/tmp/${P}`;
export const NET = `${P}-net`;
export const DB = `${P}-db`;
export const KEEP = process.env.KEEP === "1";
export const OWNER = {
	email: "owner@drill-smoke.test",
	password: "drill-smoke-password-123",
};

export function sh(
	command: string,
	args: string[],
	options: { input?: string | Buffer; timeout?: number } = {},
): string {
	const result = spawnSync(command, args, {
		input: options.input,
		timeout: options.timeout ?? 600_000,
		maxBuffer: 256 * 1024 * 1024,
	});
	if (result.status !== 0) {
		throw new Error(
			`${command} ${args.slice(0, 6).join(" ")} failed (${result.status}): ${result.stderr?.toString() || result.error}`,
		);
	}
	return result.stdout.toString().trim();
}

export const docker = (args: string[], options?: { input?: string }) =>
	sh("docker", args, options);

/** A throwaway Postgres 16 for the panel, with the real migrations. */
export async function startPanelDatabase(): Promise<void> {
	spawnSync("docker", ["rm", "-f", DB]);
	docker([
		"run",
		"-d",
		"--name",
		DB,
		"--network",
		NET,
		"--label",
		`${P}=1`,
		"-e",
		"POSTGRES_USER=nitrobase",
		"-e",
		"POSTGRES_PASSWORD=smoke",
		"-e",
		"POSTGRES_DB=nitrobase",
		"postgres:16-alpine",
	]);
	for (let attempt = 0; attempt < 60; attempt++) {
		const ready = spawnSync("docker", [
			"exec",
			DB,
			"psql",
			"-U",
			"nitrobase",
			"-d",
			"nitrobase",
			"-Atc",
			"select 1",
		]);
		if (ready.status === 0) break;
		await sleep(1000);
	}
	const { drizzle } = await import("drizzle-orm/node-postgres");
	const { migrate } = await import("drizzle-orm/node-postgres/migrator");
	const { Pool } = await import("pg");
	const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
	try {
		await migrate(drizzle(pool), { migrationsFolder: "./drizzle" });
	} finally {
		await pool.end();
	}
}

/**
 * The panel's first account (real registration: instance admin, personal
 * team, default local server) and that server made usable.
 *
 * Faked: the server's bootstrap. The real one installs packages and Docker
 * and starts Traefik on ports 80/443 of this machine, which the smoke must
 * not do on a shared Docker. Instead it does the parts deploys rely on:
 * the shared app network exists (run.sh creates it), the managed folders
 * exist, the root is claimed for this instance (the real claim script)
 * and the row is marked ready. No Traefik runs: routes are written as
 * files nobody serves, health checks reach the app on the network.
 */
export async function seedPanel() {
	const { checkInstanceIdentity, requireInstanceId } = await import(
		"#/features/settings/instance-identity.server.ts"
	);
	const { createUser } = await import("#/features/auth/auth.server.ts");
	const { memberActor } = await import(
		"#/features/teams/membership.server.ts"
	);
	const { db } = await import("#/db/index.ts");
	const { servers } = await import("#/db/schema/server.ts");
	const { teamMembers } = await import("#/db/schema/teams.ts");
	const { eq } = await import("drizzle-orm");
	const { getExecutor } = await import("#/features/servers/servers.server.ts");
	const { claimServerScript } = await import(
		"#/server/services/ownership.ts"
	);
	const { hostPaths } = await import("#/config/server.ts");
	const { createDestination } = await import(
		"#/features/backups/destinations.server.ts"
	);

	// Instance identity: the real boot check (marker + database id).
	if (await checkInstanceIdentity()) {
		throw new Error("instance identity check paused the panel");
	}
	const instanceId = await requireInstanceId();
	const user = await createUser(
		{
			firstName: "Drill",
			lastName: "Smoke",
			email: OWNER.email,
			password: OWNER.password,
			setupToken: process.env.SETUP_TOKEN,
		} as never,
		undefined,
	);
	const [membership] = await db
		.select({ teamId: teamMembers.teamId })
		.from(teamMembers)
		.where(eq(teamMembers.userId, user.id));
	const actor = await memberActor(user.id, membership.teamId);
	if (!actor) throw new Error("no owner actor");
	const [server] = await db
		.select()
		.from(servers)
		.where(eq(servers.teamId, actor.teamId));

	const paths = hostPaths();
	for (const dir of [paths.traefikDynamic, paths.acmeDir, paths.apps]) {
		mkdirSync(dir, { recursive: true });
	}
	const executor = await getExecutor(server);
	try {
		const claimed = await executor.exec(
			claimServerScript(paths.root, paths.apps, [], instanceId),
		);
		if (claimed.exitCode !== 0) throw new Error(claimed.stderr);
	} finally {
		executor.close();
	}
	const [ready] = await db
		.update(servers)
		.set({
			status: "ready",
			os: sh("sh", ["-c", "uname -sr"]),
			dockerVersion: docker(["version", "--format", "{{.Server.Version}}"]),
		})
		.where(eq(servers.id, server.id))
		.returning();

	mkdirSync(`${ROOT}/backups`, { recursive: true });
	const destination = await createDestination(actor, {
		name: "Smoke server folder",
		type: "local",
		config: { path: "smoke" },
	});
	return { actor, server: ready, destination, instanceId };
}

/** Wait for a job and fail with its log when it did not succeed. */
export async function waitJob(deploymentId: string): Promise<void> {
	const { waitForJob } = await import(
		"#/features/deployments/deployments.server.ts"
	);
	const status = await waitForJob(deploymentId, 2000);
	if (status !== "success") {
		throw new Error(`job ${deploymentId} ${status}:\n${await jobLog(deploymentId)}`);
	}
}

/** A job's log in the source language (events rendered like the UI). */
export async function jobLog(deploymentId: string): Promise<string> {
	const { db } = await import("#/db/index.ts");
	const { deploymentLogs, deployments } = await import(
		"#/db/schema/server.ts"
	);
	const { asc, eq } = await import("drizzle-orm");
	const [job] = await db
		.select({
			status: deployments.status,
			error: deployments.errorMessage,
		})
		.from(deployments)
		.where(eq(deployments.id, deploymentId));
	const lines = await db
		.select({ line: deploymentLogs.line })
		.from(deploymentLogs)
		.where(eq(deploymentLogs.deploymentId, deploymentId))
		.orderBy(asc(deploymentLogs.seq));
	return [
		...lines.map((row) => row.line),
		`== ${job?.status}: ${job?.error ?? ""}`,
	].join("\n");
}

/** Containers of a compose project: id, start time, state, health. */
export function projectContainers(project: string) {
	const ids = docker([
		"ps",
		"-aq",
		"--filter",
		`label=com.docker.compose.project=${project}`,
	])
		.split("\n")
		.filter(Boolean);
	if (ids.length === 0) return [];
	const inspected = JSON.parse(docker(["inspect", ...ids])) as {
		Id: string;
		Name: string;
		State: {
			Status: string;
			StartedAt: string;
			Health?: { Status: string };
		};
	}[];
	return inspected
		.map((item) => ({
			id: item.Id,
			name: item.Name.replace(/^\//, ""),
			status: item.State.Status,
			startedAt: item.State.StartedAt,
			health: item.State.Health?.Status ?? null,
		}))
		.sort((a, b) => a.name.localeCompare(b.name));
}

export function projectResources(project: string) {
	const list = (kind: "volume" | "network") =>
		docker([
			kind,
			"ls",
			"-q",
			"--filter",
			`label=com.docker.compose.project=${project}`,
		])
			.split("\n")
			.filter(Boolean)
			.sort();
	return {
		containers: projectContainers(project).map((item) => item.name),
		volumes: list("volume"),
		networks: list("network"),
	};
}

/** sha256 of every file under `dir` (paths and bytes), read in a container. */
export function treeDigest(dir: string): string {
	return docker([
		"run",
		"--rm",
		"--network",
		"none",
		"-v",
		`${dir}:/d:ro`,
		"alpine:3.22",
		"sh",
		"-c",
		"cd /d && find . -type f | sort | xargs -r sha256sum | sha256sum",
	]);
}

/** sha256 of a named volume's files (read-only). */
export function volumeDigest(volume: string): string {
	return treeDigest(volume);
}

/** Containers still labelled with the smoke's instance id. */
export async function instanceContainers(instanceId: string): Promise<string[]> {
	const { OWNER_LABEL } = await import("#/server/services/ownership.ts");
	return docker([
		"ps",
		"-a",
		"--format",
		"{{.Names}}",
		"--filter",
		`label=${OWNER_LABEL}=${instanceId}`,
	])
		.split("\n")
		.filter(Boolean)
		.sort();
}

/** Remove what the smoke created (never anything else). */
export async function removeEverything(projects: string[]): Promise<void> {
	for (const project of projects) {
		spawnSync("docker", [
			"compose",
			"-p",
			project,
			"down",
			"--volumes",
			"--remove-orphans",
		]);
	}
	spawnSync("docker", ["rm", "-f", DB]);
	spawnSync("docker", ["image", "rm", `${P}-tools:2`]);
	if (existsSync(ROOT)) {
		// Files written by containers as root: removed from a container.
		spawnSync("docker", [
			"run",
			"--rm",
			"-v",
			`${ROOT}:/r`,
			"alpine:3.22",
			"sh",
			"-c",
			"rm -rf /r/* /r/.[!.]* 2>/dev/null; true",
		]);
		// The folder itself is the runner's mount point: run.sh removes it.
	}
}
