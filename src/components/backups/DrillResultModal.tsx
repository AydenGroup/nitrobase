import { useLingui } from "@lingui/react";
import { Button, Group, Modal, Stack, Text } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { type DataColumn, DataTable } from "#/components/ui/DataTable";
import { ErrorText } from "#/components/ui/ErrorText.tsx";
import { StatusBadge } from "#/components/ui/StatusBadge";
import type { DrillCheck } from "#/config/backup-drill.ts";
import { pollWhile } from "#/config/polling.ts";
import { backupDrillStatuses, isBusy } from "#/config/status.ts";
import { drillQueryOptions } from "#/features/backups/backups.query.ts";
import { errorInfo } from "#/libs/coded.ts";
import { formatDate, formatDuration } from "#/libs/intl.ts";
import {
	drillCheckKindLabels,
	drillCheckStatuses,
	formatDrillFacts,
} from "./drill-labels";

/** One restore drill: what was compared, expected vs restored, why. */
export const DrillResultModal: React.FC<{
	drillId: string | null;
	onClose: () => void;
	onViewLog: (deploymentId: string) => void;
}> = ({ drillId, onClose, onViewLog }) => {
	const { i18n } = useLingui();
	const drill = useQuery({
		...drillQueryOptions(drillId ?? ""),
		enabled: !!drillId,
		refetchInterval: (query) =>
			pollWhile(
				!!query.state.data &&
					isBusy(backupDrillStatuses, query.state.data.status),
			),
	});
	const row = drill.data;
	const columns: DataColumn<DrillCheck & { key: number }>[] = [
		{
			key: "kind",
			header: i18n._("Check"),
			render: (check) => i18n._(drillCheckKindLabels[check.kind]),
		},
		{
			key: "name",
			header: i18n._("Name"),
			mobile: "title",
			render: (check) => (
				<Text size="sm" ff="monospace">
					{check.scope ? `${check.scope} · ${check.name}` : check.name}
				</Text>
			),
		},
		{
			key: "expected",
			header: i18n._("In the backup"),
			render: (check) => formatDrillFacts(i18n, check.expected),
		},
		{
			key: "actual",
			header: i18n._("Restored"),
			render: (check) => formatDrillFacts(i18n, check.actual),
		},
		{
			key: "status",
			header: i18n._("Status"),
			render: (check) => (
				<Stack gap={2}>
					<StatusBadge meta={drillCheckStatuses[check.status]} size="xs" />
					{check.reason && (
						<ErrorText size="xs" c="dimmed" error={check.reason} />
					)}
				</Stack>
			),
		},
	];

	return (
		<Modal
			opened={drillId !== null}
			onClose={onClose}
			title={i18n._("Restore drill")}
			centered
			size="xl"
		>
			{row && (
				<Stack>
					<Group gap="xs">
						<StatusBadge meta={backupDrillStatuses[row.status]} />
						<Text size="sm" c="dimmed">
							{i18n._("Backup of {date}", {
								date: row.backupCreatedAt
									? formatDate(i18n.locale, row.backupCreatedAt, {
											dateStyle: "medium",
											timeStyle: "short",
										})
									: "—",
							})}
							{row.durationMs !== null &&
								` · ${formatDuration(i18n.locale, row.durationMs)}`}
						</Text>
					</Group>
					<Text size="xs" c="dimmed">
						{i18n._(
							"The backup was restored into a throwaway copy that is removed afterwards. Only the database service (and the services it depends on) ran: the app's own services were not started, so whether the app boots on this data is not checked.",
						)}
					</Text>
					{(row.error || row.errorCode) && (
						<ErrorText
							size="sm"
							c="red"
							error={errorInfo(row.error, row.errorCode, row.errorParams)}
						/>
					)}
					<DataTable
						rows={row.checks.map((check, key) => ({ ...check, key }))}
						getRowKey={(check) => String(check.key)}
						columns={columns}
						empty={
							<Text c="dimmed" size="sm" p="md">
								{i18n._("No checks recorded yet.")}
							</Text>
						}
					/>
					<Group justify="flex-end">
						{row.deploymentId && (
							<Button
								variant="default"
								onClick={() => onViewLog(row.deploymentId as string)}
							>
								{i18n._("View log")}
							</Button>
						)}
						<Button onClick={onClose}>{i18n._("Close")}</Button>
					</Group>
				</Stack>
			)}
		</Modal>
	);
};
