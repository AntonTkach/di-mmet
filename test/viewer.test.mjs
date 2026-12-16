// Checks the viewer page: export rows, escaped text, new folder names, and staying on the same message.

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import initSqlJs from "sql.js";
import {
  applySchema,
  emptyRun,
  insertMessage,
  updateMedia,
  writeRun,
} from "../src/catalog.js";
import {
  backupRequestAction,
  dialogueFromCatalog,
  freshExportFolderName,
  readCatalogDialogue,
  renderViewerData,
  renderViewerShell,
  viewerClientBody,
} from "../src/viewer.js";

const require = createRequire(import.meta.url);
const wasmPath = require.resolve("sql.js/dist/sql-wasm.wasm");

function messageRow(id, downloadedAt, text = "hello") {
  return {
    message_id: id,
    author: "test_user",
    text,
    message_timestamp: "2023-03-07T00:51:26.451Z",
    downloaded_at: downloadedAt,
    links_json: "[]",
  };
}

test("the export time is the earliest download, and a saved file keeps its folder path", () => {
  const dialogue = dialogueFromCatalog(
    "789_test_user",
    "test_user",
    [
      messageRow("100", "2026-12-15T21:00:00.000Z"),
      messageRow("20", "2026-12-15T19:16:48.990Z", "<script>alert(1)</script>"),
    ],
    [
      {
        message_id: "20",
        filename: "pic.png",
        local_path: "media/20_9_pic.png",
        status: "saved",
      },
      {
        message_id: "20",
        filename: "later.png",
        local_path: "media/later.png",
        status: "pending",
      },
    ]
  );
  assert.equal(dialogue.stamp, "2026-12-15T19:16:48.990Z");
  assert.deepEqual(
    dialogue.messages.map((message) => message.id),
    ["20", "100"]
  );
  assert.deepEqual(dialogue.messages[0].media, [
    { filename: "pic.png", localPath: "789_test_user/media/20_9_pic.png" },
  ]);
});

test("two exports of one person stay two rows, newest first", () => {
  const first = dialogueFromCatalog(
    "789_test_user",
    "test_user",
    [messageRow("1", "2026-12-15T19:16:48.990Z")],
    []
  );
  const second = dialogueFromCatalog(
    "789_test_user_2026-12-16_01-00-00",
    "test_user",
    [messageRow("2", "2026-12-16T01:00:00.000Z")],
    []
  );
  const parsed = JSON.parse(
    renderViewerData([first, second]).replace(/^window\.__DM_BACKUP__ = /, "").replace(/;\s*$/, "")
  );
  assert.equal(parsed.dialogues.length, 2);
  assert.equal(parsed.dialogues[0].folderName, "789_test_user_2026-12-16_01-00-00");
  assert.equal(parsed.dialogues[1].folderName, "789_test_user");
  assert.equal(parsed.dialogues[0].headerName, parsed.dialogues[1].headerName);
});

test("message text cannot break out of the data script", () => {
  const dialogue = dialogueFromCatalog(
    "1_a",
    "a",
    [messageRow("1", "2026-12-15T19:16:48.990Z", "<script>alert(1)</script>")],
    []
  );
  const js = renderViewerData([dialogue]);
  assert.equal(js.includes("<script>"), false);
  assert.match(js, /\\u003cscript/);
});

test("a finished backup starts a new folder and an unfinished one stays put", () => {
  const when = new Date(2026, 11, 15, 23, 25, 0);
  assert.equal(
    freshExportFolderName("789", "test_user", when, []),
    "789_test_user_2026-12-15_23-25-00"
  );
  assert.equal(
    freshExportFolderName("789", "test_user", when, ["789_test_user_2026-12-15_23-25-00"]),
    "789_test_user_2026-12-15_23-25-00_2"
  );
  assert.equal(backupRequestAction(true), "new");
  assert.equal(backupRequestAction(false), "resume");
});

test("a catalog row becomes one dialogue", async () => {
  const SQL = await initSqlJs({ wasmBinary: readFileSync(wasmPath) });
  const db = new SQL.Database();
  applySchema(db);
  const channelId = "789";
  insertMessage(db, {
    messageId: "20",
    channelId,
    kind: "mixed",
    text: "see https://example.com/a",
    author: "test_user",
    timestamp: "2023-03-07T00:51:26.451Z",
    downloadedAt: "2026-12-15T19:16:48.990Z",
    links: ["https://example.com/a", "javascript:alert(1)"],
    media: [
      {
        attachmentId: "9",
        sourceUrl: "https://cdn.discordapp.com/attachments/a.png",
        filename: "a.png",
        listedSize: null,
      },
    ],
  });
  updateMedia(db, "20", "9", { status: "saved", local_path: "media/20_9_a.png", filename: "a.png" });
  const run = emptyRun(channelId, "789_test_user", "test_user");
  run.phase = "done";
  writeRun(db, run);
  const dialogue = readCatalogDialogue(db, "789_test_user");
  assert.equal(dialogue.headerName, "test_user");
  assert.equal(dialogue.stamp, "2026-12-15T19:16:48.990Z");
  assert.deepEqual(dialogue.messages[0].links, ["https://example.com/a"]);
  assert.equal(dialogue.messages[0].media[0].localPath, "789_test_user/media/20_9_a.png");
  db.close();
});

