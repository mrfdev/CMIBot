import path from "node:path";

// Exclude these even when an operator supplies a broad glob or a literal file.
const runtimeDirectory = /(?:^|\/)(?:\.deploy|\.scratch|servers|saves?|logs|selllogs|moneylogs?|(?:database|file)?backups?|playerdata|userdata|customalias|customtext|dialogs|kits)\//i;
const runtimeFile = /(?:^|\/)(?:skinscache|shopvotes|signs|activeboosts|blockownerships)\.ya?ml$/i;

export function isExcludedSnapshotPath(name) {
  const normalized = name.replaceAll("\\", "/");
  return runtimeDirectory.test(normalized) || runtimeFile.test(normalized);
}

// Only reviewed fresh-install YAML belongs in a snapshot. Keep this independent
// of operator search overrides and of the separately maintained data/ indexes.
const generatedSources = [
  "CMIPlugin/CMI/config.yml",
  "CMIPlugin/CMI/Settings/*.yml",
  "CMIPlugin/CMI/Translations/Locale_*.yml",
  "CMIPlugin/CMI/Translations/DeathMessages/Locale_*.yml",
  "CMILibPlugin/CMILib/config.yml",
  "CMILibPlugin/CMILib/Translations/Locale_*.yml",
  "CMILibPlugin/CMILib/Translations/Items/items_*.yml",
  "JobsPlugin/{boostedItems,generalConfig,restrictedAreas,restrictedBlocks,schedule,shopItems,titleConfig}.yml",
  "JobsPlugin/jobs/*.yml",
  "JobsPlugin/locale/messages_*.yml",
  "JobsPlugin/TranslatableWords/Words_*.yml",
  "ResidencePlugin/{config,flags,groups}.yml",
  "ResidencePlugin/Language/*.yml",
  "MFMPlugin/{config,Locale/Locale_*}.yml",
  "TryMePlugin/{Break,Custom,Decode,Eat,Flash,HangMan,Kill,Math,Place,Questions,Rewards,Schedule}.yml",
  "{BottledExp,SVIS,TradeMe,TryMe}Plugin/{config,Locale_*}.yml",
  "BottledExpPlugin/recipes.yml",
];

export function isGeneratedSource(name) {
  const normalized = name.replaceAll("\\", "/");
  return !isExcludedSnapshotPath(normalized) &&
    generatedSources.some((pattern) => path.posix.matchesGlob(normalized, pattern));
}
