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
import { destinationCapabilities } from "#/config/backup-drivers.ts";
import { BACKUP_POLICY, MAX_DAYS } from "#/config/shared.ts";
import type { DestinationDTO, PolicyDTO } from "#/features/backups/schema.ts";
import { ScheduleFields } from "./ScheduleFields";

export interface PolicyValues {
	destinationId: string;
	cron: string;
	keepLast: number | null;
	keepDays: number | null;
	includeManual?: boolean;
	enabled: boolean;
	/** Restore drills (app policies): null turns them off. */
	drillCron?: string | null;
	/** Null: the app's own server. */
	drillServerId?: string | null;
}

/** Sentinel of the drill server select: the app's own server. */
const APP_SERVER = "app";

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
	const [enabled, setEnabled] = useState(policy?.enabled ?? true);
	const [includeManual, setIncludeManual] = useState(
		policy?.includeManual ?? false,
	);
	const [drills, setDrills] = useState(!!policy?.drillCron);
	const [drillCron, setDrillCron] = useState(
		policy?.drillCron ?? BACKUP_POLICY.defaultDrillCron,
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
	const onServer = destinationCapabilities(
		destinations.find((item) => item.id === destinationId)?.type ?? "",
	).onServer;

	return (
		<Stack gap="sm">
			<Select
				label={i18n._("Destination")}
				data={destinations.map((item) => ({
					value: item.id,
					label: item.name,
				}))}
				value={destinationId}
				onChange={changed(setDestinationId)}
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
					onChange={(value) =>
						changed(setKeepLast)(typeof value === "number" ? value : null)
					}
					min={1}
					max={BACKUP_POLICY.maxKeepLast}
				/>
				<NumberInput
					label={i18n._("Keep for")}
					description={i18n._("days (empty: no age limit)")}
					value={keepDays ?? ""}
					onChange={(value) =>
						changed(setKeepDays)(typeof value === "number" ? value : null)
					}
					min={1}
					max={MAX_DAYS}
				/>
			</Group>
			<Text size="xs" c="dimmed">
				{i18n._(
					"A backup is kept when it matches either rule; the newest one is always kept. Without rules, nothing is deleted.",
				)}{" "}
				{manualRetention && !includeManual
					? i18n._(
							"Rules apply to scheduled backups only: manual backups are kept until you delete them.",
						)
					: null}
			</Text>
			{manualRetention && (
				<Switch
					label={i18n._("Also apply retention to manual backups")}
					description={i18n._(
						"Counts this app's manual backups on the same destination toward the rules above (they can then be deleted).",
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
