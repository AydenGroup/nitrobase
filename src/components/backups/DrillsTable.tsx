import { useLingui } from "@lingui/react";
import { Anchor, Badge, Group, Text } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { AppJobDrawer } from "#/components/apps/AppJobDrawer";
import { type DataColumn, DataTable } from "#/components/ui/DataTable";
import { StatusBadge } from "#/components/ui/StatusBadge";
import { pollWhile } from "#/config/polling.ts";
import { backupDrillStatuses, isBusy } from "#/config/status.ts";
import { drillsQueryOptions } from "#/features/backups/backups.query.ts";
import type { BackupDrillDTO } from "#/features/backups/schema.ts";
import { formatDate, formatDuration } from "#/libs/intl.ts";
import { DrillResultModal } from "./DrillResultModal";

/** Restore drills of one app, newest first; a row opens its checks. */
export const DrillsTable: React.FC<{ appId: string }> = ({ appId }) => {
	const { i18n } = useLingui();
	const [drillId, setDrillId] = useState<string | null>(null);
	const [job, setJob] = useState<{ id: string; title: string } | null>(null);
	const drills = useQuery({
		...drillsQueryOptions({ appId }),
		refetchInterval: (query) =>
			pollWhile(
				!!query.state.data?.some((row) =>
					isBusy(backupDrillStatuses, row.status),
				),
			),
	});
	const counts = (row: BackupDrillDTO) => ({
		failed: row.checks.filter((check) => check.status === "failed").length,
		total: row.checks.length,
	});
	const columns: DataColumn<BackupDrillDTO>[] = [
		{
			key: "started",
			header: i18n._("Started"),
			sortValue: (row) => new Date(row.startedAt),
			render: (row) => (
				<Anchor size="sm" onClick={() => setDrillId(row.id)}>
					{formatDate(i18n.locale, row.startedAt, {
						dateStyle: "medium",
						timeStyle: "short",
					})}
				</Anchor>
			),
		},
		{
			key: "backup",
			header: i18n._("Backup"),
			render: (row) =>
				row.backupCreatedAt
					? formatDate(i18n.locale, row.backupCreatedAt, {
							dateStyle: "medium",
							timeStyle: "short",
						})
					: "—",
		},
		{
			key: "status",
			header: i18n._("Result"),
			render: (row) => (
				<Group gap={6} wrap="nowrap">
					<StatusBadge meta={backupDrillStatuses[row.status]} size="xs" />
					{row.trigger === "schedule" && (
						<Badge size="xs" variant="outline" color="gray">
							{i18n._("scheduled")}
						</Badge>
					)}
				</Group>
			),
		},
		{
			key: "checks",
			header: i18n._("Checks"),
			hideOnMobile: true,
			render: (row) => {
				const { failed, total } = counts(row);
				return (
					<Text size="sm" c={failed ? "red" : undefined}>
						{failed
							? i18n._("{failed} of {total} failed", { failed, total })
							: i18n._("{count, plural, one {# check} other {# checks}}", {
									count: total,
								})}
					</Text>
				);
			},
		},
		{
			key: "duration",
			header: i18n._("Duration"),
			align: "right",
			hideOnMobile: true,
			render: (row) => formatDuration(i18n.locale, row.durationMs),
		},
	];

	return (
		<>
			<DataTable
				rows={drills.data ?? []}
				loading={drills.isLoading}
				getRowKey={(row) => row.id}
				defaultSort={{ key: "started", direction: "desc" }}
				columns={columns}
				empty={
					<Text c="dimmed" size="sm" p="md">
						{i18n._("No restore drill yet.")}
					</Text>
				}
			/>
			<DrillResultModal
				drillId={drillId}
				onClose={() => setDrillId(null)}
				onViewLog={(id) => {
					setDrillId(null);
					setJob({ id, title: i18n._("Restore drill") });
				}}
			/>
			<AppJobDrawer
				job={job}
				appName=""
				onClose={() => setJob(null)}
				onCompleted={() => drills.refetch()}
			/>
		</>
	);
};
