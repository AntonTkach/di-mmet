// ==UserScript==
// @name         Discord Message and Media Exporting Tool
// @namespace    di-mmet
// @version      0.1.7
// @description  Map an open Discord DM into SQLite, download its media, and write a local viewer.
// @updateURL    https://raw.githubusercontent.com/AntonTkach/di-mmet/master/dist/discord-dm-backup.user.js
// @downloadURL  https://raw.githubusercontent.com/AntonTkach/di-mmet/master/dist/discord-dm-backup.user.js
// @license      PolyForm Strict License 1.0.0 (https://polyformproject.org/licenses/strict/1.0.0)
// @match        https://discord.com/channels/@me/*
// @run-at       document-idle
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      cdn.discordapp.com
// @connect      media.discordapp.net
// @connect      cdnjs.cloudflare.com
// @require      https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.12.0/sql-wasm.js
// ==/UserScript==

(() => {
  // src/catalog.js
  var SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  message_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT,
  author TEXT,
  message_timestamp TEXT,
  downloaded_at TEXT,
  links_json TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS media (
  attachment_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  source_url TEXT NOT NULL,
  filename TEXT,
  listed_size TEXT,
  listed_bytes INTEGER,
  byte_size INTEGER,
  local_path TEXT,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  downloaded_at TEXT,
  PRIMARY KEY (message_id, attachment_id)
);
CREATE TABLE IF NOT EXISTS run (
  channel_id TEXT PRIMARY KEY,
  phase TEXT NOT NULL,
  oldest_mapped_id TEXT,
  newest_mapped_id TEXT,
  mapped_count INTEGER NOT NULL DEFAULT 0,
  media_total INTEGER NOT NULL DEFAULT 0,
  media_done INTEGER NOT NULL DEFAULT 0,
  folder_name TEXT,
  header_name TEXT
);
CREATE INDEX IF NOT EXISTS media_status ON media(status);
`;
  var MEDIA_PATCH_KEYS = /* @__PURE__ */ new Set([
    "status",
    "byte_size",
    "local_path",
    "attempts",
    "source_url",
    "filename",
    "listed_size",
    "listed_bytes",
    "downloaded_at"
  ]);
  var LISTED_UNITS = {
    b: 1,
    kb: 1024,
    mb: 1024 ** 2,
    gb: 1024 ** 3,
    tb: 1024 ** 4
  };
  function parseListedBytes(listedSize) {
    const text = String(listedSize || "").trim();
    if (!text) return null;
    const match = text.match(/^(\d+(?:\.\d+)?)\s*(\S+)$/);
    if (!match) return null;
    const amount = Number(match[1]);
    const factor = LISTED_UNITS[match[2].toLowerCase()];
    if (!Number.isFinite(amount) || amount < 0 || !factor) return null;
    return Math.round(amount * factor);
  }
  function formatBytes(bytes) {
    const value = Math.max(0, Number(bytes) || 0);
    if (value < 1024) return `${Math.round(value)} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let size = value / 1024;
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) {
      size /= 1024;
      unit += 1;
    }
    const text = size >= 10 ? String(Math.round(size)) : size.toFixed(1).replace(/\.0$/, "");
    return `${text} ${units[unit]}`;
  }
  function compareSnowflakes(a, b) {
    const left = BigInt(a);
    const right = BigInt(b);
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  }
  function olderSnowflake(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    return compareSnowflakes(a, b) <= 0 ? a : b;
  }
  function newerSnowflake(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    return compareSnowflakes(a, b) >= 0 ? a : b;
  }
  function resumeAction(run) {
    if (!run || run.phase === "mapping" || !run.phase) return "map";
    if (run.phase === "ready") return "ready";
    if (run.phase === "downloading") return "download";
    if (run.phase === "catchup" || run.phase === "done") return "catchup";
    return "map";
  }
  function isCatalogComplete(view) {
    if (!view || view.phase !== "done") return false;
    if (Number(view.remaining || 0) !== 0) return false;
    return Number(view.mediaDone || 0) === Number(view.mediaTotal || 0);
  }
  function startButtonState(view) {
    if (!view || !view.hasFolder) {
      return { label: "Choose folder and start", idleEnabled: true, action: "start" };
    }
    if (isCatalogComplete(view)) {
      return { label: "Open containing folder", idleEnabled: true, action: "open" };
    }
    if (view.phase === "ready") {
      return { label: "Download", idleEnabled: true, action: "download" };
    }
    return { label: "Resume", idleEnabled: true, action: "resume" };
  }
  function canDismissBar(view, running2) {
    return Boolean(view) && view.phase === "done" && !running2;
  }
  var KNOWN_TABLES = /* @__PURE__ */ new Set(["messages", "media", "run"]);
  function columnSet(db, table) {
    if (!KNOWN_TABLES.has(table)) throw new Error(`Refusing to inspect ${table}`);
    const stmt = db.prepare(`PRAGMA table_info(${table})`);
    const names = /* @__PURE__ */ new Set();
    while (stmt.step()) names.add(stmt.getAsObject().name);
    stmt.free();
    return names;
  }
  function primaryKeyColumns(db, table) {
    if (!KNOWN_TABLES.has(table)) throw new Error(`Refusing to inspect ${table}`);
    const stmt = db.prepare(`PRAGMA table_info(${table})`);
    const cols = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (Number(row.pk) > 0) cols.push([Number(row.pk), row.name]);
    }
    stmt.free();
    cols.sort((a, b) => a[0] - b[0]);
    return cols.map((col) => col[1]);
  }
  function migrateMediaPrimaryKey(db) {
    const key = primaryKeyColumns(db, "media");
    if (key.length === 2 && key[0] === "message_id" && key[1] === "attachment_id") return;
    const downloaded = columnSet(db, "media").has("downloaded_at") ? "downloaded_at" : "NULL";
    const listedBytes = columnSet(db, "media").has("listed_bytes") ? "listed_bytes" : "NULL";
    db.run("BEGIN");
    try {
      db.run(`CREATE TABLE media_key (
      attachment_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      source_url TEXT NOT NULL,
      filename TEXT,
      listed_size TEXT,
      listed_bytes INTEGER,
      byte_size INTEGER,
      local_path TEXT,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      downloaded_at TEXT,
      PRIMARY KEY (message_id, attachment_id)
    )`);
      db.run(
        `INSERT INTO media_key (
        attachment_id, message_id, source_url, filename, listed_size, listed_bytes,
        byte_size, local_path, status, attempts, downloaded_at
      )
      SELECT attachment_id, message_id, source_url, filename, listed_size, ${listedBytes},
        byte_size, local_path, status, attempts, ${downloaded}
      FROM media`
      );
      db.run("DROP TABLE media");
      db.run("ALTER TABLE media_key RENAME TO media");
      db.run("CREATE INDEX IF NOT EXISTS media_status ON media(status)");
      db.run("COMMIT");
    } catch (error) {
      try {
        db.run("ROLLBACK");
      } catch {
      }
      throw error;
    }
  }
  function applySchema(db) {
    db.exec(SCHEMA);
    const messages = columnSet(db, "messages");
    if (messages.has("timestamp") && !messages.has("message_timestamp")) {
      db.run("ALTER TABLE messages RENAME COLUMN timestamp TO message_timestamp");
    }
    if (!columnSet(db, "messages").has("downloaded_at")) {
      db.run("ALTER TABLE messages ADD COLUMN downloaded_at TEXT");
    }
    if (!columnSet(db, "media").has("downloaded_at")) {
      db.run("ALTER TABLE media ADD COLUMN downloaded_at TEXT");
    }
    if (!columnSet(db, "media").has("listed_bytes")) {
      db.run("ALTER TABLE media ADD COLUMN listed_bytes INTEGER");
    }
    migrateMediaPrimaryKey(db);
    backfillListedBytes(db);
  }
  function backfillListedBytes(db) {
    const stmt = db.prepare(
      `SELECT message_id, attachment_id, listed_size
     FROM media
     WHERE listed_bytes IS NULL AND listed_size IS NOT NULL AND listed_size != ''`
    );
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    for (const row of rows) {
      const bytes = parseListedBytes(row.listed_size);
      if (bytes == null) continue;
      db.run(
        "UPDATE media SET listed_bytes = ? WHERE message_id = ? AND attachment_id = ?",
        [bytes, row.message_id, row.attachment_id]
      );
    }
  }
  function stampMissingDownloads(db, isoTime) {
    if (!isoTime) return;
    db.run("UPDATE messages SET downloaded_at = ? WHERE downloaded_at IS NULL", [isoTime]);
    db.run(
      "UPDATE media SET downloaded_at = ? WHERE downloaded_at IS NULL AND status = 'saved'",
      [isoTime]
    );
  }
  function queryOne(db, sql, params) {
    const stmt = db.prepare(sql);
    stmt.bind(params);
    const row = stmt.step() ? stmt.getAsObject() : null;
    stmt.free();
    return row;
  }
  function queryNumber(db, sql, params) {
    const row = queryOne(db, sql, params);
    if (!row) return 0;
    const key = Object.keys(row)[0];
    return Number(row[key] || 0);
  }
  function insertMessage(db, message) {
    db.run(
      `INSERT OR IGNORE INTO messages
      (message_id, channel_id, kind, text, author, message_timestamp, downloaded_at, links_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        message.messageId,
        message.channelId,
        message.kind,
        message.text,
        message.author,
        message.timestamp,
        message.downloadedAt || (/* @__PURE__ */ new Date()).toISOString(),
        JSON.stringify(message.links || [])
      ]
    );
    const inserted = db.getRowsModified() > 0;
    if (!inserted && message.author) {
      db.run(
        "UPDATE messages SET author = ? WHERE message_id = ? AND (author IS NULL OR author = '')",
        [message.author, message.messageId]
      );
    }
    for (const item of message.media || []) {
      const listedBytes = parseListedBytes(item.listedSize);
      db.run(
        `INSERT OR IGNORE INTO media
        (attachment_id, message_id, source_url, filename, listed_size, listed_bytes, byte_size, local_path, status, attempts)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 'pending', 0)`,
        [
          item.attachmentId,
          message.messageId,
          item.sourceUrl,
          item.filename,
          item.listedSize || null,
          listedBytes
        ]
      );
      if (db.getRowsModified() === 0 && (item.listedSize || listedBytes != null)) {
        db.run(
          `UPDATE media
         SET listed_size = COALESCE(NULLIF(listed_size, ''), ?),
             listed_bytes = COALESCE(listed_bytes, ?)
         WHERE message_id = ? AND attachment_id = ?`,
          [item.listedSize || null, listedBytes, message.messageId, item.attachmentId]
        );
      }
    }
    return inserted;
  }
  function readRun(db, channelId) {
    return queryOne(db, "SELECT * FROM run WHERE channel_id = ?", [channelId]);
  }
  function writeRun(db, run) {
    db.run(
      `INSERT INTO run (
       channel_id, phase, oldest_mapped_id, newest_mapped_id,
       mapped_count, media_total, media_done, folder_name, header_name
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel_id) DO UPDATE SET
       phase = excluded.phase,
       oldest_mapped_id = excluded.oldest_mapped_id,
       newest_mapped_id = excluded.newest_mapped_id,
       mapped_count = excluded.mapped_count,
       media_total = excluded.media_total,
       media_done = excluded.media_done,
       folder_name = excluded.folder_name,
       header_name = excluded.header_name`,
      [
        run.channel_id,
        run.phase,
        run.oldest_mapped_id,
        run.newest_mapped_id,
        run.mapped_count,
        run.media_total,
        run.media_done,
        run.folder_name,
        run.header_name
      ]
    );
  }
  function refreshCounts(db, run) {
    const channelId = run.channel_id;
    run.mapped_count = queryNumber(
      db,
      "SELECT COUNT(*) AS c FROM messages WHERE channel_id = ?",
      [channelId]
    );
    run.media_total = queryNumber(
      db,
      `SELECT COUNT(*) AS c FROM media m
     JOIN messages s ON s.message_id = m.message_id
     WHERE s.channel_id = ?`,
      [channelId]
    );
    run.media_done = queryNumber(
      db,
      `SELECT COUNT(*) AS c FROM media m
     JOIN messages s ON s.message_id = m.message_id
     WHERE s.channel_id = ? AND m.status = 'saved'`,
      [channelId]
    );
    const remaining = queryNumber(
      db,
      `SELECT COUNT(*) AS c FROM media m
     JOIN messages s ON s.message_id = m.message_id
     WHERE s.channel_id = ? AND m.status IN ('pending', 'stale', 'failed')`,
      [channelId]
    );
    return { remaining };
  }
  function estimateBackupSize(db, channelId) {
    const mediaBytes = queryNumber(
      db,
      `SELECT COALESCE(SUM(
        CASE
          WHEN m.byte_size IS NOT NULL THEN m.byte_size
          ELSE COALESCE(m.listed_bytes, 0)
        END
      ), 0) AS c
     FROM media m
     JOIN messages s ON s.message_id = m.message_id
     WHERE s.channel_id = ?`,
      [channelId]
    );
    const unknownMedia = queryNumber(
      db,
      `SELECT COUNT(*) AS c FROM media m
     JOIN messages s ON s.message_id = m.message_id
     WHERE s.channel_id = ?
       AND m.byte_size IS NULL
       AND m.listed_bytes IS NULL`,
      [channelId]
    );
    return { mediaBytes, unknownMedia };
  }
  function listMedia(db, status) {
    const stmt = db.prepare(
      `SELECT attachment_id, message_id, source_url, filename, listed_size, attempts, status
     FROM media WHERE status = ?`
    );
    stmt.bind([status]);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
  }
  function requeueFailed(db) {
    db.run("UPDATE media SET status = 'pending', attempts = 0 WHERE status = 'failed'");
    return db.getRowsModified();
  }
  function updateMedia(db, messageId, attachmentId, patch) {
    const sets = [];
    const params = [];
    for (const [key, value] of Object.entries(patch)) {
      if (!MEDIA_PATCH_KEYS.has(key)) {
        throw new Error(`Refusing to write media.${key}`);
      }
      sets.push(`${key} = ?`);
      params.push(value);
    }
    if (!sets.length) return;
    params.push(messageId, attachmentId);
    db.run(
      `UPDATE media SET ${sets.join(", ")} WHERE message_id = ? AND attachment_id = ?`,
      params
    );
  }
  function emptyRun(channelId, folderName, headerName) {
    return {
      channel_id: channelId,
      phase: "mapping",
      oldest_mapped_id: null,
      newest_mapped_id: null,
      mapped_count: 0,
      media_total: 0,
      media_done: 0,
      folder_name: folderName,
      header_name: headerName
    };
  }

  // src/parse-message.js
  var MESSAGE_ID_RE = /^chat-messages-(\d+)-(\d+)$/;
  var CDN_HOSTS = /* @__PURE__ */ new Set(["cdn.discordapp.com", "media.discordapp.net"]);
  var PREVIEW_PARAMS = /* @__PURE__ */ new Set(["format", "quality", "width", "height"]);
  var SIZE_RE = /(?:^|[\s(])(\d+(?:[.,]\d+)?)\s*(KB|MB|GB|TB|КБ|МБ|ГБ|ТБ|Кб|Мб|Гб|Ko|Mo|Go|B)(?=$|[\s),.;])/i;
  function parseDmLocation(href) {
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
  function sanitizeFolderName(name) {
    const cleaned = String(name || "").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/g, "").trim();
    return cleaned.slice(0, 80) || "dm";
  }
  function mediaFileName(messageId, attachmentId, filename) {
    const base = String(filename || "file").split(/[/\\]/).pop();
    const clean = base.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").slice(0, 80);
    return `${messageId}_${attachmentId}_${clean || "file"}`;
  }
  function readHeaderName(doc) {
    const heading = doc.querySelector("h1");
    if (!heading) return null;
    const describedBy = heading.getAttribute("aria-describedby");
    for (const span of heading.querySelectorAll("span")) {
      if (describedBy && span.id === describedBy) continue;
      const text2 = span.textContent.trim();
      if (text2) return text2;
    }
    const text = heading.textContent.trim();
    return text || null;
  }
  var HISTORY_SCROLL_SLACK_PX = 48;
  function shouldHoldHistoryScroll({
    oldestChanged,
    scrollMoved,
    rowShift,
    scrollDelta,
    scrollTop
  }) {
    if (oldestChanged || !scrollMoved) return false;
    if (Number(scrollTop) <= 1) return false;
    const delta = Number(scrollDelta) || 0;
    if (delta <= 1) return false;
    return Number(rowShift) + HISTORY_SCROLL_SLACK_PX < delta;
  }
  function findScroller(doc) {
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
    const named = node.getAttribute && node.hasAttribute("data-text") ? node : node.querySelector("[data-text]");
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
  function canonicalMediaUrl(input) {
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
        filename: decodeURIComponent(attachment[3])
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
    const byId = /* @__PURE__ */ new Map();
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
          listedSize: listedSize || previous && previous.listedSize || null,
          rank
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
      listedSize: item.listedSize
    }));
  }
  function idSelector(prefix, id) {
    return `${prefix}${id}`;
  }
  function parseMessageElement(el, channelId, cache) {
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
      media
    };
  }
  function harvestList(doc, channelId, cache) {
    const list = doc.querySelector('[data-list-id="chat-messages"]');
    if (!list) return { intro: false, messages: [] };
    const authorCache = cache || /* @__PURE__ */ new Map();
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

  // src/viewer.js
  var VIEWER_MARKER = "discord-dm-backup-viewer";
  var VIEWER_CLIENT = `
function formatStamp(iso) {
  if (!iso) return "";
  var date = new Date(iso);
  if (isNaN(date.getTime())) return "";
  return date.toLocaleString();
}

function letter(name) {
  var text = String(name || "?").trim();
  return text ? text.charAt(0).toUpperCase() : "?";
}

function mediaKind(filename) {
  var ext = String(filename || "").split(".").pop().toLowerCase();
  if (["png", "jpg", "jpeg", "gif", "webp", "avif"].indexOf(ext) >= 0) return "image";
  if (["mp4", "webm", "mov"].indexOf(ext) >= 0) return "video";
  if (["mp3", "ogg", "wav", "m4a"].indexOf(ext) >= 0) return "audio";
  return "file";
}

function mediaSrc(localPath) {
  return String(localPath || "").split("/").filter(Boolean).map(function (part) {
    return encodeURIComponent(part);
  }).join("/");
}

function cssEscape(value) {
  if (typeof CSS !== "undefined" && CSS.escape) return CSS.escape(String(value));
  return String(value).replace(/[^a-zA-Z0-9_-]/g, function (ch) {
    return "\\\\" + ch;
  });
}

function messageSig(message) {
  var paths = (message.media || []).map(function (item) { return item.localPath; });
  return JSON.stringify([
    message.author || "",
    message.text || "",
    message.messageTimestamp || "",
    message.links || [],
    paths,
  ]);
}

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function renderMedia(doc, item) {
  var kind = mediaKind(item.filename || item.localPath);
  var src = mediaSrc(item.localPath);
  if (kind === "image") {
    var img = doc.createElement("img");
    img.alt = item.filename || "";
    img.src = src;
    return img;
  }
  if (kind === "video") {
    var video = doc.createElement("video");
    video.controls = true;
    video.src = src;
    return video;
  }
  if (kind === "audio") {
    var audio = doc.createElement("audio");
    audio.controls = true;
    audio.src = src;
    return audio;
  }
  var link = doc.createElement("a");
  link.href = src;
  link.textContent = item.filename || "file";
  return link;
}

function fillMessage(article, message) {
  var doc = article.ownerDocument;
  var meta = doc.createElement("div");
  meta.className = "meta";
  var author = doc.createElement("span");
  author.className = "author";
  author.textContent = message.author || "Unknown";
  var time = doc.createElement("time");
  if (message.messageTimestamp) {
    time.setAttribute("datetime", message.messageTimestamp);
    time.textContent = formatStamp(message.messageTimestamp);
  }
  meta.appendChild(author);
  meta.appendChild(time);
  article.appendChild(meta);
  if (message.text) {
    var body = doc.createElement("p");
    body.className = "text";
    body.textContent = message.text;
    article.appendChild(body);
  }
  var links = message.links || [];
  var text = message.text || "";
  var linkBox = null;
  for (var i = 0; i < links.length; i++) {
    if (!/^https?:\\/\\//i.test(links[i])) continue;
    if (text.indexOf(links[i]) !== -1) continue;
    if (!linkBox) {
      linkBox = doc.createElement("div");
      linkBox.className = "links";
      article.appendChild(linkBox);
    }
    var anchor = doc.createElement("a");
    anchor.href = links[i];
    anchor.rel = "noreferrer";
    anchor.target = "_blank";
    anchor.textContent = links[i];
    linkBox.appendChild(anchor);
  }
  var media = message.media || [];
  if (!media.length) return;
  var box = doc.createElement("div");
  box.className = "media";
  for (var m = 0; m < media.length; m++) box.appendChild(renderMedia(doc, media[m]));
  article.appendChild(box);
}

function renderMessage(doc, message) {
  var article = doc.createElement("article");
  article.setAttribute("data-message-id", message.id);
  article.setAttribute("data-sig", messageSig(message));
  fillMessage(article, message);
  return article;
}

function refreshMessage(article, message) {
  var sig = messageSig(message);
  if (article.getAttribute("data-sig") === sig) return;
  article.setAttribute("data-sig", sig);
  clearNode(article);
  fillMessage(article, message);
}

function captureAnchor(scroller) {
  if (!scroller || !scroller.getBoundingClientRect) return null;
  var edge = scroller.getBoundingClientRect().top;
  var nodes = scroller.querySelectorAll("[data-message-id]");
  for (var i = 0; i < nodes.length; i++) {
    var rect = nodes[i].getBoundingClientRect();
    if (rect.bottom > edge + 1) {
      return {
        id: nodes[i].getAttribute("data-message-id"),
        offset: rect.top - edge,
      };
    }
  }
  return null;
}

function restoreAnchor(scroller, anchor) {
  if (!anchor || !anchor.id) return;
  var el = scroller.querySelector('[data-message-id="' + cssEscape(anchor.id) + '"]');
  if (!el || !el.getBoundingClientRect) return;
  var edge = scroller.getBoundingClientRect().top;
  var delta = el.getBoundingClientRect().top - edge - anchor.offset;
  if (delta) scroller.scrollTop += delta;
}

function mediaAnchorRelation(message, anchorEl) {
  if (!message || !anchorEl) return "below";
  if (message === anchorEl) return "inside";
  var following = Node.DOCUMENT_POSITION_FOLLOWING;
  if (message.compareDocumentPosition(anchorEl) & following) return "above";
  return "below";
}

function mediaScrollAdjust(relation, growth) {
  if (relation !== "above" || !growth) return 0;
  return growth;
}

function compensate(scroller, state, target) {
  if (!target || !state.anchor) return;
  var tag = target.tagName;
  if (tag !== "IMG" && tag !== "VIDEO" && tag !== "AUDIO") return;
  var message = target.closest ? target.closest("[data-message-id]") : null;
  var anchorEl = scroller.querySelector('[data-message-id="' + cssEscape(state.anchor.id) + '"]');
  var height = target.getBoundingClientRect ? target.getBoundingClientRect().height : 0;
  var previous = Number(target.getAttribute("data-box") || 0);
  var growth = height - previous;
  target.setAttribute("data-box", String(height));
  var adjust = mediaScrollAdjust(mediaAnchorRelation(message, anchorEl), growth);
  if (adjust) scroller.scrollTop += adjust;
}

function watchMedia(scroller, state) {
  scroller.addEventListener("load", function (event) {
    compensate(scroller, state, event.target);
  }, true);
  scroller.addEventListener("loadedmetadata", function (event) {
    compensate(scroller, state, event.target);
  }, true);
}

function renderList(list, dialogues, selected) {
  var doc = list.ownerDocument;
  var top = list.scrollTop || 0;
  clearNode(list);
  for (var i = 0; i < dialogues.length; i++) {
    var dialogue = dialogues[i];
    var button = doc.createElement("button");
    button.type = "button";
    button.className = dialogue.folderName === selected ? "row selected" : "row";
    button.setAttribute("data-folder", dialogue.folderName);
    var tile = doc.createElement("span");
    tile.className = "tile";
    tile.textContent = letter(dialogue.headerName || dialogue.folderName);
    var name = doc.createElement("span");
    name.className = "name";
    name.textContent = dialogue.headerName || dialogue.folderName;
    var stamp = doc.createElement("span");
    stamp.className = "stamp";
    stamp.textContent = formatStamp(dialogue.stamp);
    button.appendChild(tile);
    button.appendChild(name);
    button.appendChild(stamp);
    list.appendChild(button);
  }
  list.scrollTop = top;
}

function showEmpty(scroller) {
  var note = scroller.ownerDocument.createElement("p");
  note.className = "empty";
  note.textContent = "No saved messages yet.";
  scroller.appendChild(note);
}

function reconcileThread(scroller, messages, state) {
  var leftovers = scroller.querySelectorAll(".empty");
  for (var n = 0; n < leftovers.length; n++) leftovers[n].remove();
  var anchor = captureAnchor(scroller);
  var existing = {};
  var nodes = scroller.querySelectorAll("[data-message-id]");
  for (var i = 0; i < nodes.length; i++) {
    existing[nodes[i].getAttribute("data-message-id")] = nodes[i];
  }
  var seen = {};
  var previous = null;
  for (var j = 0; j < messages.length; j++) {
    var message = messages[j];
    seen[message.id] = true;
    var el = existing[message.id];
    if (!el) el = renderMessage(scroller.ownerDocument, message);
    else refreshMessage(el, message);
    var before = previous ? previous.nextSibling : scroller.firstChild;
    if (el !== before) scroller.insertBefore(el, before);
    previous = el;
  }
  var ids = Object.keys(existing);
  for (var k = 0; k < ids.length; k++) {
    if (!seen[ids[k]]) existing[ids[k]].remove();
  }
  if (!messages.length) showEmpty(scroller);
  restoreAnchor(scroller, anchor);
  state.anchor = captureAnchor(scroller);
}

function applyBackup(doc, state, data) {
  var dialogues = data && data.dialogues ? data.dialogues : [];
  var list = doc.getElementById("list");
  var thread = doc.getElementById("thread");
  var channel = doc.getElementById("channel");
  if (!list || !thread) return;
  var known = {};
  for (var i = 0; i < dialogues.length; i++) known[dialogues[i].folderName] = dialogues[i];
  if (state.selected && !known[state.selected]) {
    state.selected = "";
    state.forceTop = true;
  }
  if (!state.selected && dialogues.length) {
    state.selected = dialogues[0].folderName;
    state.forceTop = true;
  }
  var jump = Boolean(state.forceTop);
  renderList(list, dialogues, state.selected);
  var dialogue = known[state.selected] || null;
  if (channel) channel.textContent = dialogue ? (dialogue.headerName || dialogue.folderName) : "DM backup";
  if (doc.title !== undefined) {
    doc.title = dialogue ? (dialogue.headerName || dialogue.folderName) + " \u2014 DM backup" : "DM backup";
  }
  if (!dialogue) {
    clearNode(thread);
    showEmpty(thread);
    state.anchor = null;
    state.forceTop = false;
    return;
  }
  if (jump) {
    clearNode(thread);
    state.anchor = null;
  }
  reconcileThread(thread, dialogue.messages || [], state);
  if (jump) thread.scrollTop = 0;
  state.forceTop = false;
}

var state = { selected: "", anchor: null, forceTop: false };
var polling = false;

function poll() {
  if (polling) return;
  polling = true;
  var script = document.createElement("script");
  script.src = "viewer-data.js?t=" + Date.now();
  script.onload = function () {
    try {
      applyBackup(document, state, window.__DM_BACKUP__);
    } finally {
      polling = false;
      script.remove();
    }
  };
  script.onerror = function () {
    polling = false;
    script.remove();
  };
  document.body.appendChild(script);
}

function boot() {
  var thread = document.getElementById("thread");
  var list = document.getElementById("list");
  if (thread) watchMedia(thread, state);
  if (list) {
    list.addEventListener("click", function (event) {
      var node = event.target;
      var button = node && node.closest ? node.closest("[data-folder]") : null;
      if (!button || !list.contains(button)) return;
      var folder = button.getAttribute("data-folder");
      if (!folder || folder === state.selected) return;
      state.forceTop = true;
      state.selected = folder;
      location.hash = "#" + encodeURIComponent(folder);
      applyBackup(document, state, window.__DM_BACKUP__ || { dialogues: [] });
    });
  }
  if (location.hash.length > 1) {
    try {
      state.selected = decodeURIComponent(location.hash.slice(1));
    } catch (error) {
      state.selected = location.hash.slice(1);
    }
  }
  poll();
}
`.trim();
  function safeLinks(value) {
    let parsed = value;
    if (typeof value === "string") {
      try {
        parsed = JSON.parse(value || "[]");
      } catch {
        parsed = [];
      }
    }
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((href) => typeof href === "string" && /^https?:\/\//i.test(href));
  }
  function byMessageId(a, b) {
    try {
      return compareSnowflakes(a, b);
    } catch {
      return String(a).localeCompare(String(b));
    }
  }
  function exportStamp(messages) {
    let min = null;
    for (const message of messages) {
      const value = message.downloadedAt || message.downloaded_at || "";
      if (!value) continue;
      if (min == null || value < min) min = value;
    }
    return min;
  }
  function formatExportStamp(date) {
    const pad = (value) => String(value).padStart(2, "0");
    return [
      date.getFullYear(),
      pad(date.getMonth() + 1),
      pad(date.getDate())
    ].join("-") + "_" + [pad(date.getHours()), pad(date.getMinutes()), pad(date.getSeconds())].join("-");
  }
  function freshExportFolderName(channelId, headerName, when, taken) {
    const base = `${channelId}_${headerName}_${formatExportStamp(when)}`;
    const used = taken instanceof Set ? taken : new Set(taken || []);
    if (!used.has(base)) return base;
    let suffix = 2;
    while (used.has(`${base}_${suffix}`)) suffix += 1;
    return `${base}_${suffix}`;
  }
  function backupRequestAction(complete) {
    return complete ? "new" : "resume";
  }
  function dialogueFromCatalog(folderName, headerName, messages, media) {
    const byMessage = /* @__PURE__ */ new Map();
    for (const item of media || []) {
      if (item.status !== "saved" || !item.local_path) continue;
      const id = String(item.message_id);
      const list = byMessage.get(id) || [];
      const path = String(item.local_path).replace(/\\/g, "/").replace(/^\/+/, "");
      const localPath = path.startsWith(`${folderName}/`) ? path : `${folderName}/${path}`;
      list.push({
        filename: item.filename || path.split("/").pop() || "file",
        localPath
      });
      byMessage.set(id, list);
    }
    const rows = (messages || []).map((message) => {
      const id = String(message.message_id);
      return {
        id,
        author: message.author || "",
        text: message.text || "",
        messageTimestamp: message.message_timestamp || "",
        downloadedAt: message.downloaded_at || "",
        links: safeLinks(message.links_json != null ? message.links_json : message.links),
        media: byMessage.get(id) || []
      };
    });
    rows.sort((a, b) => byMessageId(a.id, b.id));
    return {
      folderName,
      headerName: headerName || folderName,
      stamp: exportStamp(rows),
      messages: rows.map((row) => ({
        id: row.id,
        author: row.author,
        text: row.text,
        messageTimestamp: row.messageTimestamp,
        links: row.links,
        media: row.media
      }))
    };
  }
  function sortDialogues(dialogues) {
    return [...dialogues].sort((a, b) => {
      if (a.stamp && b.stamp && a.stamp !== b.stamp) return a.stamp < b.stamp ? 1 : -1;
      if (Boolean(a.stamp) !== Boolean(b.stamp)) return a.stamp ? -1 : 1;
      const name = String(a.headerName).localeCompare(String(b.headerName));
      if (name) return name;
      return String(a.folderName).localeCompare(String(b.folderName));
    });
  }
  function renderViewerData(dialogues) {
    const json = JSON.stringify({ dialogues: sortDialogues(dialogues) }).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    return `window.__DM_BACKUP__ = ${json};
`;
  }
  function readCatalogDialogue(db, folderName) {
    const messages = [];
    const messageStmt = db.prepare(
      `SELECT message_id, author, text, message_timestamp, downloaded_at, links_json
     FROM messages`
    );
    while (messageStmt.step()) messages.push(messageStmt.getAsObject());
    messageStmt.free();
    const media = [];
    const mediaStmt = db.prepare(
      `SELECT message_id, filename, local_path, status FROM media`
    );
    while (mediaStmt.step()) media.push(mediaStmt.getAsObject());
    mediaStmt.free();
    let headerName = "";
    const runStmt = db.prepare("SELECT header_name FROM run LIMIT 1");
    if (runStmt.step()) headerName = runStmt.getAsObject().header_name || "";
    runStmt.free();
    return dialogueFromCatalog(folderName, headerName, messages, media);
  }
  function renderViewerShell() {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DM backup</title>
<style>
  html, body { height: 100%; margin: 0; background: #313338; color: #dbdee1; font: 16px/1.375 "Segoe UI", sans-serif; }
  #app { display: flex; height: 100%; }
  #list { width: 320px; flex: none; background: #2b2d31; overflow: auto; }
  main { flex: 1; display: flex; flex-direction: column; min-width: 0; }
  #channel { height: 48px; flex: none; display: flex; align-items: center; padding: 0 16px; font-weight: 600; border-bottom: 1px solid #1f2124; }
  #thread { flex: 1; overflow: auto; padding: 0 16px 32px; }
  .row { display: flex; align-items: center; gap: 10px; width: 100%; padding: 8px 10px; border: 0; background: transparent; color: inherit; text-align: left; cursor: pointer; font: inherit; }
  .row.selected, .row:hover { background: #404249; }
  .tile { width: 32px; height: 32px; border-radius: 50%; background: #5865f2; color: #fff; display: flex; align-items: center; justify-content: center; font-weight: 600; flex: none; }
  .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .stamp { flex: none; max-width: 46%; color: #949ba4; font-size: 12px; text-align: right; }
  .meta { display: flex; gap: 8px; align-items: baseline; margin-top: 16px; }
  .author { font-weight: 600; color: #f2f3f5; }
  time { color: #949ba4; font-size: 12px; }
  .text { margin: 2px 0 0; white-space: pre-wrap; word-break: break-word; }
  .links a, .media a { color: #00a8fc; }
  .media img, .media video { display: block; max-width: min(400px, 100%); margin-top: 8px; border-radius: 8px; }
  .media audio { display: block; margin-top: 8px; }
  .empty { color: #949ba4; }
</style>
</head>
<body>
<!-- ${VIEWER_MARKER} -->
<div id="app">
  <aside id="list"></aside>
  <main>
    <header id="channel">DM backup</header>
    <div id="thread"></div>
  </main>
</div>
<script>
${VIEWER_CLIENT}
boot();
setInterval(poll, 5000);
<\/script>
</body>
</html>
`;
  }

  // src/backup.js
  var MEDIA_BATCH = 8;
  var MEDIA_CONCURRENCY = 3;
  var MAP_FLUSH_EVERY = 50;
  var DB_NAME = "discord-dm-backup";
  var PARENT_KEY = "parent";
  var parentHandle = null;
  var running = false;
  var pauseRequested = false;
  var forcePick = false;
  var menuCommandId = null;
  var lastMenuLabel = "";
  var lastMenuPhase = "";
  var lastMenuAt = 0;
  var buttonView = {
    hasFolder: false,
    phase: "",
    remaining: 0,
    mediaDone: 0,
    mediaTotal: 0
  };
  var backupDir = null;
  var viewerQueue = Promise.resolve();
  var viewerWarning = "";
  var menuBusy = false;
  var warnOnLeave = false;
  var suppressLeaveWarning = false;
  var pageLeaving = false;
  var leaveHookInstalled = false;
  var sqlModule = null;
  function pageWin() {
    if (typeof unsafeWindow !== "undefined" && unsafeWindow) return unsafeWindow;
    return window;
  }
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  function waitFor(read, ms) {
    const start = Date.now();
    return new Promise((resolve) => {
      const timer = setInterval(() => {
        let value = null;
        try {
          value = read();
        } catch {
          value = null;
        }
        if (value || Date.now() - start >= ms) {
          clearInterval(timer);
          resolve(value || null);
        }
      }, 200);
    });
  }
  function idbOpen() {
    return new Promise((resolve, reject) => {
      const request = pageWin().indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  async function idbGet(key) {
    const db = await idbOpen();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction("kv", "readonly");
        const request = tx.objectStore("kv").get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  }
  async function idbSet(key, value) {
    const db = await idbOpen();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction("kv", "readwrite");
        tx.objectStore("kv").put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }
  function httpGet(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: "GET",
        url,
        responseType: "arraybuffer",
        timeout: 12e4,
        onload: (response) => resolve(response),
        onerror: () => reject(new Error("Network error")),
        ontimeout: () => reject(new Error("Timed out"))
      });
    });
  }
  async function loadSql() {
    if (sqlModule) return sqlModule;
    if (typeof initSqlJs !== "function") {
      throw new Error("sql.js did not load. Reinstall the userscript so Tampermonkey can fetch it.");
    }
    const response = await httpGet("https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.12.0/sql-wasm.wasm");
    if (Number(response.status) !== 200 || !response.response) {
      throw new Error("Could not download sql.js.");
    }
    sqlModule = await initSqlJs({ wasmBinary: new Uint8Array(response.response) });
    return sqlModule;
  }
  function openDatabase(SQL, bytes) {
    const db = bytes && bytes.length ? new SQL.Database(bytes) : new SQL.Database();
    applySchema(db);
    return db;
  }
  function tryOpen(SQL, bytes) {
    if (!bytes || !bytes.length) return null;
    try {
      return openDatabase(SQL, bytes);
    } catch {
      return null;
    }
  }
  async function readBytes(dir, name) {
    const file = await readDatabaseFile(dir, name);
    return file ? file.bytes : null;
  }
  async function readDatabaseFile(dir, name) {
    try {
      const handle = await dir.getFileHandle(name);
      const file = await handle.getFile();
      return {
        bytes: new Uint8Array(await file.arrayBuffer()),
        modifiedAt: new Date(file.lastModified).toISOString()
      };
    } catch {
      return null;
    }
  }
  async function writeBytes(dir, name, bytes) {
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      await writable.write(new Blob([copy]));
    } finally {
      await writable.close();
    }
  }
  async function flushDatabase(dir, db) {
    if (pageLeaving) return;
    db.run("PRAGMA journal_mode = DELETE");
    const exported = db.export();
    const next = new Uint8Array(exported.byteLength);
    next.set(exported);
    const current = await readBytes(dir, "messages.sqlite");
    if (current && current.length) {
      await writeBytes(dir, "messages.sqlite.bak", current);
    }
    await writeBytes(dir, "messages.sqlite", next);
    try {
      await updateViewer();
    } catch {
      viewerWarning = "Could not update the viewer.";
    }
  }
  async function readTextFile(dir, name) {
    const file = await readDatabaseFile(dir, name);
    if (!file) return null;
    return new TextDecoder().decode(file.bytes);
  }
  async function writeTextFile(dir, name, text) {
    await writeBytes(dir, name, new TextEncoder().encode(text));
  }
  async function listDirectoryNames(parent) {
    const names = [];
    try {
      for await (const [name, handle] of parent.entries()) {
        if (handle.kind === "directory") names.push(String(name));
      }
    } catch {
    }
    return names;
  }
  async function rebuildViewer(parent) {
    const SQL = await loadSql();
    const dialogues = [];
    for await (const [name, handle] of parent.entries()) {
      if (handle.kind !== "directory") continue;
      const stored = await readDatabaseFile(handle, "messages.sqlite");
      const db = tryOpen(SQL, stored && stored.bytes);
      if (!db) continue;
      try {
        dialogues.push(readCatalogDialogue(db, String(name)));
      } finally {
        db.close();
      }
    }
    const data = renderViewerData(dialogues);
    if (await readTextFile(parent, "viewer-data.js") !== data) {
      await writeTextFile(parent, "viewer-data.js", data);
    }
    const shell = renderViewerShell();
    const existing = await readTextFile(parent, "viewer.html");
    if (existing == null || existing.includes(VIEWER_MARKER) && existing !== shell) {
      await writeTextFile(parent, "viewer.html", shell);
    }
  }
  function queueViewer(parent) {
    viewerQueue = viewerQueue.then(() => rebuildViewer(parent)).then(() => {
      viewerWarning = "";
    }).catch((error) => {
      viewerWarning = error && error.message ? error.message : "Could not update the viewer.";
    });
    return viewerQueue;
  }
  async function updateViewer() {
    if (!parentHandle) return;
    await queueViewer(parentHandle);
  }
  async function resolveFolderName(parent, channelId, headerName) {
    const remembered = await idbGet(`folder:${channelId}`);
    if (remembered) return remembered;
    try {
      for await (const [name, handle] of parent.entries()) {
        if (handle.kind === "directory" && String(name).startsWith(`${channelId}_`)) {
          return name;
        }
      }
    } catch {
    }
    return `${channelId}_${headerName}`;
  }
  function asRun(row, channelId, folderName, headerName) {
    if (!row) return emptyRun(channelId, folderName, headerName);
    return {
      channel_id: channelId,
      phase: row.phase || "mapping",
      oldest_mapped_id: row.oldest_mapped_id ? String(row.oldest_mapped_id) : null,
      newest_mapped_id: row.newest_mapped_id ? String(row.newest_mapped_id) : null,
      mapped_count: Number(row.mapped_count || 0),
      media_total: Number(row.media_total || 0),
      media_done: Number(row.media_done || 0),
      folder_name: folderName,
      header_name: headerName || row.header_name || folderName
    };
  }
  function ensureBar() {
    let root = document.getElementById("dm-backup-bar");
    if (root && root.querySelector("#dm-backup-close")) return root;
    if (root) root.remove();
    root = document.createElement("div");
    root.id = "dm-backup-bar";
    root.hidden = true;
    root.style.cssText = [
      "position:fixed",
      "right:16px",
      "bottom:16px",
      "z-index:2147483646",
      "width:360px",
      "box-sizing:border-box",
      "padding:12px 14px",
      "border-radius:8px",
      "background:#1e1f22",
      "color:#f2f3f5",
      "font:13px/1.4 sans-serif",
      "box-shadow:0 8px 24px rgba(0,0,0,.45)"
    ].join(";");
    root.innerHTML = [
      '<div style="display:flex;align-items:flex-start;gap:8px;margin-bottom:8px">',
      '<div id="dm-backup-title" style="font-weight:600;flex:1">DM backup</div>',
      '<button id="dm-backup-close" type="button" hidden aria-label="Close" style="border:0;background:transparent;color:#b5bac1;font:18px/1 sans-serif;padding:0 2px;cursor:pointer">\xD7</button>',
      "</div>",
      '<progress id="dm-backup-progress" max="1" style="width:100%"></progress>',
      '<div id="dm-backup-status" style="margin:8px 0">Waiting.</div>',
      '<div style="display:flex;gap:8px">',
      '<button id="dm-backup-start" type="button" style="flex:1">Choose folder and start</button>',
      '<button id="dm-backup-pause" type="button" disabled>Pause</button>',
      "</div>"
    ].join("");
    (document.body || document.documentElement).appendChild(root);
    root.querySelector("#dm-backup-start").addEventListener("click", onBarClick);
    root.querySelector("#dm-backup-close").addEventListener("click", dismissBar);
    root.querySelector("#dm-backup-pause").addEventListener("click", () => {
      if (!running) return;
      pauseRequested = true;
      setStatus("Pausing after the current step\u2026");
    });
    return root;
  }
  function showBar() {
    const root = ensureBar();
    root.hidden = false;
  }
  function setStatus(text) {
    const status = document.getElementById("dm-backup-status");
    if (status) status.textContent = text;
  }
  function updateButtons() {
    const start = document.getElementById("dm-backup-start");
    const pause = document.getElementById("dm-backup-pause");
    const close = document.getElementById("dm-backup-close");
    if (!start || !pause) return;
    buttonView.hasFolder = Boolean(parentHandle);
    const state = startButtonState(buttonView);
    start.textContent = state.label;
    start.disabled = running || !state.idleEnabled;
    pause.disabled = !running;
    pause.hidden = state.action === "open" && !running;
    if (close) close.hidden = !canDismissBar(buttonView, running);
  }
  function dismissBar() {
    if (running || !canDismissBar(buttonView, running)) return;
    const root = document.getElementById("dm-backup-bar");
    if (root) root.hidden = true;
  }
  function installLeaveWarning() {
    if (leaveHookInstalled) return;
    leaveHookInstalled = true;
    pageWin().addEventListener("beforeunload", (event) => {
      if (!warnOnLeave || suppressLeaveWarning) return;
      event.preventDefault();
      event.returnValue = "A DM backup download is still running.";
    });
  }
  function openContainingFolder() {
    const handle = parentHandle || backupDir;
    const win = pageWin();
    if (parentHandle && typeof parentHandle.queryPermission === "function") {
      Promise.resolve(parentHandle.queryPermission({ mode: "readwrite" })).then((perm) => {
        if (perm === "granted") return queueViewer(parentHandle);
      }).catch(() => {
      });
    }
    if (!handle) {
      setStatus("The backup folder is not available in this tab.");
      return;
    }
    if (typeof handle.showInDirectory === "function") {
      Promise.resolve(handle.showInDirectory()).catch((error) => {
        setStatus(error && error.message ? error.message : "Could not open the backup folder.");
      });
      return;
    }
    if (typeof win.showDirectoryPicker !== "function") {
      setStatus("Folder backup needs Chrome or Edge.");
      return;
    }
    let pick;
    try {
      pick = win.showDirectoryPicker({
        mode: "read",
        id: "discord-dm-backup-open",
        startIn: handle
      });
    } catch (error) {
      setStatus(error && error.message ? error.message : "Could not open the backup folder.");
      return;
    }
    void Promise.resolve(pick).catch((error) => {
      if (error && error.name === "AbortError") return;
      setStatus(error && error.message ? error.message : "Could not open the backup folder.");
    });
  }
  function renderProgress(run, remaining, note) {
    showBar();
    const title = document.getElementById("dm-backup-title");
    const bar = document.getElementById("dm-backup-progress");
    if (title) title.textContent = run.header_name ? `DM backup \xB7 ${run.header_name}` : "DM backup";
    if (bar) {
      if ((run.phase === "downloading" || run.phase === "done") && run.media_total > 0) {
        bar.max = run.media_total;
        bar.value = run.media_done;
      } else {
        bar.removeAttribute("value");
      }
    }
    const text = [
      `Mapped ${run.mapped_count}`,
      `downloaded ${run.media_done}/${run.media_total}`,
      `remaining ${remaining}`
    ];
    if (note) text.push(note);
    if (viewerWarning) text.push(viewerWarning);
    buttonView = {
      hasFolder: Boolean(parentHandle),
      phase: run.phase || "",
      remaining,
      mediaDone: run.media_done,
      mediaTotal: run.media_total
    };
    setStatus(text.join(" \xB7 "));
    updateButtons();
    syncMenu(run, remaining);
  }
  function syncMenu(run, remaining) {
    let label = "Backup this DM";
    const phase = run && run.phase ? run.phase : "";
    if (phase === "mapping" || phase === "catchup") {
      label = `DM backup \u2014 mapped ${run.mapped_count} \xB7 media ${run.media_total}`;
    } else if (phase === "ready") {
      label = `DM backup \u2014 mapped ${run.mapped_count} \xB7 ready to download`;
    } else if (phase === "done" && remaining === 0 && run.media_done === run.media_total) {
      label = `DM backup \u2014 complete \xB7 ${run.media_done}/${run.media_total}`;
    } else if (phase === "downloading" || phase === "done") {
      label = `DM backup \u2014 downloaded ${run.media_done}/${run.media_total} \xB7 remaining ${remaining}`;
    }
    const now = Date.now();
    if (label === lastMenuLabel) return;
    if (lastMenuAt && now - lastMenuAt < 2e3 && phase === lastMenuPhase) return;
    if (menuCommandId != null && typeof GM_unregisterMenuCommand === "function") {
      try {
        GM_unregisterMenuCommand(menuCommandId);
      } catch {
      }
    }
    if (typeof GM_registerMenuCommand !== "function") return;
    menuCommandId = GM_registerMenuCommand(label, () => {
      void onMenu();
    });
    lastMenuLabel = label;
    lastMenuPhase = phase;
    lastMenuAt = now;
  }
  async function onMenu() {
    showBar();
    updateButtons();
    if (running) return;
    if (!parentHandle) {
      setStatus("Click the button to choose a folder and start.");
      return;
    }
    let perm = "prompt";
    try {
      perm = await parentHandle.queryPermission({ mode: "readwrite" });
    } catch {
      perm = "prompt";
    }
    if (perm !== "granted") {
      setStatus("Click Resume to allow the folder and continue.");
      return;
    }
    if (menuBusy) return;
    menuBusy = true;
    try {
      await updateViewer();
      launch(Promise.resolve(parentHandle));
    } finally {
      menuBusy = false;
    }
  }
  async function folderIsComplete(parent, folderName, channelId) {
    let dir;
    try {
      dir = await parent.getDirectoryHandle(folderName);
    } catch {
      return false;
    }
    const SQL = await loadSql();
    const stored = await readDatabaseFile(dir, "messages.sqlite");
    const db = tryOpen(SQL, stored && stored.bytes);
    if (!db) return false;
    try {
      const row = readRun(db, channelId);
      if (!row) return false;
      const run = asRun(row, channelId, folderName, row.header_name);
      const counts = refreshCounts(db, run);
      return isCatalogComplete({
        phase: run.phase,
        remaining: counts.remaining,
        mediaDone: run.media_done,
        mediaTotal: run.media_total
      });
    } finally {
      db.close();
    }
  }
  function onBarClick() {
    if (running) return;
    buttonView.hasFolder = Boolean(parentHandle);
    const action = startButtonState(buttonView).action;
    if (action === "open") {
      openContainingFolder();
      return;
    }
    const options = action === "download" ? { download: true } : void 0;
    if (!parentHandle || forcePick) {
      forcePick = false;
      if (typeof pageWin().showDirectoryPicker !== "function") {
        setStatus("Folder backup needs Chrome or Edge.");
        return;
      }
      let pick;
      try {
        pick = pageWin().showDirectoryPicker({
          mode: "readwrite",
          id: "discord-dm-backup"
        });
      } catch (error) {
        setStatus(error && error.message ? error.message : "Could not open the folder picker.");
        return;
      }
      launch(pick, options);
      return;
    }
    const handle = parentHandle;
    let perm;
    try {
      perm = handle.requestPermission({ mode: "readwrite" });
    } catch {
      forcePick = true;
      setStatus("Click again to choose the folder.");
      return;
    }
    launch(
      Promise.resolve(perm).then((state) => {
        if (state !== "granted") {
          forcePick = true;
          throw new Error("Click again to choose the folder.");
        }
        return handle;
      }),
      options
    );
  }
  function launch(handlePromise, options) {
    if (running) return;
    running = true;
    pauseRequested = false;
    updateButtons();
    void startRun(handlePromise, options).finally(() => {
      running = false;
      pauseRequested = false;
      updateButtons();
    });
  }
  async function startRun(handlePromise, options) {
    try {
      const handle = await handlePromise;
      if (handle && handle.kind === "directory") {
        parentHandle = handle;
        await idbSet(PARENT_KEY, handle);
      }
      if (!parentHandle) throw new Error("Choose a folder to store the backup.");
      await runBackup(parentHandle, options || {});
    } catch (error) {
      if (error && error.name === "AbortError") {
        setStatus("Folder choice was cancelled.");
        return;
      }
      setStatus(error && error.message ? error.message : String(error));
    }
  }
  async function revealComplete(parent, folderName, channelId) {
    const dir = await parent.getDirectoryHandle(folderName);
    backupDir = dir;
    const SQL = await loadSql();
    const stored = await readDatabaseFile(dir, "messages.sqlite");
    const db = tryOpen(SQL, stored && stored.bytes);
    if (!db) return;
    try {
      const row = readRun(db, channelId);
      if (!row) return;
      const run = asRun(row, channelId, folderName, row.header_name);
      const counts = refreshCounts(db, run);
      renderProgress(run, counts.remaining, "complete");
    } finally {
      db.close();
    }
  }
  async function runBackup(parent, options) {
    let fresh = Boolean(options && options.freshExport);
    const dm = parseDmLocation(pageWin().location.href);
    if (!dm) throw new Error("Open a DM first.");
    const list = await waitFor(
      () => document.querySelector('[data-list-id="chat-messages"]'),
      2e4
    );
    if (!list) throw new Error("Could not find the message list.");
    const headerName = sanitizeFolderName(readHeaderName(document) || "dm");
    if (!fresh) {
      const existingName = await resolveFolderName(parent, dm.channelId, headerName);
      let complete = false;
      try {
        complete = await folderIsComplete(parent, existingName, dm.channelId);
      } catch {
        complete = false;
      }
      if (backupRequestAction(complete) === "new") {
        const again = pageWin().confirm(
          "This DM is already saved. Download it again as a new copy so later messages are included? The first copy stays as it is."
        );
        if (!again) {
          try {
            await updateViewer();
            await revealComplete(parent, existingName, dm.channelId);
          } catch {
          }
          setStatus(viewerWarning || "The saved copy was left as it is.");
          return;
        }
        fresh = true;
      }
    }
    setStatus(fresh ? "Starting a new copy\u2026" : "Opening catalog\u2026");
    const folderName = fresh ? freshExportFolderName(
      dm.channelId,
      headerName,
      /* @__PURE__ */ new Date(),
      await listDirectoryNames(parent)
    ) : await resolveFolderName(parent, dm.channelId, headerName);
    const convDir = await parent.getDirectoryHandle(folderName, { create: true });
    backupDir = convDir;
    const mediaDir = await convDir.getDirectoryHandle("media", { create: true });
    await idbSet(`folder:${dm.channelId}`, folderName);
    const SQL = await loadSql();
    let stored = await readDatabaseFile(convDir, "messages.sqlite");
    let db = tryOpen(SQL, stored && stored.bytes);
    if (!db) {
      stored = await readDatabaseFile(convDir, "messages.sqlite.bak");
      db = tryOpen(SQL, stored && stored.bytes);
    }
    if (!db) db = openDatabase(SQL, null);
    else stampMissingDownloads(db, stored && stored.modifiedAt);
    const ctx = {
      db,
      convDir,
      mediaDir,
      channelId: dm.channelId,
      authorCache: /* @__PURE__ */ new Map(),
      catchupFrontier: null,
      run: asRun(readRun(db, dm.channelId), dm.channelId, folderName, headerName)
    };
    try {
      const counts = refreshCounts(db, ctx.run);
      writeRun(db, ctx.run);
      renderProgress(ctx.run, counts.remaining);
      const action = resumeAction(ctx.run);
      let outcome = "download";
      if (action === "download" || action === "ready" && options && options.download) {
        outcome = await downloadPhase(ctx);
      } else if (action === "ready") {
        await presentDownloadEstimate(ctx);
        return;
      } else {
        if (action === "catchup") {
          ctx.catchupFrontier = ctx.run.newest_mapped_id;
          ctx.run.phase = "catchup";
          writeRun(db, ctx.run);
        }
        outcome = await mapPhase(ctx);
        if (outcome === "ready" && !pauseRequested) {
          await presentDownloadEstimate(ctx);
          return;
        }
      }
      if (outcome === "paused" && pauseRequested) {
        setStatus("Paused. Resume keeps the catalog on disk.");
      }
    } finally {
      try {
        await flushDatabase(convDir, db);
      } catch {
      }
      try {
        db.close();
      } catch {
      }
    }
  }
  async function ensureMessage(ctx, messageId) {
    const elementId = `chat-messages-${ctx.channelId}-${messageId}`;
    const ready = await waitFor(() => document.getElementById(elementId), 8e3);
    if (ready) return true;
    const loc = parseDmLocation(pageWin().location.href);
    if (loc && loc.messageId === messageId) {
      const again = await waitFor(() => document.getElementById(elementId), 1e4);
      return Boolean(again);
    }
    await flushDatabase(ctx.convDir, ctx.db);
    await idbSet("resume", { auto: true, channelId: ctx.channelId });
    const win = pageWin();
    let leaving = false;
    const markLeaving = () => {
      leaving = true;
      pageLeaving = true;
    };
    win.addEventListener("pagehide", markLeaving);
    suppressLeaveWarning = true;
    try {
      win.location.assign(`https://discord.com/channels/@me/${ctx.channelId}/${messageId}`);
      const appeared = await waitFor(
        () => document.getElementById(elementId) || (leaving ? "left" : null),
        5e3
      );
      return Boolean(appeared && appeared !== "left");
    } finally {
      win.removeEventListener("pagehide", markLeaving);
      if (!leaving) {
        suppressLeaveWarning = false;
        await idbSet("resume", { auto: false, channelId: ctx.channelId });
      }
    }
  }
  async function scrollToEnd(scroller) {
    let previous = -1;
    for (let i = 0; i < 12; i += 1) {
      scroller.scrollTop = scroller.scrollHeight;
      await sleep(200);
      if (scroller.scrollTop === previous) return;
      previous = scroller.scrollTop;
    }
  }
  function oldestVisibleId(doc, channelId) {
    const { messages } = harvestList(doc, channelId);
    return messages.length ? messages[0].messageId : null;
  }
  function firstRowOffset(scroller) {
    const list = scroller && scroller.querySelector('[data-list-id="chat-messages"]') || document.querySelector('[data-list-id="chat-messages"]');
    const first = list && list.querySelector('[id^="chat-messages-"]');
    if (!first || !scroller.getBoundingClientRect || !first.getBoundingClientRect) return 0;
    return first.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  }
  async function mapPhase(ctx) {
    if (ctx.run.phase !== "catchup") {
      ctx.run.phase = "mapping";
      writeRun(ctx.db, ctx.run);
    }
    if (ctx.catchupFrontier) {
      const scroller = findScroller(document);
      if (scroller) await scrollToEnd(scroller);
    } else if (ctx.run.oldest_mapped_id) {
      const stayed = await ensureMessage(ctx, ctx.run.oldest_mapped_id);
      if (!stayed) return "navigating";
    }
    let idle = 0;
    let sinceFlush = 0;
    let historyMarker = null;
    let historyWaits = 0;
    while (!pauseRequested) {
      const scroller = findScroller(document);
      if (!scroller) throw new Error("Could not find the message scroller.");
      const { messages, intro } = harvestList(document, ctx.channelId, ctx.authorCache);
      let added = 0;
      for (const message of messages) {
        if (!insertMessage(ctx.db, message)) continue;
        added += 1;
        sinceFlush += 1;
        ctx.run.oldest_mapped_id = olderSnowflake(ctx.run.oldest_mapped_id, message.messageId);
        ctx.run.newest_mapped_id = newerSnowflake(ctx.run.newest_mapped_id, message.messageId);
      }
      const counts = refreshCounts(ctx.db, ctx.run);
      writeRun(ctx.db, ctx.run);
      renderProgress(ctx.run, counts.remaining, intro ? "start of DM is on screen" : "scrolling");
      if (sinceFlush >= MAP_FLUSH_EVERY) {
        await flushDatabase(ctx.convDir, ctx.db);
        sinceFlush = 0;
      }
      if (ctx.catchupFrontier) {
        const overlapped = messages.some(
          (message) => compareSnowflakes(message.messageId, ctx.catchupFrontier) <= 0
        );
        if (overlapped) {
          ctx.run.phase = "ready";
          writeRun(ctx.db, ctx.run);
          await flushDatabase(ctx.convDir, ctx.db);
          return "ready";
        }
      }
      const atTop = scroller.scrollTop <= 1;
      if (added > 0) idle = 0;
      else if (atTop) idle += 1;
      else idle = 0;
      if (intro && atTop && idle >= 2) {
        ctx.run.phase = "ready";
        writeRun(ctx.db, ctx.run);
        await flushDatabase(ctx.convDir, ctx.db);
        return "ready";
      }
      if (!intro && atTop && idle >= 8) {
        setStatus("Stopped before the start of the DM was on screen. Resume to keep mapping.");
        return "paused";
      }
      if (historyMarker) {
        const oldestNow = oldestVisibleId(document, ctx.channelId);
        if (oldestNow && oldestNow !== historyMarker || scroller.scrollTop <= 1) {
          historyMarker = null;
          historyWaits = 0;
        } else {
          historyWaits += 1;
          if (historyWaits >= 6) {
            setStatus("Stopped because older messages did not load. Resume to keep mapping.");
            return "paused";
          }
          await waitFor(() => {
            const next = oldestVisibleId(document, ctx.channelId);
            return next && next !== historyMarker ? next : null;
          }, 4e3);
          continue;
        }
      }
      const marker = oldestVisibleId(document, ctx.channelId);
      const beforeTop = scroller.scrollTop;
      const beforeOffset = firstRowOffset(scroller);
      const step = Math.max(240, scroller.clientHeight * 0.8);
      scroller.scrollTop = Math.max(0, beforeTop - step);
      await sleep(350);
      const moved = await waitFor(() => {
        const next = oldestVisibleId(document, ctx.channelId);
        return next && next !== marker ? next : null;
      }, 1600);
      const scrollDelta = beforeTop - scroller.scrollTop;
      if (marker && shouldHoldHistoryScroll({
        oldestChanged: Boolean(moved),
        scrollMoved: scrollDelta > 1,
        rowShift: firstRowOffset(scroller) - beforeOffset,
        scrollDelta,
        scrollTop: scroller.scrollTop
      })) {
        historyMarker = marker;
      }
    }
    return "paused";
  }
  function bump(ctx, row, status) {
    const attempts = Number(row.attempts || 0) + 1;
    const next = attempts >= 3 && status !== "saved" ? "failed" : status;
    updateMedia(ctx.db, row.message_id, row.attachment_id, { attempts, status: next });
  }
  async function mapPool(items, limit, fn) {
    let index = 0;
    async function worker() {
      while (index < items.length && !pauseRequested) {
        const current = items[index];
        index += 1;
        await fn(current);
      }
    }
    const workers = Math.min(limit, items.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));
  }
  async function downloadOne(ctx, row) {
    let response;
    try {
      response = await httpGet(row.source_url);
    } catch {
      bump(ctx, row, "pending");
      return;
    }
    const status = Number(response.status || 0);
    if (status === 403 || status === 404) {
      bump(ctx, row, "stale");
      return;
    }
    if (status < 200 || status >= 300) {
      bump(ctx, row, "pending");
      return;
    }
    const bytes = new Uint8Array(response.response || []);
    const filename = mediaFileName(row.message_id, row.attachment_id, row.filename);
    await writeBytes(ctx.mediaDir, filename, bytes);
    updateMedia(ctx.db, row.message_id, row.attachment_id, {
      status: "saved",
      byte_size: bytes.byteLength,
      local_path: `media/${filename}`,
      attempts: Number(row.attempts || 0) + 1,
      downloaded_at: (/* @__PURE__ */ new Date()).toISOString()
    });
  }
  async function refreshStale(ctx, row) {
    const stayed = await ensureMessage(ctx, row.message_id);
    if (!stayed) return false;
    const el = document.getElementById(`chat-messages-${ctx.channelId}-${row.message_id}`);
    const parsed = el ? parseMessageElement(el, ctx.channelId, ctx.authorCache) : null;
    const media = parsed && parsed.media.find((item) => item.attachmentId === row.attachment_id);
    if (!media) {
      bump(ctx, row, "stale");
      return true;
    }
    const listedBytes = parseListedBytes(media.listedSize);
    updateMedia(ctx.db, row.message_id, row.attachment_id, {
      source_url: media.sourceUrl,
      filename: media.filename,
      listed_size: media.listedSize || row.listed_size || null,
      listed_bytes: listedBytes != null ? listedBytes : parseListedBytes(row.listed_size),
      status: "pending"
    });
    return true;
  }
  async function presentDownloadEstimate(ctx) {
    ctx.run.phase = "ready";
    const counts = refreshCounts(ctx.db, ctx.run);
    writeRun(ctx.db, ctx.run);
    await flushDatabase(ctx.convDir, ctx.db);
    const sizes = estimateBackupSize(ctx.db, ctx.channelId);
    const messageBytes = ctx.db.export().byteLength;
    const total = sizes.mediaBytes + messageBytes;
    const note = [
      `about ${formatBytes(total)}`,
      `media ${formatBytes(sizes.mediaBytes)}`,
      `messages ${formatBytes(messageBytes)}`
    ];
    if (sizes.unknownMedia) {
      note.push(`${sizes.unknownMedia} files have no listed size`);
    }
    note.push("Click Download to save the files.");
    renderProgress(ctx.run, counts.remaining, note.join(" \xB7 "));
  }
  async function downloadPhase(ctx) {
    ctx.run.phase = "downloading";
    writeRun(ctx.db, ctx.run);
    requeueFailed(ctx.db);
    warnOnLeave = true;
    try {
      while (!pauseRequested) {
        const pending = listMedia(ctx.db, "pending").sort(
          (a, b) => compareSnowflakes(a.message_id, b.message_id)
        );
        if (!pending.length) {
          const stale = listMedia(ctx.db, "stale").sort(
            (a, b) => Number(a.attempts || 0) - Number(b.attempts || 0)
          )[0];
          if (stale) {
            const stayed = await refreshStale(ctx, stale);
            const counts3 = refreshCounts(ctx.db, ctx.run);
            writeRun(ctx.db, ctx.run);
            renderProgress(ctx.run, counts3.remaining, "refreshing an expired link");
            if (!stayed) return "navigating";
            continue;
          }
          const failed = listMedia(ctx.db, "failed").length;
          const counts2 = refreshCounts(ctx.db, ctx.run);
          if (!failed) ctx.run.phase = "done";
          writeRun(ctx.db, ctx.run);
          renderProgress(ctx.run, counts2.remaining, failed ? `${failed} failed` : "complete");
          await flushDatabase(ctx.convDir, ctx.db);
          return failed ? "blocked" : "done";
        }
        await mapPool(
          pending.slice(0, MEDIA_BATCH),
          MEDIA_CONCURRENCY,
          (row) => downloadOne(ctx, row)
        );
        const counts = refreshCounts(ctx.db, ctx.run);
        writeRun(ctx.db, ctx.run);
        await flushDatabase(ctx.convDir, ctx.db);
        renderProgress(ctx.run, counts.remaining);
      }
      return "paused";
    } finally {
      warnOnLeave = false;
    }
  }
  async function boot() {
    try {
      parentHandle = await idbGet(PARENT_KEY) || null;
    } catch {
      parentHandle = null;
    }
    syncMenu(null, 0);
    const flag = await idbGet("resume").catch(() => null);
    if (!flag || !flag.auto || !parentHandle) return;
    const dm = parseDmLocation(pageWin().location.href);
    if (!dm || dm.channelId !== flag.channelId) return;
    await idbSet("resume", { auto: false, channelId: flag.channelId });
    showBar();
    let perm = "prompt";
    try {
      perm = await parentHandle.queryPermission({ mode: "readwrite" });
    } catch {
      perm = "prompt";
    }
    if (perm !== "granted") {
      setStatus("Click Resume to continue the backup.");
      updateButtons();
      return;
    }
    launch(Promise.resolve(parentHandle));
  }
  installLeaveWarning();
  if (typeof GM_registerMenuCommand === "function") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => {
        void boot();
      });
    } else {
      void boot();
    }
  }
})();