test("the viewer polls every 5 seconds and does not jump to the bottom", () => {
  const shell = renderViewerShell();
  assert.match(shell, /discord-dm-backup-viewer/);
  assert.match(shell, /setInterval\(poll, 5000\)/);
  assert.match(shell, /viewer-data\.js\?t=/);
  assert.doesNotMatch(shell, /scrollTop\s*=\s*[^;]*scrollHeight/);
  assert.match(shell, /scrollTop \+= /);
});

function mountViewer() {
  const { document, window } = parseHTML(`<!DOCTYPE html><html><body>
    <div id="app">
      <aside id="list"></aside>
      <main><header id="channel"></header><div id="thread"></div></main>
    </div>
  </body></html>`);
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.id === "thread" || this.id === "list") {
      return { top: 0, bottom: 600, height: 600, left: 0, right: 280, width: 280, x: 0, y: 0 };
    }
    const thread = document.getElementById("thread");
    const nodes = [...thread.querySelectorAll("[data-message-id]")];
    const index = nodes.indexOf(this);
    const top = index < 0 ? 0 : index * 30;
    return { top, bottom: top + 20, height: 20, left: 0, right: 100, width: 100, x: 0, y: top };
  };
  const factory = new Function(
    "document",
    "window",
    "Node",
    `${viewerClientBody()}\nreturn { applyBackup };`
  );
  return { document, ...factory(document, window, window.Node) };
}

function dialogue(messages) {
  return {
    folderName: "1_test_user",
    headerName: "test_user",
    stamp: "2026-12-15T19:16:48.990Z",
    messages,
  };
}

function bubble(id, text = `message ${id}`) {
  return {
    id,
    author: id === "50" ? "" : "test_user",
    text,
    messageTimestamp: "2023-03-07T00:51:26.451Z",
    links: [],
    media: [],
  };
}

test("new messages keep the visible one in place", () => {
  const { document, applyBackup } = mountViewer();
  const thread = document.getElementById("thread");
  const state = { selected: "1_test_user", anchor: null, forceTop: false };
  applyBackup(document, state, {
    dialogues: [dialogue([bubble("50", "<script>alert(1)</script>"), bubble("51")])],
  });
  const kept = thread.querySelector('[data-message-id="50"]');
  assert.equal(kept.querySelector("script"), null);
  assert.equal(kept.querySelector(".text").textContent, "<script>alert(1)</script>");
  assert.equal(kept.querySelector(".author").textContent, "Unknown");
  thread.scrollTop = 80;

  applyBackup(document, state, {
    dialogues: [dialogue([bubble("40"), bubble("50", "<script>alert(1)</script>"), bubble("51")])],
  });
  assert.equal(thread.querySelector('[data-message-id="50"]'), kept);
  assert.equal(thread.firstElementChild.getAttribute("data-message-id"), "40");
  assert.equal(thread.scrollTop, 110);

  applyBackup(document, state, {
    dialogues: [dialogue([
      bubble("40"),
      bubble("50", "<script>alert(1)</script>"),
      bubble("51"),
      bubble("60"),
    ])],
  });
  assert.equal(thread.querySelector('[data-message-id="50"]'), kept);
  assert.equal(thread.lastElementChild.getAttribute("data-message-id"), "60");
  assert.equal(thread.scrollTop, 110);
});

test("each export is its own row with the export time after the name", () => {
  const { document, applyBackup } = mountViewer();
  const state = { selected: "", anchor: null, forceTop: false };
  applyBackup(document, state, {
    dialogues: [
      {
        folderName: "1_test_user_later",
        headerName: "test_user",
        stamp: "2026-12-16T01:00:00.000Z",
        messages: [bubble("2")],
      },
      {
        folderName: "1_test_user",
        headerName: "test_user",
        stamp: "2026-12-15T19:16:48.990Z",
        messages: [bubble("1")],
      },
    ],
  });
  const rows = [...document.querySelectorAll("#list .row")];
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((row) => row.querySelector(".name").textContent),
    ["test_user", "test_user"]
  );
  assert.equal(rows[0].getAttribute("data-folder"), "1_test_user_later");
  assert.ok(rows[0].querySelector(".stamp").textContent.length > 0);
  assert.ok(rows[1].querySelector(".stamp").textContent.length > 0);
});
