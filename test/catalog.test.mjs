// Checks the SQLite catalog: insert, resume, download times, and the page button.

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import test from "node:test";
import initSqlJs from "sql.js";
import {
  applySchema,
  emptyRun,
  insertMessage,
  stampMissingDownloads,
  olderSnowflake,
  newerSnowflake,
  listMedia,
  parseListedBytes,
  formatBytes,
  estimateBackupSize,
  readRun,
  refreshCounts,
  requeueFailed,
  canDismissBar,
  resumeAction,
  startButtonState,
  updateMedia,
  writeRun,
} from "../src/catalog.js";

const require = createRequire(import.meta.url);
const wasmPath = require.resolve("sql.js/dist/sql-wasm.wasm");

async function openDb() {
  const SQL = await initSqlJs({ wasmBinary: readFileSync(wasmPath) });
  const db = new SQL.Database();
  applySchema(db);
  return db;
}

test("snowflake order stays exact past Number.MAX_SAFE_INTEGER", () => {
  const older = "789818066660884481";
  const newer = "789818114267021323";
  assert.equal(olderSnowflake(newer, older), older);
  assert.equal(newerSnowflake(older, newer), newer);
  assert.notEqual(Number(older), older);
});

test("resume action follows the stored phase", () => {
  assert.equal(resumeAction(null), "map");
  assert.equal(resumeAction({ phase: "mapping" }), "map");
  assert.equal(resumeAction({ phase: "ready" }), "ready");
  assert.equal(resumeAction({ phase: "downloading" }), "download");
  assert.equal(resumeAction({ phase: "done" }), "catchup");
  assert.equal(resumeAction({ phase: "catchup" }), "catchup");
});

test("the page button opens the folder when every file is saved", () => {
  assert.deepEqual(
    startButtonState({
      hasFolder: true,
      phase: "done",
      remaining: 0,
      mediaDone: 14,
      mediaTotal: 14,
    }),
    { label: "Open containing folder", idleEnabled: true, action: "open" }
  );
  assert.equal(canDismissBar({ phase: "done" }, false), true);
  assert.equal(canDismissBar({ phase: "done" }, true), false);
  assert.equal(canDismissBar({ phase: "downloading" }, false), false);
  assert.equal(
    startButtonState({
      hasFolder: true,
      phase: "downloading",
      remaining: 3,
      mediaDone: 11,
      mediaTotal: 14,
    }).label,
    "Resume"
  );
  assert.equal(
    startButtonState({
      hasFolder: true,
      phase: "done",
      remaining: 0,
      mediaDone: 12,
      mediaTotal: 14,
    }).label,
    "Resume"
  );
  assert.equal(startButtonState({ hasFolder: false }).label, "Choose folder and start");
  assert.deepEqual(
    startButtonState({
      hasFolder: true,
      phase: "ready",
      remaining: 4,
      mediaDone: 0,
      mediaTotal: 4,
    }),
    { label: "Download", idleEnabled: true, action: "download" }
  );
});

test("messages and media insert once and counts come from the catalog", async () => {
  const db = await openDb();
  const channelId = "789818041231736843";
  const run = emptyRun(channelId, `${channelId}_test_user`, "test_user");
  const message = {
    messageId: "789818307607658526",
    channelId,
    kind: "media",
    text: null,
    author: "test_user",
    timestamp: "2020-12-19T11:35:58.000Z",
    downloadedAt: "2026-12-15T19:16:48.000Z",
    links: [],
    media: [
      {
        attachmentId: "789818307053486090",
        sourceUrl: "https://cdn.discordapp.com/attachments/a.png",
        filename: "a.png",
        listedSize: null,
      },
    ],
  };
  assert.equal(insertMessage(db, message), true);
  assert.equal(insertMessage(db, message), false);
  run.oldest_mapped_id = message.messageId;
  run.newest_mapped_id = message.messageId;
  const counts = refreshCounts(db, run);
  writeRun(db, run);
  const stored = readRun(db, channelId);
  assert.equal(stored.phase, "mapping");
  assert.equal(stored.mapped_count, 1);
  assert.equal(stored.media_total, 1);
  assert.equal(stored.media_done, 0);
  assert.equal(counts.remaining, 1);
  assert.equal(String(stored.oldest_mapped_id), message.messageId);
  const row = queryMessage(db, message.messageId);
  assert.equal(row.message_timestamp, message.timestamp);
  assert.equal(row.downloaded_at, message.downloadedAt);
  db.close();
});

