import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import {
	ActionIcon,
	Anchor,
	Badge,
	Group,
	Menu,
	Text,
	Tooltip,
	UnstyledButton,
} from "@mantine/core";
import { modals } from "@mantine/modals";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Copy,
	Download,
	Lock,
	MoreHorizontal,
	ShieldCheck,
	TriangleAlert,
} from "lucide-react";
import { useState } from "react";
import { AppJobDrawer } from "#/components/apps/AppJobDrawer";
import { useCan } from "#/components/teams/useCan";
import { type DataColumn, DataTable } from "#/components/ui/DataTable";
import { ErrorText } from "#/components/ui/ErrorText.tsx";
import { StatusBadge } from "#/components/ui/StatusBadge";
import { useAppMutation } from "#/components/ui/useAppMutation";
import { destinationCapabilities } from "#/config/backup-drivers.ts";
import { DATABASE_TEMPLATE_ID } from "#/config/database-engines.ts";
import {
	databaseRowRequirements,
	type Permission,
} from "#/config/permissions.ts";
import { APP_NAME } from "#/config/shared.ts";
import { backupDrillStatuses, backupStatuses } from "#/config/status.ts";
import {
	deleteBackupFn,
	verifyBackupFn,
} from "#/features/backups/backups.functions.ts";
import { destinationsQueryOptions } from "#/features/backups/backups.query.ts";
import type { BackupDTO } from "#/features/backups/schema.ts";
import { errorInfo, errorText } from "#/libs/coded.ts";
import { LocalizedLink } from "#/libs/i18n.ts";
import { formatBytes, formatDate, formatDuration } from "#/libs/intl.ts";
import type { RetentionReason } from "#/server/services/backup/retention.ts";
import { toneColors } from "#/theme/tokens.ts";
import { DrillResultModal } from "./DrillResultModal";
import { DrillStartModal } from "./DrillStartModal";
import { RestoreModal } from "./RestoreModal";

/** Why retention keeps a backup ("kept because"). */
const retentionReasonLabels = {
	newest: msg({ id: "the newest backup" }),
	last: msg({ id: "keep the last N" }),
	days: msg({ id: "keep for N days" }),
	daily: msg({ id: "daily" }),
	weekly: msg({ id: "weekly" }),
	monthly: msg({ id: "monthly" }),
	drill: msg({ id: "the newest backup that passed a restore drill" }),
	verified: msg({ id: "the newest verified backup" }),
} satisfies Record<RetentionReason, MessageDescriptor>;

