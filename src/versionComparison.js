export const PLACEHOLDER_DEV = /^(\d+(?:\.\d+)+)-DEV-([1-9]\d*)$/;

export function compareVersions(left, right) {
  const toParts = (value) =>
    String(value)
      .split(/[.-]/)
      .map((part) => (/^\d+$/.test(part) ? Number(part) : part.toLowerCase()));
  const leftParts = toParts(left);
  const rightParts = toParts(right);
  const length = Math.max(leftParts.length, rightParts.length);

  for (let index = 0; index < length; index += 1) {
    const leftPart = leftParts[index] ?? 0;
    const rightPart = rightParts[index] ?? 0;
    if (leftPart === rightPart) {
      continue;
    }
    if (typeof leftPart === "number" && typeof rightPart === "number") {
      return leftPart > rightPart ? 1 : -1;
    }
    return String(leftPart).localeCompare(String(rightPart));
  }
  return 0;
}

export function comparePluginVersions(id, left, right) {
  if (id === "placeholderapi") {
    // A final release supersedes all of its numbered development builds.
    const a = String(left).match(PLACEHOLDER_DEV);
    const b = String(right).match(PLACEHOLDER_DEV);
    if (a || b) {
      const base = compareVersions(a?.[1] ?? left, b?.[1] ?? right);
      if (base) return base;
      if (!a || !b) return a ? -1 : 1;
      return Number(a[2]) - Number(b[2]);
    }
  }
  return compareVersions(left, right);
}

export function comparePluginRelease(plugin, upstream) {
  const versionComparison = comparePluginVersions(plugin.id, plugin.version, upstream.version);
  if (versionComparison !== 0) {
    return versionComparison;
  }
  if (plugin.build == null || upstream.build == null) {
    return 0;
  }
  return Number(plugin.build) - Number(upstream.build);
}

export function formatPluginRelease(version, build) {
  return build == null ? String(version) : `${version} build ${build}`;
}
