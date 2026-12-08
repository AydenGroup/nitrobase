import { linguiTransformerBabelPreset } from "@lingui/vite-plugin";
import babel from "@rolldown/plugin-babel";
import { defineConfig } from "vitest/config";

/**
 * Restore drill smoke test: the real panel code (registration, deploy,
 * backup, restore drill, teardown) against a throwaway panel database and
 * a real Supabase app on this machine's Docker. Panel commands run on
 * Linux, like on a server: run.sh starts this config inside a throwaway
 * runner container (Docker CLI, the Docker socket, the smoke folder at the
 * same path), so do not run it directly on macOS. From the repository root:
 *
 *   scripts/smoke/restore-drill/run.sh
 *
 * Needs Docker with ~6 GB of free memory (Supabase plus the drill's copy
 * of its database), a few GB of image storage, and network access (images,
 * the Supabase template from GitHub). Everything it creates is named
 * <prefix>-* (SMOKE_PREFIX, default drill-smoke) or belongs to the apps it
 * deploys (compose projects supabase-<id>, labelled with the smoke's
 * instance id), and lives under /private/tmp/<prefix>. KEEP=1 keeps it all
 * afterwards (for inspection; the next run starts over).
 */
const prefix = process.env.SMOKE_PREFIX ?? "drill-smoke";
const root = `/private/tmp/${prefix}`;

export default defineConfig({
	resolve: { tsconfigPaths: true },
	plugins: [babel({ presets: [linguiTransformerBabelPreset()] })],
	test: {
		environment: "node",
		include: ["scripts/smoke/restore-drill/*.smoke.ts"],
		fileParallelism: false,
		testTimeout: 90 * 60_000,
		hookTimeout: 60 * 60_000,
		env: {
			SMOKE_PREFIX: prefix,
			KEEP: process.env.KEEP ?? "",
			DATABASE_URL: `postgres://nitrobase:smoke@${prefix}-db:5432/nitrobase`,
			NITROBASE_ROOT: `${root}/root`,
			NITROBASE_NETWORK: `${prefix}-net`,
			// Never the owner's containers or images.
			TRAEFIK_CONTAINER: `${prefix}-traefik`,
			TUNNEL_NETWORK: `${prefix}-tunnel`,
			BACKUP_TOOLS_IMAGE: `${prefix}-tools:2`,
			BACKUP_LOCAL_ROOT: `${root}/backups`,
			INSTANCE_MARKER_FILE: `${root}/instance-id`,
			// The runner is a Linux "host": commands run in it, no nsenter.
			LOCAL_EXEC_MODE: "host",
			SETUP_TOKEN: "drill-smoke-setup-token-0123456789",
			ENCRYPTION_KEY: "smoke-test-encryption-key-0123456789abcdef",
			SESSION_SECRET: "smoke-test-session-secret-0123456789abcdef",
		},
	},
});
