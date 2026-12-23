import { useLingui } from "@lingui/react";
import { Alert, Code, List, Stack, Text, ThemeIcon } from "@mantine/core";
import { Check, Info, TriangleAlert, X } from "lucide-react";
import { destinationTestSteps } from "#/config/backup-drivers.ts";
import type { DestinationTestRecord } from "#/db/schema/backups.ts";

/**
 * What the delete probe means for this destination: on an append-only
 * one a key that can delete is a warning; on a normal one a key that
 * cannot delete breaks retention. Null: nothing to say (or not probed).
 */
export function deleteProbeVerdict(
	result: Pick<DestinationTestRecord, "ok" | "canDelete">,
	appendOnly: boolean,
): "append_only_can_delete" | "cannot_delete" | "write_only" | null {
	if (!result.ok || result.canDelete === undefined || result.canDelete === null)
		return null;
	if (appendOnly) {
		return result.canDelete ? "append_only_can_delete" : "write_only";
	}
	return result.canDelete ? null : "cannot_delete";
}

/** The delete probe's verdict, explained. */
export const DeleteProbeNote: React.FC<{
	result: DestinationTestRecord;
	appendOnly: boolean;
}> = ({ result, appendOnly }) => {
	const { i18n } = useLingui();
	const verdict = deleteProbeVerdict(result, appendOnly);
	if (verdict === "append_only_can_delete") {
		return (
			<Alert
				color="yellow"
				variant="light"
				icon={<TriangleAlert size={16} />}
				title={i18n._("These credentials can delete backups")}
			>
				{i18n._(
					"This destination is append-only, but its key can delete objects: whoever gets the key (or this server) can delete the backups. Use a write-only key (no delete permission), or turn on Object Lock (S3, B2) so stored versions cannot be removed before their retention date. On a versioned or Object Lock bucket, a delete that succeeds may only have added a delete marker: the probe cannot tell.",
				)}
			</Alert>
		);
	}
	if (verdict === "write_only") {
		return (
			<Alert color="green" variant="light" icon={<Check size={16} />}>
				{i18n._(
					"The key cannot delete objects: good for an append-only destination. Old backups are left to the bucket's lifecycle rules.",
				)}{" "}
				{result.probeLeft &&
					i18n._("The probe file {key} stays in the bucket.", {
						key: result.probeLeft,
					})}
			</Alert>
		);
	}
	if (verdict === "cannot_delete") {
		return (
			<Alert color="yellow" variant="light" icon={<Info size={16} />}>
				{i18n._(
					"The key cannot delete objects, so retention cannot remove old backups here (it logs a warning for each). Grant delete permission, or mark the destination append-only and prune it with the bucket's lifecycle rules.",
				)}{" "}
				{result.probeLeft &&
					i18n._("The probe file {key} stays in the bucket.", {
						key: result.probeLeft,
					})}
			</Alert>
		);
	}
	return null;
};

/** Steps of a destination test (passed or not) and the rclone output. */
export const DestinationTestDetails: React.FC<{
	result: DestinationTestRecord;
	appendOnly?: boolean;
}> = ({ result, appendOnly = false }) => {
	const { i18n } = useLingui();
	return (
		<Stack gap="sm">
			<List spacing={4} size="sm">
				{result.steps.map((step) => (
					<List.Item
						key={step.step}
						icon={
							<ThemeIcon
								size={18}
								radius="xl"
								variant="light"
								color={
									step.ok
										? "green"
										: step.step === "delete" && result.ok
											? "yellow"
											: "red"
								}
							>
								{step.ok ? (
									<Check size={12} aria-label={i18n._("Passed")} />
								) : (
									<X size={12} aria-label={i18n._("Failed")} />
								)}
							</ThemeIcon>
						}
					>
						{i18n._(destinationTestSteps[step.step])}
					</List.Item>
				))}
			</List>
			<DeleteProbeNote result={result} appendOnly={appendOnly} />
			{!result.ok && result.probeLeft && (
				<Text size="xs" c="dimmed">
					{i18n._("The probe file {key} stays in the bucket.", {
						key: result.probeLeft,
					})}
				</Text>
			)}
			{result.detail && (
				<Code block style={{ whiteSpace: "pre-wrap" }}>
					{result.detail}
				</Code>
			)}
		</Stack>
	);
};
