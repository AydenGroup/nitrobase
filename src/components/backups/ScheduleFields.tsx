import { useLingui } from "@lingui/react";
import {
	Group,
	SegmentedControl,
	Select,
	Stack,
	Text,
	TextInput,
} from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { APP_NAME } from "#/config/shared.ts";
import { schedulerClockQueryOptions } from "#/features/backups/backups.query.ts";
import {
	buildSchedule,
	nextRunAt,
	parseSchedule,
	type SchedulePreset,
} from "#/libs/cron.ts";
import { formatDate, formatUtcOffset } from "#/libs/intl.ts";

/**
 * Daily / weekly / cron schedule picker (backup schedules, restore drills),
 * in the scheduler's time zone, with the next run. Reports the cron on
 * every change.
 */
export const ScheduleFields: React.FC<{
	initialCron: string;
	onChange: (cron: string) => void;
	label: string;
	/** Show the next run (hidden while the schedule is off). */
	showNextRun?: boolean;
}> = ({ initialCron, onChange, label, showNextRun = true }) => {
	const { i18n } = useLingui();
	const initial = parseSchedule(initialCron);
	const [preset, setPreset] = useState<SchedulePreset>(initial.preset);
	const [hour, setHour] = useState(initial.hour);
	const [weekday, setWeekday] = useState(initial.weekday);
	const [custom, setCustom] = useState(initialCron);
	const clock = useQuery(schedulerClockQueryOptions);
	const update = (next: {
		preset?: SchedulePreset;
		hour?: number;
		weekday?: number;
		custom?: string;
	}) => {
		const merged = { preset, hour, weekday, custom, ...next };
		if (next.preset !== undefined) setPreset(next.preset);
		if (next.hour !== undefined) setHour(next.hour);
		if (next.weekday !== undefined) setWeekday(next.weekday);
		if (next.custom !== undefined) setCustom(next.custom);
		onChange(buildSchedule(merged, merged.custom));
	};
	// Next run in the scheduler's zone, shown in the viewer's.
	const cron = buildSchedule({ preset, hour, weekday }, custom);
	const nextRun = nextRunAt(cron, { timezone: clock.data?.timeZone });
	const weekdays = Array.from({ length: 7 }, (_, day) => ({
		value: String(day),
		// 2023-01-01 was a Sunday (cron day 0).
		label: formatDate(i18n.locale, new Date(Date.UTC(2023, 0, 1 + day)), {
			weekday: "long",
			timeZone: "UTC",
		}),
	}));
	const hours = Array.from({ length: 24 }, (_, value) => ({
		value: String(value),
		label: `${String(value).padStart(2, "0")}:00`,
	}));

	return (
		<>
			<Stack gap={4}>
				<Text size="sm" fw={500}>
					{label}
				</Text>
				<SegmentedControl
					value={preset}
					onChange={(value) => update({ preset: value as SchedulePreset })}
					data={[
						{ value: "daily", label: i18n._("Daily") },
						{ value: "weekly", label: i18n._("Weekly") },
						{ value: "custom", label: i18n._("Custom (cron)") },
					]}
				/>
			</Stack>
			<Group grow>
				{preset === "weekly" && (
					<Select
						label={i18n._("Day")}
						data={weekdays}
						value={String(weekday)}
						onChange={(value) => value && update({ weekday: Number(value) })}
						allowDeselect={false}
					/>
				)}
				{preset !== "custom" ? (
					<Select
						label={
							clock.data
								? i18n._("Time ({zone}, {offset})", {
										zone: clock.data.timeZone,
										offset: formatUtcOffset(clock.data.offsetMinutes),
									})
								: i18n._("Time")
						}
						description={i18n._("The time zone of the {appName} server", {
							appName: APP_NAME,
						})}
						data={hours}
						value={String(hour)}
						onChange={(value) => value && update({ hour: Number(value) })}
						allowDeselect={false}
					/>
				) : (
					<TextInput
						label={i18n._("Cron expression")}
						description={i18n._(
							"minute hour day month weekday, e.g. 30 2 * * 1-5",
						)}
						value={custom}
						onChange={(event) => update({ custom: event.currentTarget.value })}
						ff="monospace"
					/>
				)}
			</Group>
			{showNextRun && (
				<Text size="xs" c="dimmed">
					{nextRun
						? i18n._("Next run: {date}", {
								date: formatDate(i18n.locale, nextRun, {
									dateStyle: "full",
									timeStyle: "short",
								}),
							})
						: preset === "custom"
							? i18n._("Not a valid cron expression yet.")
							: null}
				</Text>
			)}
		</>
	);
};
