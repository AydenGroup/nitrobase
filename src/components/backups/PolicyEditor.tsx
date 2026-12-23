import { useLingui } from "@lingui/react";
import {
	Button,
	Divider,
	Group,
	NumberInput,
	Select,
	Stack,
	Switch,
	Text,
} from "@mantine/core";
import { type ReactNode, useEffect, useState } from "react";
import { ErrorText } from "#/components/ui/ErrorText.tsx";
import { destinationCapabilities } from "#/config/backup-drivers.ts";
import { BACKUP_POLICY, MAX_DAYS } from "#/config/shared.ts";
import type { DestinationDTO, PolicyDTO } from "#/features/backups/schema.ts";
import type { ErrorInfo } from "#/libs/coded.ts";
import { ScheduleFields } from "./ScheduleFields";

export interface PolicyValues {
	destinationId: string;
	cron: string;
	keepLast: number | null;
	keepDays: number | null;
	keepDaily: number | null;
	keepWeekly: number | null;
	keepMonthly: number | null;
	/** 3-2-1: copy each backup here too (null: no copy). */
	secondaryDestinationId: string | null;
	includeManual?: boolean;
	enabled: boolean;
	/** Restore drills (app policies): null turns them off. */
	drillCron?: string | null;
	/** Null: the app's own server. */
	drillServerId?: string | null;
}

/** Sentinel of the drill server select: the app's own server. */
const APP_SERVER = "app";
/** Sentinel of the secondary destination select: no copy. */
const NO_COPY = "none";

