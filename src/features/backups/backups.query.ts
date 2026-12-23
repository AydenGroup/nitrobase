import { queryOptions } from "@tanstack/react-query";
import type { BACKUP_KINDS, BACKUP_STATUSES } from "#/config/enums.ts";
import { STALE_MS } from "#/config/polling.ts";
import {
	getAppBackupSummaryFn,
	getAppPolicyFn,
	getBackupKeyStatusFn,
	getDrillFn,
	getPanelPolicyFn,
	getSchedulerClockFn,
	listBackupsFn,
	listDestinationsFn,
	listDrillsFn,
} from "./backups.functions";

export const destinationsQueryOptions = queryOptions({
	queryKey: ["backup-destinations"],
	queryFn: async () => await listDestinationsFn(),
	staleTime: STALE_MS.default,
});

export interface BackupFilters {
	appId?: string;
	destinationId?: string;
	status?: (typeof BACKUP_STATUSES)[number];
	kind?: (typeof BACKUP_KINDS)[number];
}

export const backupsQueryOptions = (filters: BackupFilters = {}) =>
	queryOptions({
		queryKey: ["backups", filters],
		queryFn: async () => await listBackupsFn({ data: filters }),
		staleTime: STALE_MS.live,
	});

export const appPolicyQueryOptions = (appId: string) =>
	queryOptions({
		queryKey: ["apps", appId, "backup-policy"],
		queryFn: async () => await getAppPolicyFn({ data: appId }),
		staleTime: STALE_MS.default,
	});

export const panelPolicyQueryOptions = queryOptions({
	queryKey: ["backup-panel-policy"],
	queryFn: async () => await getPanelPolicyFn(),
	staleTime: STALE_MS.default,
});

export const backupKeyStatusQueryOptions = queryOptions({
	queryKey: ["backup-key-status"],
	queryFn: async () => await getBackupKeyStatusFn(),
	staleTime: STALE_MS.default,
});

export const appBackupSummaryQueryOptions = (appId: string) =>
	queryOptions({
		queryKey: ["apps", appId, "backup-summary"],
		queryFn: async () => await getAppBackupSummaryFn({ data: appId }),
		staleTime: STALE_MS.short,
	});

export const drillsQueryOptions = (filters: {
	appId?: string;
	backupId?: string;
}) =>
	queryOptions({
		queryKey: ["backup-drills", filters],
		queryFn: async () => await listDrillsFn({ data: filters }),
		staleTime: STALE_MS.live,
	});

export const drillQueryOptions = (id: string) =>
	queryOptions({
		queryKey: ["backup-drills", "one", id],
		queryFn: async () => await getDrillFn({ data: id }),
		staleTime: STALE_MS.live,
	});

export const schedulerClockQueryOptions = queryOptions({
	queryKey: ["scheduler-clock"],
	queryFn: async () => await getSchedulerClockFn(),
	staleTime: STALE_MS.rare,
});
