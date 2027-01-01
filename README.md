# QuickOCR — Select Area & Extract Text Offline

A privacy-first Chrome extension (Manifest V3) that extracts text from anything on screen using local OCR. Everything runs on your device: screenshots and recognised text never leave the browser.

<p align="center">
  <a href="https://github.com/sponsors/malikrajat"><img src="https://img.shields.io/badge/Sponsor_QuickOCR-GitHub_Sponsors-ea4aaa?style=for-the-badge&logo=githubsponsors&logoColor=white" alt="Sponsor QuickOCR on GitHub Sponsors"></a>
</p>

## Features

- 🔒 **Privacy-first**: all OCR runs locally with Tesseract.js (WebAssembly). No uploads, accounts, analytics or tracking.
- 🌍 **Interface in English, German and Hindi**: switch the UI language in settings or follow the browser language. New languages can be added with one file.
- 📚 **Built-in OCR models**: English, German and Hindi ship inside the extension and work offline immediately. 15 more languages download once on request and then work offline.
- 🎯 **Drag to read**: drag a rectangle over text and it is read and copied as soon as you release the mouse.
- 🪟 **Full window / full page in one shortcut**: read the entire visible tab or capture, stitch and read a whole scrolling page with a single shortcut.
- 🧩 **Multi-area capture**: select several regions, optionally remove one, and combine all their text in one result.
- 🧲 **Snap to text lines or text blocks**: selection edges jump to the page's real text lines or paragraph blocks. Hold `Alt` while dragging to bypass snapping.
- 🔍 **Magnifier loupe**: a zoomed view with crosshair, coordinates and selection size follows the cursor while dragging or resizing corners.
- ♻️ **Remembered selection**: reopening QuickOCR on a page restores your last box — press `Enter` to read the same spot again.
- ⌨️ **Keyboard-only quick read**: arrow keys create/move a box, `Ctrl`+arrows resize it, `Enter` reads and copies.
- ✏️ **Editable result card**: live word/character/line counts, undo/redo, low-confidence word highlights, side-by-side image, pin, and a history of recent reads.
- 📤 **Copy, send and export**: copy as plain text, Markdown or one line; export as `.txt`, `.md`, `.csv` or `.docx`; send to a share sheet, note tab, email or clipboard manager.
- 🧠 **Format detection**: tables become CSV / Markdown tables, code becomes a fenced code block with the detected language.
- 🌐 **Translation (opt-in)**: translate the result with an explicit opt-in; off by default so nothing leaves your device unless you ask.
- 🎯 **Accuracy tools**: per-selection language override, learned word corrections, pre-capture enhancement hint and batch re-read with another content type or language.
- 📊 **Quality feedback**: confidence score, blur/contrast/text-size warnings and dark-mode detection.
- 🎨 **Look and feel**: light, dark or "follow the page" overlay themes, seven accent colours, compact result card for small windows and motion that respects reduced-motion settings.
- 🧭 **Onboarding & shortcuts**: a first-run three-step walkthrough and a keyboard shortcut cheat sheet opened with `?` from the overlay.
- ⚙️ **Settings you can move**: export/import settings as a JSON file, per-site rules (always auto-copy or never show the overlay per domain) and a built-in **Test my setup** page that reads sample images in English, German and Hindi.
- 🛡️ **Trust indicators**: an always-visible offline indicator, engine warm-up/first-load timing in settings and on cold reads, and optional local-only history (off by default) with clear-all.
- 👤 **About the developer**: a localized profile card at the top of Settings introduces Rajat Malik (Senior Lead Software Engineer at Siemens, frontend architect, 15+ years, 30+ open-source projects) with links to [rajatmalik.dev](https://rajatmalik.dev/), GitHub, LinkedIn, X and Medium; settings and the setup test page also carry a “Built by Rajat Malik” footer credit. No remote images are loaded — the avatar is a local monogram.
- 💖 **Sponsor button inside the extension**: a pink **♥ Sponsor** button in the result card footer and a **Sponsor on GitHub** button in Settings → About the developer open GitHub Sponsors in a new tab; the settings and setup test footers carry a Sponsor link too. Sponsorship is optional — QuickOCR stays free, ad-free and fully local either way.

## Installation

### From source

```bash
pnpm install
pnpm build
```

Then open `chrome://extensions/`, enable **Developer mode**, click **Load unpacked** and select the `dist/` folder.

### Build commands

```bash
pnpm build              # production build into dist/
pnpm dev                # rebuild on change
pnpm typecheck          # TypeScript check
pnpm test:e2e           # OCR accuracy + interaction checks in real Chromium
pnpm test:e2e:features  # capture/selection checks (i18n, multi-area, snapping, loupe, page capture, de/hi OCR)
pnpm test:e2e:results   # result card, formats/exports, translation, corrections, language override, re-read
pnpm test:e2e:look      # themes, accents, compact, motion, walkthrough, cheat sheet, rules, backup, setup test, engine status
pnpm run pack           # build, then create both ZIP and CRX in release/
pnpm run pack:zip       # build, then create the Chrome Web Store ZIP only
pnpm run pack:crx       # build, then create the signed CRX3 only
```

The ZIP is ready for the Chrome Web Store. The CRX is signed with
`keys/quickocr.pem`, which is generated on first use and ignored by Git. Keep
that private key backed up and unchanged: it determines the extension ID and
must sign every future update. Pass `--key <path>` to use another key, or run
`node scripts/pack.js` to package the existing `dist/` without rebuilding.

The ready-to-paste Chrome Web Store copy, 24-bit screenshots and promo tiles are
in [store-listing/listing.md](store-listing/listing.md).

The end-to-end tests need Playwright with its Chromium browser available; set
`QUICKOCR_PLAYWRIGHT` to the Playwright module path if it is not found
automatically.

## Usage

### Basic capture

1. Click the QuickOCR toolbar icon (or right-click a page → one of the QuickOCR items, or press `Alt+Shift+O`).
2. Drag a rectangle around the text. With **Read as soon as I release the mouse** on (default) the result appears immediately.
3. Review/edit the text in the result card, then **Copy & close** (`Ctrl+Enter`), **Copy**, **Image**, **Save .txt** or **New area**.

A visible **✕ Close** button is always shown at the top-left of the overlay, so you can back out at any step without drawing: before dragging, after drawing a box, while text is being recognised, or from the result card. Closing the result card or **Copy & close** (`Ctrl+Enter`) closes the entire overlay (card, selection box and dimmed shadow), leaving the page clean. **New area** is the option to keep the overlay open for another selection.

Pages Chrome does not let extensions script (`chrome://` pages, the Chrome Web Store, local files without file access) explain the reason on the toolbar icon.

### Shortcuts

Suggested shortcuts (change them at `chrome://extensions/shortcuts`):

| Shortcut | Action |
| --- | --- |
| `Alt+Shift+O` | Start an area selection |
| `Alt+Shift+W` | Read this window (visible viewport) |
| `Alt+Shift+P` | Read the full page (scrolls, stitches and reads the whole document) |
| `Alt+Shift+M` | Select multiple areas |
| `Enter` | Read the box / add a keyboard draft as an area / read all areas |
| `Ctrl+Enter` | Copy the (edited) result and close the overlay |
| `Esc` | Close the result/overlay; cancel a running read or clear the selection when applicable |
| Arrow keys | Create a centred box (first press) and move it |
| `Ctrl`+Arrow keys | Resize the box from its bottom-right corner |
| `Shift` + arrows | Move/resize in 20 px steps |
| `Alt` + arrows | Move/resize in 1 px steps |
| `M` | Toggle multi-area mode |
| `S` | Cycle snapping: Text lines → Text blocks → Off |
| `Alt` while dragging | Temporarily bypass snapping |
| `Ctrl+Z` / `Ctrl+Shift+Z` (or `Ctrl+Y`) | Undo / redo edits in the result text |
| `?` | Show/hide the keyboard shortcut cheat sheet (from the overlay) |

### First-run walkthrough and cheat sheet

The first time the QuickOCR overlay opens, a three-step walkthrough explains the one-gesture flow: **1. Drag over text → 2. Release to read & copy → 3. Paste anywhere**. `Enter`, `Esc` or **Start selecting** dismisses it and remembers the choice. Bring it back any time with **Show walkthrough again** in Settings → Your data.

Press `?` while the overlay is open (and not typing in the result text) to toggle the keyboard shortcut cheat sheet. `Esc`, `?` again, the close button or clicking the backdrop closes it.

### Themes, accent colour and compact mode

Settings → **Look and feel**:
- **Overlay theme**: *Follow the page* (default) picks a light or dark overlay from the page's background colour and, when the background comes from an image or gradient, from the brightness of the clean page screenshot; *Light* and *Dark* force a theme. The choice applies to the overlay chrome, result card, history panel and sheets.
- **Accent colour**: Indigo, Blue, Teal, Green, Orange, Rose or Violet. Applied to the selection box, handles, snap guides, buttons, progress bar, focus rings and the settings page itself. Extend the list in `src/lib/appearance.ts` (plus the `settings.accent.*` labels in the catalogs).
- **Result card size**: *Compact on small windows* (default; when the viewport is under 760 px wide or 620 px tall), *Always compact* or *Full size*. The card also switches automatically when the window is resized.
- **Motion**: the selection box glides when moved with the keyboard while staying instant under the pointer, cards and panels animate in, and `prefers-reduced-motion: reduce` disables all animations and transitions.

### Multi-area capture

Press `M` (or use the **Multi-area** button, the context menu, or `Alt+Shift+M`). Each drag adds a numbered area; remove one with its `×` button. Press `Enter` or **Read areas (n)** to capture once and read every area in order. Texts are joined with a blank line in the result card, which also shows an area count and a combined preview image.

### Snapping

- **Text lines** (default): edges snap to the page's rendered text lines.
- **Text blocks**: edges snap to paragraph-like groups of lines.
- **Off**: free positioning, or cycle with `S`; hold `Alt` during any drag to ignore snapping for that gesture.

Snapping uses the page's DOM text layout, so it also works on text inside links, buttons, tables and form controls. On canvas/image-only text there are no DOM lines to snap to and selection stays free.

### Magnifier loupe

While dragging or hovering a corner handle, a loupe shows the magnified page under the cursor with a crosshair, `x, y` coordinates and the current box size. It is drawn from a clean screenshot (taken with the overlay transparent), so it never shows the overlay itself. Turn it off under **Capture → Magnifier loupe**.

### Remembered selection

The last selection's position and size are stored locally per page (origin + path). Reopen QuickOCR on that page and the box is already in place: press `Enter` to read it again, or just start dragging to make a new selection. `Esc` dismisses the restored box and closes the overlay in one press. Turn off under **Capture → Remember the last selection on each page**.

### Keyboard-only quick read

With the overlay open, press `→` or `↓` to create a centred box (sized from your last selection when available). Move it with the arrows, resize with `Ctrl`+arrows, then press `Enter` to read and copy. In multi-area mode, arrows create a draft, `Enter` adds it as an area, and `Enter` again reads all areas.

### Result card

- **Closing**: the **✕** button in the card header, `Esc`, **Copy & close** or the persistent overlay **✕ Close** button all end the session completely — card, selection box and shadow are removed. In multi-area mode closing the card returns to the chosen areas; use **New area** to keep the overlay open for another selection.
- **Live counts**: words, characters and lines update on every edit; a **Format** pill shows what the text looks like (text, table with size, or code with language).
- **Undo / redo**: toolbar buttons or `Ctrl+Z`, `Ctrl+Shift+Z` / `Ctrl+Y`. Rapid typing is grouped into one undo step.
- **Low-confidence highlights**: words the engine was unsure about (< 75% word confidence) are highlighted in the text with a tooltip and legend so you know what to check.
- **Side by side**: toggle **Side by side** to show the cropped image next to the editable text.
- **Pin**: the pin button keeps the card open while you use the page underneath (clicks, typing and shortcuts go to the page; the card's own controls still work). Unpin to select new areas again.
- **History (optional, off by default)**: enable **Settings → Your data → Local-only read history** to keep the last 12 recognised texts on this device. When enabled, open the history from the **History** chip (below the offline chip at the top right) or the History button in the card to copy an earlier result with one click. Clear it from the panel, with **Clear history** in settings, or by turning the switch off (which also deletes stored entries).

### Copy, send, export and formats

- **Copy as**: *Plain text*, *Markdown* (tables become Markdown tables, code becomes a fenced block with its language) or *One line* (all whitespace collapsed).
- **Send to**: *Share…* when the browser supports the Web Share API, *Note tab* (an editable local note in a new tab), *Email* (`mailto:`) or *Clipboard manager* (plain copy, picked up by clipboard managers / Windows `Win+V`).
- **Export**: `.txt`, `.md` (Markdown conversion), `.csv` (detected table rows; otherwise one column per line) and `.docx` (generated locally, no library, no upload).
- **Format detection** runs on the current text (tables, pipe tables, tab/multi-space/comma tables, and code with language fences for JavaScript, Python, JSON, HTML, SQL, Bash, C/C++, Rust, Go, Java, PHP, CSS). It updates live as you edit; if a multi-area result is a single table, re-read the areas individually to keep columns intact.

### Translation (opt-in)

Translation is **off by default**. In the card choose a target language and click **Translate**:
- If the opt-in is off, an inline notice explains this and offers **Open settings** — nothing is sent.
- Enable **Capture → Online translation (opt-in)** in settings and click Translate; the text currently in the result card is sent to Google Translate and shown in a panel where you can **Copy translation**, **Use translation** (replace the text, undoable) or close it.

### Accuracy tools

- **Per-selection language override**: the language selector in the bottom-left corner of the overlay applies to reads in this overlay session only; your saved text language in settings stays untouched. Reopening the overlay resets it. Re-read (below) can also switch language without a new capture.
- **Learned corrections**: edit a misread word in the result card and pause (or copy/export/close). QuickOCR remembers the word pair (e.g. `fixure → fixture`) locally and applies it automatically to future results, showing a "Corrections applied" pill. Manage them with **Clear learned corrections** in settings.
- **Pre-capture enhancement hint**: below the selection dimensions, before reading, a hint shows what the engine will do to the crop (`Will enhance: 2× upscale · contrast boost · sharpen` … or `No enhancement – original crop`), computed from the actual screenshot pixels and your preprocessing settings.
- **Batch re-read**: the result card keeps the capture that produced it. Change **Read again with** (content type such as `code`, or OCR language) and click **Read again** to re-run OCR without taking a new screenshot. The new result replaces the card, keeps the pin state and is added to history.

## Settings

Open settings from the extension details page or the options link (`settings.html`).

### Interface language
- **Automatic (browser language)**, **English**, **Deutsch**, **हिन्दी**. Changes apply immediately.
- Text language names are shown in the selected interface language.

### Capture
- Read as soon as I release the mouse / Copy the result to the clipboard
- Snap to text: Off / Text lines / Text blocks
- Remember the last selection on each page
- Magnifier loupe while selecting
- Online translation (opt-in, off by default; only sends text when you click Translate)

### Reading quality
- Content type (auto, printed page, app UI/slide, handwriting/notes, code/terminal)
- Line layout (balanced, compact, verbatim)
- Image enhancement switches (auto enhance, sharpen, black & white, greyscale, contrast, keep word spacing)

### Language (text recognition)
Built-in (offline from the start):

1. **English** (`eng`)
2. **German** (`deu`)
3. **Hindi** (`hin`)

Downloadable once, then offline: Spanish, French, Italian, Portuguese, Dutch, Russian, Ukrainian, Turkish, Polish, Swedish, Arabic, Chinese (Simplified & Traditional), Japanese, Korean.

### Per-site rules

Override capture behaviour for specific domains. Rules also match subdomains (`example.com` covers `docs.example.com`); the most specific rule wins.

- **Always auto-copy** — copy results automatically on this domain even if auto-copy is off globally.
- **Never auto-copy** — do not auto-copy on this domain even if it is on globally.
- **Never show the overlay** — QuickOCR refuses to start on this site (the service worker shows a short badge/tooltip explanation instead of injecting, and an already injected overlay closes itself).

Enter a host like `example.com` (full URLs are normalised, `www.` is stripped), choose the behaviour and click **Add rule**. Rules can be removed individually and are included in exported settings.

### Engine status, offline indicator and setup test

- **Offline indicator**: a green-dot **Offline · on-device** chip is always shown in the overlay, and an **Offline · on this device** pill appears on every result card. Recognition always runs in your browser.
- **Engine status card** (Settings): shows whether the OCR engine is warmed up, for which language, and how long its first load took. Opening settings triggers a warm-up automatically; **Refresh status** warms up again and re-reads the status. First-load timings are remembered across offscreen teardown.
- **Cold-read explanation**: if a read had to load the engine first, the result card shows a **First engine load: X s** pill so a slower first read has a visible reason.
- **Test my setup** (`setup-test.html`, linked from Settings → Your data): draws three sample images locally (English, German, Hindi) and sends them through the real OCR pipeline. It reports, check by check: offline processing, clipboard write, local storage, overlay bundle and assigned shortcuts, selected language availability, engine warm-up + first-load time, and OCR accuracy for each built-in model, with a pass/needs-attention summary. The page is localized like the rest of the UI.

### Backup: export and import settings

In **Settings → Your data**:
- **Export settings** downloads `quickocr-settings-YYYYMMDD-HHMM.json` with `{ app: 'quickocr', schema: 1, exportedAt, settings }`.
- **Import settings** reads such a file (or a raw settings object), validates and normalises it, fills the form, applies interface language/theme/accent and saves it. Invalid JSON or files without any QuickOCR setting are rejected with an error and leave current settings untouched. Language packs, history and learned corrections are not part of the file.

### Your data
- Flag readings below a chosen score so doubtful output never looks certain.
- **Local-only read history** switch (off by default), **Clear history**, **Clear learned corrections**, **Export/Import settings**, **Test my setup**, **Show walkthrough again**, **Restore defaults**, or **Delete settings and packs** (settings, language packs, history, corrections, remembered boxes, walkthrough flag and engine timings; built-in models stay).

## Extending languages

### Add an OCR (text recognition) language

1. Add an entry to `OCR_LANGUAGES` in `src/lib/languages.ts` (Tesseract code, English name, BCP 47 tag for localised display names).
2. (Optional) To ship it inside the extension instead of downloading it on first use:
   - add the code to `BUNDLED_LANGUAGES` in `src/lib/languages.ts`
   - add the same code to `BUNDLED_LANGUAGES` in `scripts/post-build.js` (the build downloads the model from the pinned tessdata source and writes it to `dist/tesseract/lang-data/`; extra models can also be dropped into `public/tesseract/lang-data/`)
   - update the settings hint text in the three message catalogs if the built-in list changes.

That's all — the settings menu, display names, download flow and engine already read from this list.

### Add an interface language

Message catalogs live in `src/lib/i18n/`:

```
src/lib/i18n/
├── en.ts      # source of truth for keys
├── de.ts
├── hi.ts
└── index.ts   # resolver, translator, language registry
```

To add e.g. French:

1. Copy `en.ts` to `fr.ts`, translate every value and keep the `satisfies Record<MessageKey, string>` line — TypeScript then points at any missing or misspelled key.
2. In `index.ts`, add `'fr'` to `SUPPORTED_UI_LANGUAGES` and `fr` to `CATALOGS`, and add `{ code: 'fr', nativeName: 'Français', englishName: 'French' }` to `UI_LANGUAGE_CHOICES`.
3. (Optional) For Chrome's own manifest strings (extension name, description, shortcut descriptions), copy `_locales/en/messages.json` to `_locales/fr/messages.json` and translate the messages.

Stored preferences are validated against `UI_LANGUAGE_PREFS`, falling back to `auto` → browser language → English.

Message placeholders use `{name}` (see `translate()`), so word order can differ between languages. Engine/Tesseract status strings and imaging warnings are mapped to message keys in `src/content/selection.ts` (`STATUS_KEYS`, `WARNING_KEYS`); unknown technical strings fall back to the engine text.

## Permissions explained

| Permission | Why |
| --- | --- |
| `activeTab` | Capture the visible tab only when you invoke QuickOCR |
| `scripting` | Inject the selection overlay into the active tab |
| `storage` | Save settings and the last selection box per page |
| `clipboardWrite` | Put recognised text (or the image) on the clipboard |
| `contextMenus` | Add QuickOCR actions to the right-click menu |
| `offscreen` | Run the Tesseract WebAssembly engine in an invisible local document |
| Host access to `tessdata.projectnaptha.com` / `cdn.jsdelivr.net` | Download an OCR language pack only when you click "Download pack" |
| Host access to `translate.googleapis.com` | Only used when online translation is enabled in settings and you click Translate in the result card |

No access to all websites, no browsing history, no analytics, no ads, no remote code.

## Privacy & data practices

- **Stored locally:** settings (including per-site rules), downloaded language packs (IndexedDB), up to 80 last-selection rectangles keyed by page path, learned word corrections, engine timing metrics, and — only when you turn it on — a short read history (last 12 recognised texts with time and confidence; off by default). History, corrections and remembered boxes can be cleared in settings; screenshots and cropped images are never stored.
- **Settings files** are created and read locally in your browser; nothing is uploaded.
- **Test my setup** draws its sample images on a local canvas inside the extension page.
- **Network:** only when you explicitly download a language pack, or when online translation is enabled in settings and you click Translate (the card's text is sent to Google Translate; images, URLs and other data are not). English, German and Hindi never need the network, and all other features work offline.
- See [privacy_policy.html](privacy_policy.html) for the full policy.

## Support QuickOCR

QuickOCR is free, open source and free of ads, accounts and tracking. If it saves you time, you can support its maintenance on [GitHub Sponsors](https://github.com/sponsors/malikrajat):

<p align="center">
  <a href="https://github.com/sponsors/malikrajat">
    <img src="https://img.shields.io/badge/Sponsor_QuickOCR-GitHub_Sponsors-ea4aaa?style=for-the-badge&logo=githubsponsors&logoColor=white" alt="Sponsor QuickOCR on GitHub Sponsors">
  </a>
</p>

The same Sponsor button ships inside the extension:

- **Result card**: click **♥ Sponsor** in the footer to open GitHub Sponsors in a new tab.
- **Settings → About the developer**: click the pink **Sponsor on GitHub** button (also linked under “Find me online” and in the settings footer).
- **Test my setup** page: the footer carries a Sponsor link.

Sponsorship is optional and never changes how QuickOCR works. Monthly and one-time contributions are both welcome.

## How it works

```
src/
├── service-worker.ts        # entry points, capture, offscreen lifecycle, message routing
├── offscreen.ts / .html     # hosts the OCR engine (service workers cannot run WASM)
├── lib/
│   ├── engine.ts            # preprocessing routes, probing, recognition, quality report
│   ├── imaging.ts           # typed-array image analysis and enhancement
│   ├── layout.ts            # paragraph/column reconstruction of Tesseract output
│   ├── tessdata.ts          # stages model bytes for Tesseract.js
│   ├── languageStore.ts     # IndexedDB cache + download for non-built-in models
│   ├── languages.ts         # OCR language catalog, built-in list, display names
│   ├── i18n/                # UI message catalogs (en, de, hi) + translator
│   ├── formats.ts           # format detection (table/code/plain), Markdown, CSV, one-line helpers
│   ├── export.ts            # dependency-free .docx writer (ZIP + WordprocessingML)
│   ├── appearance.ts        # overlay themes, compact modes, accent colour palette
│   ├── siteRules.ts         # hostname normalisation, per-site rule matching
│   ├── protocol.ts          # message types and targets
│   └── types.ts             # shared types, preferences, normalization
├── content/
│   ├── selection.ts         # overlay UI: select/multi/loupe/snap/capture/result card/history/sheets
│   └── textGeometry.ts      # DOM text line + block detection and snapping helpers
├── setup-test/
│   ├── setup-test.html      # "Test my setup" page
│   └── setup-test.ts        # local sample images + diagnostics
└── settings/
    ├── settings.html        # localized settings page
    └── settings.ts          # form logic, language switching, downloads, rules, backup, engine status
```

### Recognition pipeline

1. Overlay hides itself (two paint frames), the service worker captures the tab with `captureVisibleTab`, and the overlay crops the selection in screenshot pixels.
2. Full page: the page is scrolled viewport by viewport (fixed/sticky bars are hidden so headers are not read repeatedly), slices are stitched onto one canvas (scaled down if it would exceed canvas limits), then scroll position, styles and hidden elements are restored.
3. Multi-area: one screenshot, each area cropped and recognised in order; text, confidence and previews are combined.
4. The offscreen engine measures the crop (blur, contrast, text height, polarity), builds preprocessing variants, probes cheaply when the crop is hard, recognises, and rebuilds paragraphs/columns.
5. The result card shows text, confidence, warnings and offers copy/image/save.

## Known limitations

- Browser pages (`chrome://`, Chrome Web Store, other extensions) cannot be scripted by any extension; QuickOCR reports this on the toolbar badge.
- Full-page capture uses document scrolling. Content inside inner scrollable panels is only captured as visible, and lazy-loaded content that needs more than a short moment to appear may be missed. Extremely long pages are capped (48 viewports) and very tall stitched images are scaled to fit Chrome's canvas limits.
- Fixed/sticky bars up to a third of the viewport height are hidden during full-page stitching so they are not read once per screen; larger fixed containers (whole fixed layouts) are kept.
- Snapping relies on DOM text; text that only exists inside images/canvas cannot be snapped to.
- The magnifier loupe uses a screenshot taken when the overlay opens; content that changes while the overlay is open may look stale in the loupe (the OCR capture itself is always fresh).
- Switching tabs mid-capture is refused with an explanation instead of screenshotting the wrong tab.
- Heavy recognition runs in the offscreen document and may take several seconds on very large or blurry crops; `Esc` cancels.
- Low-confidence highlights use Tesseract word confidences (< 75%); if a word was dropped entirely by the engine it cannot be highlighted (it is simply absent).
- Learned corrections are exact, case-sensitive word replacements; they are skipped for one-letter words and when a sentence is rewritten with a different word count.
- Translation uses an online endpoint and therefore requires the explicit opt-in and an internet connection; there is no bundled offline translation model yet.
- Email handoff uses `mailto:` (your default mail app); the Note tab is a local browser tab with a plain textarea, not an external notes service.
- "Follow the page" first looks at the page's CSS background colour and then refines the choice from the brightness of the clean viewport screenshot; a page whose brightness changes while scrolling is not re-evaluated during a single overlay session.
- Per-site rules match hostnames (exact or subdomain); IP addresses like `127.0.0.1` work, wildcards are not supported.
- Imported settings are normalised: unknown keys are ignored, missing keys fall back to defaults, and language packs/history/corrections are not transferred.
- The engine first-load timer measures wall time to create the Tesseract worker (model + WASM) on this machine; it is informational and varies with hardware and disk cache.

## Troubleshooting

- **No text found**: select a tighter box, make sure the correct text language is chosen, avoid rotated text or try **Printed page** content type.
- **Language pack not installed**: pick the language in settings and click **Download pack** once. English, German and Hindi are built in.
- **Cannot copy**: use the legacy fallback automatically; if the clipboard is still blocked, select the text in the card and press `Ctrl+C`.
- **Extension updated while a page was open**: refresh the page to re-inject the overlay.
- **Full page shortcut not working**: check `chrome://extensions/shortcuts` for conflicts and that the tab is a normal website.

## Credits

- [Tesseract.js](https://tesseract.projectnaptha.com/) and [Tesseract OCR](https://github.com/tesseract-ocr/tesseract)
- Traineddata models from the `@tesseract.js-data` / tessdata mirrors

## License

MIT




## Other Libraries

### UI Components

| Library                            | Description                                                                                     | npm Link                                                                                                                          |
| ---------------------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| **@codewithrajat/rm-ng-drop**      | Angular 22 file drop, file preview and searchable dropdown with signals and zone-less rendering | [![npm](https://img.shields.io/npm/v/@codewithrajat/rm-ng-drop.svg)](https://www.npmjs.com/package/@codewithrajat/rm-ng-drop)     |
| **rm-range-slider**                | Lightweight two-thumb range slider with tooltips and color customization                        | [![npm](https://img.shields.io/npm/v/rm-range-slider.svg)](https://www.npmjs.com/package/rm-range-slider)                         |
| **rm-ng-range-slider**             | Angular-specific version of the dual range slider                                               | [![npm](https://img.shields.io/npm/v/rm-ng-range-slider.svg)](https://www.npmjs.com/package/rm-ng-range-slider)                   |
| **rm-carousel**                    | Simple, responsive carousel component                                                           | [![npm](https://img.shields.io/npm/v/rm-carousel.svg)](https://www.npmjs.com/package/rm-carousel)                                 |
| **rm-image-slider**                | Minimal image slider with smooth transitions                                                    | [![npm](https://img.shields.io/npm/v/rm-image-slider.svg)](https://www.npmjs.com/package/rm-image-slider)                         |
| **rm-ng-star-rating**              | Configurable Angular star rating component with readonly mode                                   | [![npm](https://img.shields.io/npm/v/rm-ng-star-rating.svg)](https://www.npmjs.com/package/rm-ng-star-rating)                     |
| **@codewithrajat/rm-ng-typeahead** | Angular autocomplete/typeahead component with search suggestions and keyboard navigation        | [![npm](https://img.shields.io/npm/v/@codewithrajat/rm-ng-typeahead.svg)](https://www.npmjs.com/package/@codewithrajat/rm-ng-typeahead) |
| **@codewithrajat/rm-ng-editor**    | Rich text editor component for Angular applications with customizable toolbar support           | [![npm](https://img.shields.io/npm/v/@codewithrajat/rm-ng-editor.svg)](https://www.npmjs.com/package/@codewithrajat/rm-ng-editor) |
| **@codewithrajat/universal-document-viewer**    | Rich text editor component for Angular applications with customizable toolbar support           | [![npm](https://img.shields.io/npm/v/@codewithrajat/universal-document-viewer.svg)](https://www.npmjs.com/package/@codewithrajat/universal-document-viewer) |
| **@codewithrajat/universal-player** | Framework-agnostic universal media player for video, audio, images and embeds. One headless TypeScript core, one `<universal-player>` web component and adapters for React, Vue, Angular, Svelte 4 and Svelte 5. Automatic engine selection across native, HLS, DASH, YouTube, Vimeo, generic embed and chunked playback. **Zero runtime dependencies, tree-shakeable, ESM-only** — built-in captions, quality, chapters, playlists, surveys, theming, i18n, keyboard shortcuts and WCAG 2.2 AA-oriented markup. |  [![npm](https://img.shields.io/badge/npm-1.0.0-blue?logo=npm)](https://www.npmjs.com/package/@codewithrajat/universal-player) |

---

### Monitoring & Diagnostics

| Library                        | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Link                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| **@codewithrajat/rm-logvault** | Offline-first browser error tracking, logging and one-file diagnostics export. Redacts PII before writing, stores in IndexedDB, uploads only to your own endpoint. **Zero dependencies, tree-shakeable, framework-agnostic** — React, Vue, Angular, axios and TanStack Query adapters included.| [![npm](https://img.shields.io/npm/v/@codewithrajat/rm-logvault.svg)](https://www.npmjs.com/package/@codewithrajat/rm-logvault) |
| **@codewithrajat/tracepulse**  | Zero-dependency API request monitoring, timing and performance observability. Instruments `fetch()` and XHR automatically, measures queue, time-to-response, response-body and UI-render phases, classifies warning/critical thresholds and prints colour-coded console reports or self-contained HTML/JSON exports — no backend, agent or account. **Zero dependencies, tree-shakeable, framework-agnostic** — React, Angular, Vue, Svelte, Node and edge-runtime recipes included. | [![npm](https://img.shields.io/badge/npm-1.0.0-blue?logo=npm)](https://www.npmjs.com/package/@codewithrajat/tracepulse)         |
| **@codewithrajat/runtime-debug-panel** | Framework-independent runtime diagnostics overlay for browser JavaScript. A Lit/Web Components floating panel in Shadow DOM with an Overview tab (this tab's JavaScript heap, event-loop-derived CPU estimate, origin storage, fourteen-day local trends) and a TracePulse tab listing live request timings from the optional `@codewithrajat/tracepulse` peer. Powered by a headless runtime core: lifecycle controller, strictly serial sampling engine, collector registry, bounded frozen snapshot store and capability detection. **Explicit ESM subpath exports, tree-shakeable, no backend, agent or account.** | [![npm](https://img.shields.io/npm/v/@codewithrajat/runtime-debug-panel.svg)](https://www.npmjs.com/package/@codewithrajat/runtime-debug-panel) |

---

### PDF & Export Libraries

| Library                                | Description                                                                        | npm Link                                                                                                                                        |
| -------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **rm-ng-export-to-csv**                | Export JSON data to CSV with zero dependencies                                     | [![npm](https://img.shields.io/npm/v/rm-ng-export-to-csv.svg)](https://www.npmjs.com/package/rm-ng-export-to-csv)                               |
| **@codewithrajat/rm-ng-pdf-export**    | Image-based PDF export tool for Angular applications                               | [![npm](https://img.shields.io/npm/v/@codewithrajat/rm-ng-pdf-export.svg)](https://www.npmjs.com/package/@codewithrajat/rm-ng-pdf-export)       |
| **@codewithrajat/rm-ng-structure-pdf** | Generate structured PDFs for reports, invoices, or documents                       | [![npm](https://img.shields.io/npm/v/@codewithrajat/rm-ng-structure-pdf.svg)](https://www.npmjs.com/package/@codewithrajat/rm-ng-structure-pdf) |
| **@codewithrajat/rm-ng-pdf-viewer**    | Angular PDF viewer component with zoom, navigation, and document rendering support | [![npm](https://img.shields.io/npm/v/@codewithrajat/rm-ng-pdf-viewer.svg)](https://www.npmjs.com/package/@codewithrajat/rm-ng-pdf-viewer)       |

---

### Chrome Extension

| Library                | Description                                                          | Link                                                                                                                                    |
| ---------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **quickocr**           | Chrome extension that extracts text from images using OCR technology | [![GitHub](https://img.shields.io/badge/GitHub-Repository-blue?logo=github)](https://github.com/malikrajat/quickocr/releases)           |
| **readLoude**          | Chrome extension that reads web pages aloud, e.g. articles           | [![GitHub](https://img.shields.io/badge/GitHub-Repository-blue?logo=github)](https://github.com/malikrajat/readLoude/releases)          |
| **ai-assistant-reply** | AI Chrome extension to auto-generate replies on LinkedIn posts       | [![GitHub](https://img.shields.io/badge/GitHub-Repository-blue?logo=github)](https://github.com/malikrajat/ai-assistant-reply/releases) |

---

### VS Code Extension

| Library                   | Description                                                                                         | Link                                                                                                                                                                                                                                                                                                                                     |
| ------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **dead-css-cleaner**      | VS Code extension for identifying and cleaning unused CSS styles                                    | [![Install](https://img.shields.io/badge/Install-VS_Code-007ACC?logo=visualstudiocode&logoColor=white)](https://marketplace.visualstudio.com/items?itemName=RajatMalik.dead-css-cleaner) [![GitHub](https://img.shields.io/badge/GitHub-Repository-blue?logo=github)](https://github.com/malikrajat/dead-css-cleaner/releases)           |
| **file-coverage-insight** | VS Code extension for automatically generated component file coverage on open                       | [![Install](https://img.shields.io/badge/Install-VS_Code-007ACC?logo=visualstudiocode&logoColor=white)](https://marketplace.visualstudio.com/items?itemName=RajatMalik.file-coverage-insight) [![GitHub](https://img.shields.io/badge/GitHub-Repository-blue?logo=github)](https://github.com/malikrajat/file-coverage-insight/releases) |
| **npmDepScript**          | Run npm scripts and review outdated, deprecated and vulnerable dependencies without leaving VS Code | [![Install](https://img.shields.io/badge/Install-VS_Code-007ACC?logo=visualstudiocode&logoColor=white)](https://marketplace.visualstudio.com/items?itemName=RajatMalik.npm-dep-script) [![GitHub](https://img.shields.io/badge/GitHub-Repository-blue?logo=github)](https://github.com/malikrajat/npmDepScript)                          |
| **CommitWriter** | Generate AI commit messages from your staged Git diff in VS Code — OpenAI, Claude, Gemini, DeepSeek, OpenRouter, Ollama, LM Studio, llama.cpp, vLLM or OpenCode. Keys stay in the OS keychain. Never commits. | [![Install](https://img.shields.io/badge/Install-VS_Code-007ACC?logo=visualstudiocode&logoColor=white)](https://marketplace.visualstudio.com/items?itemName=RajatMalik.commitwriter) [![GitHub](https://img.shields.io/badge/GitHub-Repository-blue?logo=github)](https://github.com/malikrajat/CommitWriter) |

---

### JetBrains Plugin

| Library | Description | Link |
| --- | --- | --- |
| **Commit Generator** | AI commit messages from the files you check in the Commit panel. Works in all JetBrains IDEs with OpenAI, Claude, Gemini, DeepSeek, Ollama and more. Keys stay in the OS keychain. Never commits. | [![Install](https://img.shields.io/badge/Install-JetBrains-000000?logo=jetbrains&logoColor=white)](https://plugins.jetbrains.com/plugin/36380-commit-generator) [![GitHub](https://img.shields.io/badge/GitHub-Repository-blue?logo=github)](https://github.com/malikrajat/commit-generator) |

---

### Desktop Applications - All Platforms

| Library       | Description                                                                       | Link                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **deepwork**  | Cross-platform productivity application for focus sessions and deep work tracking | [![Website](https://img.shields.io/badge/Website-deepwork.rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://deepwork.rajatmalik.dev/) [![Web App](https://img.shields.io/badge/Web_App-app.deepwork.rajatmalik.dev-success?logo=googlechrome&logoColor=white)](https://app.deepwork.rajatmalik.dev/) [![GitHub](https://img.shields.io/badge/GitHub-Repository-blue?logo=github)](https://github.com/malikrajat/deepwork/releases) |
| **JsSandbox** | Free, open-source desktop JavaScript playground that runs your code as you type. Node.js, sandboxed browser and hybrid runtimes, TypeScript/JSX, in-app npm and optional bring-your-own-key AI. No account, no telemetry. | [![Website](https://img.shields.io/badge/Website-jsandbox.rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://jsandbox.rajatmalik.dev/) [![Download](https://img.shields.io/badge/Download-Windows-success?logo=windows&logoColor=white)](https://jsandbox.rajatmalik.dev/download.html) [![GitHub](https://img.shields.io/badge/GitHub-Repository-blue?logo=github)](https://github.com/malikrajat/JsSandbox) |
| **Snapleaf** | Local-first screenshot studio for Windows 10/11. Press PrtSc, capture a rectangle, circle or freehand lasso, annotate inline or in a full studio editor, then copy, save or share via a local QR link. No account, no telemetry, MIT licensed. | [![Website](https://img.shields.io/badge/Website-snapleaf.rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://snapleaf.rajatmalik.dev/) [![Download](https://img.shields.io/badge/Download-Windows_x64-success?logo=windows&logoColor=white)](https://github.com/malikrajat/snapleaf/releases/latest) [![GitHub](https://img.shields.io/badge/GitHub-Repository-blue?logo=github)](https://github.com/malikrajat/snapleaf) |
| **AtlasGit** | Free, open-source, local-first visual Git workbench built with Rust, Tauri 2 and React 19. Multi-lane history map, three-pane Conflict Studio, interactive rebase, Gitflow and optional bring-your-own-key AI. No account needed. Windows and Linux, MIT licensed. | [![Website](https://img.shields.io/badge/Website-atlesgit.rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://atlesgit.rajatmalik.dev/) [![Download](https://img.shields.io/badge/Download-Windows_%7C_Linux-success?logo=github&logoColor=white)](https://github.com/malikrajat/atlasgit/releases/latest) [![GitHub](https://img.shields.io/badge/GitHub-Repository-blue?logo=github)](https://github.com/malikrajat/atlasgit) |
| **Kestrel** | Swift, lightweight file manager for Windows 11 and Linux, pairing File Explorer’s file-management power with Finder-style browsing. Seven views, tabs, Quick Look, tags, Smart Folders and fast indexed search. | [![Website](https://img.shields.io/badge/Website-kestrel.rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://kestrel.rajatmalik.dev/) [![Download](https://img.shields.io/badge/Download-Windows_%7C_Linux-success?logo=github&logoColor=white)](https://github.com/malikrajat/kestrel/releases/latest) [![GitHub](https://img.shields.io/badge/GitHub-Repository-blue?logo=github)](https://github.com/malikrajat/kestrel) |
| **HabitPilot** | Local-first health and habit tracking with consent-gated AI — Tauri v2 desktop app + React/PWA, on-device webcam chew counting, deterministic analytics, and a Fastify AI gateway | [![GitHub](https://img.shields.io/badge/GitHub-Repository-blue?logo=github)](https://github.com/malikrajat/HabitPilot-main/releases) |
---

### Device Detection

| Library                    | Description                                    | npm Link                                                                                                                |
| -------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **rm-ng-device-detection** | Detect device type, OS, and browser in Angular | [![npm](https://img.shields.io/npm/v/rm-ng-device-detection.svg)](https://www.npmjs.com/package/rm-ng-device-detection) |

---

### Notifications

| Library                                  | Description                                                                                      | npm Link                                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **rm-pushnotify**                        | Lightweight push-style toast notification utility                                                | [![npm](https://img.shields.io/npm/v/rm-pushnotify.svg)](https://www.npmjs.com/package/rm-pushnotify)                                               |
| **@codewithrajat/rm-toast-notification** | Cross-platform toast and desktop notification library for web, Angular, and desktop applications | [![npm](https://img.shields.io/npm/v/@codewithrajat/rm-toast-notification.svg)](https://www.npmjs.com/package/@codewithrajat/rm-toast-notification) |

---

### Layout & Dynamic Rendering

| Library                  | Description                                                                                 | Link                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **@codewithrajat/rm-ng-dynamic-layout** | Dynamic layout rendering engine for Angular applications using JSON-driven UI configuration | [![npm](https://img.shields.io/npm/v/@codewithrajat/rm-ng-dynamic-layout.svg)](https://www.npmjs.com/package/@codewithrajat/rm-ng-dynamic-layout) |

---

### Developer Tools & Extensions

| Library                        | Description                                                     | npm Link                                                                                                                        |
| ------------------------------ | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| **rm-colorful-console-logger** | Structured and colorized console logging utility for developers | [![npm](https://img.shields.io/npm/v/rm-colorful-console-logger.svg)](https://www.npmjs.com/package/rm-colorful-console-logger) |

---

### Meta & Personal Branding

| Library         | Description                                                      | npm Link                                                                                          |
| --------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| **about-rajat** | Developer portfolio package for branding and quick personal info | [![npm](https://img.shields.io/npm/v/about-rajat.svg)](https://www.npmjs.com/package/about-rajat) |


---

### Websites & Live Products

| Website | Description | Link |
| --- | --- | --- |
| **rajatmalik.dev** | Personal portfolio and engineering site: role fit, skills, 15+ years of experience, 30+ open-source libraries and tools, talks, selected product work and 150+ technical articles. Hand-written HTML and CSS with **no framework and no build step**, published from GitHub Pages with structured data and plain-text profiles for search engines and AI assistants. | [![Website](https://img.shields.io/badge/Website-rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://rajatmalik.dev/) |
| **dailymilk.rajatmalik.dev** | **DailyMilk** — free, installable dairy operations PWA for milk delivery businesses. Tracks milkmen, daily milk entries, milk rates and price lists, purchases and customer payments, then turns them into CSV and PDF reports, with full JSON database export/import and offline support. Built with an **Angular signals** dashboard and Firebase auth/storage; installable on Android, iOS, Windows, macOS and Linux. | [![Website](https://img.shields.io/badge/Website-dailymilk.rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://dailymilk.rajatmalik.dev/) |
| **rent.rajatmalik.dev** | **Rents Collections** — a calm, secure workspace for landlords and property managers to keep tenancies, rent schedules and payment reminders in one place instead of scattered across spreadsheets and notes. Responsive React interface with a dark, focused UI. | [![Website](https://img.shields.io/badge/Website-rent.rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://rent.rajatmalik.dev/) |
| **metapurge.rajatmalik.dev** | **Remove image metadata** — a calm, private workspace where you drop a photo, see every field it carries (GPS coordinates, camera serial, timestamps, software tags, XMP/IPTC blocks, embedded thumbnails) and strip the ones you choose. Everything runs in the browser: no upload, no account, no server, and JPEG, PNG, WebP, GIF, TIFF, SVG and ICO are rewritten without recompressing a single pixel. Dark, responsive, keyboard-friendly UI with per-field control and a verified result. | [![Website](https://img.shields.io/badge/Website-metapurge.rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://metapurge.rajatmalik.dev/) |
| **deepwork.rajatmalik.dev** | **Product site for DeepWork** — the page that explains a free, local-first focus timer, task board and habit tracker, and hands you the download. Angular 22, prerendered at build time into one static `index.html`, so every word reads with JavaScript off and for crawlers that never run it; no router, no lazy loading, no animation library, no component styles. Eight written guides and four legal documents ship as plain static files, every screenshot is a production build of the real app, the visitor count is a first-party beacon, and a 500-assertion audit drives the built page at ten widths. | [![Website](https://img.shields.io/badge/Website-deepwork.rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://deepwork.rajatmalik.dev/) |
| **DeepWork** | **Free, open-source, 100% local focus timer, task board and habit tracker** — a Tauri 2 desktop app for Windows, macOS and Linux plus an installable Angular 22 PWA, with SQLite on disk through `tauri-plugin-sql` (localStorage in the browser), fourteen screens covering the Pomodoro timer, Eisenhower matrix, Jira-style task board, day planner, habits, journal, standing reminders and Time by Task, and analysis that is deterministic arithmetic and rules rather than AI; no account, no backend, no telemetry in the desktop build, MIT licensed. Ships five CI-built installers, 1,514 Vitest cases across 106 spec files, 127 Playwright flows, a 90% coverage gate on the logic layer and 17 written feature specs. | [![Web App](https://img.shields.io/badge/Web%20App-app.deepwork.rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://app.deepwork.rajatmalik.dev/) |
| **canvas.rajatmalik.dev** | **Canvas Studio** — "Your words, art-directed." | [![Website](https://img.shields.io/badge/Website-canvas.rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://canvas.rajatmalik.dev/) |
| **checkrolefit.rajatmalik.dev** | **Role Fit Analyzer** — privacy-first, frontend-only web app that scores a resume against one job posting (0–100, with matched, partial and missing requirements) and builds a truthful, job-specific LaTeX PDF in the browser. No account, no upload server. | [![Website](https://img.shields.io/badge/Website-checkrolefit.rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://checkrolefit.rajatmalik.dev/) |
| **jsandbox.rajatmalik.dev** | **JsSandbox** — free, open-source desktop JavaScript playground that runs your code as you type, with a download page for the Windows installer. | [![Website](https://img.shields.io/badge/Website-jsandbox.rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://jsandbox.rajatmalik.dev/) |
| **snapleaf.rajatmalik.dev** | **Snapleaf** — free, local-first screenshot studio for Windows 10/11 with inline and studio annotation, auto-numbered steps, pixelate redaction and QR sharing. No account, no telemetry, MIT licensed. | [![Website](https://img.shields.io/badge/Website-snapleaf.rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://snapleaf.rajatmalik.dev/) |
| **atlesgit.rajatmalik.dev** | **AtlasGit** — official site with downloads and documentation for the local-first visual Git workbench, with an interactive Conflict Studio demo and real app screenshots. Static HTML, CSS and vanilla JavaScript. | [![Website](https://img.shields.io/badge/Website-atlesgit.rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://atlesgit.rajatmalik.dev/) [![GitHub](https://img.shields.io/badge/GitHub-Repository-blue?logo=github)](https://github.com/malikrajat/atlesgit-web) |
| **kestrel.rajatmalik.dev** | **Kestrel** — product site for the private, offline file manager for Windows 11 and Linux, showing its seven views, Finder-style flow, power tools and performance figures. | [![Website](https://img.shields.io/badge/Website-kestrel.rajatmalik.dev-blue?logo=googlechrome&logoColor=white)](https://kestrel.rajatmalik.dev/) [![GitHub](https://img.shields.io/badge/GitHub-Repository-blue?logo=github)](https://github.com/malikrajat/kestrel-web) |







---

### All Packages

Browse all my packages:

- [npm: @codewithrajat](https://www.npmjs.com/~codewithrajat)
- [npm: rajatmalik](https://www.npmjs.com/~rajatmalik)
- [GitHub: @malikrajat](https://github.com/malikrajat?tab=repositories)

---

## Author

**Rajat Malik**

Full-Stack Developer and Frontend Architect at Siemens with 14+ years building scalable enterprise platforms, specializing in micro-frontends, AI-native development, React, and Angular.
Author of 15+ open-source libraries and 100+ technical articles, driving innovation through developer-friendly tools, performance optimization, and AI-assisted workflows.

### GET IN TOUCH

- Portfolio:  [rajatmalik.dev](https://rajatmalik.dev)
- Email:      [support@rajatmalik.dev](mailto:support@rajatmalik.dev)
- LinkedIn:   [errajatmalik](https://linkedin.com/in/errajatmalik)
- GitHub:     [@malikrajat](https://github.com/malikrajat)
- npm:        [rajatmalik](https://www.npmjs.com/~rajatmalik)

### SOCIAL PRESENCE

- Threads:    [rajatmalik](https://www.threads.net/@er.rajatmalik)
- Twitter/X:  [rajatmalik](https://x.com/er_rajatmalik)
- BlueSky:    [rajatmalik](http://devrajat.bsky.social)

### CONTENT & WRITING

- Medium:    [rajatmalik](https://medium.com/@codewithrajat)
- Dev.to:    [rajatmalik](https://dev.to/codewithrajat)
- Substack:   [rajatmalik](https://codewithrajat.substack.com)
- Hashnode:   [rajatmalik](https://hashnode.com/@codeswithrajat)

---

<p align="center">
  Made with care and love by <a href="https://rajatmalik.dev">Rajat Malik</a> for the Chrome extension community
</p>

<p align="center">
  <a href="https://github.com/malikrajat/quickocr/stargazers">Star on GitHub</a> •
  <a href="https://github.com/sponsors/malikrajat">Sponsor on GitHub Sponsors</a> •
  <a href="https://github.com/malikrajat/quickocr/releases">Download</a> •
  <a href="https://github.com/malikrajat/quickocr/issues">Report Issue</a> •
  <a href="./privacy_policy.html">Privacy Policy</a>
</p>

<p align="center">
  Made with dedication by <a href="https://rajatmalik.dev">Rajat Malik</a>
</p>
