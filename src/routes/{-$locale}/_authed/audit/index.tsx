import { useLingui } from "@lingui/react";
import {
	Badge,
	Box,
	Button,
	CloseButton,
	Code,
	Divider,
	Drawer,
	Group,
	Paper,
	SegmentedControl,
	Select,
	Stack,
	Text,
	TextInput,
	ThemeIcon,
	Tooltip,
} from "@mantine/core";
import { useDebouncedValue, useMounted } from "@mantine/hooks";
import { useInfiniteQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
	AlertTriangle,
	ChevronRight,
	Cpu,
	Download,
	Eye,
	PlusCircle,
	RotateCcw,
	ScrollText,
	Search,
	ShieldAlert,
	SlidersHorizontal,
	User,
} from "lucide-react";
import { useState } from "react";
import { useCan } from "#/components/teams/useCan";
import { CopyIconButton } from "#/components/ui/CopyIconButton";
import { DataTable } from "#/components/ui/DataTable";
import { EmptyState } from "#/components/ui/EmptyState";
import { FilterBar } from "#/components/ui/FilterBar";
import { KeyValueList } from "#/components/ui/KeyValueList";
import { LocalDate } from "#/components/ui/LocalDate";
import { PageHeader } from "#/components/ui/PageHeader";
import { SectionCard } from "#/components/ui/SectionCard";
import {
	type AuditCategory,
	auditActions,
	auditCategories,
	isAuditAction,
} from "#/config/audit-actions.ts";
import { auditTargetTypes, isAuditTargetType } from "#/config/audit-targets.ts";
import { auditQueryOptions } from "#/features/audit/audit.query.ts";
import type { AuditEventDTO } from "#/features/audit/schema.ts";
import { clip } from "#/libs/format.ts";
import { formatDate, formatRelativeTime } from "#/libs/intl.ts";

export const Route = createFileRoute("/{-$locale}/_authed/audit/")({
	loader: ({ context }) => ({ crumb: context.i18n._("Audit log") }),
	component: Page,
});

const MAX_INLINE_META = 2;
const INLINE_META_CHARS = 28;

type ActionTone = {
	color: string;
	Icon: typeof ShieldAlert;
};

/** Visual cue so destructive, secret-revealing and routine events scan at a glance. */
function actionTone(actionId: string): ActionTone {
	if (
		/(delete|drop|wipe|revoke|disable|failed|rejected|rate_limited|remove)/.test(
			actionId,
		)
	) {
		return { color: "red", Icon: ShieldAlert };
	}
	if (
		/(reveal|rotate|takeover|overwrite|write|reset|terminal\.open)/.test(
			actionId,
		)
	) {
		return { color: "orange", Icon: Eye };
	}
	if (/(create|register|enable|accept|add|start)/.test(actionId)) {
		return { color: "teal", Icon: PlusCircle };
	}
	if (/(cancel|stop|unlink|rollback)/.test(actionId)) {
		return { color: "yellow", Icon: AlertTriangle };
	}
	return { color: "blue", Icon: SlidersHorizontal };
}

function parseMeta(meta: string | null): [string, unknown][] {
	if (!meta) return [];
	try {
		const parsed = JSON.parse(meta) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return Object.entries(parsed as Record<string, unknown>);
		}
		return [["", parsed]];
	} catch {
		return [["", meta]];
	}
}

function formatMetaValue(value: unknown): string {
	return typeof value === "string" ? value : JSON.stringify(value);
}