function queryMessage(db, messageId) {
  const stmt = db.prepare(
    "SELECT author, message_timestamp, downloaded_at FROM messages WHERE message_id = ?"
  );
  stmt.bind([messageId]);
  const row = stmt.step() ? stmt.getAsObject() : null;
  stmt.free();
  return row;
}

test("an older catalog gains a separate download time", async () => {
  const SQL = await initSqlJs({ wasmBinary: readFileSync(wasmPath) });
  const db = new SQL.Database();
  db.run(`CREATE TABLE messages (
    message_id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT,
    author TEXT,
    timestamp TEXT,
    links_json TEXT NOT NULL DEFAULT '[]'
  )`);
  db.run(`CREATE TABLE media (
    attachment_id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL,
    source_url TEXT NOT NULL,
    filename TEXT,
    listed_size TEXT,
    byte_size INTEGER,
    local_path TEXT,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
  )`);
  db.run(
    `INSERT INTO messages
      (message_id, channel_id, kind, text, author, timestamp)
     VALUES ('1', '2', 'text', 'hi', 'test_user', '2022-07-19T18:28:40.000Z')`
  );
  db.run(
    `INSERT INTO media
      (attachment_id, message_id, source_url, status)
     VALUES ('9', '1', 'https://cdn.discordapp.com/a.png', 'saved')`
  );
  applySchema(db);
  stampMissingDownloads(db, "2026-12-15T19:16:48.000Z");
  const message = queryMessage(db, "1");
  assert.equal(message.message_timestamp, "2022-07-19T18:28:40.000Z");
  assert.equal(message.downloaded_at, "2026-12-15T19:16:48.000Z");
  const media = db.exec("SELECT downloaded_at FROM media WHERE attachment_id = '9'");
  assert.equal(media[0].values[0][0], "2026-12-15T19:16:48.000Z");
  const listedBytesColumn = db.exec("PRAGMA table_info(media)");
  assert.equal(
    listedBytesColumn[0].values.some((column) => column[1] === "listed_bytes"),
    true
  );
  insertMessage(db, {
    messageId: "3",
    channelId: "2",
    kind: "media",
    text: null,
    author: "test_user",
    timestamp: "2022-07-19T18:28:41.000Z",
    links: [],
    media: [
      {
        attachmentId: "9",
        sourceUrl: "https://cdn.discordapp.com/stickers/9.png",
        filename: "9.png",
        listedSize: null,
      },
    ],
  });
  const ids = db.exec("SELECT message_id FROM media WHERE attachment_id = '9' ORDER BY message_id");
  assert.deepEqual(ids[0].values, [["1"], ["3"]]);
  db.close();
});

test("a later harvest fills an author that was missing", async () => {
  const db = await openDb();
  const message = {
    messageId: "789818114267021323",
    channelId: "789818041231736843",
    kind: "text",
    text: "Я всё не привыкну заходить в телегу",
    author: null,
    timestamp: "2020-12-19T11:35:12.552Z",
    links: [],
    media: [],
  };
  assert.equal(insertMessage(db, message), true);
  assert.equal(queryMessage(db, message.messageId).author, null);
  assert.equal(insertMessage(db, { ...message, author: "test_user" }), false);
  assert.equal(queryMessage(db, message.messageId).author, "test_user");
  assert.equal(insertMessage(db, { ...message, author: "other" }), false);
  assert.equal(queryMessage(db, message.messageId).author, "test_user");
  db.close();
});

test("the same sticker is stored on every message that used it", async () => {
  const db = await openDb();
  const sticker = {
    attachmentId: "42",
    sourceUrl: "https://cdn.discordapp.com/stickers/42.png",
    filename: "42.png",
    listedSize: null,
  };
  const message = (messageId) => ({
    messageId,
    channelId: "5",
    kind: "media",
    text: null,
    author: "ada",
    timestamp: "2024-01-02T03:04:05.000Z",
    links: [],
    media: [sticker],
  });
  assert.equal(insertMessage(db, message("10")), true);
  assert.equal(insertMessage(db, message("11")), true);
  assert.equal(insertMessage(db, message("11")), false);
  const rows = db.exec("SELECT message_id, attachment_id FROM media ORDER BY message_id");
  assert.deepEqual(rows[0].values, [
    ["10", "42"],
    ["11", "42"],
  ]);
  db.close();
});

