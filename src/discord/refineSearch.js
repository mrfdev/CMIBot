import { ComponentType, TextInputStyle } from "discord.js";
import { sanitizeForDisplay } from "../security.js";

const MODES = [
  { value: "exact", label: "Exact", description: "Match the phrase first, then all its words." },
  { value: "whole", label: "Whole words", description: "Match complete words or phrases." },
  { value: "broad", label: "Broad", description: "Include partial matches on individual words." },
];

function field(label, component, description) {
  return { type: ComponentType.Label, label, component, description };
}

function select(customId, options, selected) {
  return {
    type: ComponentType.StringSelect,
    custom_id: customId,
    options: options.map((option) => ({ ...option, default: option.value === selected })),
  };
}

export function createRefinementModal(customId, search, plugin, config) {
  const { profileName, keyword, file, mode, limit, related } = search;
  const maximum = plugin.profiles[profileName].maxResultLimit ?? config.search.maxResultLimit;
  const limits = Array.from({ length: maximum }, (_, i) => ({ label: String(i + 1), value: String(i + 1) }));
  const components = [
    field("Keyword or phrase", {
      type: ComponentType.TextInput, style: TextInputStyle.Short, custom_id: "keyword",
      value: keyword, max_length: Math.min(config.security.queryMaxLength, 4000), required: true,
    }, "Only you will see the results. This search skips AI summaries."),
  ];
  if (profileName === "config") {
    components.push(field("Config file", {
      type: ComponentType.TextInput, style: TextInputStyle.Short, custom_id: "file",
      value: file || undefined, max_length: 240, required: false, placeholder: "All config files",
    }, "Enter an indexed filename or path. Clear it to search all config files."));
  }
  components.push(
    field("Match mode", select("mode", MODES, mode)),
    field("Results per page", select("limit", limits, String(limit))),
    field("Include related entries", { type: ComponentType.Checkbox, custom_id: "related", default: related }),
  );
  return { custom_id: customId, title: `Refine ${plugin.label} · ${profileName}`.slice(0, 45), components };
}

export function readRefinement(fields, profileName, maximum) {
  try {
    const keyword = fields.getTextInputValue("keyword");
    const file = profileName === "config" ? fields.getTextInputValue("file") : "";
    const modes = fields.getStringSelectValues("mode");
    const limits = fields.getStringSelectValues("limit");
    const related = fields.getCheckbox("related");
    if (typeof keyword !== "string" || typeof file !== "string" || file.length > 240 || typeof related !== "boolean") {
      return null;
    }
    if (!Array.isArray(modes) || modes.length !== 1 || !MODES.some(({ value }) => modes[0] === value)) return null;
    if (!Array.isArray(limits) || limits.length !== 1 || typeof limits[0] !== "string") return null;
    if (!/^[1-9]\d?$/.test(limits[0]) || Number(limits[0]) > maximum) return null;
    // The normal search path validates the submitted keyword and resolves the indexed file.
    return { profileName, keyword, file, mode: modes[0], limit: Number(limits[0]), related, refined: true };
  } catch {
    // Discord.js rejects missing fields and unexpected component types.
    return null;
  }
}

export function formatSearchFilters(search, plugin) {
  const { profileName, file, mode, limit, related } = search;
  return [
    `**${plugin.label} · ${profileName}**`,
    profileName === "config" && (file ? `\`file:${sanitizeForDisplay(file)}\`` : "All config files"),
    `\`mode:${mode}\``, `\`limit:${limit}\``, `\`related:${related}\``,
  ].filter(Boolean).join(" · ");
}
