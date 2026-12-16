// Reads the open DM from the page: channel, author, text, time, links, and attachments.

const MESSAGE_ID_RE = /^chat-messages-(\d+)-(\d+)$/;
const CDN_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const PREVIEW_PARAMS = new Set(["format", "quality", "width", "height"]);
const SIZE_RE =
  /(?:^|[\s(])(\d+(?:[.,]\d+)?)\s*(KB|MB|GB|TB|КБ|МБ|ГБ|ТБ|Кб|Мб|Гб|Ko|Mo|Go|B)(?=$|[\s),.;])/i;

export function parseDmLocation(href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const match = url.pathname.match(/^\/channels\/@me\/(\d+)(?:\/(\d+))?\/?$/);
  if (!match) return null;
  return { channelId: match[1], messageId: match[2] || null };
}

export function sanitizeFolderName(name) {
  const cleaned = String(name || "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim();
  return cleaned.slice(0, 80) || "dm";
}

export function mediaFileName(messageId, attachmentId, filename) {
  const base = String(filename || "file")
    .split(/[/\\]/)
    .pop();
  const clean = base.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").slice(0, 80);
  return `${messageId}_${attachmentId}_${clean || "file"}`;
}

export function readHeaderName(doc) {
  const heading = doc.querySelector("h1");
  if (!heading) return null;
  const describedBy = heading.getAttribute("aria-describedby");
  for (const span of heading.querySelectorAll("span")) {
    if (describedBy && span.id === describedBy) continue;
    const text = span.textContent.trim();
    if (text) return text;
  }
  const text = heading.textContent.trim();
  return text || null;
}

const HISTORY_SCROLL_SLACK_PX = 48;

// Scrolling toward older messages decreases scrollTop and moves the first row down.
// Hold only when that row stayed put while scrollTop ran ahead of it.
export function shouldHoldHistoryScroll({
  oldestChanged,
  scrollMoved,
  rowShift,
  scrollDelta,
  scrollTop,
}) {
  if (oldestChanged || !scrollMoved) return false;
  if (Number(scrollTop) <= 1) return false;
  const delta = Number(scrollDelta) || 0;
  if (delta <= 1) return false;
  return Number(rowShift) + HISTORY_SCROLL_SLACK_PX < delta;
}

export function findScroller(doc) {
  const list = doc.querySelector('[data-list-id="chat-messages"]');
  if (!list) return null;
  let el = list.parentElement;
  while (el) {
    if (el.scrollHeight > el.clientHeight + 8) return el;
    el = el.parentElement;
  }
  return list.parentElement;
}

function authorFromNode(node) {
  if (!node) return null;
  const named =
    node.getAttribute && node.hasAttribute("data-text")
      ? node
      : node.querySelector("[data-text]");
  if (named) {
    const value = named.getAttribute("data-text");
    if (value && value.trim()) return value.trim();
  }
  const text = (node.textContent || "").replace(/\s+/g, " ").trim();
  return text || null;
}

function resolveAuthor(el, messageId, cache) {
  const doc = el.ownerDocument;
  const own = doc.getElementById(`message-username-${messageId}`);
  const ownAuthor = authorFromNode(own);
  if (ownAuthor) {
    if (cache) cache.set(messageId, ownAuthor);
    return ownAuthor;
  }
  const article = el.querySelector('[role="article"]') || el;
  const labelled = article.getAttribute("aria-labelledby") || "";
  const match = labelled.match(/message-username-(\d+)/);
  if (!match) return null;
  const refId = match[1];
  const refAuthor = authorFromNode(doc.getElementById(`message-username-${refId}`));
  if (refAuthor) {
    if (cache) cache.set(refId, refAuthor);
    return refAuthor;
  }
  if (cache && cache.has(refId)) return cache.get(refId);
  return null;
}

function appendText(node, parts) {
  if (node.nodeType === 3) {
    parts.push(node.nodeValue);
    return;
  }
  if (node.nodeType !== 1) return;
  const tag = node.tagName;
  if (tag === "BR") {
    parts.push("\n");
    return;
  }
  if (tag === "IMG" || node.getAttribute("data-type") === "emoji") {
    const name = node.getAttribute("data-name") || node.getAttribute("alt") || "";
    if (name) parts.push(name);
    return;
  }
  for (const child of node.childNodes) appendText(child, parts);
}

function readText(content) {
  if (!content) return null;
  const parts = [];
  appendText(content, parts);
  const text = parts.join("").replace(/\u00a0/g, " ").trim();
  return text || null;
}

function readLinks(content) {
  if (!content) return [];
  const links = [];
  for (const anchor of content.querySelectorAll("a[href]")) {
    const href = anchor.getAttribute("href");
    if (!href || href.startsWith("#")) continue;
    let absolute;
    try {
      absolute = new URL(href, "https://discord.com/").href;
    } catch {
      continue;
    }
    if (absolute.includes("/attachments/")) continue;
    links.push(absolute);
  }
  return links;
}

export function canonicalMediaUrl(input) {
  if (!input || input.startsWith("blob:") || input.startsWith("data:")) return null;
  let url;
  try {
    url = new URL(input, "https://discord.com");
  } catch {
    return null;
  }
  if (!CDN_HOSTS.has(url.hostname)) return null;
  if (url.pathname.includes("/collectibles-shop/")) return null;
  for (const key of [...url.searchParams.keys()]) {
    if (PREVIEW_PARAMS.has(key)) url.searchParams.delete(key);
  }
  return url.href;
}

function mediaRank(url) {
  const parsed = new URL(url);
  let score = 0;
  if (parsed.hostname === "cdn.discordapp.com") score += 4;
  if (!parsed.searchParams.has("format")) score += 2;
  if (!parsed.searchParams.has("width")) score += 1;
  return score;
}

function identifyMedia(url) {
  const parsed = new URL(url);
  const attachment = parsed.pathname.match(/\/attachments\/(\d+)\/(\d+)\/([^/]+)$/);
  if (attachment) {
    return {
      attachmentId: attachment[2],
      filename: decodeURIComponent(attachment[3]),
    };
  }
  const sticker = parsed.pathname.match(/\/stickers\/(\d+)/);
  if (sticker) {
    const ext = (parsed.pathname.match(/\.([a-z0-9]+)$/i) || [null, "png"])[1];
    return { attachmentId: sticker[1], filename: `${sticker[1]}.${ext}` };
  }
  return null;
}

function listedSizeNear(node) {
  let el = node;
  for (let depth = 0; depth < 6 && el; depth += 1) {
    const match = (el.textContent || "").match(SIZE_RE);
    if (match) return `${match[1]} ${match[2]}`;
    el = el.parentElement;
  }
  return null;
}

function collectMedia(accessories) {
  const byId = new Map();
  function consider(raw, node) {
    const sourceUrl = canonicalMediaUrl(raw);
    if (!sourceUrl) return;
    const identity = identifyMedia(sourceUrl);
    if (!identity) return;
    const rank = mediaRank(sourceUrl);
    const listedSize = node ? listedSizeNear(node) : null;
    const previous = byId.get(identity.attachmentId);
    if (!previous || rank > previous.rank) {
      byId.set(identity.attachmentId, {
        attachmentId: identity.attachmentId,
        sourceUrl,
        filename: identity.filename,
        listedSize: listedSize || (previous && previous.listedSize) || null,
        rank,
      });
      return;
    }
    if (!previous.listedSize && listedSize) previous.listedSize = listedSize;
  }

  for (const anchor of accessories.querySelectorAll("a[href]")) {
    consider(anchor.getAttribute("href"), anchor);
  }
  for (const el of accessories.querySelectorAll("[data-safe-src]")) {
    consider(el.getAttribute("data-safe-src"), el);
  }
  for (const el of accessories.querySelectorAll("video[src], audio[src], source[src], img[src]")) {
    consider(el.getAttribute("src"), el);
  }
  return [...byId.values()].map((item) => ({
    attachmentId: item.attachmentId,
    sourceUrl: item.sourceUrl,
    filename: item.filename,
    listedSize: item.listedSize,
  }));
}

function idSelector(prefix, id) {
  return `${prefix}${id}`;
}

export function parseMessageElement(el, channelId, cache) {
  if (!el || !el.id) return null;
  const match = el.id.match(MESSAGE_ID_RE);
  if (!match) return null;
  const msgChannel = match[1];
  const messageId = match[2];
  if (channelId && msgChannel !== channelId) return null;
  if (messageId === msgChannel) return { intro: true, channelId: msgChannel };

  const author = resolveAuthor(el, messageId, cache);
  const time = el.querySelector(idSelector("#message-timestamp-", messageId));
  const timestamp = time ? time.getAttribute("datetime") : null;
  const content = el.querySelector(idSelector("#message-content-", messageId));
  const text = readText(content);
  const links = readLinks(content);
  const accessories = el.querySelector(idSelector("#message-accessories-", messageId));
  const media = accessories ? collectMedia(accessories) : [];
  const hasText = text != null;
  const hasMedia = media.length > 0;
  let kind = "text";
  if (hasText && hasMedia) kind = "mixed";
  else if (hasMedia) kind = "media";

  return {
    intro: false,
    messageId,
    channelId: msgChannel,
    kind,
    text,
    author,
    timestamp,
    links,
    media,
  };
}

export function harvestList(doc, channelId, cache) {
  const list = doc.querySelector('[data-list-id="chat-messages"]');
  if (!list) return { intro: false, messages: [] };
  const authorCache = cache || new Map();
  let intro = false;
  const messages = [];
  for (const el of list.querySelectorAll('[id^="chat-messages-"]')) {
    const parsed = parseMessageElement(el, channelId, authorCache);
    if (!parsed) continue;
    if (parsed.intro) {
      intro = true;
      continue;
    }
    messages.push(parsed);
  }
  return { intro, messages };
}