function Page() {
	const { i18n } = useLingui();
	const can = useCan();
	const mounted = useMounted();
	// Team activity needs audit.view; everyone sees their own account events.
	const [scope, setScope] = useState<"team" | "account">(
		can("audit.view") ? "team" : "account",
	);
	const [category, setCategory] = useState<string | null>(null);
	const [action, setAction] = useState<string | null>(null);
	const [search, setSearch] = useState("");
	const [q] = useDebouncedValue(search.trim(), 300);
	const [selected, setSelected] = useState<AuditEventDTO | null>(null);

	const filters = {
		scope,
		category: category ?? undefined,
		action: action ?? undefined,
		q: q || undefined,
	};
	const activeFilterCount =
		(category ? 1 : 0) + (action ? 1 : 0) + (search.trim() ? 1 : 0);

	const clearFilters = () => {
		setCategory(null);
		setAction(null);
		setSearch("");
	};

	const query = useInfiniteQuery(auditQueryOptions(filters));
	const rows = query.data?.pages.flatMap((page) => page.rows) ?? [];
	const exportParams = new URLSearchParams(
		Object.entries(filters).filter(([, value]) => value) as [string, string][],
	);
	const label = (id: string) =>
		isAuditAction(id) ? i18n._(auditActions[id].label) : id;
	const categoryLabel = (id: string) =>
		isAuditAction(id)
			? i18n._(auditCategories[auditActions[id].category])
			: null;
	const targetTypeLabel = (type: string) =>
		isAuditTargetType(type) ? i18n._(auditTargetTypes[type]) : type;

	return (
		<Stack gap="lg">
			<PageHeader
				title={i18n._("Audit log")}
				description={i18n._(
					"Sign-ins, secret reveals, deploys and other sensitive actions. Secrets are never recorded.",
				)}
				actions={
					<Button
						variant="default"
						component="a"
						href={`/api/audit/export?${exportParams.toString()}`}
						leftSection={<Download size={16} />}
					>
						{i18n._("Export CSV")}
					</Button>
				}
			/>

			<Group justify="space-between" align="flex-end" wrap="wrap" gap="sm">
				<SegmentedControl
					value={scope}
					onChange={(value) => setScope(value as "team" | "account")}
					data={[
						{
							value: "team",
							label: i18n._("Team activity"),
							disabled: !can("audit.view"),
						},
						{ value: "account", label: i18n._("My account") },
					]}
				/>

				<FilterBar activeCount={activeFilterCount} onClear={clearFilters}>
					{(stacked) => (
						<>
							<Select
								aria-label={i18n._("Category")}
								label={stacked ? i18n._("Category") : undefined}
								placeholder={i18n._("Category")}
								data={Object.entries(auditCategories).map(([value, text]) => ({
									value,
									label: i18n._(text),
								}))}
								value={category}
								onChange={(value) => {
									setCategory(value);
									setAction(null);
								}}
								clearable
								w={stacked ? "100%" : 190}
							/>
							<Select
								aria-label={i18n._("Action")}
								label={stacked ? i18n._("Action") : undefined}
								placeholder={i18n._("Action")}
								data={Object.entries(auditActions)
									.filter(
										([, meta]) =>
											!category ||
											meta.category === (category as AuditCategory),
									)
									.map(([value, meta]) => ({
										value,
										label: i18n._(meta.label),
									}))}
								value={action}
								onChange={setAction}
								clearable
								searchable
								w={stacked ? "100%" : 240}
							/>
							<TextInput
								aria-label={i18n._("Search")}
								label={stacked ? i18n._("Search") : undefined}
								placeholder={i18n._("Target, IP or details")}
								leftSection={<Search size={14} />}
								rightSection={
									search ? (
										<CloseButton
											size="sm"
											onClick={() => setSearch("")}
											aria-label={i18n._("Clear filters")}
										/>
									) : undefined
								}
								value={search}
								onChange={(event) => setSearch(event.currentTarget.value)}
								w={stacked ? "100%" : 240}
							/>
							{!stacked && activeFilterCount > 0 && (
								<Button
									variant="subtle"
									color="gray"
									size="sm"
									leftSection={<RotateCcw size={14} />}
									onClick={clearFilters}
								>
									{i18n._("Clear filters")}
								</Button>
							)}
						</>
					)}
				</FilterBar>
			</Group>

			<SectionCard flush>
				<DataTable
					rows={rows}
					loading={query.isLoading}
					getRowKey={(row) => String(row.id)}
					onRowClick={(row) => setSelected(row)}
					empty={
						<EmptyState
							compact
							icon={ScrollText}
							title={i18n._("No matching events")}
							description={i18n._("Try other filters.")}
							actionLabel={
								activeFilterCount > 0 ? i18n._("Clear filters") : undefined
							}
							action={activeFilterCount > 0 ? clearFilters : undefined}
						/>
					}
					columns={[
						{
							key: "action",
							header: i18n._("Action"),
							mobile: "title",
							render: (row) => {
								const { color, Icon } = actionTone(row.action);
								const cat = categoryLabel(row.action);
								return (
									<Group gap="sm" wrap="nowrap" align="center">
										<ThemeIcon
											size="sm"
											radius="xl"
											variant="light"
											color={color}
											style={{ flexShrink: 0 }}
										>
											<Icon size={13} />
										</ThemeIcon>
										<Stack gap={2} style={{ minWidth: 0 }}>
											<Tooltip label={row.action} openDelay={300}>
												<Text size="sm" fw={500} lh={1.3} truncate>
													{label(row.action)}
												</Text>
											</Tooltip>
											{cat && (
												<Text size="xs" c="dimmed" lh={1.2}>
													{cat}
												</Text>
											)}
										</Stack>
									</Group>
								);
							},
						},
						{
							key: "target",
							header: i18n._("Target"),
							render: (row) =>
								row.targetType ? (
									<Group gap={6} wrap="nowrap">
										<Badge
											size="xs"
											variant="light"
											color="gray"
											style={{ flexShrink: 0 }}
										>
											{targetTypeLabel(row.targetType)}
										</Badge>
										<Tooltip
											label={row.targetId ?? ""}
											disabled={!row.targetId || !row.targetName}
										>
											<Text
												size="sm"
												fw={row.targetName ? 500 : undefined}
												ff={row.targetName ? undefined : "monospace"}
												c={row.targetName ? undefined : "dimmed"}
												truncate
												maw={180}
											>
												{row.targetName ?? row.targetId}
											</Text>
										</Tooltip>
									</Group>
								) : (
									<Text size="sm" c="dimmed">
										—
									</Text>
								),
						},
						{
							key: "who",
							header: i18n._("By"),
							render: (row) => (
								<Tooltip label={row.userAgent ?? ""} disabled={!row.userAgent}>
									<Group gap="xs" wrap="nowrap">
										<ThemeIcon
											size="sm"
											radius="xl"
											variant="subtle"
											color="gray"
											style={{ flexShrink: 0 }}
										>
											{row.userEmail ? <User size={13} /> : <Cpu size={13} />}
										</ThemeIcon>
										<Stack gap={1} style={{ minWidth: 0 }}>
											<Text size="sm" lh={1.3} truncate maw={200}>
												{row.userEmail ?? i18n._("System")}
											</Text>
											<Text size="xs" c="dimmed" ff="monospace" lh={1.2}>
												{row.ip ?? i18n._("system")}
											</Text>
										</Stack>
									</Group>
								</Tooltip>
							),
						},
						{
							key: "meta",
							header: i18n._("Details"),
							hideOnMobile: true,
							render: (row) => <MetaPreview meta={row.meta} />,
						},
						{
							key: "at",
							header: i18n._("Time"),
							width: 150,
							render: (row) => {
								const fullDate = mounted
									? formatDate(i18n.locale, row.at, {
											dateStyle: "medium",
											timeStyle: "medium",
										})
									: "";
								return (
									<Tooltip label={fullDate} disabled={!fullDate}>
										<Stack gap={1} style={{ whiteSpace: "nowrap" }}>
											<Text size="sm" lh={1.3} suppressHydrationWarning>
												{mounted ? formatRelativeTime(i18n.locale, row.at) : ""}
											</Text>
											<Text size="xs" c="dimmed" lh={1.2}>
												<LocalDate
													value={row.at}
													options={{ dateStyle: "short", timeStyle: "short" }}
												/>
											</Text>
										</Stack>
									</Tooltip>
								);
							},
						},
						{
							key: "open",
							header: "",
							width: 32,
							align: "right",
							hideOnMobile: true,
							render: () => (
								<Box c="dimmed" style={{ display: "inline-flex" }}>
									<ChevronRight size={15} />
								</Box>
							),
						},
					]}
				/>
			</SectionCard>

			{query.hasNextPage && (
				<Group justify="center">
					<Button
						variant="default"
						loading={query.isFetchingNextPage}
						onClick={() => query.fetchNextPage()}
					>
						{i18n._("Load more")}
					</Button>
				</Group>
			)}

			<AuditEventDrawer
				event={selected}
				onClose={() => setSelected(null)}
				label={label}
				categoryLabel={categoryLabel}
				targetTypeLabel={targetTypeLabel}
			/>
		</Stack>
	);
}

