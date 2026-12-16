// Checks DM URL parsing and message harvesting against a saved Discord page.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseHTML } from "linkedom";
import {
  harvestList,
  mediaFileName,
  parseDmLocation,
  readHeaderName,
  sanitizeFolderName,
  shouldHoldHistoryScroll,
} from "../src/parse-message.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const CHANNEL = "789818041231736843";

function byId(messages, id) {
  return messages.find((message) => message.messageId === id);
}

test("DM urls keep the channel id and an optional message id", () => {
  assert.deepEqual(
    parseDmLocation("https://discord.com/channels/@me/789818041231736843"),
    { channelId: CHANNEL, messageId: null }
  );
  assert.deepEqual(
    parseDmLocation("https://discord.com/channels/@me/789818041231736843/789818066660884481"),
    { channelId: CHANNEL, messageId: "789818066660884481" }
  );
  assert.equal(parseDmLocation("https://discord.com/channels/123/456"), null);
});

test("folder names drop characters Windows rejects", () => {
  assert.equal(sanitizeFolderName("test_user"), "test_user");
  assert.equal(sanitizeFolderName('a/b:c*'), "a_b_c_");
  assert.equal(sanitizeFolderName("trail..."), "trail");
});

test("media file names keep the message id and attachment id", () => {
  assert.equal(
    mediaFileName("10", "20", "notes.pdf"),
    "10_20_notes.pdf"
  );
});

