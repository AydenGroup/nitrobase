import { isNull } from "drizzle-orm";
import { apps } from "#/db/schema/apps.ts";

/**
 * Leave restore drill copies out (`apps.drill_id` set): they exist for
 * minutes, belong to a drill job and must never show in a listing, count,
 * scan or background job. Every query over many apps adds it; lookups by
 * id (the drill's own job) don't.
 */
export function notDrillApp() {
	return isNull(apps.drillId);
}
