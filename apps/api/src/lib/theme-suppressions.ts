// #1108 (design 57 §19.9.10): the themes the request route does not take.
//
// Bundled with the Worker (every develop merge deploys it), so no read is
// added to a request. It can be older than develop's; the guard is the check
// at develop's tip right before a publish (promote.ts, prod-new-theme.ts).

import { parseThemeSuppressions, themeSuppression } from "@paperpilot/core/theme-names";
import aliases from "../../../../data/config/theme_aliases.json";
import suppressions from "../../../../data/config/theme_suppressions.json";

export interface ThemeBlockList {
  suppressions: unknown;
  aliases: unknown;
}

export const BUNDLED_BLOCK_LIST: ThemeBlockList = { suppressions, aliases };

/** Throws when the list is not in shape. */
export async function isThemeBlocked(slug: string, list: ThemeBlockList): Promise<boolean> {
  const listed = parseThemeSuppressions(list.suppressions);
  return (await themeSuppression(slug, listed, () => list.aliases)) !== null;
}
