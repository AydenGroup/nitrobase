import { useLingui } from "@lingui/react";
import {
	Button,
	Group,
	Modal,
	Select,
	Stack,
	Switch,
	Text,
	TextInput,
} from "@mantine/core";
import { modals } from "@mantine/modals";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
	SchemaFormFields,
	useSchemaFormIssues,
} from "#/components/ui/SchemaFormFields";
import { useAppMutation } from "#/components/ui/useAppMutation";
import {
	destinationDrivers,
	driverFields,
	getDestinationDriver,
} from "#/config/backup-drivers.ts";
import { secretFieldNames } from "#/config/schema-fields.ts";
import {
	createDestinationFn,
	updateDestinationFn,
} from "#/features/backups/backups.functions.ts";
import { destinationsQueryOptions } from "#/features/backups/backups.query.ts";
import type { DestinationDTO } from "#/features/backups/schema.ts";

/** Add/edit a destination; the form is generated from the driver schema. */
export const DestinationFormModal: React.FC<{
	opened: boolean;
	onClose: () => void;
	/** Edit this destination (type is fixed); omit to create. */
	destination?: DestinationDTO | null;
}> = ({ opened, onClose, destination }) => {
	const { i18n } = useLingui();
	const queryClient = useQueryClient();
	const [type, setType] = useState(destination?.type ?? "s3");
	const [name, setName] = useState(destination?.name ?? "");
	const [config, setConfig] = useState<Record<string, unknown>>(
		destination?.config ?? {},
	);
	const [appendOnly, setAppendOnly] = useState(
		destination?.appendOnly ?? false,
	);
	// Checked here first so problems show under their field.
	const issues = useSchemaFormIssues();
	const clearIssues = issues.clear;
	useEffect(() => {
		if (!opened) return;
		setType(destination?.type ?? "s3");
		setName(destination?.name ?? "");
		setConfig(destination?.config ?? {});
		setAppendOnly(destination?.appendOnly ?? false);
		clearIssues();
	}, [opened, destination, clearIssues]);
	const driver = getDestinationDriver(type);
	const fields = driver ? driverFields(driver) : [];

	const save = useAppMutation({
		mutationFn: async () =>
			destination
				? await updateDestinationFn({
						data: { id: destination.id, name, type, config, appendOnly },
					})
				: await createDestinationFn({
						data: { name, type, config, appendOnly },
					}),
		success: i18n._("Destination saved"),
		field: "config",
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: destinationsQueryOptions.queryKey,
			});
			onClose();
		},
	});

	const submit = () => {
		if (!issues.check(driver?.schema, config, !!destination)) return;
		// Turning append-only off lets retention delete here again.
		if (destination?.appendOnly && !appendOnly) {
			modals.openConfirmModal({
				title: i18n._("Turn append-only off?"),
				centered: true,
				children: (
					<Text size="sm">
						{i18n._(
							"Retention will delete archives on {destination} again, including the backups it only marked expired so far (when no rule keeps them). The change is recorded in the audit log.",
							{ destination: destination.name },
						)}
					</Text>
				),
				labels: {
					confirm: i18n._("Turn append-only off"),
					cancel: i18n._("Cancel"),
				},
				confirmProps: { color: "red" },
				onConfirm: () => save.mutate(),
			});
			return;
		}
		save.mutate();
	};

	const setField = (field: string, value: unknown) => {
		save.clearFieldError();
		issues.clear(field);
		setConfig((prev) => ({ ...prev, [field]: value }));
	};

	return (
		<Modal
			opened={opened}
			onClose={onClose}
			title={
				destination ? i18n._("Edit destination") : i18n._("Add destination")
			}
			size="lg"
			centered
		>
			<Stack>
				<Select
					label={i18n._("Type")}
					data={destinationDrivers.map((item) => ({
						value: item.type,
						label: i18n._(item.label),
					}))}
					value={type}
					onChange={(value) => {
						if (!value) return;
						setType(value);
						setConfig({});
					}}
					disabled={!!destination}
					allowDeselect={false}
					description={driver ? i18n._(driver.description) : undefined}
				/>
				<TextInput
					label={i18n._("Name")}
					value={name}
					onChange={(event) => setName(event.currentTarget.value)}
					required
				/>
				<SchemaFormFields
					fields={fields}
					values={config}
					onChange={setField}
					editing={!!destination}
					errors={issues.issues}
				/>
				<Switch
					label={i18n._("Append-only (never delete backups here)")}
					description={i18n._(
						"Ransomware resistance: retention never deletes archives on this destination; backups past retention are only marked expired. Prune them with the bucket's lifecycle rules (or Object Lock retention), and use a key without delete permission. Restores, verification and drills still need read access.",
					)}
					checked={appendOnly}
					onChange={(event) => setAppendOnly(event.currentTarget.checked)}
				/>
				{save.fieldError() && (
					<Text size="sm" c="red">
						{save.fieldError()}
					</Text>
				)}
				{/* Only for drivers that take credentials (secret fields). */}
				{driver && secretFieldNames(driver.schema).length > 0 && (
					<Text size="xs" c="dimmed">
						{i18n._(
							"Credentials are encrypted and only used by rclone on your servers; they are never shown again.",
						)}
					</Text>
				)}
				<Group justify="flex-end">
					<Button variant="default" onClick={onClose}>
						{i18n._("Cancel")}
					</Button>
					<Button
						loading={save.isPending}
						disabled={!name.trim()}
						onClick={submit}
					>
						{i18n._("Save")}
					</Button>
				</Group>
			</Stack>
		</Modal>
	);
};
