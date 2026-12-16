// Builds viewer.html and viewer-data.js, including the 5-second reload that keeps your place.

import { compareSnowflakes } from "./catalog.js";

export const VIEWER_MARKER = "discord-dm-backup-viewer";

const VIEWER_CLIENT = `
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
    doc.title = dialogue ? (dialogue.headerName || dialogue.folderName) + " — DM backup" : "DM backup";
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

export function exportStamp(messages) {
  let min = null;
  for (const message of messages) {
    const value = message.downloadedAt || message.downloaded_at || "";
    if (!value) continue;
    if (min == null || value < min) min = value;
  }
  return min;
}

export function formatExportStamp(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join("-") + "_" + [pad(date.getHours()), pad(date.getMinutes()), pad(date.getSeconds())].join("-");
}

export function freshExportFolderName(channelId, headerName, when, taken) {
  const base = `${channelId}_${headerName}_${formatExportStamp(when)}`;
  const used = taken instanceof Set ? taken : new Set(taken || []);
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}_${suffix}`)) suffix += 1;
  return `${base}_${suffix}`;
}

/** A finished catalog starts a new folder. Anything else continues the saved one. */
export function backupRequestAction(complete) {
  return complete ? "new" : "resume";
}

export function dialogueFromCatalog(folderName, headerName, messages, media) {
  const byMessage = new Map();
  for (const item of media || []) {
    if (item.status !== "saved" || !item.local_path) continue;
    const id = String(item.message_id);
    const list = byMessage.get(id) || [];
    const path = String(item.local_path).replace(/\\/g, "/").replace(/^\/+/, "");
    const localPath = path.startsWith(`${folderName}/`) ? path : `${folderName}/${path}`;
    list.push({
      filename: item.filename || path.split("/").pop() || "file",
      localPath,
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
      media: byMessage.get(id) || [],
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
      media: row.media,
    })),
  };
}

export function sortDialogues(dialogues) {
  return [...dialogues].sort((a, b) => {
    if (a.stamp && b.stamp && a.stamp !== b.stamp) return a.stamp < b.stamp ? 1 : -1;
    if (Boolean(a.stamp) !== Boolean(b.stamp)) return a.stamp ? -1 : 1;
    const name = String(a.headerName).localeCompare(String(b.headerName));
    if (name) return name;
    return String(a.folderName).localeCompare(String(b.folderName));
  });
}

export function renderViewerData(dialogues) {
  const json = JSON.stringify({ dialogues: sortDialogues(dialogues) })
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `window.__DM_BACKUP__ = ${json};\n`;
}

export function readCatalogDialogue(db, folderName) {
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

export function renderViewerShell() {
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
</` + `script>
</body>
</html>
`;
}

export function viewerClientBody(shell = renderViewerShell()) {
  const match = shell.match(/<script>([\s\S]*)<\/script>/);
  if (!match) throw new Error("Viewer shell is missing its script.");
  return match[1].replace(/\nboot\(\);\nsetInterval\(poll, 5000\);\s*$/, "\n");
}
