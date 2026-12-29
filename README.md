# PDF वर्ल्ड (PDF World)

A fast, private, browser-based PDF editor built with **Vite**, **pdf-lib**, and **pdfjs-dist**. Everything runs 100% client-side with zero server uploads.

## Features
- **Thousands of Pages (1 – 5,000+):** Virtualized sidebar and organize grid with a bounded LRU thumbnail cache for smooth scrolling.
- **Bulk & New Pages:** Add 1 to 5,000 blank, ruled, grid, or dotted pages at any position (start, end, before/after current page, or custom page #).
- **Rearrange & Manage Pages:** Drag-and-drop reordering, exact **Move To #**, multi-select (`Shift+Click` or range like `1-50, 120`), rotate 90°, duplicate, extract selected pages as a separate PDF, delete, and Undo/Redo (`Ctrl+Z` / `Ctrl+Y`).
- **In-Place PDF Text Editing (Hindi + English):** Auto-detects existing PDF text lines so you can click and edit them directly, plus add new text, whiteout, highlight, freehand pen, shapes, and images/signatures. Devanagari/Unicode text exports as crisp high-DPI PNG overlays to preserve matras and conjuncts.
- **Compress PDF:** Lossless (vector-safe) and Low/Medium/High JPEG presets with custom quality, scale, grayscale toggle, and before/after size comparison.
- **PDF Resizer:** Standard presets (`A4`, `A3`, `A5`, `Letter`, `Legal`, `Tabloid`, `Square`) or custom dimensions (`mm`, `cm`, `in`, `pt`), Portrait/Landscape/Auto orientation, Fit/Fill/Stretch modes, margins, and live preview.
- **Merge 2+ PDFs:** Combine multiple PDFs, reorder them, set optional per-file page ranges, and either download directly or append to the editor.
- **Translate PDF (Layout-Preserving):** Translates PDF text lines in place (auto-detect or 20 languages including Hindi & English) while keeping the original layout, positions, and sampled background colors intact. Review/edit translated lines before applying in the editor or downloading.
- **All-in-One File Converter:**
  - **PDF → JPG / PNG / WebP** (single image or `.zip` bundle for multi-page PDFs)
  - **PDF → CBZ / CBR** (ZIP-compatible comic book archive)
  - **JPG / PNG / WebP → PDF** (multi-image with reordering & page sizing)
  - **CBR / CBZ → PDF** (real RAR4/RAR5 extraction via `unrar.wasm` + ZIP extraction via `JSZip`)
  - **PDF → TXT** (extract readable text with copy & `.txt` download)
  - **TXT → PDF** (paginated PDF supporting Hindi Devanagari & English)
- **Bilingual & Themeable:** Instant **हिंदी / EN** switch and **Light / Dark** mode.

## Local Development

```bash
npm install
npm run dev
```

## Production Build

```bash
npm run build
npm run preview
```
