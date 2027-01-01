import { changeLinesFromHtml, decodeBase64Html } from "../src/versionChanges.js";
import { readBoundedResponseText } from "../src/upstreamResponse.js";
import { createUpstreamResilience, parseRetryAfter, upstreamProvider, UpstreamHttpError } from "../src/upstreamResilience.js";
import { PLUGIN_DEFINITIONS } from "./plugin-definitions.mjs";

const SPIGOT = "https://www.spigotmc.org/";
const VOXEL = "https://voxel.shop/product/228/cmi/updates";

export function releaseClient(request = fetch, pauses = {}) {
  const resilience = createUpstreamResilience({ maxAttempts: 1 });
  resilience.restorePauses(pauses);
  const client = (url, options) => {
    const provider = upstreamProvider(url);
    return resilience.execute(url, async () => {
      const response = await request(url, options);
      if (response.status >= 400) {
        await response.body?.cancel();
        throw new UpstreamHttpError(response.status, {
          retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
        });
      }
      return response;
    }, { provider });
  };
  client.getPauses = resilience.getPauses;
  return client;
}

export function releasePlugin({ id, version }) {
  const plugin = PLUGIN_DEFINITIONS.find((item) => item.id === id && item.resourceId);
  if (!plugin || !/^\d{1,5}(?:\.\d{1,5}){2,3}$/.test(version)) throw new Error("Invalid plugin or release.");
  return plugin;
}

function spigotUrl(url, resourceId, suffix) {
  const match = /^https:\/\/www\.spigotmc\.org\/resources\/(?:[a-z0-9._-]+\.)?(\d+)\/(.+)$/i.exec(url);
  return match && Number(match[1]) === resourceId && match[2] === suffix;
}

export function isReleaseLink(release) {
  const { resourceId } = releasePlugin(release);
  const { source, url } = release;
  if (typeof url !== "string" || url.length > 420) return false;
  if (source === "Voxel") {
    return release.id === "cmi" && url.startsWith(VOXEL) && /^\?update=([1-9]\d{0,9})#update-\1$/.test(url.slice(VOXEL.length));
  }
  const suffix = url.match(/update\?update=[1-9]\d{0,9}$/)?.[0];
  return ["SpigotMC", "Spiget"].includes(source) && !!suffix && spigotUrl(url, resourceId, suffix);
}

async function read(url, request, resourceId, suffix) {
  const response = await request(url, {
    redirect: "manual", signal: AbortSignal.timeout(12_000),
    headers: { "user-agent": "LookupBot/0.1 (+https://github.com/mrfdev/CMIBot)" },
  });
  if (response.ok) return readBoundedResponseText(response);
  await response.body?.cancel();
  const destination = response.headers.get("location");
  if (resourceId && [301, 302].includes(response.status) && spigotUrl(destination, resourceId, suffix)) {
    return read(destination, request);
  }
  throw new Error("Release page unavailable.");
}

function spigotUpdate(html, resourceId, version) {
  const matches = [];
  for (const section of html.split(/<li\b(?=[^>]*\bresourceUpdate\b)/i).slice(1)) {
    const number = section.match(/^[^>]*\bid="update-([1-9]\d{0,9})"[^>]*>/i)?.[1];
    const heading = section.match(/<h2\b[^>]*>\s*<a href="([^"]+)">\s*([^<>]+?)\s*<\/a>/i);
    if (!number || !heading || heading[2] !== version) continue;
    const url = new URL(heading[1], SPIGOT).href;
    if (!spigotUrl(url, resourceId, "update?update=" + number)) continue;
    const body = section.match(/<article>\s*<blockquote\b[^>]*\bmessageText\b[^>]*>([\s\S]*?)<\/blockquote>\s*<\/article>/i)?.[1];
    if (body) matches.push({ url, body });
  }
  if (matches.length !== 1) throw new Error("No unique matching release.");
  return matches[0];
}

export function isReleaseImage(url) {
  return /^https:\/\/www\.spigotmc\.org\/attachments\/[a-z0-9._-]{1,140}-(?:png|jpe?g|gif|webp)\.\d{1,10}\/?$/i.test(url)
    || /^https:\/\/(?:www\.)?zrips\.net\/wp-content\/uploads\/\d{4}\/\d{2}\/[a-z0-9._-]{1,140}\.(?:png|jpe?g|gif|webp)$/i.test(url);
}

function notes(source, url, body) {
  const items = changeLinesFromHtml(body).map((text) => text.replace(/ +([.,!?])/g, "$1"));
  if (!items.length) throw new Error("No release notes.");
  const images = new Set();
  for (const [, src] of body.matchAll(/<img\b[^>]*?\ssrc=["']([^"']{1,300})["']/gi)) {
    const image = URL.parse(src, source === "Voxel" ? VOXEL : SPIGOT);
    if (image && isReleaseImage(image.href)) images.add(image.href);
    if (images.size === 3) break;
  }
  return { source, url, items, images: [...images] };
}

function voxelUpdate(html, version) {
  const found = [];
  for (const section of html.split(/<div id="update-/i).slice(1)) {
    const number = section.match(/^([1-9]\d{0,9})">/)?.[1];
    const heading = section.match(/<a\b[^>]*href="#update-(\d+)"[^>]*>\s*([^<>]+?)\s*<\/a>/i);
    if (!number || heading?.[1] !== number || heading[2] !== version) continue;
    const content = section.match(/<div style="font-weight: bold">\s*([^<>]+?)\s*<\/div>\s*<div>([\s\S]+?)<\/div>\s*<\/div>/i);
    if (content?.[1] === version) {
      found.push(notes("Voxel", VOXEL + "?update=" + number + "#update-" + number, content[2]));
    }
  }
  if (found.length === 1) return found[0];
}

export async function getReleaseNotes(release, request = releaseClient()) {
  const { resourceId } = releasePlugin(release);
  const resource = "resources/" + resourceId;
  let url;
  try {
    const index = await read(SPIGOT + resource + "/updates", request, resourceId, "updates");
    url = spigotUpdate(index, resourceId, release.version).url;
    const full = spigotUpdate(await read(url, request), resourceId, release.version);
    if (url !== full.url) throw new Error("Different update returned.");
    return notes("SpigotMC", url, full.body);
  } catch {
    // The full page may be unavailable even when the index supplies a permalink.
  }
  try {
    const updates = JSON.parse(await read("https://api.spiget.org/v2/" + resource + "/updates?size=20&sort=-date", request));
    const matches = updates.filter((item) => item?.resource === resourceId && item.title === release.version);
    const item = matches[0];
    if (matches.length === 1 && Number.isSafeInteger(item.id) && item.id > 0) {
      const suffix = "update?update=" + item.id;
      if (!url || spigotUrl(url, resourceId, suffix)) {
        return notes("Spiget", url ?? SPIGOT + resource + "/" + suffix, decodeBase64Html(item.description));
      }
    }
  } catch {
    // An older feed must never authorize the wrong release.
  }
  if (release.id === "cmi") {
    const fallback = await read(VOXEL, request).catch(() => "");
    const match = voxelUpdate(fallback, release.version);
    if (match) return match;
  }
  throw new Error("No verified changelog for " + release.id + " " + release.version + ".");
}
