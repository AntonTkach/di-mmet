# Discord DM backup

Tampermonkey script that catalogs one open Discord DM, then downloads its media.

Mapping scrolls the conversation upward and writes each message into `messages.sqlite` as it appears. Downloading reads that file and saves attachments into `media/`. If a download stops, the next run continues from SQLite instead of scrolling back to the top. If mapping stops, the next run opens the oldest saved message and continues upward.

## Build

```bash
npm install
npm test
npm run build
```

Install `dist/discord-dm-backup.user.js` in Tampermonkey (Dashboard → Utilities → Import from disk, or paste the file into a new script).

## Run

1. Open a DM in Chrome or Edge. The URL looks like `https://discord.com/channels/@me/<id>`.
2. Tampermonkey → **Backup this DM**.
3. Click **Choose folder and start** on the bar. The script creates `<channel id>_<name>/` in that folder.

The menu command shows mapped and downloaded counts the next time you open it. The bar on the page has the progress element. **Pause** keeps the SQLite file where it is.
