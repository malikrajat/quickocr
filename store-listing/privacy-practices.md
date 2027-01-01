# QuickOCR — Chrome Web Store Privacy practices

Ready-to-paste answers for version 1.3.0. Each block matches one field in the
Privacy practices tab of the Developer Dashboard.

## Single purpose description

```text
QuickOCR has one purpose: extracting text from content the user selects on a web page and presenting that text in an editable form for copying, exporting, or optional translation. The user explicitly starts a capture from the toolbar, QuickOCR's context menu, or a keyboard shortcut, then selects an area of the page. QuickOCR captures the visible tab, runs OCR locally with Tesseract.js, and shows the recognised text over that page. Supporting options—OCR language selection, full-page and multi-area capture, remembered selections, local history and export formats—only serve this same text-extraction workflow. QuickOCR does not modify page content or provide unrelated functionality.
```

## Permission justifications

### activeTab

```text
Required so QuickOCR can act on the current tab only after the user explicitly invokes it from the toolbar, QuickOCR's context menu, or a keyboard shortcut. This temporary access lets the extension inject its selection overlay into that tab and capture the visible tab for OCR of the user's selected region. QuickOCR does not request permanent access to websites; the access ends when the tab navigates to a different origin or closes.
```

### scripting

```text
Required to inject QuickOCR's bundled content script into the active tab when the user starts a capture, and to check whether the overlay is already present so it is not injected twice. The injected script draws the selection overlay and requests the capture. Only bundled extension files are injected; no remote code is downloaded or executed.
```

### storage

```text
Required to store the user's QuickOCR preferences and local state in chrome.storage.local: interface and OCR language, capture and quality settings, per-site rules, appearance preferences, learned corrections, remembered selections, optional read history, and engine timing information. This data stays in the user's browser and is not transmitted to the developer or any third party.
```

### clipboardWrite

```text
Required to place recognised text or the captured image on the clipboard as part of the capture the user explicitly started. QuickOCR's default workflow copies the result after OCR; automatic copying can be disabled in Settings or overridden per site, and the user can also copy manually or export to a file. The built-in Test my setup page also writes a test string to verify clipboard access. QuickOCR writes only in response to a user-triggered capture or copy action and never reads clipboard contents.
```

### contextMenus

```text
Adds QuickOCR's right-click entries for starting the same text-extraction workflow: select an area, capture multiple areas, capture the visible window, or capture and stitch the full page. The menu is shown on pages, frames, images and selected text so the user can start OCR without first clicking the toolbar icon. No other context-menu functionality is used.
```

### offscreen

```text
Creates a hidden offscreen document to host the bundled Tesseract.js Web Worker and WebAssembly OCR engine, which cannot run in a Manifest V3 service worker. The document performs only local text recognition for a capture the user started and is closed after the engine becomes idle. It has no visible interface, does not access tabs or websites, and sends no data off the device.
```

### `https://cdn.jsdelivr.net/*`

```text
Used only as the primary download source when the user clicks "Download pack" for an OCR language that is not bundled with QuickOCR. The only requests are for OCR model files under the /npm/@tesseract.js-data/ path; no other jsDelivr resources are requested. No user data, page content or screenshots are uploaded. The three built-in languages (English, German and Hindi) require no network access.
```

### `https://tessdata.projectnaptha.com/*`

```text
Used only as a fallback download source when the user clicks "Download pack" for an OCR language that is not bundled with QuickOCR. The extension requests only the selected language's traineddata model file and caches it locally. No user data, page content or screenshots are uploaded, and no request is made for the built-in English, German or Hindi models.
```

### `https://translate.googleapis.com/*`

```text
Used only for QuickOCR's optional online translation. Translation is off by default. After the user enables it in Settings and clicks Translate in the result card, the recognised text and target-language parameters are sent to Google Translate and the returned translation is displayed. Screenshots, images, page URLs and browsing data are not sent. If the user never enables translation and clicks Translate, this host is not contacted.
```

### Combined host-permission justification

Use this version only if the dashboard shows a single text area for all host
permissions instead of one row per host pattern.

```text
Host access is limited to three functions. https://cdn.jsdelivr.net/* and https://tessdata.projectnaptha.com/* are used only when the user clicks "Download pack" in Settings to fetch an OCR language model that is not bundled. Only model files are requested and no user data, page content or screenshots are uploaded. https://translate.googleapis.com/* is used only when the user enables online translation and clicks Translate in the result card; the recognised text and language parameters are sent to Google Translate to return the translation. Translation is off by default, and screenshots, images, page URLs and browsing data are not sent. No host permission is used to inject scripts into, or read content from, websites.
```

## Permission audit

All six permissions (`activeTab`, `scripting`, `storage`, `clipboardWrite`,
`contextMenus`, `offscreen`) and all three host permissions are used by the
current extension. None is redundant, and there are no optional permissions
declared in the manifest.

The host permissions are requested for language-model downloads and optional
translation only. They are not used to inject scripts into, or read content
from, the sites in those patterns.

## Data usage

Chrome's User Data FAQ treats locally processed and locally stored data as
handled user data, so the disclosure below covers data that never leaves the
device as well as the optional translation request.

### What personal and sensitive data does QuickOCR handle?

Select these three categories:

- [x] **Website content** — The selected screenshot region and its OCR text.
  Recognised text can also be kept in optional local read history. When the
  user enables online translation and clicks Translate, the text to translate
  is sent to Google Translate.
- [x] **Web history** — The current page's origin and path, plus the remembered
  selection position, size and update time, are kept locally for up to 80
  recently used pages so QuickOCR can restore a selection. No Chrome history
  permission is requested and the browser's browsing history list is not read.
- [x] **User activity** — Selection rectangle geometry and timestamps, and the
  optional local read history's text, time and confidence values. These are
  local-only; QuickOCR has no analytics, click logging or keystroke logging.

Leave these unchecked:

- [ ] **Personally identifiable information** — No account, name, email
  address, phone number or identifier is requested or collected by QuickOCR.
  Text the user chooses to scan is classified as Website content.
- [ ] **Health information** — No health data is requested or collected.
- [ ] **Financial and payment information** — No payment, purchase or financial
  account data is requested or collected.
- [ ] **Authentication information** — No passwords, credentials, security
  questions or PINs are requested or collected.
- [ ] **Personal communications** — QuickOCR is not an email, messaging, chat
  or social service and does not access personal communications.
- [ ] **Location** — No geolocation data is requested or collected.

If the dashboard displays any additional category, select it only if it
describes one of the data types above; do not select unrelated categories
merely because OCR text could happen to contain them.

The categories are handled locally except for the user-initiated translation
request. The public listing will show that QuickOCR handles Website content,
Web history and User activity, which is consistent with the updated
[privacy policy](../privacy_policy.html).

### Certifications

Tick all three:

- [x] I do not sell or transfer user data to third parties, outside of the
  approved use cases.
- [x] I do not use or transfer user data for purposes that are unrelated to my
  item's single purpose.
- [x] I do not use or transfer user data to determine creditworthiness or for
  lending purposes.

The only third-party transfer is the user-requested translation of recognised
text to Google Translate, which is necessary to provide the translation action
the user invoked. Language-pack downloads send no user data, and there is no
sale of data, advertising use, credit scoring or lending use.
