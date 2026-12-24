// Runs the backup on the open DM: page bar, scrolling, downloads, and the viewer files.

import {
  applySchema,
  compareSnowflakes,
  emptyRun,
  estimateBackupSize,
  formatBytes,
  insertMessage,
  listMedia,
  newerSnowflake,
  olderSnowflake,
  parseListedBytes,
  readRun,
  canDismissBar,
  isCatalogComplete,
  refreshCounts,
  requeueFailed,
  resumeAction,
  stampMissingDownloads,
  startButtonState,
  updateMedia,
  writeRun,
} from "./catalog.js";
import {
  findScroller,
  harvestList,
  mediaFileName,
  parseDmLocation,
  parseMessageElement,
  readHeaderName,
  sanitizeFolderName,
  shouldHoldHistoryScroll,
} from "./parse-message.js";
import {
  VIEWER_MARKER,
  backupRequestAction,
  freshExportFolderName,
  readCatalogDialogue,
  renderViewerData,
  renderViewerShell,
} from "./viewer.js";

const MEDIA_BATCH = 8;
const MEDIA_CONCURRENCY = 3;
const MAP_FLUSH_EVERY = 50;
const DB_NAME = "discord-dm-backup";
const PARENT_KEY = "parent";

let parentHandle = null;
let running = false;
let pauseRequested = false;
let forcePick = false;
let menuCommandId = null;
let lastMenuLabel = "";
let lastMenuPhase = "";
let lastMenuAt = 0;
let buttonView = {
  hasFolder: false,
  phase: "",
  remaining: 0,
  mediaDone: 0,
  mediaTotal: 0,
};
let backupDir = null;
let viewerQueue = Promise.resolve();
let viewerWarning = "";
let menuBusy = false;
let warnOnLeave = false;
let suppressLeaveWarning = false;
let pageLeaving = false;
let leaveHookInstalled = false;
let sqlModule = null;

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
      timeout: 120000,
      onload: (response) => resolve(response),
      onerror: () => reject(new Error("Network error")),
      ontimeout: () => reject(new Error("Timed out")),
    });
  });
}

async function loadSql() {
  if (sqlModule) return sqlModule;
  if (typeof initSqlJs !== "function") {
    throw new Error("sql.js did not load. Reinstall the userscript so Tampermonkey can fetch it.");
  }
  const response = await httpGet(SQL_WASM_URL);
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
      modifiedAt: new Date(file.lastModified).toISOString(),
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
    // A parent that cannot be listed still accepts a new subfolder.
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
  if ((await readTextFile(parent, "viewer-data.js")) !== data) {
    await writeTextFile(parent, "viewer-data.js", data);
  }
  const shell = renderViewerShell();
  const existing = await readTextFile(parent, "viewer.html");
  if (existing == null || (existing.includes(VIEWER_MARKER) && existing !== shell)) {
    await writeTextFile(parent, "viewer.html", shell);
  }
}