/** Schedule + retention form shared by app policies and the self-backup. */
export const PolicyEditor: React.FC<{
	policy: PolicyDTO | null;
	destinations: DestinationDTO[];
	saving: boolean;
	error?: string;
	onSave: (values: PolicyValues) => void;
	onChange?: () => void;
	/** Extra fields (e.g. the self-backup's server). */
	children?: ReactNode;
	extraValid?: boolean;
	/** Offer "also prune manual backups" (app policies). */
	manualRetention?: boolean;
	/** Offer scheduled restore drills on these servers (app policies). */
	drillServers?: { value: string; label: string }[];
	/**
	 * A new policy starts with weekly drills on this schedule (only when
	 * the app is drillable by the viewer). Existing policies keep theirs.
	 */
	drillDefaultCron?: string | null;
	/** Why a new policy starts without drills (shown as a hint). */
	drillHint?: ErrorInfo | null;
}> = ({
	policy,
	destinations,
	saving,
	error,
	onSave,
	onChange,
	children,
	extraValid = true,
	manualRetention = false,
	drillServers,
	drillDefaultCron,
	drillHint,
}) => {
	const { i18n } = useLingui();
	const [destinationId, setDestinationId] = useState<string | null>(
		policy?.destinationId ?? destinations[0]?.id ?? null,
	);
	const [cron, setCron] = useState(policy?.cron ?? BACKUP_POLICY.defaultCron);
	const [keepLast, setKeepLast] = useState<number | null>(
		policy?.keepLast ?? BACKUP_POLICY.defaultKeepLast,
	);
	const [keepDays, setKeepDays] = useState<number | null>(
		policy?.keepDays ?? null,
	);
	const [keepDaily, setKeepDaily] = useState<number | null>(
		policy?.keepDaily ?? null,
	);
	const [keepWeekly, setKeepWeekly] = useState<number | null>(
		policy?.keepWeekly ?? null,
	);
	const [keepMonthly, setKeepMonthly] = useState<number | null>(
		policy?.keepMonthly ?? null,
	);
	const [secondary, setSecondary] = useState(
		policy?.secondaryDestinationId ?? NO_COPY,
	);
	const [secondaryCleared, setSecondaryCleared] = useState(false);
	const [enabled, setEnabled] = useState(policy?.enabled ?? true);
	const [includeManual, setIncludeManual] = useState(
		policy?.includeManual ?? false,
	);
	// Drills by default: a new policy of a drillable app starts with them.
	const [drills, setDrills] = useState(
		policy ? !!policy.drillCron : !!(drillServers && drillDefaultCron),
	);
	const [drillCron, setDrillCron] = useState(
		policy?.drillCron ?? drillDefaultCron ?? BACKUP_POLICY.defaultDrillCron,
	);
	const [drillServer, setDrillServer] = useState(
		policy?.drillServerId ?? APP_SERVER,
	);
	useEffect(() => {
		if (!destinationId && destinations[0]) setDestinationId(destinations[0].id);
	}, [destinations, destinationId]);
	const changed =
		<T,>(set: (value: T) => void) =>
		(value: T) => {
			onChange?.();
			set(value);
		};
	const primary = destinations.find((item) => item.id === destinationId);
	const onServer = destinationCapabilities(primary?.type ?? "").onServer;
	// The primary itself is never a secondary.
	const secondaryId =
		secondary !== NO_COPY && secondary !== destinationId ? secondary : null;
	const secondaryRow = destinations.find((item) => item.id === secondaryId);
	const appendOnly = !!primary?.appendOnly || !!secondaryRow?.appendOnly;
	const count = (set: (value: number | null) => void) => (value: unknown) =>
		changed(set)(typeof value === "number" ? value : null);

	return (
		<Stack gap="sm">
			<Select
				label={i18n._("Destination")}
				data={destinations.map((item) => ({
					value: item.id,
					label: item.name,
				}))}
				value={destinationId}
				onChange={changed((value: string | null) => {
					// The primary cannot be its own copy: the secondary is
					// cleared, and the form says so.
					if (value && value === secondary) {
						setSecondary(NO_COPY);
						setSecondaryCleared(true);
					} else {
						setSecondaryCleared(false);
					}
					setDestinationId(value);
				})}
				allowDeselect={false}
				placeholder={i18n._("Add a destination first")}
			/>
			{onServer && (
				<Text size="xs" c="yellow">
					{i18n._(
						"This destination is a folder on the app's own server: not an off-site copy, it is lost with the server.",
					)}
				</Text>
			)}
			<Select
				label={i18n._("Secondary destination")}
				description={i18n._(
					"3-2-1: each successful scheduled backup (and manual one, when retention also applies to manual backups) is also copied here (the same encrypted archive). A failed copy does not fail the backup: it is recorded and notified. Restore from the copy if the primary is lost.",
				)}
				data={[
					{ value: NO_COPY, label: i18n._("No copy") },
					...destinations
						.filter((item) => item.id !== destinationId)
						.map((item) => ({ value: item.id, label: item.name })),
				]}
				value={secondaryId ?? NO_COPY}
				onChange={(value) => {
					if (!value) return;
					setSecondaryCleared(false);
					changed(setSecondary)(value);
				}}
				allowDeselect={false}
			/>
			{secondaryCleared && (
				<Text size="xs" c="yellow">
					{i18n._(
						"The secondary destination was cleared: it is now the primary one. Choose another secondary to keep a second copy.",
					)}
				</Text>
			)}
			{children}
			<ScheduleFields
				label={i18n._("Schedule")}
				initialCron={cron}
				onChange={changed(setCron)}
				showNextRun={enabled}
			/>
			<Group grow align="flex-start">
				<NumberInput
					label={i18n._("Keep the last")}
					description={i18n._("backups (empty: no count limit)")}
					value={keepLast ?? ""}
					onChange={count(setKeepLast)}
					min={1}
					max={BACKUP_POLICY.maxKeepLast}
				/>
				<NumberInput
					label={i18n._("Keep for")}
					description={i18n._("days (empty: no age limit)")}
					value={keepDays ?? ""}
					onChange={count(setKeepDays)}
					min={1}
					max={MAX_DAYS}
				/>
			</Group>
			<Group grow align="flex-start">
				<NumberInput
					label={i18n._("Daily")}
					description={i18n._("newest backup of each of the last N days")}
					value={keepDaily ?? ""}
					onChange={count(setKeepDaily)}
					min={1}
					max={BACKUP_POLICY.maxKeepLast}
				/>
				<NumberInput
					label={i18n._("Weekly")}
					description={i18n._("newest of each of the last N weeks")}
					value={keepWeekly ?? ""}
					onChange={count(setKeepWeekly)}
					min={1}
					max={BACKUP_POLICY.maxKeepLast}
				/>
				<NumberInput
					label={i18n._("Monthly")}
					description={i18n._("newest of each of the last N months")}
					value={keepMonthly ?? ""}
					onChange={count(setKeepMonthly)}
					min={1}
					max={BACKUP_POLICY.maxKeepLast}
				/>
			</Group>
			<Text size="xs" c="dimmed">
				{i18n._(
					"A backup is kept when any rule keeps it. Daily, weekly and monthly count only days, ISO weeks and months (UTC) that have a backup. The newest backup, the newest one that passed a restore drill and the newest verified one are always kept. Without rules, nothing is deleted. Copies on the secondary destination follow the same rules there.",
				)}{" "}
				{manualRetention && !includeManual
					? i18n._(
							"Rules apply to scheduled backups only: manual backups are kept until you delete them.",
						)
					: null}
			</Text>
			{appendOnly && (
				<Text size="xs" c="teal">
					{i18n._(
						"Append-only destination: backups past retention are only marked expired there, never deleted. Set up the bucket's lifecycle rules to prune them.",
					)}
				</Text>
			)}
			{manualRetention && (
				<Switch
					label={i18n._("Also apply retention to manual backups")}
					description={i18n._(
						"Counts this app's manual backups on the same destination toward the rules above (they can then be deleted), and copies them to the secondary destination.",
					)}
					checked={includeManual}
					onChange={(event) =>
						changed(setIncludeManual)(event.currentTarget.checked)
					}
				/>
			)}
			<Switch
				label={i18n._("Scheduled backups enabled")}
				checked={enabled}
				onChange={(event) => changed(setEnabled)(event.currentTarget.checked)}
			/>
			{drillServers && (
				<>
					<Divider label={i18n._("Restore drills")} labelPosition="left" />
					<Switch
						label={i18n._("Scheduled restore drills")}
						description={i18n._(
							"Restores the newest backup on this destination into a throwaway copy, compares its volumes, folders and database tables with the archive, then removes the copy. Only the database service (and the services it depends on) starts: the app's web, worker and cron services never run, and the app itself is not touched. Jobs stored in the database (pg_cron, MySQL events) may run in the copy meanwhile: schedule drills off-peak. Drills run only while scheduled backups are enabled.",
						)}
						checked={drills}
						onChange={(event) =>
							changed(setDrills)(event.currentTarget.checked)
						}
					/>
					{!policy && !drills && drillHint && (
						<Stack gap={2}>
							<Text size="xs" c="dimmed">
								{i18n._(
									"Not turned on by default: a restore drill of this app would be refused.",
								)}
							</Text>
							<ErrorText size="xs" c="dimmed" error={drillHint} />
						</Stack>
					)}
					{drills && (
						<>
							<ScheduleFields
								label={i18n._("Drill schedule")}
								initialCron={drillCron}
								onChange={changed(setDrillCron)}
							/>
							<Select
								label={i18n._("Drill server")}
								description={
									onServer
										? i18n._(
												"A server-folder backup can only be restored on the server that holds it.",
											)
										: i18n._(
												"Needs free disk space for the archive and a full copy of the data.",
											)
								}
								data={[
									{
										value: APP_SERVER,
										label: onServer
											? i18n._("The server that holds the backup")
											: i18n._("The app's server"),
									},
									...(onServer ? [] : drillServers),
								]}
								value={onServer ? APP_SERVER : drillServer}
								onChange={(value) => value && changed(setDrillServer)(value)}
								allowDeselect={false}
							/>
						</>
					)}
				</>
			)}
			{!drillServers && !policy && drillHint && (
				<Text size="xs" c="dimmed">
					{i18n._(
						"Restore drills are not scheduled by default: you cannot schedule drills of this app.",
					)}
				</Text>
			)}
			{error && (
				<Text size="sm" c="red">
					{error}
				</Text>
			)}
			<Group justify="flex-end">
				<Button
					loading={saving}
					disabled={!destinationId || !extraValid}
					onClick={() =>
						destinationId &&
						onSave({
							destinationId,
							cron,
							keepLast,
							keepDays,
							keepDaily,
							keepWeekly,
							keepMonthly,
							secondaryDestinationId: secondaryId,
							...(manualRetention && { includeManual }),
							enabled,
							...(drillServers && {
								drillCron: drills ? drillCron : null,
								drillServerId:
									drills && !onServer && drillServer !== APP_SERVER
										? drillServer
										: null,
							}),
						})
					}
				>
					{i18n._("Save schedule")}
				</Button>
			</Group>
		</Stack>
	);
};
