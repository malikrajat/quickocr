# QuickOCR — Chrome Web Store listing

Everything below is ready to copy into the Chrome Web Store Developer Dashboard.
The separate Privacy practices answers are in
[privacy-practices.md](privacy-practices.md).

## Listing fields

| Field | Value to enter |
| --- | --- |
| Product name | `QuickOCR - Select Area & Extract Text Offline` |
| Short description (122 / 132 characters) | `Select any area on screen to extract and copy text instantly with private, offline OCR. No uploads, accounts, or tracking.` |
| Category | `Productivity` |
| Language | `English` |
| Homepage URL | `https://github.com/malikrajat/quickocr` |
| Support URL | `https://github.com/malikrajat/quickocr/issues` |
| Official URL | Select `https://rajatmalik.dev/` from the dropdown **if it is listed** (see notes below). |
| Mature content | **OFF** — QuickOCR is a general-purpose OCR utility with no mature content. |

## Detailed description

Copy the plain text below, including its line breaks. Chrome Web Store descriptions
are not Markdown, so no Markdown formatting is used here.
A plain-text copy is also available at [description.txt](description.txt).

```text
QuickOCR turns anything you can see on your screen into editable, copyable text. Select an area on a web page and QuickOCR reads it with OCR that runs entirely on your device. No uploads, no accounts, no tracking.

HOW IT WORKS
1. Click the QuickOCR icon or press Alt+Shift+O.
2. Drag a rectangle around the text you want.
3. Review the recognised text, edit it if needed, and copy or export it.

WHAT YOU CAN DO
• Select any screen area — Read text from articles, images, tables, code, forms and other content in Chrome where selecting text is not possible.
• Capture more at once — Read the whole visible page, capture and stitch a scrolling page into one result, or select several areas and combine their text.
• Snap to text lines and blocks — Selection edges can jump to the page's real text for a cleaner crop.
• Use the keyboard only — Arrow keys create and move the selection, Ctrl+arrows resize it, and Enter reads and copies.
• Fine-tune the result — Edit in place with undo/redo, live word and character counts, low-confidence highlights and an optional side-by-side image.
• Copy and export your way — Copy as plain text, Markdown or one line; export to .txt, .md, .csv or .docx; or send to a note tab, email or clipboard manager.
• Recognise tables and code — Format detection can turn tables into CSV or Markdown and code into a fenced block with a guessed language.
• Work offline — English, German and Hindi OCR models are built in. Fifteen more languages can be downloaded once and then used offline. The interface is available in English, German and Hindi.
• Improve difficult captures — Auto-enhancement, upscaling, contrast, sharpening and binarisation help with small, blurred or low-contrast text. You can also re-run a result with another content type or language.
• Remember your place — QuickOCR can remember the last selection on each page so you can read the same spot again quickly.
• Make it yours — Light, dark and follow-the-page themes, seven accent colours, compact results and reduced-motion support.
• Check your setup — A built-in test page reads sample images and verifies OCR, clipboard, storage and shortcuts on your device.

PRIVACY BY DESIGN
• OCR runs locally in your browser with Tesseract.js and WebAssembly.
• Screenshots and crops are not uploaded or saved.
• No analytics, advertising, accounts or tracking.
• History is optional, off by default and stored only on your device.
• Network access is used only when you ask to download a language pack, or when you enable online translation and click Translate. When you use translation, the recognised text is sent to Google Translate; images are not.

PERMISSIONS, EXPLAINED
• activeTab and scripting let QuickOCR read the page area you choose after you activate it.
• storage keeps your settings and optional local history.
• clipboardWrite copies recognised text when you ask.
• contextMenus and offscreen provide right-click capture and run OCR off-screen.
• Host permissions are limited to language-pack download sources and Google Translate.

QuickOCR is free and open source under the MIT license. It is built with Tesseract.js and Tesseract OCR.

Source code, documentation and issue tracker:
https://github.com/malikrajat/quickocr
```

## Screenshots

All five images are actual captures of the built extension at 1280×800, saved as
24-bit RGB PNGs with no alpha channel. To fill both required screenshot fields
without showing duplicate images, use three for the English localized listing
and two as the global fallback. The store then displays them in this order.

### Localized screenshots — English

Upload these under the English locale:

1. [01-select-any-text.png](screenshots/01-select-any-text.png) — Drag around any text on a page.
2. [02-editable-result.png](screenshots/02-editable-result.png) — Recognised text in the editable result card.
3. [03-export-formats.png](screenshots/03-export-formats.png) — Export the result as TXT, Markdown, CSV or DOCX.

### Global screenshots

Upload these as the global fallback:

4. [04-offline-languages.png](screenshots/04-offline-languages.png) — Built-in languages and offline recognition.
5. [05-test-my-setup.png](screenshots/05-test-my-setup.png) — The built-in setup check confirming that everything works on-device.

## Promo tiles

| Asset | Dimensions | File | Required? |
| --- | --- | --- | --- |
| Small promo tile | 440×280 | [promo-small-tile.png](promo-small-tile.png) | Optional |
| Marquee promo tile | 1400×560 | [promo-marquee-tile.png](promo-marquee-tile.png) | Optional |

Both are opaque 24-bit RGB PNGs. Promo tiles are not localized, so upload them only
once.

## Notes before submitting

- **Official URL:** Chrome Web Store only offers sites that you have verified in
  Google Search Console, so this field is a dropdown rather than a free-text box.
  If `https://rajatmalik.dev/` is available there, choose it. If it is not listed,
  verify the domain in Search Console first, or leave the field blank. Do not
  paste an unverified URL into this field.
- **Privacy policy:** A store submission also asks for a public Privacy policy URL.
  The policy is already written in [privacy_policy.html](../privacy_policy.html), but
  it still needs to be published at a publicly reachable HTTPS address that renders
  the page. A URL under your own domain, for example
  `https://rajatmalik.dev/quickocr/privacy-policy.html`, is the cleanest choice.
  The GitHub file view is a source-code view rather than a rendered policy page, so
  do not rely on it if the dashboard or reviewer expects a normal web page.
- **Mature content:** Leave the toggle off. The extension has no built-in sexual,
  violent, profane, alcohol, tobacco or drug-related content, and it is not a
  network or content-sharing service. A user can point its OCR at any text they
  choose, just as a screenshot or clipboard tool can; that does not make this
  general-purpose utility a mature item under the Chrome Web Store guidelines.
- **Old placeholders:** The files currently in [screenshots](../screenshots) are
  earlier templates with “OCR Selection”, dimension labels and 32-bit ARGB PNGs.
  Do not upload those to the store. Use the files in this folder instead.
- **Screenshot language:** These captures show the English interface. The English
  localized listing can use them directly. If you later add German or Hindi store
  listings, capture those locale interfaces separately or let them fall back to
  the two global images.
