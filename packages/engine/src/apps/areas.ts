import { APP_CHANNEL_TOOLS, registerChannelTools } from "./channel-tools";
import type { AppPrincipal } from "./grants";
import { APP_ROUTINE_TOOLS, registerRoutineTools } from "./routine-tools";
import type { AppsToolDeps, RegisterTool } from "./tools";
import type { AppScope } from "./urls";

/**
 * The tools of each area of the app (ADR 0119 addendum of 2026-12-08): one file per area, each with its tools' scopes
 * in registration order and one registrar. A new area adds one line to each list below.
 */
const AREAS = [APP_ROUTINE_TOOLS, APP_CHANNEL_TOOLS] as const;

type KeysOf<T> = T extends unknown ? keyof T : never;
export type AreaToolName = KeysOf<(typeof AREAS)[number]>;

export function registerAreaTools(deps: AppsToolDeps, p: AppPrincipal, tool: RegisterTool) {
  registerRoutineTools(deps, p, tool);
  registerChannelTools(deps, p, tool);
}

/** The area tools a connection holding `scopes` lists, in the order `tools/list` shows them. */
export const areaToolNames = (scopes: readonly AppScope[]) =>
  AREAS.flatMap((area) => Object.entries(area).flatMap(([name, scope]) => (scopes.includes(scope) ? [name] : [])));

/** The area tools a read-only connection lists. */
export const AREA_READ_TOOL_NAMES = areaToolNames(["read"]);
