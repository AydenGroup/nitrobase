import { useLingui } from "@lingui/react";
import { Alert, Button, Group, Stack, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, KeyRound } from "lucide-react";
import { useState } from "react";
import { CopyField } from "#/components/ui/CopyField";
import { SectionCard } from "#/components/ui/SectionCard";
import { useAppMutation } from "#/components/ui/useAppMutation";
import { APP_NAME } from "#/config/shared.ts";
import { revealRecoveryKitFn } from "#/features/backups/backups.functions.ts";
import { backupKeyStatusQueryOptions } from "#/features/backups/backups.query.ts";
import type { RecoveryKit } from "#/features/backups/schema.ts";
import { formatDate } from "#/libs/intl.ts";

/**
 * Archive encryption and its recovery kit (instance admins): the backup
 * key and the stock commands that decrypt an app backup without
 * Nitrobase. Revealing it is a POST, audited on the server.
 */
export const RecoveryKitCard: React.FC = () => {
	const { i18n } = useLingui();
	const queryClient = useQueryClient();
	const status = useQuery(backupKeyStatusQueryOptions);
	const [kit, setKit] = useState<RecoveryKit | null>(null);
	const reveal = useAppMutation({
		mutationFn: async () => await revealRecoveryKitFn(),
		onSuccess: (data) => {
			setKit(data);
			queryClient.invalidateQueries({
				queryKey: backupKeyStatusQueryOptions.queryKey,
			});
		},
	});
	const confirmReveal = () =>
		modals.openConfirmModal({
			title: i18n._("Reveal the backup key?"),
			centered: true,
			children: (
				<Text size="sm">
					{i18n._(
						"This key decrypts every encrypted app backup of this instance, for every team. Revealing it is recorded in the audit log. Keep it somewhere safe, away from this server.",
					)}
				</Text>
			),
			labels: { confirm: i18n._("Reveal"), cancel: i18n._("Cancel") },
			onConfirm: () => reveal.mutate(),
		});

	const kitText = (value: RecoveryKit) =>
		[
			i18n._("{appName} backup recovery kit", { appName: APP_NAME }),
			"",
			i18n._("Backup key (id {keyId}):", { keyId: value.keyId }),
			value.key,
			"",
			i18n._(
				"Encryption: openssl enc -{cipher} -pbkdf2 -md {digest} -iter {iterations} -salt, then zstd + tar inside.",
				{
					cipher: value.cipher,
					digest: value.digest,
					iterations: value.iterations,
				},
			),
			"",
			i18n._("1. Put the key in the environment (paste it, nothing is shown):"),
			`   ${value.commands.setKey}`,
			i18n._("2. Decrypt the downloaded archive:"),
			`   ${value.commands.decrypt}`,
			i18n._("3. Unpack it:"),
			`   ${value.commands.extract}`,
			"",
			i18n._(
				"Compare the archive's sha256 with the checksum shown in Backups before decrypting.",
			),
			"",
		].join("\n");

	const download = (value: RecoveryKit) => {
		const blob = new Blob([kitText(value)], { type: "text/plain" });
		const url = URL.createObjectURL(blob);
		const link = document.createElement("a");
		link.href = url;
		link.download = `nitrobase-backup-key-${value.keyId}.txt`;
		link.click();
		URL.revokeObjectURL(url);
	};

	return (
		<SectionCard
			title={i18n._("Backup encryption")}
			description={i18n._(
				"App backups are encrypted with this instance's backup key (AES-256, openssl-compatible) before they leave the server. The key is stored encrypted with ENCRYPTION_KEY and is part of the {appName} backup. Keep the recovery kit somewhere else too: it decrypts an archive with stock tools, without {appName}.",
				{ appName: APP_NAME },
			)}
			actions={
				<Button
					size="xs"
					variant="light"
					leftSection={<KeyRound size={14} />}
					loading={reveal.isPending}
					onClick={confirmReveal}
				>
					{i18n._("Reveal recovery kit…")}
				</Button>
			}
		>
			<Stack gap="sm">
				<Text size="sm" c="dimmed">
					{status.data?.keyId
						? i18n._("Backup key {keyId}, created {date}.", {
								keyId: status.data.keyId,
								date: status.data.createdAt
									? formatDate(i18n.locale, status.data.createdAt, {
											dateStyle: "medium",
										})
									: "—",
							})
						: i18n._(
								"No backup key yet: it is created with the first encrypted backup (or when you reveal the recovery kit).",
							)}
				</Text>
				{kit && (
					<Stack gap="xs">
						<Alert color="yellow" variant="light">
							{i18n._(
								"Anyone with this key and access to your backup destination can read every app backup. Do not paste it into a ticket or a chat.",
							)}
						</Alert>
						<Text size="sm" fw={600}>
							{i18n._("Backup key (id {keyId})", { keyId: kit.keyId })}
						</Text>
						<CopyField value={kit.key} />
						<Text size="sm" fw={600}>
							{i18n._("Decrypt an archive without {appName}", {
								appName: APP_NAME,
							})}
						</Text>
						<Text size="xs" c="dimmed">
							{i18n._(
								"In bash or zsh, with openssl, zstd and tar. The first command reads the key without showing it; it never goes on a command line.",
							)}
						</Text>
						<CopyField
							block
							value={[
								kit.commands.setKey,
								kit.commands.decrypt,
								kit.commands.extract,
							].join("\n")}
						/>
						<Group>
							<Button
								size="xs"
								variant="default"
								leftSection={<Download size={14} />}
								onClick={() => download(kit)}
							>
								{i18n._("Download recovery kit")}
							</Button>
							<Button size="xs" variant="subtle" onClick={() => setKit(null)}>
								{i18n._("Hide")}
							</Button>
						</Group>
					</Stack>
				)}
			</Stack>
		</SectionCard>
	);
};
