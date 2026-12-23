import { useLingui } from "@lingui/react";
import {
	Alert,
	Badge,
	Button,
	Group,
	PasswordInput,
	Stack,
	Table,
	Text,
} from "@mantine/core";
import { modals } from "@mantine/modals";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, KeyRound } from "lucide-react";
import { useState } from "react";
import { CopyField } from "#/components/ui/CopyField";
import { SectionCard } from "#/components/ui/SectionCard";
import { useAppMutation } from "#/components/ui/useAppMutation";
import { APP_NAME } from "#/config/shared.ts";
import {
	importBackupKeyFn,
	revealRecoveryKitFn,
} from "#/features/backups/backups.functions.ts";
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
	const [importKey, setImportKey] = useState("");
	const importing = useAppMutation({
		mutationFn: async (key: string) =>
			await importBackupKeyFn({ data: { key } }),
		field: "key",
		success: (data) =>
			data.added
				? i18n._("Backup key {keyId} added to the keyring", {
						keyId: data.keyId,
					})
				: i18n._("Backup key {keyId} is already in the keyring", {
						keyId: data.keyId,
					}),
		onSuccess: () => {
			setImportKey("");
			queryClient.invalidateQueries({
				queryKey: backupKeyStatusQueryOptions.queryKey,
			});
		},
	});
	const sourceLabel = {
		generated: i18n._("generated here"),
		imported: i18n._("imported"),
		legacy: i18n._("generated here"),
	} as const;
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
			i18n._(
				"Needs openssl with -pbkdf2 (OpenSSL 1.1.1 or later, or LibreSSL 3: the openssl that ships with macOS works), zstd and tar.",
			),
			"",
			i18n._(
				"0. Check the archive's sha256 against the checksum shown in Backups (macOS: the second command):",
			),
			`   ${value.commands.checksum}`,
			`   ${value.commands.checksumMac}`,
			i18n._("1. Put the key in the environment (paste it, nothing is shown):"),
			`   ${value.commands.setKey}`,
			i18n._("2. Decrypt the downloaded archive:"),
			`   ${value.commands.decrypt}`,
			i18n._("3. Unpack it:"),
			`   ${value.commands.extract}`,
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
				{status.data?.keyId && !status.data.kitSaved && (
					<Alert color="yellow" variant="light">
						{i18n._(
							"The recovery kit of the current backup key was never revealed. Reveal it once and keep it away from this server: with the {appName} backup and ENCRYPTION_KEY, it is the only way to read encrypted archives if this database is lost.",
							{ appName: APP_NAME },
						)}
					</Alert>
				)}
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
								"No backup key yet: it is created when the panel starts (or when you reveal the recovery kit).",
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
								"In bash or zsh, with openssl (1.1.1 or later, or LibreSSL 3: the one that ships with macOS works), zstd and tar. Check the sha256 first (macOS: shasum -a 256). The key is read without being shown; it never goes on a command line.",
							)}
						</Text>
						<CopyField
							block
							value={[
								kit.commands.checksum,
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
				{(status.data?.keys.length ?? 0) > 1 && (
					<Table fz="sm" verticalSpacing={4}>
						<Table.Tbody>
							{status.data?.keys.map((key) => (
								<Table.Tr key={key.keyId}>
									<Table.Td ff="monospace">{key.keyId}</Table.Td>
									<Table.Td>{sourceLabel[key.source]}</Table.Td>
									<Table.Td>
										{key.current && (
											<Badge size="xs" variant="light">
												{i18n._("current")}
											</Badge>
										)}
									</Table.Td>
								</Table.Tr>
							))}
						</Table.Tbody>
					</Table>
				)}
				<Stack gap={4}>
					<Text size="sm" fw={600}>
						{i18n._("Import a key from a recovery kit")}
					</Text>
					<Text size="xs" c="dimmed">
						{i18n._(
							"Archives encrypted with another key (another instance's, or from before a lost database) restore here once their key is in the keyring. Importing never replaces the key new backups use. Recorded in the audit log.",
						)}
					</Text>
					<Group align="flex-start" gap="xs" wrap="nowrap">
						<PasswordInput
							style={{ flex: 1 }}
							size="xs"
							placeholder={i18n._("64 hexadecimal characters")}
							aria-label={i18n._("Backup key to import")}
							value={importKey}
							onChange={(event) => {
								setImportKey(event.currentTarget.value);
								importing.clearFieldError();
							}}
							error={importing.fieldError()}
							autoComplete="off"
						/>
						<Button
							size="xs"
							variant="default"
							disabled={!importKey.trim()}
							loading={importing.isPending}
							onClick={() => importing.mutate(importKey)}
						>
							{i18n._("Import key")}
						</Button>
					</Group>
				</Stack>
			</Stack>
		</SectionCard>
	);
};
