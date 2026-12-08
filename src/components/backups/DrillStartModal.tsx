import { useLingui } from "@lingui/react";
import {
	Alert,
	Button,
	Group,
	Modal,
	Select,
	Stack,
	Text,
} from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
	liveServerStatus,
	useUnreachableServers,
} from "#/components/monitoring/ServerLiveStatus";
import { useAppMutation } from "#/components/ui/useAppMutation";
import { startDrillFn } from "#/features/backups/backups.functions.ts";
import type { BackupDTO } from "#/features/backups/schema.ts";
import { serversQueryOptions } from "#/features/servers/servers.query.ts";
import { internalError } from "#/utils/error.ts";

/** Sentinel of the server select: the app's own server. */
const APP_SERVER = "app";

/** "Run restore drill": where, and what it does (and does not) do. */
export const DrillStartModal: React.FC<{
	backup: BackupDTO | null;
	/** The backup's destination is a folder on its server. */
	onServer: boolean;
	onClose: () => void;
	onStarted: (deploymentId: string, title: string) => void;
}> = ({ backup, onServer, onClose, onStarted }) => {
	const { i18n } = useLingui();
	const { data: servers = [] } = useQuery(serversQueryOptions);
	const unreachable = useUnreachableServers();
	const ready = servers.filter(
		(server) => liveServerStatus(server, unreachable) === "ready",
	);
	const [serverId, setServerId] = useState(APP_SERVER);
	useEffect(() => {
		if (backup) setServerId(APP_SERVER);
	}, [backup]);

	const start = useAppMutation({
		mutationFn: async () => {
			if (!backup) throw internalError("No backup");
			return await startDrillFn({
				data: {
					id: backup.id,
					...(serverId !== APP_SERVER && { serverId }),
				},
			});
		},
		field: "drill",
		onSuccess: ({ deploymentId }) => {
			onClose();
			onStarted(deploymentId, i18n._("Restore drill"));
		},
	});

	return (
		<Modal
			opened={backup !== null}
			onClose={onClose}
			title={i18n._("Run restore drill")}
			centered
		>
			<Stack>
				<Text size="sm">
					{i18n._(
						"The backup is restored into a throwaway copy, its volumes, folders and database tables are compared with the archive, then the copy is removed.",
					)}
				</Text>
				<Alert color="blue">
					{i18n._(
						"Only the database service (and the services it depends on) starts: the app's web, worker and cron services never run, so the app sends no email or webhook. Jobs stored in the database itself (pg_cron, MySQL events) may run in the copy while the drill runs: prefer off-peak hours. The app itself and its data are not touched.",
					)}
				</Alert>
				<Select
					label={i18n._("Server")}
					description={i18n._(
						"Needs free disk space for the archive and a full copy of the data.",
					)}
					data={[
						{
							value: APP_SERVER,
							label: onServer
								? i18n._("The server that holds the backup")
								: i18n._("The app's server"),
						},
						...(onServer
							? []
							: ready.map((server) => ({
									value: server.id,
									label: `${server.name} (${server.host})`,
								}))),
					]}
					value={serverId}
					onChange={(value) => value && setServerId(value)}
					allowDeselect={false}
				/>
				{start.fieldError() && (
					<Text size="sm" c="red">
						{start.fieldError()}
					</Text>
				)}
				<Group justify="flex-end">
					<Button variant="default" onClick={onClose}>
						{i18n._("Cancel")}
					</Button>
					<Button loading={start.isPending} onClick={() => start.mutate()}>
						{i18n._("Run restore drill")}
					</Button>
				</Group>
			</Stack>
		</Modal>
	);
};
