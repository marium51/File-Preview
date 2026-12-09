# DocDesk

A private document desk in your browser: edit, convert, organize, compress and redact **PDF**, **Markdown** and **text** files. Nothing is uploaded.

**Markdown** and **Text files** (.txt, .json, .csv, .xml, .yaml, code, any UTF-8 text)
- Plain-text editor with find & replace and optional line wrapping
- Line endings (LF/CRLF) and UTF-8 BOM are detected and preserved, and can be changed

**Metadata (all file types)**
- Markdown: edit YAML front matter (title, author, date, description, tags, custom properties) in a form; shown as a table in the preview and used in HTML export
- PDF: title, author, subject, keywords, creator, producer, language, created/modified dates and custom properties; written to both the Info dictionary and XMP
- Text/Markdown: file name, line endings, BOM

**PDF** files entirely in the browser.
No database, no accounts, no uploads: files are read into memory in the tab and written back to disk only when you save.

## Features

**Markdown**
- Live split view (edit / split / preview), draggable divider, synced scrolling
- GitHub-flavoured Markdown: tables, task lists (clickable in preview), syntax-highlighted code
- Toolbar and shortcuts: Ctrl+B / I / K / E, Tab / Shift+Tab indent, list continuation on Enter
- Find & replace (Ctrl+F), table of contents, word count and reading time
- Save back to the original file (Chromium File System Access API) or download; export HTML; print / save as PDF
- Rendered HTML is sanitised with DOMPurify

**PDF**
- Fast viewer (pdf.js): lazy page rendering, selectable text, clickable links, outline/bookmarks, full-text search
- Edit existing page text: click a line and retype it. New text is written with the page's **own font resources** — the exact glyphs the line used, including Type3 fonts from browser-made PDFs — at the original size, baseline and fill colour (read from the content stream). Letters the page's fonts don't contain fall back inline to the closest standard font. One edit covers one style and one column: a line stops where the colour, weight or script changes (e.g. a bold label next to a regular value — weight is measured on the page, since many PDFs don't say which font is bold — or an Arabic cell next to a Latin one). Longer replacement text pushes the rest of its line to the right within the same table cell (text in the next column never moves; the editor warns when the new text is too long for its cell), and edits further along the same line move with it, and keeps the original alignment: left-aligned text grows to the right, right-aligned (and right-to-left) text grows to the left, centred headings stay centred; alignment can be changed in the toolbar. While typing, the page itself is redrawn in the PDF's real font. Guides show where the original line started, its baseline and alignment, and an optional grid (12 pt, darker every inch) helps line text up. The original text operators are deleted from the content stream, and the editor previews the exact saved result (rendered from the modified page), so the new text sits on the real page — watermarks, images and coloured bands stay visible. Font, size, colour, bold and italic can be changed; Arabic/Hebrew lines are edited right-to-left. Lines that can't be measured safely (non-Identity CID encodings, text inside Form XObjects) fall back to a background-matched cover, and the app reports which. Scripts that need shaping (Arabic, Hebrew, Indic) are saved as a high-resolution image of the line. If a PDF doesn't store some letters of a line readably (broken ToUnicode, common for browser-made Arabic), the app says so and asks for the line to be retyped instead of writing back garbled text. When a PDF's fonts record no letters at all (empty ToUnicode and no cmap in the embedded font — e.g. some macOS/Safari-made PDFs), opening it offers to **recognise the letters** offline: each page is read with the built-in OCR engine, every glyph is matched to the letter drawn at its position, and a ToUnicode map is added to each font, so the text can be edited, searched and copied. The pages look the same; check edited text, as recognition can misread a letter. Rotated text (e.g. diagonal watermarks) can't be edited yet
- Annotate: text (any language), highlight / underline / strikethrough selected text, freehand ink, rectangles, ellipses, lines, arrows, whiteout, images, signatures (draw / type / upload)
- **Redact** (true redaction, key X): draw boxes, or search for text, email addresses, phone numbers or card/account numbers and choose "Redact all". On save the content under each box is deleted from the file, not just covered:
  - each overlapping glyph is removed from its text operator, and the rest of the line keeps its exact position;
  - covered image pixels are overwritten, including in the transparency mask, in a private copy of the image;
  - vector shapes inside the box are removed, and annotations and form fields over it are deleted;
  - "ActualText"/"Alt" replacement text on the page is dropped;
  - objects that are no longer used (old content streams, original images) are removed from the file.

  After redacting, the app checks that no text is left under the boxes. If something can't be removed precisely (e.g. text inside a Form XObject), that page is turned into an image with the boxes painted in.