test("the saved DM page parses without using visible labels", () => {
  const html = readFileSync(
    join(root, "discord_ui_snapshots/(1214) Discord _ @test_user.html"),
    "utf8"
  );
  const { document } = parseHTML(html);
  assert.equal(readHeaderName(document), "test_user");

  const { intro, messages } = harvestList(document, CHANNEL);
  assert.equal(intro, true);
  assert.equal(messages.length, 92);
  assert.equal(
    messages.some((message) => message.messageId === CHANNEL),
    false
  );

  const hello = byId(messages, "789818066660884481");
  assert.equal(hello.kind, "text");
  assert.equal(hello.author, "test_user");
  assert.equal(hello.text, "Привет! :<");
  assert.equal(hello.timestamp, "2020-12-19T11:35:01.202Z");
  assert.equal(hello.media.length, 0);

  const grouped = byId(messages, "789818114267021323");
  assert.equal(grouped.author, "test_user");
  assert.equal(grouped.text, "Я всё не привыкну заходить в телегу");
  assert.equal(grouped.timestamp, "2020-12-19T11:35:12.552Z");

  const image = byId(messages, "789818307607658526");
  assert.equal(image.kind, "media");
  assert.equal(image.text, null);
  assert.equal(image.author, "test_user");
  assert.equal(image.media.length, 1);
  assert.equal(image.media[0].attachmentId, "789818307053486090");
  assert.match(image.media[0].sourceUrl, /^https:\/\/cdn\.discordapp\.com\/attachments\//);
  assert.match(image.media[0].filename, /WSZraOEHzfE\.png$/);
  assert.equal(image.media[0].sourceUrl.includes("format=webp"), false);
  assert.match(image.media[0].sourceUrl, /[?&]ex=/);

  const mixed = byId(messages, "789820012000706560");
  assert.equal(mixed.kind, "mixed");
  assert.equal(mixed.author, "Tony8");
  assert.equal(mixed.text, "Смотри, что нашел");
  assert.equal(mixed.media.length, 1);

  const media = messages.flatMap((message) => message.media);
  assert.equal(media.length, 7);
  for (const item of media) {
    assert.equal(item.sourceUrl.includes("collectibles-shop"), false);
    assert.equal(item.sourceUrl.includes("format=webp"), false);
  }
});

test("a file pill records its listed size and the original link wins over the preview", () => {
  const html = `
    <h1 aria-describedby="dup"><span>ada</span><span id="dup">ada</span></h1>
    <ol data-list-id="chat-messages">
      <div id="chat-messages-5-5"></div>
      <li id="chat-messages-5-9">
        <div role="article" aria-labelledby="message-username-9 message-content-9">
          <span id="message-username-9"><span data-text="ada">ada</span></span>
          <time id="message-timestamp-9" datetime="2024-01-02T03:04:05.000Z"></time>
          <div id="message-content-9"><span>see </span><img alt="wave" data-name=":wave:"><a href="https://example.com/a">a</a></div>
          <div id="message-accessories-9">
            <div>
              <a href="https://cdn.discordapp.com/attachments/5/77/notes.pdf?ex=aa&amp;is=bb&amp;hm=cc">notes.pdf</a>
              <span>2,45 МБ</span>
            </div>
            <a data-safe-src="https://media.discordapp.net/attachments/5/77/notes.pdf?ex=aa&amp;is=bb&amp;hm=cc&amp;format=webp&amp;quality=lossless"></a>
          </div>
        </div>
      </li>
    </ol>
  `;
  const { document } = parseHTML(html);
  assert.equal(readHeaderName(document), "ada");
  const { intro, messages } = harvestList(document, "5");
  assert.equal(intro, true);
  assert.equal(messages.length, 1);
  const message = messages[0];
  assert.equal(message.kind, "mixed");
  assert.equal(message.text, "see :wave:a");
  assert.deepEqual(message.links, ["https://example.com/a"]);
  assert.equal(message.media.length, 1);
  assert.equal(message.media[0].listedSize, "2,45 МБ");
  assert.equal(message.media[0].filename, "notes.pdf");
  assert.equal(message.media[0].sourceUrl.includes("format=webp"), false);
  assert.match(message.media[0].sourceUrl, /^https:\/\/cdn\.discordapp\.com\//);
});

test("history scroll waits only when the list did not follow the step", () => {
  assert.equal(
    shouldHoldHistoryScroll({
      oldestChanged: false,
      scrollMoved: true,
      rowShift: 0,
      scrollDelta: 600,
      scrollTop: 400,
    }),
    true
  );
  assert.equal(
    shouldHoldHistoryScroll({
      oldestChanged: false,
      scrollMoved: true,
      rowShift: 580,
      scrollDelta: 600,
      scrollTop: 400,
    }),
    false
  );
  assert.equal(
    shouldHoldHistoryScroll({
      oldestChanged: false,
      scrollMoved: true,
      rowShift: -580,
      scrollDelta: 600,
      scrollTop: 400,
    }),
    true
  );
  assert.equal(
    shouldHoldHistoryScroll({
      oldestChanged: true,
      scrollMoved: true,
      rowShift: 0,
      scrollDelta: 600,
      scrollTop: 400,
    }),
    false
  );
  assert.equal(
    shouldHoldHistoryScroll({
      oldestChanged: false,
      scrollMoved: false,
      rowShift: 0,
      scrollDelta: 0,
      scrollTop: 400,
    }),
    false
  );
  assert.equal(
    shouldHoldHistoryScroll({
      oldestChanged: false,
      scrollMoved: true,
      rowShift: 0,
      scrollDelta: 600,
      scrollTop: 0,
    }),
    false
  );
});

test("the same sticker stays on each message that shows it", () => {
  const html = `
    <ol data-list-id="chat-messages">
      <li id="chat-messages-5-10">
        <div id="message-accessories-10">
          <img src="https://cdn.discordapp.com/stickers/42.png">
        </div>
      </li>
      <li id="chat-messages-5-11">
        <div id="message-accessories-11">
          <img src="https://media.discordapp.net/stickers/42.webp?size=160">
        </div>
      </li>
    </ol>
  `;
  const { document } = parseHTML(html);
  const { messages } = harvestList(document, "5");
  assert.equal(messages.length, 2);
  assert.equal(messages[0].media.length, 1);
  assert.equal(messages[1].media.length, 1);
  assert.equal(messages[0].media[0].attachmentId, "42");
  assert.equal(messages[1].media[0].attachmentId, "42");
  assert.equal(messages[0].media[0].filename, "42.png");
  assert.equal(messages[1].media[0].filename, "42.webp");
});