/** Compact metadata preview for table cells: at most 2 chips + overflow count. */
function MetaPreview({ meta }: { meta: string | null }) {
	const entries = parseMeta(meta);
	if (entries.length === 0) {
		return (
			<Text size="sm" c="dimmed">
				—
			</Text>
		);
	}
	const visible = entries.slice(0, MAX_INLINE_META);
	const remaining = entries.length - visible.length;
	return (
		<Group gap={4} wrap="nowrap">
			{visible.map(([key, value]) => {
				const raw = formatMetaValue(value);
				const short =
					raw.length > INLINE_META_CHARS
						? `${clip(raw, INLINE_META_CHARS)}…`
						: raw;
				return (
					<Badge
						key={key || raw}
						size="sm"
						variant="light"
						color="gray"
						tt="none"
						fw={500}
						style={{ maxWidth: 200 }}
					>
						{key ? `${key}: ${short}` : short}
					</Badge>
				);
			})}
			{remaining > 0 && (
				<Badge size="sm" variant="outline" color="gray" fw={500}>
					+{remaining}
				</Badge>
			)}
		</Group>
	);
}

/** Full audit event inspection drawer opened on row click. */
function AuditEventDrawer({
	event,
	onClose,
	label,
	categoryLabel,
	targetTypeLabel,
}: {
	event: AuditEventDTO | null;
	onClose: () => void;
	label: (id: string) => string;
	categoryLabel: (id: string) => string | null;
	targetTypeLabel: (type: string) => string;
}) {
	const { i18n } = useLingui();
	const mounted = useMounted();
	const tone = event ? actionTone(event.action) : null;
	const entries = event ? parseMeta(event.meta) : [];
	const cat = event ? categoryLabel(event.action) : null;

	const prettyMeta = (() => {
		if (!event?.meta) return "";
		try {
			return JSON.stringify(JSON.parse(event.meta), null, 2);
		} catch {
			return event.meta;
		}
	})();

	return (
		<Drawer
			opened={event !== null}
			onClose={onClose}
			position="right"
			size="md"
			title={
				event && tone ? (
					<Group gap="sm" wrap="nowrap">
						<ThemeIcon size="md" radius="xl" variant="light" color={tone.color}>
							<tone.Icon size={15} />
						</ThemeIcon>
						<Stack gap={0}>
							<Text fw={600} size="sm" lh={1.3}>
								{label(event.action)}
							</Text>
							{cat && (
								<Text size="xs" c="dimmed" lh={1.2}>
									{cat}
								</Text>
							)}
						</Stack>
					</Group>
				) : (
					i18n._("Details")
				)
			}
		>
			{event && (
				<Stack gap="md">
					<Group gap="xs" align="center">
						<Code>{event.action}</Code>
						<CopyIconButton value={event.action} />
					</Group>

					<KeyValueList
						cols={2}
						items={[
							{
								key: "time",
								label: i18n._("Time"),
								value: (
									<Stack gap={2}>
										<LocalDate
											value={event.at}
											options={{ dateStyle: "medium", timeStyle: "medium" }}
										/>
										{mounted && (
											<Text size="xs" c="dimmed">
												{formatRelativeTime(i18n.locale, event.at)}
											</Text>
										)}
									</Stack>
								),
							},
							{
								key: "by",
								label: i18n._("By"),
								value: event.userEmail ?? i18n._("System"),
							},
							{
								key: "target",
								label: i18n._("Target"),
								value: event.targetType ? (
									<Stack gap={4}>
										<Group gap={6} wrap="nowrap">
											<Badge size="xs" variant="light" color="gray">
												{targetTypeLabel(event.targetType)}
											</Badge>
											{event.targetName && (
												<Text size="sm" fw={500}>
													{event.targetName}
												</Text>
											)}
										</Group>
										{event.targetId && (
											<Group gap={4} wrap="nowrap">
												<Code fz="xs">{event.targetId}</Code>
												<CopyIconButton value={event.targetId} size={12} />
											</Group>
										)}
									</Stack>
								) : (
									"—"
								),
							},
							{
								key: "ip",
								label: i18n._("IP address"),
								value: event.ip ? (
									<Group gap={4} wrap="nowrap">
										<Code fz="xs">{event.ip}</Code>
										<CopyIconButton value={event.ip} size={12} />
									</Group>
								) : (
									i18n._("System")
								),
							},
						]}
					/>

					{event.userAgent && (
						<Stack gap={4}>
							<Text size="xs" c="dimmed" fw={500} tt="uppercase">
								User-Agent
							</Text>
							<Paper withBorder p="xs" radius="sm">
								<Text
									size="xs"
									ff="monospace"
									style={{ wordBreak: "break-all" }}
								>
									{event.userAgent}
								</Text>
							</Paper>
						</Stack>
					)}

					{entries.length > 0 && (
						<>
							<Divider />
							<Stack gap="xs">
								<Group justify="space-between" align="center">
									<Text size="xs" c="dimmed" fw={600} tt="uppercase">
										{i18n._("Details")}
									</Text>
									<CopyIconButton value={prettyMeta} label={i18n._("JSON")} />
								</Group>
								<Paper withBorder p="sm" radius="sm">
									<Stack gap="xs">
										{entries.map(([key, value], index) => (
											<Stack key={key || index} gap={2}>
												{key && (
													<Text size="xs" c="dimmed" fw={500}>
														{key}
													</Text>
												)}
												<Code
													block={typeof value === "object" && value !== null}
													fz="xs"
													style={{ wordBreak: "break-word" }}
												>
													{typeof value === "object" && value !== null
														? JSON.stringify(value, null, 2)
														: formatMetaValue(value)}
												</Code>
											</Stack>
										))}
									</Stack>
								</Paper>
							</Stack>
						</>
					)}
				</Stack>
			)}
		</Drawer>
	);
}