- Move, resize, restyle, duplicate and delete annotations; undo / redo (Ctrl+Z / Ctrl+Y)
- Pages: thumbnails with drag-and-drop reordering, rotate, duplicate, delete, insert blank, merge PDFs and images, extract pages
- Fill AcroForm fields, edit document metadata
- Export with watermark, page numbers, page ranges, optional form flattening; export a page as PNG; print
- Password-protected PDFs (and files that only restrict printing or copying) are decrypted in the tab after you enter the password, so saving keeps text, fonts and vectors. The saved copy has no password; use **Protect PDF** to add one. Only if decryption fails are pages turned into images on save

### PDF tools (home screen)
Each tool is loaded only when used and runs in the tab. Nothing is saved straight away: a **result screen** first shows
- before → after file size and page count, with the change highlighted (e.g. "5.5 MB → 94 KB, −98%");
- a list of what changed (images re-encoded, metadata removed, page ranges of each part, watermark settings, headings and tables found…);
- a preview of every output: PDFs side by side with the original (or before / after only), images, and text or Markdown next to the source PDF.

From there you can save one file, save all as a ZIP, go back and change the options, or open Markdown in the editor.
- **Split PDF**: every page as its own PDF, every N pages, custom ranges (`1-3, 5, 8-`; one PDF per range), or extract pages into one PDF. Pages are copied as they are, so text, fonts and links stay intact.
- **PDF to JPG / PNG**: render pages at 72–300 dpi (JPG quality adjustable), or extract the images embedded in the PDF at their original resolution.
- **Extract text**: plain `.txt` in reading order, with optional page markers. It reports letters the PDF doesn't store readably, and detects scanned PDFs that have no text.
- **PDF to Markdown**: preview the result, then open it in the Markdown editor or save a `.md`. It rebuilds:
  - headings from font sizes, and paragraphs, with hyphenated words rejoined;
  - bullet and numbered lists;
  - tables from aligned columns, with cell text that wraps over several lines kept in one row;
  - bold and italic, read from font names, or from the measured ink weight when every font has the same name (common in browser-made PDFs);
  - links, and images if you turn them on.

  Two-column pages are read column by column, running headers and footers can be dropped, and Arabic presentation forms are normalised.
- **Smart split**: at bookmarks (1–3 levels, files named after the chapters), at blank separator pages (batch scans), at every page containing a text or `/regex/` (files named after the matching line, e.g. "Invoice No 102"), or into files under a size limit.
- **Compress PDF**: three levels (220 / 150 / 96 dpi). Text, fonts and vectors are not touched. Each image is downsampled to the resolution its size on the page needs. Photos are re-encoded as JPEG; graphics stay lossless. The tool also merges duplicate fonts and images, removes unused objects and thumbnails, compresses plain streams and packs objects into object streams. A file that wouldn’t get smaller is kept as it is.
- **Sanitize**: scans the file first and shows what it found, then removes the parts you choose:
  - scripts and automatic actions (document, page, link and field JavaScript, launch/submit actions, XFA);
  - embedded files and attachments;
  - document properties, XMP metadata and the document ID;
  - hidden layers (their content is deleted);
  - optionally comments and links to websites.

  Earlier versions stored in the file by incremental saves are always dropped, because the file is rewritten.