function queueViewer(parent) {
  viewerQueue = viewerQueue
    .then(() => rebuildViewer(parent))
    .then(() => {
      viewerWarning = "";
    })
    .catch((error) => {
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
    // A parent that cannot be listed still accepts a new subfolder.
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
    header_name: headerName || row.header_name || folderName,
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
    "box-shadow:0 8px 24px rgba(0,0,0,.45)",
  ].join(";");
  root.innerHTML = [
    '<div style="display:flex;align-items:flex-start;gap:8px;margin-bottom:8px">',
    '<div id="dm-backup-title" style="font-weight:600;flex:1">DM backup</div>',
    '<button id="dm-backup-close" type="button" hidden aria-label="Close" style="border:0;background:transparent;color:#b5bac1;font:18px/1 sans-serif;padding:0 2px;cursor:pointer">×</button>',
    "</div>",
    '<progress id="dm-backup-progress" max="1" style="width:100%"></progress>',
    '<div id="dm-backup-status" style="margin:8px 0">Waiting.</div>',
    '<div style="display:flex;gap:8px">',
    '<button id="dm-backup-start" type="button" style="flex:1">Choose folder and start</button>',
    '<button id="dm-backup-pause" type="button" disabled>Pause</button>',
    "</div>",
  ].join("");
  (document.body || document.documentElement).appendChild(root);
  root.querySelector("#dm-backup-start").addEventListener("click", onBarClick);
  root.querySelector("#dm-backup-close").addEventListener("click", dismissBar);
  root.querySelector("#dm-backup-pause").addEventListener("click", () => {
    if (!running) return;
    pauseRequested = true;
    setStatus("Pausing after the current step…");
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
    Promise.resolve(parentHandle.queryPermission({ mode: "readwrite" }))
      .then((perm) => {
        if (perm === "granted") return queueViewer(parentHandle);
      })
      .catch(() => {});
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
    // The page cannot launch Explorer. This opens the system folder dialog on the backup.
    pick = win.showDirectoryPicker({
      mode: "read",
      id: "discord-dm-backup-open",
      startIn: handle,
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
  if (title) title.textContent = run.header_name ? `DM backup · ${run.header_name}` : "DM backup";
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
    `remaining ${remaining}`,
  ];
  if (note) text.push(note);
  if (viewerWarning) text.push(viewerWarning);
  buttonView = {
    hasFolder: Boolean(parentHandle),
    phase: run.phase || "",
    remaining,
    mediaDone: run.media_done,
    mediaTotal: run.media_total,
  };
  setStatus(text.join(" · "));
  updateButtons();
  syncMenu(run, remaining);
}

function syncMenu(run, remaining) {
  let label = "Backup this DM";
  const phase = run && run.phase ? run.phase : "";
  if (phase === "mapping" || phase === "catchup") {
    label = `DM backup — mapped ${run.mapped_count} · media ${run.media_total}`;
  } else if (phase === "ready") {
    label = `DM backup — mapped ${run.mapped_count} · ready to download`;
  } else if (phase === "done" && remaining === 0 && run.media_done === run.media_total) {
    label = `DM backup — complete · ${run.media_done}/${run.media_total}`;
  } else if (phase === "downloading" || phase === "done") {
    label = `DM backup — downloaded ${run.media_done}/${run.media_total} · remaining ${remaining}`;
  }
  const now = Date.now();
  if (label === lastMenuLabel) return;
  if (lastMenuAt && now - lastMenuAt < 2000 && phase === lastMenuPhase) return;
  if (menuCommandId != null && typeof GM_unregisterMenuCommand === "function") {
    try {
      GM_unregisterMenuCommand(menuCommandId);
    } catch {
      // The menu id can already be gone after a navigation.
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
      mediaTotal: run.media_total,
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
  const options = action === "download" ? { download: true } : undefined;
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
        id: "discord-dm-backup",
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
    20000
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
          // The copy is already on disk. The bar can still open the folder.
        }
        setStatus(viewerWarning || "The saved copy was left as it is.");
        return;
      }
      fresh = true;
    }
  }

  setStatus(fresh ? "Starting a new copy…" : "Opening catalog…");
  const folderName = fresh
    ? freshExportFolderName(
        dm.channelId,
        headerName,
        new Date(),
        await listDirectoryNames(parent)
      )
    : await resolveFolderName(parent, dm.channelId, headerName);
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
    authorCache: new Map(),
    catchupFrontier: null,
    run: asRun(readRun(db, dm.channelId), dm.channelId, folderName, headerName),
  };

  try {
    const counts = refreshCounts(db, ctx.run);
    writeRun(db, ctx.run);
    renderProgress(ctx.run, counts.remaining);
    const action = resumeAction(ctx.run);
    let outcome = "download";
    if (action === "download" || (action === "ready" && options && options.download)) {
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
      // The tab may already be navigating to a message permalink.
    }
    try {
      db.close();
    } catch {
      // Already closed.
    }
  }
}

async function ensureMessage(ctx, messageId) {
  const elementId = `chat-messages-${ctx.channelId}-${messageId}`;
  const ready = await waitFor(() => document.getElementById(elementId), 8000);
  if (ready) return true;
  const loc = parseDmLocation(pageWin().location.href);
  if (loc && loc.messageId === messageId) {
    const again = await waitFor(() => document.getElementById(elementId), 10000);
    return Boolean(again);
  }
  await flushDatabase(ctx.convDir, ctx.db);
  await idbSet("resume", { auto: true, channelId: ctx.channelId });
  // assign() returns before beforeunload. Keep the warning suppressed until
  // we know this document stayed, so the jump itself does not ask to stay.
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
      5000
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
  const list =
    (scroller && scroller.querySelector('[data-list-id="chat-messages"]')) ||
    document.querySelector('[data-list-id="chat-messages"]');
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
      if ((oldestNow && oldestNow !== historyMarker) || scroller.scrollTop <= 1) {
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
        }, 4000);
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
    if (
      marker &&
      shouldHoldHistoryScroll({
        oldestChanged: Boolean(moved),
        scrollMoved: scrollDelta > 1,
        rowShift: firstRowOffset(scroller) - beforeOffset,
        scrollDelta,
        scrollTop: scroller.scrollTop,
      })
    ) {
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
    downloaded_at: new Date().toISOString(),
  });
}

async function refreshStale(ctx, row) {
  const stayed = await ensureMessage(ctx, row.message_id);
  if (!stayed) return false;
  const el = document.getElementById(`chat-messages-${ctx.channelId}-${row.message_id}`);
  const parsed = el ? parseMessageElement(el, ctx.channelId, ctx.authorCache) : null;
  const media =
    parsed && parsed.media.find((item) => item.attachmentId === row.attachment_id);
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
    status: "pending",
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
    `messages ${formatBytes(messageBytes)}`,
  ];
  if (sizes.unknownMedia) {
    note.push(`${sizes.unknownMedia} files have no listed size`);
  }
  note.push("Click Download to save the files.");
  renderProgress(ctx.run, counts.remaining, note.join(" · "));
}

async function downloadPhase(ctx) {
  ctx.run.phase = "downloading";
  writeRun(ctx.db, ctx.run);
  requeueFailed(ctx.db);
  warnOnLeave = true;
  try {
    while (!pauseRequested) {
      const pending = listMedia(ctx.db, "pending").sort((a, b) =>
        compareSnowflakes(a.message_id, b.message_id)
      );
      if (!pending.length) {
        const stale = listMedia(ctx.db, "stale").sort(
          (a, b) => Number(a.attempts || 0) - Number(b.attempts || 0)
        )[0];
        if (stale) {
          const stayed = await refreshStale(ctx, stale);
          const counts = refreshCounts(ctx.db, ctx.run);
          writeRun(ctx.db, ctx.run);
          renderProgress(ctx.run, counts.remaining, "refreshing an expired link");
          if (!stayed) return "navigating";
          continue;
        }
        const failed = listMedia(ctx.db, "failed").length;
        const counts = refreshCounts(ctx.db, ctx.run);
        if (!failed) ctx.run.phase = "done";
        writeRun(ctx.db, ctx.run);
        renderProgress(ctx.run, counts.remaining, failed ? `${failed} failed` : "complete");
        await flushDatabase(ctx.convDir, ctx.db);
        return failed ? "blocked" : "done";
      }
      await mapPool(pending.slice(0, MEDIA_BATCH), MEDIA_CONCURRENCY, (row) =>
        downloadOne(ctx, row)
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
    parentHandle = (await idbGet(PARENT_KEY)) || null;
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
