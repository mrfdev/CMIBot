import { ButtonStyle, ComponentType as Type, MessageFlags } from "discord.js";
import { isReleaseImage, isReleaseLink, releasePlugin } from "./announcement-sources.mjs";

const MAX_HIGHLIGHTS = 5;
const repositories = {
  cmi: "CMI", cmilib: "CMILib", jobs: "Jobs", mfm: "MobFarmManager",
  trademe: "TradeMe", residence: "Residence", bottledexp: "BottledExp", tryme: "TryMe",
};

const text = (content) => ({ type: Type.TextDisplay, content });
const button = (label, url) => ({ type: Type.Button, style: ButtonStyle.Link, label, url });

function plainText(value) {
  return value.replace(/<[^>]*>|https?:\/\/\S+|(?:www\.|discord\.gg\/)\S+/gi, " ")
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u206f<>@*_~|[\]\\]/gu, "")
    .replace(/\s+/g, " ").trim();
}

export function releaseHighlights(release) {
  if (!isReleaseLink(release) || !Array.isArray(release.images) || release.images.length > 3 ||
      !release.images.every((url) => typeof url === "string" && isReleaseImage(url))) {
    throw new Error("Untrusted release destination.");
  }
  if (release.highlights !== undefined) {
    const complete = release.highlights?.allChanges;
    if (complete && (!release.items.length || release.items.length > MAX_HIGHLIGHTS ||
        release.items.some(item => item.endsWith("…")))) {
      throw new Error("Only short, complete changelogs can use allChanges.");
    }
    const lines = complete ?? release.highlights;
    if (!Array.isArray(lines) || !lines.length || lines.length > MAX_HIGHLIGHTS ||
        !lines.every((line) => typeof line === "string" && line.length <= 200 &&
          line.trim() && plainText(line.replaceAll("**", "")) === line.replaceAll("**", ""))) {
      throw new Error("Use 1 to " + MAX_HIGHLIGHTS + " short, mention-free highlights.");
    }
    return lines;
  }
  const lines = release.items.map(plainText).filter(Boolean);
  if (!lines.length) throw new Error("No suitable highlights.");
  return lines.slice(0, MAX_HIGHLIGHTS);
}

function section(release) {
  const { id, label, resourceId } = releasePlugin(release);
  const title = "## [" + label + "](<https://www.spigotmc.org/resources/" + resourceId + "/updates>)  `" + release.version + "`";
  const points = releaseHighlights(release);
  const lines = points.length === 1 ? points[0] : points.map((item) => "- " + item).join("\n");
  const buttons = [{ ...button("Changelog", release.url), emoji: { name: "🟢" } }];
  if (repositories[id]) buttons.push(button("GitHub", "https://github.com/Zrips/" + repositories[id]));
  const parts = [text(title + "\n" + lines)];
  if (release.images.length) {
    parts.push({ type: Type.MediaGallery, items: release.images.map((url) => ({
      media: { url }, description: label + " " + release.version + " release illustration",
    })) });
  }
  const shown = new Set(points.map(plainText));
  const shortened = !release.highlights?.allChanges &&
    release.items.some(item => item.endsWith("…") || !shown.has(plainText(item)));
  if (shortened) {
    parts.push(text("These are just a few highlights. Check the **Changelog** for the full list."));
  }
  parts.push({ type: Type.ActionRow, components: buttons });
  return parts;
}

function detailPages(release, limit) {
  const { label } = releasePlugin(release);
  const pages = [];
  const title = "### " + label + " " + release.version + " · More changes";
  let content = title;
  const items = release.items.map(plainText).filter(Boolean);
  const shown = new Set(releaseHighlights(release).map(plainText));
  const lines = items.filter(item => !shown.has(item));
  for (const [index, line] of lines.entries()) {
    if (content.length + 3 + line.length > 1800) {
      if (pages.length + 1 === limit) {
        const remaining = lines.length - index;
        const more = remaining === 1 ? "1 more change" : remaining + " more changes";
        content += "\n\n[" + more + " in the full changelog](<" + release.url + ">)";
        break;
      }
      pages.push([text(content)]);
      content = title;
    }
    content += "\n- " + line;
  }
  if (content !== title) pages.push([text(content)]);
  return pages;
}

// Keep pages independent of interactions so the entire release can travel to followers.
export function announcementMessages({ releases, details = false }, { publish = false, roleIds = [] } = {}) {
  if (!Array.isArray(releases) || !releases.length || releases.length > 9 ||
      new Set(releases.map((r) => r.id)).size !== releases.length) throw new Error("Invalid release group.");
  const pages = [];
  for (let i = 0; i < releases.length; i += 2) {
    const components = section(releases[i]);
    if (releases[i + 1]) components.push({ type: Type.Separator }, ...section(releases[i + 1]));
    pages.push(components);
  }
  const extended = releases.filter((r) => r.items.length > 18 ||
    (r.items.length > MAX_HIGHLIGHTS && (details || r.images.length)));
  if (extended.length + pages.length > 8) throw new Error("Too many release pages. Split the announcement before sending.");
  for (const [index, release] of extended.entries()) {
    const available = Math.floor((8 - pages.length) / (extended.length - index));
    pages.push(...detailPages(release, details ? available : Math.min(available, 2)));
  }
  return pages.map((components, i) => {
    const roles = publish && i === 0 ? [...new Set(roleIds)] : [];
    if (!roles.every((id) => /^[1-9]\d{16,19}$/.test(id))) throw new Error("Invalid announcement role.");
    const parts = [];
    if (roles.length) parts.push(text(roles.map((id) => "<@&" + id + ">").join(" ")));
    const caption = [];
    if (!publish) caption.push("Private preview", "Mentions off");
    if (pages.length > 1) caption.push((i + 1) + "/" + pages.length);
    if (caption.length) parts.push(text("-# " + caption.join(" · ")));
    parts.push({ type: Type.Container, accent_color: 0x71d6a5, components });
    return {
      flags: MessageFlags.IsComponentsV2 | (roles.length ? 0 : MessageFlags.SuppressNotifications),
      allowed_mentions: roles.length ? { parse: [], roles } : { parse: [] },
      components: parts,
    };
  });
}
