import JSZip from 'jszip';
import { createExtractorFromData } from 'node-unrar-js';
import { PDFDocument } from 'pdf-lib';
import { renderPageToCanvas, extractPageTextItems, getEffectivePageSize } from './pdfEngine.js';
import { PAGE_SIZES, yieldToUI } from './utils.js';

const IMG_EXT_RE = /\.(jpe?g|png|webp|gif|bmp)$/i;

function naturalSort(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

export function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}

function canvasToBlob(canvas, mimeType, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Canvas export failed'))),
      mimeType,
      quality
    );
  });
}

async function convertAnyImageBytesToEmbeddable(bytes, mimeHint = '') {
  // Detect PNG / JPEG directly via magic bytes for zero re-encoding overhead
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (isPng) return { bytes, type: 'png' };
  if (isJpg) return { bytes, type: 'jpg' };

  // Convert WebP/GIF/BMP to JPEG via canvas
  const blob = new Blob([bytes], { type: mimeHint || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0);
    const outBlob = await canvasToBlob(c, 'image/jpeg', 0.9);
    return { bytes: new Uint8Array(await outBlob.arrayBuffer()), type: 'jpg' };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * 1. Convert PDF pages -> JPG / PNG / WebP (single image or ZIP bundle)
 */
export async function convertPdfToImages(
  descriptors,
  indices,
  { format = 'jpg', scale = 1.6, quality = 0.88, baseName = 'pdf-world' },
  onProgress,
  isCancelled
) {
  const mime = format === 'png' ? 'image/png' : format === 'webp' ? 'image/webp' : 'image/jpeg';
  const ext = format === 'png' ? 'png' : format === 'webp' ? 'webp' : 'jpg';
  const safeBase = baseName.replace(/\.pdf$/i, '') || 'pdf-world';

  if (indices.length === 1) {
    const d = descriptors[indices[0]];
    const eff = getEffectivePageSize(d);
    const canvas = document.createElement('canvas');
    await renderPageToCanvas(d, canvas, Math.round(eff.width * scale), 1);
    const blob = await canvasToBlob(canvas, mime, quality);
    if (onProgress) onProgress(1, 1);
    return { blob, filename: `${safeBase}-page-${indices[0] + 1}.${ext}`, count: 1 };
  }

  const zip = new JSZip();
  const padLen = Math.max(3, String(descriptors.length).length);
  for (let i = 0; i < indices.length; i++) {
    if (isCancelled?.()) throw new Error('CANCELLED');
    const idx = indices[i];
    const d = descriptors[idx];
    const eff = getEffectivePageSize(d);
    const canvas = document.createElement('canvas');
    await renderPageToCanvas(d, canvas, Math.round(eff.width * scale), 1);
    const blob = await canvasToBlob(canvas, mime, quality);
    zip.file(`${safeBase}-page-${String(idx + 1).padStart(padLen, '0')}.${ext}`, blob);
    if (onProgress && (i % 2 === 0 || i === indices.length - 1)) {
      onProgress(i + 1, indices.length);
      await yieldToUI();
    }
  }
  const zipBlob = await zip.generateAsync({ type: 'blob' });
  return { blob: zipBlob, filename: `${safeBase}-${ext}-pages.zip`, count: indices.length };
}

/**
 * 2. Convert PDF pages -> Comic Book Archive (CBZ / ZIP-compatible CBR)
 */
export async function convertPdfToComicArchive(
  descriptors,
  indices,
  { scale = 1.6, quality = 0.85, ext = 'cbz', baseName = 'pdf-world' },
  onProgress,
  isCancelled
) {
  const safeBase = baseName.replace(/\.pdf$/i, '') || 'pdf-world';
  const zip = new JSZip();
  const padLen = Math.max(3, String(indices.length).length);

  for (let i = 0; i < indices.length; i++) {
    if (isCancelled?.()) throw new Error('CANCELLED');
    const idx = indices[i];
    const d = descriptors[idx];
    const eff = getEffectivePageSize(d);
    const canvas = document.createElement('canvas');
    await renderPageToCanvas(d, canvas, Math.round(eff.width * scale), 1);
    const blob = await canvasToBlob(canvas, 'image/jpeg', quality);
    zip.file(`page_${String(i + 1).padStart(padLen, '0')}.jpg`, blob);
    if (onProgress && (i % 2 === 0 || i === indices.length - 1)) {
      onProgress(i + 1, indices.length);
      await yieldToUI();
    }
  }

  // Comic archives use STORE (no double-compression over JPEG) for instant speed & reader compatibility
  const outExt = ext === 'cbr' ? 'cbr' : 'cbz';
  const archiveBlob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  return { blob: archiveBlob, filename: `${safeBase}.${outExt}`, count: indices.length };
}

/**
 * 3. Build a PDF from an array of image entries: [{ name, bytes, mime }]
 */
export async function convertImagesToPdf(
  entries,
  { pageSize = 'fit', orientation = 'auto', margin = 12 } = {},
  onProgress,
  isCancelled
) {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setCreator('PDF वर्ल्ड');

  for (let i = 0; i < entries.length; i++) {
    if (isCancelled?.()) throw new Error('CANCELLED');
    const item = entries[i];
    const prepared = await convertAnyImageBytesToEmbeddable(item.bytes, item.mime);
    const embedded = prepared.type === 'png'
      ? await pdfDoc.embedPng(prepared.bytes)
      : await pdfDoc.embedJpg(prepared.bytes);

    let pw = embedded.width;
    let ph = embedded.height;
    let drawX = 0;
    let drawY = 0;
    let drawW = embedded.width;
    let drawH = embedded.height;

    if (pageSize !== 'fit') {
      const preset = PAGE_SIZES[pageSize] || PAGE_SIZES.A4;
      const isLand = orientation === 'landscape'
        ? true
        : orientation === 'portrait'
          ? false
          : embedded.width > embedded.height;
      pw = isLand ? Math.max(preset.w, preset.h) : Math.min(preset.w, preset.h);
      ph = isLand ? Math.min(preset.w, preset.h) : Math.max(preset.w, preset.h);
      const innerW = Math.max(10, pw - margin * 2);
      const innerH = Math.max(10, ph - margin * 2);
      const s = Math.min(innerW / embedded.width, innerH / embedded.height);
      drawW = embedded.width * s;
      drawH = embedded.height * s;
      drawX = (pw - drawW) / 2;
      drawY = (ph - drawH) / 2;
    }

    const page = pdfDoc.addPage([pw, ph]);
    page.drawImage(embedded, { x: drawX, y: drawY, width: drawW, height: drawH });

    if (onProgress && (i % 3 === 0 || i === entries.length - 1)) {
      onProgress(i + 1, entries.length);
      await yieldToUI();
    }
  }

  return await pdfDoc.save({ useObjectStreams: true });
}

/**
 * 4. Extract CBR (RAR4/RAR5 via unrar.wasm) OR CBZ (ZIP via JSZip) -> PDF
 * Auto-detects format by magic bytes (handles misnamed .cbr ZIP files seamlessly!)
 */
export async function convertComicArchiveToPdf(file, options, onProgress, isCancelled) {
  const arrBuf = await file.arrayBuffer();
  const u8 = new Uint8Array(arrBuf);
  const isZip = u8[0] === 0x50 && u8[1] === 0x4b; // 'PK'
  const isRar = u8[0] === 0x52 && u8[1] === 0x61 && u8[2] === 0x72 && u8[3] === 0x21; // 'Rar!'

  let imageEntries = [];

  if (isZip || (!isRar && file.name.toLowerCase().endsWith('.cbz'))) {
    const zip = await JSZip.loadAsync(arrBuf);
    const names = Object.keys(zip.files)
      .filter((n) => !zip.files[n].dir && IMG_EXT_RE.test(n) && !n.includes('__MACOSX'))
      .sort(naturalSort);
    for (let i = 0; i < names.length; i++) {
      if (isCancelled?.()) throw new Error('CANCELLED');
      const data = await zip.files[names[i]].async('uint8array');
      imageEntries.push({ name: names[i], bytes: data, mime: '' });
    }
  } else {
    // Load local unrar.wasm relative to document baseURI (works on localhost + GitHub Pages!)
    const wasmUrl = new URL('unrar.wasm', document.baseURI).href;
    const wasmBinary = await fetch(wasmUrl).then((r) => {
      if (!r.ok) throw new Error('Could not load unrar.wasm');
      return r.arrayBuffer();
    });
    const extractor = await createExtractorFromData({ wasmBinary, data: arrBuf });
    const extracted = extractor.extract();
    const extractedFiles = [...extracted.files]
      .filter((f) => !f.fileHeader.flags.directory && IMG_EXT_RE.test(f.fileHeader.name) && f.extraction)
      .sort((a, b) => naturalSort(a.fileHeader.name, b.fileHeader.name));

    imageEntries = extractedFiles.map((f) => ({
      name: f.fileHeader.name,
      bytes: f.extraction,
      mime: '',
    }));
  }

  if (!imageEntries.length) {
    throw new Error('NO_IMAGES_IN_ARCHIVE');
  }

  const pdfBytes = await convertImagesToPdf(imageEntries, options, onProgress, isCancelled);
  return {
    bytes: pdfBytes,
    pageCount: imageEntries.length,
    filename: file.name.replace(/\.(cbr|cbz|rar|zip)$/i, '') + '.pdf',
  };
}

/**
 * 5. Extract PDF -> plain UTF-8 text (.txt)
 */
export async function convertPdfToText(descriptors, indices, onProgress, isCancelled) {
  const chunks = [];
  for (let i = 0; i < indices.length; i++) {
    if (isCancelled?.()) throw new Error('CANCELLED');
    const idx = indices[i];
    const items = await extractPageTextItems(descriptors[idx]);
    const pageText = items.map((it) => it.str).join('\n');
    chunks.push(`===== Page ${idx + 1} =====\n${pageText}`);
    if (onProgress && (i % 5 === 0 || i === indices.length - 1)) {
      onProgress(i + 1, indices.length);
      await yieldToUI();
    }
  }
  return chunks.join('\n\n');
}

/**
 * 6. Convert Plain Text / Markdown -> Paginated PDF (Full Hindi Devanagari + English support via Canvas!)
 */
export async function convertTextToPdf(
  text,
  { pageSize = 'A4', fontSize = 13, margin = 48 } = {},
  onProgress
) {
  const preset = PAGE_SIZES[pageSize] || PAGE_SIZES.A4;
  const scale = 2; // crisp readable resolution
  const pwPt = preset.w;
  const phPt = preset.h;
  const cw = Math.round(pwPt * scale);
  const ch = Math.round(phPt * scale);
  const m = margin * scale;
  const fs = fontSize * scale;
  const lh = fs * 1.48;
  const maxW = cw - m * 2;

  const measureCanvas = document.createElement('canvas');
  measureCanvas.width = 16;
  measureCanvas.height = 16;
  const mCtx = measureCanvas.getContext('2d');
  mCtx.font = `400 ${fs}px 'Noto Sans Devanagari', 'Inter', sans-serif`;

  // Wrap text into lines respecting explicit newlines and word boundaries
  const lines = [];
  const paragraphs = String(text || '').replace(/\r\n/g, '\n').split('\n');
  for (const para of paragraphs) {
    if (!para.trim()) {
      lines.push('');
      continue;
    }
    const words = para.split(' ');
    let cur = '';
    for (const word of words) {
      const candidate = cur ? `${cur} ${word}` : word;
      if (mCtx.measureText(candidate).width > maxW && cur) {
        lines.push(cur);
        cur = word;
      } else {
        cur = candidate;
      }
    }
    if (cur) lines.push(cur);
  }

  const linesPerPage = Math.max(1, Math.floor((ch - m * 2) / lh));
  const totalPages = Math.max(1, Math.ceil(lines.length / linesPerPage));
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setCreator('PDF वर्ल्ड');

  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d');

  for (let p = 0; p < totalPages; p++) {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, cw, ch);
    ctx.font = `400 ${fs}px 'Noto Sans Devanagari', 'Inter', sans-serif`;
    ctx.fillStyle = '#18181B';
    ctx.textBaseline = 'top';

    const slice = lines.slice(p * linesPerPage, (p + 1) * linesPerPage);
    let y = m;
    for (const line of slice) {
      if (line) ctx.fillText(line, m, y);
      y += lh;
    }

    const blob = await canvasToBlob(canvas, 'image/jpeg', 0.88);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const jpg = await pdfDoc.embedJpg(bytes);
    const page = pdfDoc.addPage([pwPt, phPt]);
    page.drawImage(jpg, { x: 0, y: 0, width: pwPt, height: phPt });

    if (onProgress) onProgress(p + 1, totalPages);
    await yieldToUI();
  }

  return await pdfDoc.save({ useObjectStreams: true });
}