- **Watermark & page numbers** (several files at once):
  - text or image watermark: 9 positions or tiled, rotation, opacity, over or behind the content; text the standard fonts can't encode, such as Arabic, is drawn as an image;
  - page numbers: format with `{n}`/`{total}`, 6 positions, font, size and colour, first number, the page to start on, and alternating sides for double-sided printing;
  - a page range.
- **Images to PDF / Merge** also accept TIFF, including multi-page scans and fax. A scan that states its resolution keeps its paper size.
- **Protect PDF**: AES-256 encryption (the PDF 2.0 standard, revision 6), done with the browser's WebCrypto. Set a password to open, an optional owner password, and what readers may do (print, change, copy, comment, fill forms, assemble pages, accessibility). The result is checked: it must open with the password and refuse to open without it. A file that is already protected is decrypted and re-encrypted with the new settings.
- **Unlock PDF**: removes the password or the restrictions from one or more files (RC4 40/128-bit, AES-128 and AES-256; user or owner password). Text, fonts, images and form fields stay as they are; nothing is rasterised. All other tools also open protected files the same way, asking for the password once per file.
- **OCR**: makes scans and photos of pages searchable. Pages are read by Tesseract (English, Arabic, or both) and an invisible text layer is laid over each page, which itself is unchanged. Rotated pages are handled, pages that already have text can be skipped, and large print is re-read at a lower resolution when that reads better. The result shows the word count and average confidence, and the text can also be saved as `.txt`.
- **Detect form fields**: turns a flat form into a fillable one. It finds blank lines next to labels, underscore runs (`Name: ______`), empty boxes (one or several lines), small squares and ☐ marks (including Wingdings / ZapfDingbats boxes), and empty table cells under a header or next to a label. Each field gets a name from its label; you can untick or rename fields before they are added, and choose a light-blue background or a border.
- **Repair PDF**: recovers damaged files: a broken or misplaced cross-reference table, a truncated download (everything before the damage is kept), a missing catalog or a broken page list (rebuilt from the pages found in the file), and damaged objects (skipped). Every page is test-rendered; a page only pdf.js can still draw is kept as an image, and a file whose structure can't be read at all is rebuilt from how its pages look. The result says how many pages were recovered out of how many.
- Merge, Organize pages and Edit open the editor.

## Privacy
A banner on every screen states that files are processed only in the browser. This is enforced by a Content Security Policy in `index.html` that blocks the page from connecting to any other server, including for images (`img-src 'self' data: blob:`).
- **Remote images are not loaded.** Markdown images that point to a web address show a placeholder with that address, so opening a document can't contact a server or leak that it was opened.
- **Live network meter.** The banner shows how many requests the page has made to other origins since it opened, counted by the browser (`PerformanceObserver`), plus any attempts the CSP blocked. It should always read "✓ 0 external requests".

## Getting started

```bash
npm install      # also copies pdf.js CMaps/fonts/wasm into public/pdfjs and the OCR engine + language data into public/ocr
npm run dev      # http://localhost:5173
npm run build    # static site in dist/ — host it anywhere (no server code)
```

## Notes
- Whiteout is a visual cover (and so is "edit page text" in the fallback case above). The original text underneath is still in the file. Use **Redact** to delete content.
- Saving always drops objects nothing refers to any more, so replaced content streams and images don't stay hidden in the file.
- Off-screen rendering (tools, redaction fallback) uses pdf.js print mode, so it keeps running when the tab is in the background.
- Annotations are burned into page content on save so they look the same in every PDF reader.
- The interface font, Lexend Deca (SIL Open Font License), is bundled in `src/fonts`, and the icons come from the `bootstrap-icons` package (MIT), bundled at build time. No font or icon is loaded from another server.
- OCR uses Tesseract (`tesseract.js` and `tesseract.js-core`, Apache-2.0) with the English and Arabic "best_int" models (`@tesseract.js-data`). They are served from this site (`public/ocr`, about 12 MB, downloaded only when OCR is first used in a session) and the language data is not cached in browser storage.
- Passwords are used only in the tab's memory and are never saved.
