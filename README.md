# Gemini Chat Exporter (Free & Local)

[简体中文文档 (README_ZH.md)](./README_ZH.md)

A **100% free, open-source, zero-dependency, local-only** Chrome Extension (Manifest V3) for **batch exporting** Google Gemini conversations to Obsidian-friendly Markdown (`.md` / `.zip`) and **batch cleaning up** old Gemini chat history.

No paywalls, no subscriptions, no third-party servers, no build step required.

---

## Key Features

### 1. One-Click Current Chat Export & Copy (`popup.html`)
- **Export current chat to `.md`** or **Copy Markdown to clipboard** directly from the toolbar popup.
- Automatically scrolls up long conversations to ensure lazy-loaded earlier turns are not missed.
- Works on already-open `gemini.google.com` tabs without forcing a manual page refresh.

### 2. Full History Discovery & Selective Batch Export (`options.html`)
- **Fast Full-History Pagination**: Fetches your entire Gemini chat history across pages (including pinned & recent lists, multi-account `/u/N/` routes, and Gems) without being throttled by background-tab scrolling.
- **High-Speed Concurrent Batch Export**:
  - Uses Gemini's native same-origin conversation RPC with configurable concurrency (`1–5` parallel workers) to pull pristine raw Markdown directly—exporting ~100 conversations in seconds instead of minutes.
  - Automatic fallback to DOM rendering if any special conversation cannot be retrieved via RPC.
- **Smart Duplicate Prevention**: Tracks exported chat IDs locally in `chrome.storage.local` so incremental backups automatically skip already-exported chats (supports JSON backup/restore & per-item reset).
- **Zero-Dependency ZIP Bundling**: Includes a pure-JS standard UTF-8 ZIP builder (`lib/zip.js`) to download hundreds of Markdown files as a single `.zip` archive (or individual `.md` files into a configurable subfolder).
- **Stop & Save Partial Progress**: Stopping mid-batch still packages and downloads everything exported so far.

### 3. Batch Delete Old Gemini History (with Safety Guard)
- **Keep Latest N, Select Older**: Enter `N` (e.g., `10`) and select all older chats in Gemini's original sidebar order with one click—ideal for exporting backups first and then cleaning up old cloud history.
- **Type-to-Confirm Safety Modal**: Displays total count, title preview, highlights any **unexported** conversations, and requires typing `DELETE` before permanently removing chats from your Google Gemini account.

### 4. Obsidian-Friendly Markdown Output
- Optional **YAML Frontmatter** (`title`, `id`, `url`, `source`, `messages`, `exported_at`, `tags`).
- Preserves fenced code blocks with language labels (strips UI copy-button noise), GFM tables, KaTeX math, nested lists, blockquotes, and optional **Gemini Thinking** callout blocks (`> [!abstract]-`).
- Customizable speaker headings (`## You / ## Gemini`, `# You / # Gemini`, or Obsidian Callout) and filename templates (`{date}_{title}`, `{datetime}_{title}`, `{title}_{id}`).

---

## Privacy & Security Guarantee

- **100% Local Execution**: All parsing, Markdown formatting, ZIP packaging, and history tracking happen locally inside your browser.
- **Zero External Network Requests**: The extension only communicates with `https://gemini.google.com/*` using your existing logged-in browser session. No analytics, no telemetry, no backend servers.
- **Zero Third-Party Dependencies**: Plain vanilla HTML/CSS/JavaScript (< 15 files total)—easy to audit in minutes before loading.

---

## Installation (Load Unpacked)

1. Clone or download this repository:
   ```bash
   git clone https://github.com/ryviuszero/gemini-chat-exporter.git
   ```
2. Open Chrome and navigate to `chrome://extensions/`.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the downloaded `gemini-chat-exporter` folder.
5. Open [https://gemini.google.com](https://gemini.google.com), click the extension icon in your toolbar to export the current chat, or click **Open Batch Export Center** (`options.html`) for full-history batch export & cleanup.

---

## Project Structure

```text
gemini-chat-exporter/
├── manifest.json       # Chrome Manifest V3 configuration
├── background.js       # Service worker: tab orchestration & on-demand script injection
├── content.js          # Gemini page script: pagination RPC, fast export RPC, delete RPC, DOM fallback
├── lib/
│   ├── markdown.js     # HTML-to-Markdown converter & Obsidian frontmatter/filename formatter
│   └── zip.js          # Pure-JS UTF-8 ZIP archive builder (CRC32 + Store)
├── popup.html/css/js   # Toolbar popup for 1-click export & copy
├── options.html/css/js # Full batch export, filtering, deduplication & safe batch delete UI
└── icons/              # Extension icons (16 / 48 / 128px)
```

---

## Disclaimer

This is an independent open-source project and is not affiliated with, endorsed by, or sponsored by Google. Because it interacts with the `gemini.google.com` web interface and internal frontend endpoints, future Google UI/API changes may require updates. Contributions and pull requests are welcome!

## License

[MIT](./LICENSE)