test("failed files stay remaining and a later run queues them again", async () => {
  const db = await openDb();
  const channelId = "5";
  const run = emptyRun(channelId, "5_ada", "ada");
  insertMessage(db, {
    messageId: "10",
    channelId,
    kind: "media",
    text: null,
    author: "ada",
    timestamp: "2024-01-02T03:04:05.000Z",
    links: [],
    media: [
      {
        attachmentId: "42",
        sourceUrl: "https://cdn.discordapp.com/attachments/5/42/a.png",
        filename: "a.png",
        listedSize: null,
      },
    ],
  });
  updateMedia(db, "10", "42", { status: "failed", attempts: 3 });
  const failedCounts = refreshCounts(db, run);
  assert.equal(failedCounts.remaining, 1);
  assert.equal(run.media_done, 0);
  assert.equal(run.media_total, 1);
  assert.equal(requeueFailed(db), 1);
  const pending = listMedia(db, "pending");
  assert.equal(pending.length, 1);
  assert.equal(Number(pending[0].attempts), 0);
  assert.equal(pending[0].message_id, "10");
  assert.equal(refreshCounts(db, run).remaining, 1);
  assert.equal(requeueFailed(db), 0);
  db.close();
});

test("listed sizes become bytes and the catalog can sum them", async () => {
  assert.equal(parseListedBytes("2.45 MB"), Math.round(2.45 * 1024 * 1024));
  assert.equal(parseListedBytes("1.23 MB"), Math.round(1.23 * 1024 * 1024));
  assert.equal(parseListedBytes("456 KB"), 456 * 1024);
  assert.equal(parseListedBytes("12 B"), 12);
  assert.equal(parseListedBytes(null), null);
  assert.equal(formatBytes(500), "500 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(1024 * 1024), "1 MB");

  const db = await openDb();
  const channelId = "5";
  insertMessage(db, {
    messageId: "10",
    channelId,
    kind: "media",
    text: null,
    author: "ada",
    timestamp: "2024-01-02T03:04:05.000Z",
    links: [],
    media: [
      {
        attachmentId: "42",
        sourceUrl: "https://cdn.discordapp.com/attachments/5/42/notes.pdf",
        filename: "notes.pdf",
        listedSize: "2.45 MB",
      },
      {
        attachmentId: "43",
        sourceUrl: "https://cdn.discordapp.com/attachments/5/43/photo.png",
        filename: "photo.png",
        listedSize: null,
      },
    ],
  });
  const stored = db.exec(
    "SELECT attachment_id, listed_bytes FROM media ORDER BY attachment_id"
  );
  assert.deepEqual(stored[0].values, [
    ["42", Math.round(2.45 * 1024 * 1024)],
    ["43", null],
  ]);
  const estimate = estimateBackupSize(db, channelId);
  assert.equal(estimate.mediaBytes, Math.round(2.45 * 1024 * 1024));
  assert.equal(estimate.unknownMedia, 1);
  updateMedia(db, "10", "42", { status: "saved", byte_size: 2500000 });
  const afterSave = estimateBackupSize(db, channelId);
  assert.equal(afterSave.mediaBytes, 2500000);
  assert.equal(afterSave.unknownMedia, 1);
  db.close();
});

test("an older catalog fills listed bytes from the stored size text", async () => {
  const SQL = await initSqlJs({ wasmBinary: readFileSync(wasmPath) });
  const db = new SQL.Database();
  db.run(`CREATE TABLE messages (
    message_id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT,
    author TEXT,
    message_timestamp TEXT,
    links_json TEXT NOT NULL DEFAULT '[]'
  )`);
  db.run(`CREATE TABLE media (
    attachment_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    source_url TEXT NOT NULL,
    filename TEXT,
    listed_size TEXT,
    byte_size INTEGER,
    local_path TEXT,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (message_id, attachment_id)
  )`);
  db.run(
    `INSERT INTO media
      (attachment_id, message_id, source_url, filename, listed_size, status)
     VALUES ('42', '10', 'https://cdn.discordapp.com/a.pdf', 'a.pdf', '456 KB', 'pending')`
  );
  applySchema(db);
  const row = db.exec("SELECT listed_bytes FROM media WHERE attachment_id = '42'");
  assert.equal(row[0].values[0][0], 456 * 1024);
  db.close();
});
