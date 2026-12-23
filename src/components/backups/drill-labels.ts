import type { I18n, MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type {
	DrillCheckKind,
	DrillCheckStatus,
	DrillFacts,
} from "#/config/backup-drill.ts";
import type { StatusMeta } from "#/config/status.ts";
import { formatBytes } from "#/libs/intl.ts";

export const drillCheckKindLabels = {
	archive: msg({ id: "Archive" }),
	volume: msg({ id: "Volume" }),
	path: msg({ id: "Folder" }),
	database: msg({ id: "Database" }),
	table: msg({ id: "Table" }),
	collection: msg({ id: "Collection" }),
	cleanup: msg({ id: "Cleanup" }),
} satisfies Record<DrillCheckKind, MessageDescriptor>;

export const drillCheckStatuses = {
	passed: { label: msg({ id: "Passed" }), tone: "success" },
	warning: { label: msg({ id: "Warning" }), tone: "warning" },
	failed: { label: msg({ id: "Failed" }), tone: "danger" },
	skipped: { label: msg({ id: "Not compared" }), tone: "neutral" },
} satisfies Record<DrillCheckStatus, StatusMeta>;

/** Measured facts in the reader's language ("12 files · 3.4 MB"). */
export function formatDrillFacts(
	i18n: I18n,
	facts: DrillFacts | undefined,
): string {
	if (!facts) return "—";
	const parts: string[] = [];
	if (facts.rows !== undefined) {
		parts.push(
			i18n._("{count, plural, one {# row} other {# rows}}", {
				count: facts.rows,
			}),
		);
	}
	if (facts.hasRows !== undefined) {
		parts.push(facts.hasRows ? i18n._("has rows") : i18n._("empty"));
	}
	if (facts.keys !== undefined) {
		parts.push(
			i18n._("{count, plural, one {# key} other {# keys}}", {
				count: facts.keys,
			}),
		);
	}
	if (facts.documents !== undefined) {
		parts.push(
			i18n._("{count, plural, one {# document} other {# documents}}", {
				count: facts.documents,
			}),
		);
	}
	if (facts.files !== undefined) {
		parts.push(
			i18n._("{count, plural, one {# file} other {# files}}", {
				count: facts.files,
			}),
		);
	}
	if (facts.bytes !== undefined)
		parts.push(formatBytes(i18n.locale, facts.bytes));
	if (facts.errors !== undefined) {
		parts.push(
			i18n._("{count, plural, one {# SQL error} other {# SQL errors}}", {
				count: facts.errors,
			}),
		);
	}
	return parts.length ? parts.join(" · ") : "—";
}
