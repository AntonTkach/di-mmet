// SQLite schema and the queries for messages, media, and how a run resumes.

export const SCHEMA = `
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

const MEDIA_PATCH_KEYS = new Set([
  "status",
  "byte_size",
  "local_path",
  "attempts",
  "source_url",
  "filename",
  "listed_size",
  "downloaded_at",
]);

export function compareSnowflakes(a, b) {
  const left = BigInt(a);
  const right = BigInt(b);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function olderSnowflake(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return compareSnowflakes(a, b) <= 0 ? a : b;
}

export function newerSnowflake(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return compareSnowflakes(a, b) >= 0 ? a : b;
}

/** @returns {"map" | "download" | "catchup"} */
export function resumeAction(run) {
  if (!run || run.phase === "mapping" || !run.phase) return "map";
  if (run.phase === "downloading") return "download";
  if (run.phase === "catchup" || run.phase === "done") return "catchup";
  return "map";
}

export function isCatalogComplete(view) {
  if (!view || view.phase !== "done") return false;
  if (Number(view.remaining || 0) !== 0) return false;
  return Number(view.mediaDone || 0) === Number(view.mediaTotal || 0);
}

/** Idle label for the page button. `action` is what a click does. */
export function startButtonState(view) {
  if (!view || !view.hasFolder) {
    return { label: "Choose folder and start", idleEnabled: true, action: "start" };
  }
  if (isCatalogComplete(view)) {
    return { label: "Open containing folder", idleEnabled: true, action: "open" };
  }
  return { label: "Resume", idleEnabled: true, action: "resume" };
}

export function canDismissBar(view, running) {
  return Boolean(view) && view.phase === "done" && !running;
}

const KNOWN_TABLES = new Set(["messages", "media", "run"]);

function columnSet(db, table) {
  if (!KNOWN_TABLES.has(table)) throw new Error(`Refusing to inspect ${table}`);
  const stmt = db.prepare(`PRAGMA table_info(${table})`);
  const names = new Set();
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

// Sticker ids repeat on later messages. The key has to include the message.
function migrateMediaPrimaryKey(db) {
  const key = primaryKeyColumns(db, "media");
  if (key.length === 2 && key[0] === "message_id" && key[1] === "attachment_id") return;
  const downloaded = columnSet(db, "media").has("downloaded_at") ? "downloaded_at" : "NULL";
  db.run("BEGIN");
  try {
    db.run(`CREATE TABLE media_key (
      attachment_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      source_url TEXT NOT NULL,
      filename TEXT,
      listed_size TEXT,
      byte_size INTEGER,
      local_path TEXT,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      downloaded_at TEXT,
      PRIMARY KEY (message_id, attachment_id)
    )`);
    db.run(
      `INSERT INTO media_key (
        attachment_id, message_id, source_url, filename, listed_size,
        byte_size, local_path, status, attempts, downloaded_at
      )
      SELECT attachment_id, message_id, source_url, filename, listed_size,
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
      // The transaction is already closed.
    }
    throw error;
  }
}

export function applySchema(db) {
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
  migrateMediaPrimaryKey(db);
}

export function stampMissingDownloads(db, isoTime) {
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

export function insertMessage(db, message) {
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
      message.downloadedAt || new Date().toISOString(),
      JSON.stringify(message.links || []),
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
    db.run(
      `INSERT OR IGNORE INTO media
        (attachment_id, message_id, source_url, filename, listed_size, byte_size, local_path, status, attempts)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, 'pending', 0)`,
      [
        item.attachmentId,
        message.messageId,
        item.sourceUrl,
        item.filename,
        item.listedSize || null,
      ]
    );
  }
  return inserted;
}

export function readRun(db, channelId) {
  return queryOne(db, "SELECT * FROM run WHERE channel_id = ?", [channelId]);
}

export function writeRun(db, run) {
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
      run.header_name,
    ]
  );
}

export function refreshCounts(db, run) {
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

export function listMedia(db, status) {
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

export function requeueFailed(db) {
  db.run("UPDATE media SET status = 'pending', attempts = 0 WHERE status = 'failed'");
  return db.getRowsModified();
}

export function updateMedia(db, messageId, attachmentId, patch) {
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

export function emptyRun(channelId, folderName, headerName) {
  return {
    channel_id: channelId,
    phase: "mapping",
    oldest_mapped_id: null,
    newest_mapped_id: null,
    mapped_count: 0,
    media_total: 0,
    media_done: 0,
    folder_name: folderName,
    header_name: headerName,
  };
}