/** Backup runs with download, restore and delete. */
export const BackupsTable: React.FC<{
	backups: BackupDTO[];
	loading?: boolean;
	/** Show the app column (global list). */
	showApp?: boolean;
}> = ({ backups, loading, showApp = true }) => {
	const { i18n } = useLingui();
	const canInTeam = useCan();
	// A database backup needs the database permissions too (central mapping).
	const can = (permission: Permission, backup?: BackupDTO) =>
		backup?.templateId === DATABASE_TEMPLATE_ID
			? databaseRowRequirements(permission).every(canInTeam)
			: canInTeam(permission);
	const queryClient = useQueryClient();
	const [restoring, setRestoring] = useState<BackupDTO | null>(null);
	const [job, setJob] = useState<{ id: string; title: string } | null>(null);
	const [drilling, setDrilling] = useState<BackupDTO | null>(null);
	const [drillId, setDrillId] = useState<string | null>(null);
	const destinations = useQuery(destinationsQueryOptions);
	const refreshDrills = () =>
		queryClient.invalidateQueries({ queryKey: ["backup-drills"] });
	const refresh = () => {
		refreshDrills();
		return queryClient.invalidateQueries({ queryKey: ["backups"] });
	};

	const remove = useAppMutation({
		mutationFn: async (id: string) => await deleteBackupFn({ data: { id } }),
		success: i18n._("Backup deleted"),
		onSuccess: refresh,
	});
	const verify = useAppMutation({
		mutationFn: async (backup: BackupDTO) => ({
			backup,
			started: await verifyBackupFn({ data: { id: backup.id } }),
		}),
		onSuccess: ({ started }) =>
			setJob({ id: started.deploymentId, title: i18n._("Verify backup") }),
	});
	const confirmDelete = (backup: BackupDTO) =>
		modals.openConfirmModal({
			title: i18n._("Delete backup"),
			centered: true,
			children: (
				<Text size="sm">
					{backup.destinationAppendOnly
						? i18n._(
								"{destination} is append-only: only the record is removed. The archive stays until the bucket's lifecycle rules remove it.",
								{ destination: backup.destinationName ?? "" },
							)
						: i18n._("The archive is deleted from {destination}.", {
								destination: backup.destinationName ?? "",
							})}
				</Text>
			),
			labels: { confirm: i18n._("Delete"), cancel: i18n._("Cancel") },
			confirmProps: { color: "red" },
			onConfirm: () => remove.mutate(backup.id),
		});

	const columns: DataColumn<BackupDTO>[] = [
		{
			key: "created",
			header: i18n._("Created"),
			sortValue: (row) => new Date(row.createdAt),
			render: (row) => {
				const date = (
					<Text size="sm">
						{formatDate(i18n.locale, row.createdAt, {
							dateStyle: "medium",
							timeStyle: "short",
						})}
					</Text>
				);
				if (!row.keptBecause) return date;
				return (
					<Tooltip
						multiline
						w={320}
						label={
							row.keptBecause.length
								? i18n._("Kept by retention: {reasons}", {
										reasons: row.keptBecause
											.map((reason) => i18n._(retentionReasonLabels[reason]))
											.join(", "),
									})
								: row.destinationAppendOnly
									? i18n._(
											"Past retention: marked expired at the next backup of this schedule, and kept on the append-only destination.",
										)
									: i18n._(
											"Past retention: removed at the next backup of this schedule.",
										)
						}
					>
						{date}
					</Tooltip>
				);
			},
		},
		...(showApp
			? [
					{
						key: "app",
						header: i18n._("App"),
						sortValue: (row: BackupDTO) => row.appName ?? "",
						render: (row: BackupDTO) =>
							row.appId ? (
								<Anchor
									component={LocalizedLink}
									to={`/apps/${row.appId}`}
									search={{ tab: "backups" } as never}
									size="sm"
								>
									{row.appName}
								</Anchor>
							) : (
								<Text size="sm">{row.appName}</Text>
							),
					},
				]
			: []),
		{
			key: "status",
			header: i18n._("Status"),
			render: (row) => (
				<Group gap={6} wrap="nowrap">
					<StatusBadge meta={backupStatuses[row.status]} size="xs" />
					{row.trigger === "schedule" && (
						<Badge size="xs" variant="outline" color="gray">
							{i18n._("scheduled")}
						</Badge>
					)}
					{row.kind === "panel" && (
						<Badge size="xs" variant="outline">
							{APP_NAME}
						</Badge>
					)}
					{row.copyOf && (
						<Tooltip
							multiline
							w={320}
							label={(() => {
								const primary = backups.find((item) => item.id === row.copyOf);
								return primary
									? i18n._(
											"Secondary copy of the backup on {destination} (same archive and checksum). Restore, verify and drills can use either.",
											{ destination: primary.destinationName ?? "" },
										)
									: i18n._(
											"Secondary copy (same archive and checksum). Its primary backup is gone: restore from this copy.",
										);
							})()}
						>
							<Badge
								size="xs"
								variant="light"
								color="indigo"
								leftSection={<Copy size={10} />}
							>
								{i18n._("copy")}
							</Badge>
						</Tooltip>
					)}
					{row.expiredAt && (
						<Tooltip
							multiline
							w={320}
							label={i18n._(
								"Past retention on an append-only destination: {appName} did not delete the archive, the bucket's lifecycle rules may have removed it already.",
								{ appName: APP_NAME },
							)}
						>
							<Badge size="xs" variant="outline" color="gray">
								{i18n._("expired")}
							</Badge>
						</Tooltip>
					)}
					{row.encryption && (
						<Tooltip
							multiline
							w={320}
							label={i18n._(
								"Encrypted with the instance backup key {keyId}. Restore, verify and drills decrypt it on the server; a downloaded archive needs the recovery kit (Backups, instance admins).",
								{ keyId: row.keyId ?? "" },
							)}
						>
							<Badge
								size="xs"
								variant="light"
								color="gray"
								leftSection={<Lock size={10} />}
							>
								{i18n._("encrypted")}
							</Badge>
						</Tooltip>
					)}
					{row.warnings && row.warnings.length > 0 && (
						<Tooltip
							multiline
							w={360}
							label={row.warnings
								.map((warning) => errorText(i18n, warning))
								.join("\n")}
							style={{ whiteSpace: "pre-line" }}
						>
							<Badge
								size="xs"
								variant="light"
								color="yellow"
								leftSection={<TriangleAlert size={10} />}
							>
								{row.warnings.every(
									(warning) => warning.code === "BACKUP_UPLOAD_UNVERIFIED",
								)
									? i18n._("upload not checked")
									: row.warnings.some(
												(warning) =>
													warning.code === "BACKUP_UPLOAD_UNVERIFIED",
											)
										? i18n._("{count} warnings", {
												count: row.warnings.length,
											})
										: i18n._("smaller than usual")}
							</Badge>
						</Tooltip>
					)}
					{row.verifiedAt && row.status === "success" && (
						<Tooltip
							label={i18n._(
								"Archive checked {date}: checksum and members intact. A restore drill proves it restores.",
								{
									date: formatDate(i18n.locale, row.verifiedAt, {
										dateStyle: "medium",
										timeStyle: "short",
									}),
								},
							)}
						>
							<Badge size="xs" variant="light" color="green">
								{i18n._("archive verified")}
							</Badge>
						</Tooltip>
					)}
					{row.drillPassed && (
						<UnstyledButton
							onClick={() => setDrillId(row.drillPassed?.id ?? null)}
							aria-label={i18n._("Restore drill result")}
						>
							<Tooltip
								multiline
								w={320}
								label={i18n._(
									"Restore-tested: a restore drill of this backup passed on {date} (restored into a throwaway copy and matched the archive).",
									{
										date: formatDate(i18n.locale, row.drillPassed.at, {
											dateStyle: "medium",
											timeStyle: "short",
										}),
									},
								)}
							>
								<Badge
									size="xs"
									variant="light"
									color="green"
									leftSection={<ShieldCheck size={10} />}
									style={{ cursor: "pointer" }}
								>
									{i18n._("restore-tested")}
								</Badge>
							</Tooltip>
						</UnstyledButton>
					)}
					{/* A later drill that did not pass is still shown. */}
					{row.lastDrill && row.lastDrill.id !== row.drillPassed?.id && (
						<UnstyledButton
							onClick={() => setDrillId(row.lastDrill?.id ?? null)}
							aria-label={i18n._("Restore drill result")}
						>
							<Tooltip
								label={i18n._("Last restore drill: {date}", {
									date: formatDate(i18n.locale, row.lastDrill.startedAt, {
										dateStyle: "medium",
										timeStyle: "short",
									}),
								})}
							>
								<Badge
									size="xs"
									variant="outline"
									color={
										toneColors[backupDrillStatuses[row.lastDrill.status].tone]
									}
									style={{ cursor: "pointer" }}
								>
									{i18n._("drill: {status}", {
										status: i18n._(
											backupDrillStatuses[row.lastDrill.status].label,
										),
									})}
								</Badge>
							</Tooltip>
						</UnstyledButton>
					)}
				</Group>
			),
		},
		{
			key: "size",
			header: i18n._("Size"),
			align: "right",
			sortValue: (row) => row.sizeBytes ?? 0,
			render: (row) => formatBytes(i18n.locale, row.sizeBytes),
		},
		{
			key: "duration",
			header: i18n._("Duration"),
			align: "right",
			hideOnMobile: true,
			render: (row) => formatDuration(i18n.locale, row.durationMs),
		},
		{
			key: "checksum",
			header: "sha256",
			hideOnMobile: true,
			render: (row) =>
				row.checksum ? (
					<Tooltip label={row.checksum}>
						<Text size="xs" ff="monospace">
							{row.checksum.slice(0, 12)}…
						</Text>
					</Tooltip>
				) : row.error || row.errorCode ? (
					<ErrorText
						size="xs"
						c="red"
						lineClamp={2}
						error={errorInfo(row.error, row.errorCode, row.errorParams)}
					/>
				) : (
					"—"
				),
		},
		{
			key: "destination",
			header: i18n._("Destination"),
			hideOnMobile: true,
			render: (row) => row.destinationName ?? "—",
		},
		{
			key: "actions",
			header: "",
			align: "right",
			render: (row) => (
				<Group gap={4} justify="flex-end" wrap="nowrap">
					{row.status === "success" && can("backup.download", row) && (
						<Tooltip
							multiline
							w={row.encryption ? 300 : undefined}
							label={
								row.encryption
									? i18n._(
											"Download (encrypted: decrypt it with the recovery kit's commands)",
										)
									: i18n._("Download")
							}
						>
							<ActionIcon
								component="a"
								href={`/api/backups/${row.id}/download`}
								variant="subtle"
								aria-label={i18n._("Download")}
							>
								<Download size={16} />
							</ActionIcon>
						</Tooltip>
					)}
					<Menu position="bottom-end">
						<Menu.Target>
							<ActionIcon variant="subtle" aria-label={i18n._("More actions")}>
								<MoreHorizontal size={16} />
							</ActionIcon>
						</Menu.Target>
						<Menu.Dropdown>
							{row.status === "success" &&
								row.kind !== "panel" &&
								can("backup.restore", row) && (
									<Menu.Item onClick={() => setRestoring(row)}>
										{i18n._("Restore…")}
									</Menu.Item>
								)}
							{row.status === "success" &&
								row.kind !== "panel" &&
								can("backup.drill", row) && (
									<Menu.Item onClick={() => setDrilling(row)}>
										{i18n._("Run restore drill…")}
									</Menu.Item>
								)}
							{row.lastDrill && (
								<Menu.Item
									onClick={() => setDrillId(row.lastDrill?.id ?? null)}
								>
									{i18n._("Last drill result")}
								</Menu.Item>
							)}
							{(row.status === "success" || row.status === "corrupt") &&
								row.checksum &&
								can("backup.create") && (
									<Menu.Item onClick={() => verify.mutate(row)}>
										{i18n._("Verify archive")}
									</Menu.Item>
								)}
							{row.deploymentId && (
								<Menu.Item
									onClick={() =>
										setJob({
											id: row.deploymentId as string,
											title: i18n._("Backup"),
										})
									}
								>
									{i18n._("View log")}
								</Menu.Item>
							)}
							{row.status !== "running" && can("backup.delete") && (
								<Menu.Item color="red" onClick={() => confirmDelete(row)}>
									{i18n._("Delete")}
								</Menu.Item>
							)}
						</Menu.Dropdown>
					</Menu>
				</Group>
			),
		},
	];

	return (
		<>
			<DataTable
				rows={backups}
				loading={loading}
				getRowKey={(row) => row.id}
				defaultSort={{ key: "created", direction: "desc" }}
				columns={columns}
				empty={
					<Text c="dimmed" size="sm" p="md">
						{i18n._("No backups yet.")}
					</Text>
				}
			/>
			<RestoreModal
				backup={restoring}
				onClose={() => setRestoring(null)}
				onStarted={(id, title) => setJob({ id, title })}
			/>
			<DrillStartModal
				backup={drilling}
				onServer={
					destinationCapabilities(
						destinations.data?.find(
							(item) => item.id === drilling?.destinationId,
						)?.type ?? "",
					).onServer
				}
				onClose={() => setDrilling(null)}
				onStarted={(id, title) => {
					setJob({ id, title });
					refreshDrills();
				}}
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
				appName={restoring?.appName ?? ""}
				onClose={() => setJob(null)}
				onCompleted={refresh}
			/>
		</>
	);
};
