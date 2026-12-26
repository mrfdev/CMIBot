export const PRIMARY_COMMAND_NAME = "lookup";
export const SUPPORTED_COMMAND_NAMES = new Set([PRIMARY_COMMAND_NAME]);
export const MAX_RESULT_LIMIT = 15;
export const MATERIAL_MAX_RESULT_LIMIT = 25;
export const NO_MENTIONS = { parse: [] };
export const DATA_CHANGED = {
  content: "The lookup data changed during this search. Please run the command again.",
  allowedMentions: NO_MENTIONS,
};
