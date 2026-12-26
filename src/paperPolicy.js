// Build numbers come from Fill. Changing the supported version is a separate decision.
export const ZRIPS_PAPER_VERSION = "26.3";
export const COMPARISON_PAPER_VERSION = "26.4.1";

export function isRecommendedPaper(version, channel) {
  return version === ZRIPS_PAPER_VERSION && channel === "STABLE";
}
