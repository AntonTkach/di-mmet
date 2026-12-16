// Bundles the sources into dist/discord-dm-backup.user.js and writes the Tampermonkey header.

import * as esbuild from "esbuild";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

const SQL_VERSION = "1.12.0";
const SQL_JS = `https://cdnjs.cloudflare.com/ajax/libs/sql.js/${SQL_VERSION}/sql-wasm.js`;
const SQL_WASM = `https://cdnjs.cloudflare.com/ajax/libs/sql.js/${SQL_VERSION}/sql-wasm.wasm`;

const header = `// ==UserScript==
// @name         Discord Message and Media Exporting Tool
// @namespace    di-mmet
// @version      0.1.6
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
// @require      ${SQL_JS}
// ==/UserScript==
`;

await mkdir(join(root, "dist"), { recursive: true });
await esbuild.build({
  entryPoints: [join(root, "src/backup.js")],
  bundle: true,
  format: "iife",
  outfile: join(root, "dist/discord-dm-backup.user.js"),
  target: "es2022",
  banner: { js: header },
  define: {
    SQL_WASM_URL: JSON.stringify(SQL_WASM),
  },
});
