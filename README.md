# Engo Web (mobile)

Engo as an installable web app (PWA): offline PDF viewer with annotations, session restore, backup/restore. Arabic-first, standalone display.

This branch is fully independent: it shares no files with the Windows Python app on `main` or the refactor branches. No PRs will be opened.

## v1
- Open a PDF from the phone, stored locally in IndexedDB (works offline)
- Continuous scroll, zoom, page indicator
- Pen + highlighter annotations, saved locally per document
- Reopens on the exact page you left (session restore)
- Backup/restore of documents + annotations as a JSON file
- Service worker precaches the whole shell; first online visit after a cache wipe re-downloads it automatically

## Run
Serve this folder with any static host (Cloudflare Pages, etc.). On iPhone: Safari → Share → Add to Home Screen.
