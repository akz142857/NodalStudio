import { formatCommandShortcut } from "../command-shortcuts";

export const QUERY_RUN_SHORTCUT = "Mod+R";
export const QUERY_RUN_ENTER_SHORTCUT = "Mod+Enter";
export const QUERY_RUN_CURRENT_SHORTCUT = "Mod+Shift+R";
export const QUERY_EXPLAIN_SHORTCUT = "Mod+E";
export const QUERY_STOP_SHORTCUT = "Mod+.";

export const queryKeys = {
  run: formatCommandShortcut(QUERY_RUN_SHORTCUT),
  current: formatCommandShortcut(QUERY_RUN_CURRENT_SHORTCUT),
  explain: formatCommandShortcut(QUERY_EXPLAIN_SHORTCUT),
  stop: formatCommandShortcut(QUERY_STOP_SHORTCUT),
};
