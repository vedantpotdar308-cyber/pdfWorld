import * as pdfjsLib from 'pdfjs-dist';
import { PDFDocument, StandardFonts, rgb, degrees, LineCapStyle } from 'pdf-lib';
import { uid, hexToRgbNorm, isWinAnsiSafe, yieldToUI, parsePageRange, PAGE_SIZES } from './utils.js';

// Configure local bundled worker from public/ (serves 200 OK in both dev & production with zero 403)
pdfjsLib.GlobalWorkerOptions.workerSrc = `${import.meta.env.BASE_URL}pdf.worker.min.mjs`;

// Store loaded source PDFs in memory keyed by sourceId
// Each source: { id, name, bytes, size, pageCount, pdfJsDoc, pdfLibDoc }
const sources = new Map();

// Bounded LRU cache for rendered thumbnail data URLs
const THUMB_CACHE_LIMIT = 140;
const thumbCache = new Map();
const thumbQueue = new Map(); // dedupe concurrent renders

// Text extraction cache keyed by `${sourceId}:${sourcePageIndex}`
const textCache = new Map();

export function getSource(sourceId) {
  return sources.get(sourceId);
}

export function clearThumbCacheForPage(pageId) {
  for (const key of thumbCache.keys()) {
    if (key.startsWith(`${pageId}:`)) thumbCache.delete(key);
  }
}

export function invalidateAllThumbs() {
  thumbCache.clear();
}

function lruGet(key) {
  if (!thumbCache.has(key)) return null;
  const val = thumbCache.get(key);
  thumbCache.delete(key);
  thumbCache.set(key, val);
  return val;
}

function lruSet(key, val) {
  if (thumbCache.has(key)) thumbCache.delete(key);
  thumbCache.set(key, val);
  if (thumbCache.size > THUMB_CACHE_LIMIT) {
    const oldest = thumbCache.keys().next().value;
    thumbCache.delete(oldest);
  }
}

export function resetSources() {
  for (const src of sources.values()) {
    try {
      src.pdfJsDoc?.destroy?.();
    } catch {
      // ignore cleanup errors
    }
  }
  sources.clear();
  thumbCache.clear();
  textCache.clear();
}

/**
 * Load a PDF from Uint8Array or ArrayBuffer and return source metadata + page descriptors.
 */
export async function loadPdfBytes(inputBytes, name = 'document.pdf', onProgress) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes.slice() : new Uint8Array(inputBytes);
  const sourceId = uid('src');

  // Clone bytes for pdf.js because worker may transfer/detach its ArrayBuffer
  const loadingTask = pdfjsLib.getDocument({
    data: bytes.slice(),
    useSystemFonts: true,
    isEvalSupported: false,
  });
  const pdfJsDoc = await loadingTask.promise;
  const pdfLibDoc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const pageCount = pdfJsDoc.numPages;

  sources.set(sourceId, {
    id: sourceId,
    name,
    bytes,
    size: bytes.byteLength,
    pageCount,
    pdfJsDoc,
    pdfLibDoc,
  });

  // Fetch exact page dimensions in batches (fast even for 1,000+ pages!)
  const descriptors = [];
  for (let i = 0; i < pageCount; i++) {
    const libPage = pdfLibDoc.getPage(i);
    const { width, height } = libPage.getSize();
    const rot = ((libPage.getRotation()?.angle || 0) % 360 + 360) % 360;
    descriptors.push({
      id: uid('pg'),
      kind: 'source',
      sourceId,
      sourcePageIndex: i,
      sourceName: name,
      width,
      height,
      rotation: rot,
      targetSize: null, // optional resize spec { w, h, fitMode, margin, bgColor }
      template: 'blank',
      bgColor: '#FFFFFF',
      edits: [],
    });
    if (onProgress && (i % 80 === 0 || i === pageCount - 1)) {
      onProgress(i + 1, pageCount);
      await yieldToUI();
    }
  }

  return { sourceId, name, size: bytes.byteLength, pageCount, descriptors };
}

/**
 * Load an image file (PNG/JPG/WebP) as a single PDF page source.
 */
export async function loadImageFileAsPage(file) {
  const arrBuf = await file.arrayBuffer();
  let imgBytes = new Uint8Array(arrBuf);
  let mime = file.type;

  // Convert WebP to PNG via canvas since pdf-lib embeds PNG/JPG natively
  const imgDims = await new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      if (mime === 'image/webp' || (mime !== 'image/png' && mime !== 'image/jpeg')) {
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        c.getContext('2d').drawImage(img, 0, 0);
        c.toBlob((blob) => {
          URL.revokeObjectURL(url);
          blob.arrayBuffer().then((b) => {
            imgBytes = new Uint8Array(b);
            mime = 'image/png';
            resolve({ w, h });
          });
        }, 'image/png');
      } else {
        URL.revokeObjectURL(url);
        resolve({ w, h });
      }
    };
    img.onerror = (e) => {
      URL.revokeObjectURL(url);
      reject(e);
    };
    img.src = url;
  });

  const pdfDoc = await PDFDocument.create();
  const embedded = mime === 'image/jpeg' ? await pdfDoc.embedJpg(imgBytes) : await pdfDoc.embedPng(imgBytes);
  // Fit nicely onto A4 page preserving orientation
  const isLandscape = imgDims.w > imgDims.h;
  const pageW = isLandscape ? PAGE_SIZES.A4.h : PAGE_SIZES.A4.w;
  const pageH = isLandscape ? PAGE_SIZES.A4.w : PAGE_SIZES.A4.h;
  const pad = 24;
  const scale = Math.min((pageW - pad * 2) / imgDims.w, (pageH - pad * 2) / imgDims.h, 1);
  const drawW = imgDims.w * scale;
  const drawH = imgDims.h * scale;
  const p = pdfDoc.addPage([pageW, pageH]);
  p.drawImage(embedded, {
    x: (pageW - drawW) / 2,
    y: (pageH - drawH) / 2,
    width: drawW,
    height: drawH,
  });
  const pdfBytes = await pdfDoc.save();
  const loaded = await loadPdfBytes(pdfBytes, file.name.replace(/\.[^.]+$/, '.pdf'));
  return loaded.descriptors;
}

/**
 * Create a lightweight blank/template page descriptor.
 * Instant even when creating 5,000 pages!
 */
export function createBlankDescriptor({
  width = PAGE_SIZES.A4.w,
  height = PAGE_SIZES.A4.h,
  template = 'blank',
  bgColor = '#FFFFFF',
  rotation = 0,
} = {}) {
  return {
    id: uid('pg'),
    kind: 'blank',
    sourceId: null,
    sourcePageIndex: -1,
    sourceName: template === 'blank' ? 'Blank' : template,
    width,
    height,
    rotation,
    targetSize: null,
    template,
    bgColor,
    edits: [],
  };
}

/**
 * Compute effective display dimensions (after optional targetSize resize & rotation) in PDF points.
 */
export function getEffectivePageSize(desc) {
  let w = desc.targetSize ? desc.targetSize.w : desc.width;
  let h = desc.targetSize ? desc.targetSize.h : desc.height;
  const rot = ((desc.rotation || 0) % 360 + 360) % 360;
  if (rot === 90 || rot === 270) {
    return { width: h, height: w, unrotatedW: w, unrotatedH: h, rotation: rot };
  }
  return { width: w, height: h, unrotatedW: w, unrotatedH: h, rotation: rot };
}

/**
 * Draw blank/ruled/grid/dot template onto a 2D canvas context.
 */
function drawTemplateOnCanvas(ctx, w, h, template = 'blank', bgColor = '#FFFFFF') {
  ctx.fillStyle = bgColor || '#FFFFFF';
  ctx.fillRect(0, 0, w, h);

  if (!template || template === 'blank') return;

  ctx.save();
  ctx.strokeStyle = 'rgba(100, 116, 139, 0.25)';
  ctx.fillStyle = 'rgba(100, 116, 139, 0.36)';
  const step = Math.max(12, Math.round(Math.min(w, h) / 24));
  const marginX = Math.round(w * 0.08);
  const marginY = Math.round(h * 0.08);

  if (template === 'ruled') {
    ctx.lineWidth = Math.max(0.6, w / 650);
    // Margin line
    ctx.strokeStyle = 'rgba(217, 56, 41, 0.22)';
    ctx.beginPath();
    ctx.moveTo(marginX, 0);
    ctx.lineTo(marginX, h);
    ctx.stroke();
    // Horizontal lines
    ctx.strokeStyle = 'rgba(100, 116, 139, 0.26)';
    for (let y = marginY; y < h - marginY * 0.5; y += step) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
  } else if (template === 'grid') {
    ctx.lineWidth = Math.max(0.5, w / 800);
    for (let x = step; x < w; x += step) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    for (let y = step; y < h; y += step) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
  } else if (template === 'dot') {
    const r = Math.max(0.8, w / 420);
    for (let x = step; x < w; x += step) {
      for (let y = step; y < h; y += step) {
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  ctx.restore();
}

/**
 * Compute placement rectangle for fitMode inside a target box.
 */
function computeFitRect(srcW, srcH, dstW, dstH, margin = 0, fitMode = 'contain') {
  const innerW = Math.max(1, dstW - margin * 2);
  const innerH = Math.max(1, dstH - margin * 2);

  if (fitMode === 'stretch') {
    return { x: margin, y: margin, w: innerW, h: innerH };
  }
  const scaleX = innerW / srcW;
  const scaleY = innerH / srcH;
  const s = fitMode === 'cover' ? Math.max(scaleX, scaleY) : Math.min(scaleX, scaleY);
  const drawW = srcW * s;
  const drawH = srcH * s;
  return {
    x: margin + (innerW - drawW) / 2,
    y: margin + (innerH - drawH) / 2,
    w: drawW,
    h: drawH,
  };
}

/**
 * Render a page descriptor onto a provided HTMLCanvasElement at desired CSS width & DPR.
 */
export async function renderPageToCanvas(desc, canvas, cssWidth, dpr = window.devicePixelRatio || 1) {
  const eff = getEffectivePageSize(desc);
  const scale = cssWidth / eff.width;
  const cssHeight = eff.height * scale;
  const pixelScale = scale * Math.min(dpr, 2.5);

  canvas.width = Math.max(1, Math.round(eff.width * pixelScale));
  canvas.height = Math.max(1, Math.round(eff.height * pixelScale));
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;

  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.fillStyle = desc.targetSize?.bgColor || desc.bgColor || '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  if (desc.kind === 'blank') {
    if (desc.targetSize) {
      const rect = computeFitRect(
        desc.width,
        desc.height,
        eff.unrotatedW,
        eff.unrotatedH,
        desc.targetSize.margin || 0,
        desc.targetSize.fitMode || 'contain'
      );
      ctx.save();
      ctx.translate(rect.x * pixelScale, rect.y * pixelScale);
      drawTemplateOnCanvas(ctx, rect.w * pixelScale, rect.h * pixelScale, desc.template, desc.bgColor);
      ctx.restore();
    } else {
      drawTemplateOnCanvas(ctx, canvas.width, canvas.height, desc.template, desc.bgColor);
    }
    ctx.restore();
    return { cssWidth, cssHeight, scale };
  }

  const src = sources.get(desc.sourceId);
  if (!src) {
    ctx.restore();
    return { cssWidth, cssHeight, scale };
  }

  const pdfPage = await src.pdfJsDoc.getPage(desc.sourcePageIndex + 1);

  if (desc.targetSize) {
    // Render source page to offscreen canvas, then place inside resized target canvas
    const baseVp = pdfPage.getViewport({ scale: 1, rotation: 0 });
    const rect = computeFitRect(
      baseVp.width,
      baseVp.height,
      eff.unrotatedW,
      eff.unrotatedH,
      desc.targetSize.margin || 0,
      desc.targetSize.fitMode || 'contain'
    );
    const tmpScale = Math.max(rect.w / baseVp.width, rect.h / baseVp.height) * pixelScale;
    const tmpVp = pdfPage.getViewport({ scale: tmpScale, rotation: 0 });
    const tmp = document.createElement('canvas');
    tmp.width = Math.max(1, Math.round(tmpVp.width));
    tmp.height = Math.max(1, Math.round(tmpVp.height));
    await pdfPage.render({ canvasContext: tmp.getContext('2d'), viewport: tmpVp }).promise;

    // Apply rotation on main canvas
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate((eff.rotation * Math.PI) / 180);
    const unrotW = eff.unrotatedW * pixelScale;
    const unrotH = eff.unrotatedH * pixelScale;
    ctx.translate(-unrotW / 2, -unrotH / 2);
    // Clip to target area if cover/margin
    ctx.beginPath();
    ctx.rect(
      (desc.targetSize.margin || 0) * pixelScale,
      (desc.targetSize.margin || 0) * pixelScale,
      (eff.unrotatedW - (desc.targetSize.margin || 0) * 2) * pixelScale,
      (eff.unrotatedH - (desc.targetSize.margin || 0) * 2) * pixelScale
    );
    ctx.clip();
    ctx.drawImage(tmp, rect.x * pixelScale, rect.y * pixelScale, rect.w * pixelScale, rect.h * pixelScale);
  } else {
    const viewport = pdfPage.getViewport({ scale: pixelScale, rotation: eff.rotation });
    if (Math.abs(viewport.width - canvas.width) > 2 || Math.abs(viewport.height - canvas.height) > 2) {
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
    }
    await pdfPage.render({ canvasContext: ctx, viewport }).promise;
  }

  ctx.restore();
  return { cssWidth, cssHeight, scale };
}

/**
 * Render and cache a small thumbnail data URL for virtualized lists/grids.
 */
export async function getThumbnailDataUrl(desc, targetWidth = 170) {
  const key = `${desc.id}:${desc.rotation}:${desc.targetSize ? `${desc.targetSize.w}x${desc.targetSize.h}:${desc.targetSize.fitMode}` : 'orig'}:${desc.template}:${desc.bgColor}:${targetWidth}`;
  const cached = lruGet(key);
  if (cached) return cached;

  if (thumbQueue.has(key)) return thumbQueue.get(key);

  const promise = (async () => {
    try {
      const canvas = document.createElement('canvas');
      await renderPageToCanvas(desc, canvas, targetWidth, 1);
      const url = canvas.toDataURL('image/jpeg', 0.72);
      lruSet(key, url);
      return url;
    } catch {
      return '';
    } finally {
      thumbQueue.delete(key);
    }
  })();

  thumbQueue.set(key, promise);
  return promise;
}

/**
 * Extract real PDF text spans grouped into clickable lines in normalized page coordinates (0..1).
 * Works seamlessly with rotation and resize!
 */
export async function extractPageTextItems(desc) {
  if (desc.kind === 'blank') return [];
  const src = sources.get(desc.sourceId);
  if (!src) return [];

  const rot = ((desc.rotation || 0) % 360 + 360) % 360;
  const cacheKey = `${desc.sourceId}:${desc.sourcePageIndex}:${rot}`;
  if (textCache.has(cacheKey)) return textCache.get(cacheKey);

  const pdfPage = await src.pdfJsDoc.getPage(desc.sourcePageIndex + 1);
  const vp = pdfPage.getViewport({ scale: 1, rotation: rot });
  const content = await pdfPage.getTextContent();

  // Convert each non-empty item into viewport coordinates
  const raw = [];
  for (const item of content.items) {
    if (!item.str || !item.str.trim()) continue;
    const tx = pdfjsLib.Util.transform(vp.transform, item.transform);
    const fontHeight = Math.max(6, Math.hypot(tx[2], tx[3]) || Math.abs(item.height) || 11);
    const x = tx[4];
    const yBaseline = tx[5];
    const w = Math.max(8, item.width || item.str.length * fontHeight * 0.52);
    const h = fontHeight * 1.18;
    const top = yBaseline - fontHeight * 0.96;

    raw.push({
      str: item.str,
      x,
      top,
      w,
      h,
      fontSize: fontHeight,
      baseline: yBaseline,
      fontName: item.fontName || '',
    });
  }

  // Group items sitting on the same visual line with small horizontal gaps
  raw.sort((a, b) => (Math.abs(a.top - b.top) < Math.min(a.h, b.h) * 0.5 ? a.x - b.x : a.top - b.top));
  const groups = [];
  for (const it of raw) {
    const prev = groups[groups.length - 1];
    if (
      prev &&
      Math.abs(it.top - prev.top) < Math.max(4, prev.fontSize * 0.45) &&
      it.x - (prev.x + prev.w) < prev.fontSize * 2.2 &&
      it.x >= prev.x - 4
    ) {
      const gap = it.x - (prev.x + prev.w);
      prev.str += (gap > prev.fontSize * 0.22 && !prev.str.endsWith(' ') && !it.str.startsWith(' ') ? ' ' : '') + it.str;
      const right = Math.max(prev.x + prev.w, it.x + it.w);
      prev.w = right - prev.x;
      prev.top = Math.min(prev.top, it.top);
      prev.h = Math.max(prev.h, it.h);
      prev.fontSize = Math.max(prev.fontSize, it.fontSize);
    } else {
      groups.push({ ...it });
    }
  }

  // Normalize to 0..1 of effective page box (if resized, remap inside fitRect)
  const eff = getEffectivePageSize(desc);
  let normalized;
  if (desc.targetSize) {
    const rect = computeFitRect(
      vp.width,
      vp.height,
      eff.width,
      eff.height,
      desc.targetSize.margin || 0,
      desc.targetSize.fitMode || 'contain'
    );
    normalized = groups.map((g) => ({
      str: g.str,
      nx: (rect.x + (g.x / vp.width) * rect.w) / eff.width,
      ny: (rect.y + (g.top / vp.height) * rect.h) / eff.height,
      nw: ((g.w / vp.width) * rect.w) / eff.width,
      nh: ((g.h / vp.height) * rect.h) / eff.height,
      fontSize: g.fontSize * (rect.h / vp.height),
    }));
  } else {
    normalized = groups.map((g) => ({
      str: g.str,
      nx: g.x / vp.width,
      ny: g.top / vp.height,
      nw: g.w / vp.width,
      nh: g.h / vp.height,
      fontSize: g.fontSize,
    }));
  }

  if (!desc.targetSize) textCache.set(cacheKey, normalized);
  return normalized;
}

/**
 * Render Unicode / Hindi Devanagari text cleanly via HTML5 Canvas into a crisp 3x PNG bytes sprite.
 * Guarantees perfect Devanagari conjunct/matra shaping in every PDF viewer!
 */
async function renderTextToPngBytes(edit, boxWpt, boxHpt) {
  const scale = 3; // high-DPI crisp print quality
  const pad = 2;
  const wPx = Math.max(12, Math.ceil((boxWpt + pad * 2) * scale));
  const hPx = Math.max(12, Math.ceil((boxHpt + pad * 2) * scale));

  const canvas = document.createElement('canvas');
  canvas.width = wPx;
  canvas.height = hPx;
  const ctx = canvas.getContext('2d');

  ctx.clearRect(0, 0, wPx, hPx);
  if (edit.bgColor && edit.bgColor !== 'transparent') {
    ctx.fillStyle = edit.bgColor;
    ctx.fillRect(0, 0, wPx, hPx);
  }

  const fontSizePx = (edit.fontSize || 14) * scale;
  const weight = edit.bold ? '700' : '400';
  const style = edit.italic ? 'italic' : 'normal';
  const family = edit.fontFamily || `'Noto Sans Devanagari', 'Inter', sans-serif`;
  ctx.font = `${style} ${weight} ${fontSizePx}px ${family}`;
  ctx.fillStyle = edit.color || '#18181B';
  ctx.textBaseline = 'top';
  ctx.globalAlpha = edit.opacity ?? 1;

  const lineHeight = fontSizePx * 1.25;
  const align = edit.align || 'left';
  ctx.textAlign = align;
  const x = align === 'center' ? wPx / 2 : align === 'right' ? wPx - pad * scale : pad * scale;

  const paragraphs = String(edit.text || '').split('\n');
  let y = pad * scale;
  for (const para of paragraphs) {
    // Simple word wrap within boxW
    const words = para.split(' ');
    let line = '';
    for (const word of words) {
      const test = line ? `${line} ${word}` : word;
      if (ctx.measureText(test).width > wPx - pad * scale * 2 && line) {
        ctx.fillText(line, x, y);
        line = word;
        y += lineHeight;
      } else {
        line = test;
      }
    }
    ctx.fillText(line, x, y);
    y += lineHeight;
  }

  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      blob.arrayBuffer().then((b) => resolve(new Uint8Array(b)));
    }, 'image/png');
  });
}

/**
 * Draw blank page template directly as crisp vector graphics inside pdf-lib.
 */
function drawTemplateOnPdfPage(page, w, h, template = 'blank', bgColor = '#FFFFFF') {
  const bg = hexToRgbNorm(bgColor || '#FFFFFF');
  page.drawRectangle({ x: 0, y: 0, width: w, height: h, color: rgb(bg.r, bg.g, bg.b) });

  if (!template || template === 'blank') return;
  const step = Math.max(14, Math.min(w, h) / 24);
  const lineCol = rgb(0.4, 0.46, 0.54);

  if (template === 'ruled') {
    const mx = w * 0.08;
    const my = h * 0.08;
    page.drawLine({
      start: { x: mx, y: 0 },
      end: { x: mx, y: h },
      thickness: 0.6,
      color: rgb(0.85, 0.22, 0.16),
      opacity: 0.25,
    });
    for (let y = my; y < h - my * 0.5; y += step) {
      page.drawLine({
        start: { x: 0, y },
        end: { x: w, y },
        thickness: 0.5,
        color: lineCol,
        opacity: 0.28,
      });
    }
  } else if (template === 'grid') {
    for (let x = step; x < w; x += step) {
      page.drawLine({ start: { x, y: 0 }, end: { x, y: h }, thickness: 0.45, color: lineCol, opacity: 0.24 });
    }
    for (let y = step; y < h; y += step) {
      page.drawLine({ start: { x: 0, y }, end: { x: w, y }, thickness: 0.45, color: lineCol, opacity: 0.24 });
    }
  } else if (template === 'dot') {
    for (let x = step; x < w; x += step) {
      for (let y = step; y < h; y += step) {
        page.drawCircle({ x, y, size: 1.0, color: lineCol, opacity: 0.38 });
      }
    }
  }
}

/**
 * Draw all user edits/annotations on a pdf-lib page (coords normalized 0..1 top-left origin).
 */
async function applyEditsToPdfPage(outDoc, pdfPage, edits, pageW, pageH, fontCache) {
  if (!edits || edits.length === 0) return;

  const getFont = async (family = 'sans', bold = false, italic = false) => {
    const key = `${family}:${bold}:${italic}`;
    if (fontCache[key]) return fontCache[key];
    let fontName = StandardFonts.Helvetica;
    if (family === 'serif') {
      fontName = bold && italic ? StandardFonts.TimesRomanBoldItalic : bold ? StandardFonts.TimesRomanBold : italic ? StandardFonts.TimesRomanItalic : StandardFonts.TimesRoman;
    } else if (family === 'mono') {
      fontName = bold && italic ? StandardFonts.CourierBoldOblique : bold ? StandardFonts.CourierBold : italic ? StandardFonts.CourierOblique : StandardFonts.Courier;
    } else {
      fontName = bold && italic ? StandardFonts.HelveticaBoldOblique : bold ? StandardFonts.HelveticaBold : italic ? StandardFonts.HelveticaOblique : StandardFonts.Helvetica;
    }
    fontCache[key] = await outDoc.embedFont(fontName);
    return fontCache[key];
  };

  for (const edit of edits) {
    const x = edit.nx * pageW;
    const w = (edit.nw ?? 0.2) * pageW;
    const h = (edit.nh ?? 0.05) * pageH;
    const yTop = edit.ny * pageH;
    const yBottom = pageH - yTop - h;
    const opacity = edit.opacity ?? 1;

    if (edit.type === 'whiteout') {
      const c = hexToRgbNorm(edit.fillColor || '#FFFFFF');
      pdfPage.drawRectangle({ x, y: yBottom, width: w, height: h, color: rgb(c.r, c.g, c.b), opacity });
    } else if (edit.type === 'rect') {
      const sc = hexToRgbNorm(edit.strokeColor || '#D93829');
      const hasFill = edit.fillColor && edit.fillColor !== 'transparent';
      const fc = hasFill ? hexToRgbNorm(edit.fillColor) : null;
      pdfPage.drawRectangle({
        x,
        y: yBottom,
        width: w,
        height: h,
        borderColor: rgb(sc.r, sc.g, sc.b),
        borderWidth: edit.strokeWidth || 2,
        color: fc ? rgb(fc.r, fc.g, fc.b) : undefined,
        opacity,
        borderOpacity: opacity,
      });
    } else if (edit.type === 'circle') {
      const sc = hexToRgbNorm(edit.strokeColor || '#D93829');
      const hasFill = edit.fillColor && edit.fillColor !== 'transparent';
      const fc = hasFill ? hexToRgbNorm(edit.fillColor) : null;
      pdfPage.drawEllipse({
        x: x + w / 2,
        y: yBottom + h / 2,
        xScale: w / 2,
        yScale: h / 2,
        borderColor: rgb(sc.r, sc.g, sc.b),
        borderWidth: edit.strokeWidth || 2,
        color: fc ? rgb(fc.r, fc.g, fc.b) : undefined,
        opacity,
        borderOpacity: opacity,
      });
    } else if (edit.type === 'draw' || edit.type === 'highlight') {
      const pts = edit.points || [];
      if (pts.length < 2) continue;
      const sc = hexToRgbNorm(edit.strokeColor || (edit.type === 'highlight' ? '#FACC15' : '#D93829'));
      const thickness = edit.strokeWidth || (edit.type === 'highlight' ? 14 : 2.5);
      const op = edit.type === 'highlight' ? (edit.opacity ?? 0.35) : (edit.opacity ?? 1);
      for (let i = 1; i < pts.length; i++) {
        pdfPage.drawLine({
          start: { x: pts[i - 1].nx * pageW, y: pageH - pts[i - 1].ny * pageH },
          end: { x: pts[i].nx * pageW, y: pageH - pts[i].ny * pageH },
          thickness,
          color: rgb(sc.r, sc.g, sc.b),
          opacity: op,
          lineCap: LineCapStyle.Round,
        });
      }
    } else if (edit.type === 'image' && edit.dataUrl) {
      try {
        const res = await fetch(edit.dataUrl);
        const buf = new Uint8Array(await res.arrayBuffer());
        const isJpg = edit.dataUrl.startsWith('data:image/jpeg') || edit.dataUrl.startsWith('data:image/jpg');
        const img = isJpg ? await outDoc.embedJpg(buf) : await outDoc.embedPng(buf);
        pdfPage.drawImage(img, { x, y: yBottom, width: w, height: h, opacity });
      } catch {
        // skip corrupted image
      }
    } else if (edit.type === 'text') {
      const text = String(edit.text || '');
      // If replacing original PDF text, cover original box first
      if (edit.coverRect) {
        const cx = edit.coverRect.nx * pageW;
        const cw = edit.coverRect.nw * pageW;
        const ch = edit.coverRect.nh * pageH;
        const cy = pageH - edit.coverRect.ny * pageH - ch;
        const bc = hexToRgbNorm(edit.bgColor || '#FFFFFF');
        pdfPage.drawRectangle({ x: cx - 1, y: cy - 1, width: cw + 2, height: ch + 2, color: rgb(bc.r, bc.g, bc.b) });
      }
      if (!text.trim()) continue;

      if (isWinAnsiSafe(text) && !edit.forceRaster) {
        if (edit.bgColor && edit.bgColor !== 'transparent' && !edit.coverRect) {
          const bc = hexToRgbNorm(edit.bgColor);
          pdfPage.drawRectangle({ x, y: yBottom, width: w, height: h, color: rgb(bc.r, bc.g, bc.b) });
        }
        const font = await getFont(edit.pdfFont || 'sans', !!edit.bold, !!edit.italic);
        const tc = hexToRgbNorm(edit.color || '#18181B');
        const fontSize = edit.fontSize || 14;
        const lineHeight = fontSize * 1.25;
        const lines = text.split('\n');
        let lineY = pageH - yTop - fontSize;
        for (const line of lines) {
          let lineX = x + 1;
          if (edit.align === 'center') {
            const tw = font.widthOfTextAtSize(line, fontSize);
            lineX = x + Math.max(0, (w - tw) / 2);
          } else if (edit.align === 'right') {
            const tw = font.widthOfTextAtSize(line, fontSize);
            lineX = x + Math.max(0, w - tw - 1);
          }
          pdfPage.drawText(line, {
            x: lineX,
            y: lineY,
            size: fontSize,
            font,
            color: rgb(tc.r, tc.g, tc.b),
            opacity,
            maxWidth: Math.max(20, w),
          });
          lineY -= lineHeight;
        }
      } else {
        // High-DPI Canvas PNG fallback for Devanagari / Hindi / Unicode conjunct accuracy!
        const pngBytes = await renderTextToPngBytes(edit, w, h);
        const pngImg = await outDoc.embedPng(pngBytes);
        pdfPage.drawImage(pngImg, { x: x - 2, y: yBottom - 2, width: w + 4, height: h + 4, opacity });
      }
    }
  }
}

/**
 * Export an array of page descriptors into a single final PDF Uint8Array.
 * Optimized for 1,000+ pages using source copy caching and yielding to UI!
 */
export async function exportDocument(descriptors, onProgress) {
  const outDoc = await PDFDocument.create();
  outDoc.setTitle('PDF वर्ल्ड');
  outDoc.setCreator('PDF वर्ल्ड (PDF World)');

  const fontCache = {};
  // Cache copied pages per sourceId to stay super fast when duplicating/reordering
  const copiedCache = new Map();
  const total = descriptors.length;

  // Pre-batch unique indices per sourceId for faster bulk copyPages
  const indicesBySource = new Map();
  for (const d of descriptors) {
    if (d.kind === 'source' && !d.targetSize) {
      if (!indicesBySource.has(d.sourceId)) indicesBySource.set(d.sourceId, new Set());
      indicesBySource.get(d.sourceId).add(d.sourcePageIndex);
    }
  }
  for (const [sourceId, idxSet] of indicesBySource.entries()) {
    const src = sources.get(sourceId);
    if (!src) continue;
    const idxArr = Array.from(idxSet).sort((a, b) => a - b);
    // Copy in chunks of 120 pages so huge PDFs don't freeze main thread
    for (let c = 0; c < idxArr.length; c += 120) {
      const slice = idxArr.slice(c, c + 120);
      const copied = await outDoc.copyPages(src.pdfLibDoc, slice);
      for (let j = 0; j < slice.length; j++) {
        copiedCache.set(`${sourceId}:${slice[j]}`, copied[j]);
      }
      await yieldToUI();
    }
  }

  // Track which copied page instance was already added (so duplicates clone cleanly)
  const usedCopiedKeys = new Set();

  for (let i = 0; i < total; i++) {
    const d = descriptors[i];
    let page;

    if (d.kind === 'blank') {
      const eff = getEffectivePageSize(d);
      page = outDoc.addPage([eff.unrotatedW, eff.unrotatedH]);
      if (d.targetSize) {
        const bg = hexToRgbNorm(d.targetSize.bgColor || '#FFFFFF');
        page.drawRectangle({ x: 0, y: 0, width: eff.unrotatedW, height: eff.unrotatedH, color: rgb(bg.r, bg.g, bg.b) });
      }
      drawTemplateOnPdfPage(page, eff.unrotatedW, eff.unrotatedH, d.template, d.bgColor);
      if (d.rotation) page.setRotation(degrees(d.rotation));
    } else if (d.targetSize) {
      // Vector resize using embedPage — preserves razor-sharp text!
      const src = sources.get(d.sourceId);
      const srcLibPage = src.pdfLibDoc.getPage(d.sourcePageIndex);
      const embedded = await outDoc.embedPage(srcLibPage);
      const targetW = d.targetSize.w;
      const targetH = d.targetSize.h;
      page = outDoc.addPage([targetW, targetH]);
      const bg = hexToRgbNorm(d.targetSize.bgColor || '#FFFFFF');
      page.drawRectangle({ x: 0, y: 0, width: targetW, height: targetH, color: rgb(bg.r, bg.g, bg.b) });

      const rect = computeFitRect(
        embedded.width,
        embedded.height,
        targetW,
        targetH,
        d.targetSize.margin || 0,
        d.targetSize.fitMode || 'contain'
      );
      page.drawPage(embedded, {
        x: rect.x,
        y: targetH - rect.y - rect.h,
        width: rect.w,
        height: rect.h,
      });
      if (d.rotation) page.setRotation(degrees(d.rotation));
    } else {
      const key = `${d.sourceId}:${d.sourcePageIndex}`;
      if (!usedCopiedKeys.has(key) && copiedCache.has(key)) {
        page = copiedCache.get(key);
        usedCopiedKeys.add(key);
        outDoc.addPage(page);
      } else {
        const src = sources.get(d.sourceId);
        const [dup] = await outDoc.copyPages(src.pdfLibDoc, [d.sourcePageIndex]);
        page = outDoc.addPage(dup);
      }
      if (d.rotation !== undefined) {
        page.setRotation(degrees(d.rotation));
      }
    }

    if (d.edits && d.edits.length > 0) {
      const { width: pw, height: ph } = page.getSize();
      await applyEditsToPdfPage(outDoc, page, d.edits, pw, ph, fontCache);
    }

    if (onProgress && (i % 20 === 0 || i === total - 1)) {
      onProgress(i + 1, total);
      await yieldToUI();
    }
  }

  return await outDoc.save({ useObjectStreams: true });
}

/**
 * Compress PDF pages:
 * - mode: 'lossless' (re-save with object streams & strip metadata)
 * - mode: 'raster' (render pages to JPEG with configurable scale, quality, grayscale)
 */
export async function compressDocument(descriptors, options, onProgress, isCancelled) {
  const {
    mode = 'raster',
    scale = 1.35,
    quality = 0.62,
    grayscale = false,
    indices = null,
  } = options;

  const targetIndices = indices && indices.length > 0
    ? indices
    : descriptors.map((_, i) => i);

  // Measure original bytes estimate via lossless export
  const originalBytes = await exportDocument(descriptors);
  const originalSize = originalBytes.byteLength;

  if (mode === 'lossless') {
    const doc = await PDFDocument.load(originalBytes, { ignoreEncryption: true });
    doc.setTitle('');
    doc.setAuthor('');
    doc.setSubject('');
    doc.setKeywords([]);
    doc.setProducer('PDF वर्ल्ड');
    doc.setCreator('PDF वर्ल्ड');
    const out = await doc.save({ useObjectStreams: true, addDefaultPage: false });
    if (onProgress) onProgress(targetIndices.length, targetIndices.length);
    return { bytes: out, beforeSize: originalSize, afterSize: out.byteLength };
  }

  const outDoc = await PDFDocument.create();
  outDoc.setCreator('PDF वर्ल्ड');

  const workDoc = await PDFDocument.load(originalBytes, { ignoreEncryption: true });
  const total = descriptors.length;
  const idxSet = new Set(targetIndices);

  for (let i = 0; i < total; i++) {
    if (isCancelled?.()) throw new Error('CANCELLED');
    const d = descriptors[i];

    if (!idxSet.has(i)) {
      const [copied] = await outDoc.copyPages(workDoc, [i]);
      outDoc.addPage(copied);
    } else {
      const eff = getEffectivePageSize(d);
      const canvas = document.createElement('canvas');
      const pxWidth = Math.max(120, Math.round(eff.width * scale));
      await renderPageToCanvas(d, canvas, pxWidth, 1);

      if (d.edits && d.edits.length > 0) {
        // Also burn annotations into the compressed page via temporary overlay canvas draw
        await burnSimpleEditsOntoCanvas(canvas, d.edits);
      }

      if (grayscale) {
        const ctx = canvas.getContext('2d');
        const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const data = imgData.data;
        for (let p = 0; p < data.length; p += 4) {
          const lum = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
          data[p] = data[p + 1] = data[p + 2] = lum;
        }
        ctx.putImageData(imgData, 0, 0);
      }

      const dataUrl = canvas.toDataURL('image/jpeg', quality);
      const b64 = dataUrl.split(',')[1];
      const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const jpg = await outDoc.embedJpg(bin);
      const page = outDoc.addPage([eff.width, eff.height]);
      page.drawImage(jpg, { x: 0, y: 0, width: eff.width, height: eff.height });
    }

    if (onProgress && (i % 3 === 0 || i === total - 1)) {
      onProgress(i + 1, total);
      await yieldToUI();
    }
  }

  const finalBytes = await outDoc.save({ useObjectStreams: true });
  return {
    bytes: finalBytes,
    beforeSize: originalSize,
    afterSize: finalBytes.byteLength,
  };
}

async function burnSimpleEditsOntoCanvas(canvas, edits) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  for (const e of edits) {
    ctx.save();
    ctx.globalAlpha = e.opacity ?? 1;
    const x = e.nx * w;
    const y = e.ny * h;
    const ew = (e.nw ?? 0.2) * w;
    const eh = (e.nh ?? 0.05) * h;

    if (e.type === 'whiteout') {
      ctx.fillStyle = e.fillColor || '#FFFFFF';
      ctx.fillRect(x, y, ew, eh);
    } else if (e.type === 'rect') {
      if (e.fillColor && e.fillColor !== 'transparent') {
        ctx.fillStyle = e.fillColor;
        ctx.fillRect(x, y, ew, eh);
      }
      ctx.strokeStyle = e.strokeColor || '#D93829';
      ctx.lineWidth = (e.strokeWidth || 2) * (w / 595);
      ctx.strokeRect(x, y, ew, eh);
    } else if (e.type === 'circle') {
      ctx.beginPath();
      ctx.ellipse(x + ew / 2, y + eh / 2, ew / 2, eh / 2, 0, 0, Math.PI * 2);
      if (e.fillColor && e.fillColor !== 'transparent') {
        ctx.fillStyle = e.fillColor;
        ctx.fill();
      }
      ctx.strokeStyle = e.strokeColor || '#D93829';
      ctx.lineWidth = (e.strokeWidth || 2) * (w / 595);
      ctx.stroke();
    } else if ((e.type === 'draw' || e.type === 'highlight') && e.points?.length > 1) {
      ctx.strokeStyle = e.strokeColor || (e.type === 'highlight' ? '#FACC15' : '#D93829');
      ctx.lineWidth = (e.strokeWidth || (e.type === 'highlight' ? 14 : 2.5)) * (w / 595);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (e.type === 'highlight') ctx.globalAlpha = e.opacity ?? 0.35;
      ctx.beginPath();
      ctx.moveTo(e.points[0].nx * w, e.points[0].ny * h);
      for (let i = 1; i < e.points.length; i++) {
        ctx.lineTo(e.points[i].nx * w, e.points[i].ny * h);
      }
      ctx.stroke();
    } else if (e.type === 'text') {
      if (e.coverRect) {
        ctx.fillStyle = e.bgColor || '#FFFFFF';
        ctx.fillRect(e.coverRect.nx * w - 1, e.coverRect.ny * h - 1, e.coverRect.nw * w + 2, e.coverRect.nh * h + 2);
      } else if (e.bgColor && e.bgColor !== 'transparent') {
        ctx.fillStyle = e.bgColor;
        ctx.fillRect(x, y, ew, eh);
      }
      const fs = (e.fontSize || 14) * (w / 595);
      ctx.font = `${e.italic ? 'italic ' : ''}${e.bold ? '700 ' : '400 '}${fs}px 'Noto Sans Devanagari', 'Inter', sans-serif`;
      ctx.fillStyle = e.color || '#18181B';
      ctx.textBaseline = 'top';
      ctx.textAlign = e.align || 'left';
      const lines = String(e.text || '').split('\n');
      const tx = e.align === 'center' ? x + ew / 2 : e.align === 'right' ? x + ew : x;
      lines.forEach((line, idx) => ctx.fillText(line, tx, y + idx * fs * 1.25));
    } else if (e.type === 'image' && e.dataUrl) {
      await new Promise((res) => {
        const img = new Image();
        img.onload = () => {
          ctx.drawImage(img, x, y, ew, eh);
          res();
        };
        img.onerror = res;
        img.src = e.dataUrl;
      });
    }
    ctx.restore();
  }
}

/**
 * Merge multiple external PDF file entries ({ bytes, range, name }) into a single Uint8Array.
 */
export async function mergeExternalFiles(items, onProgress) {
  const outDoc = await PDFDocument.create();
  outDoc.setCreator('PDF वर्ल्ड');

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const srcDoc = await PDFDocument.load(item.bytes, { ignoreEncryption: true });
    const indices = parsePageRange(item.range, srcDoc.getPageCount());
    if (indices.length > 0) {
      const copied = await outDoc.copyPages(srcDoc, indices);
      for (const p of copied) outDoc.addPage(p);
    }
    if (onProgress) onProgress(i + 1, items.length);
    await yieldToUI();
  }

  return await outDoc.save({ useObjectStreams: true });
}

/**
 * Generate a realistic 4-page sample PDF with selectable editable text blocks
 * so users can immediately try text editing, rearranging, resizing, compressing & merging!
 */
export async function createSamplePdfBytes() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const pagesData = [
    {
      badge: 'PAGE 01 / OVERVIEW',
      title: 'Welcome to PDF World Studio',
      subtitle: 'Fast, Private, High-Capacity PDF Editing Right in Your Browser',
      body: [
        'Click "Edit Text" in the toolbar above and click any line on this page',
        'to edit it directly! You can change words, font size, color, and alignment.',
        '',
        'Key Capabilities:',
        '1. Add thousands of pages (1 to 5,000+) into a single PDF smoothly.',
        '2. Rearrange, rotate, duplicate, extract, or bulk-delete pages.',
        '3. Edit existing PDF text or add new Hindi & English text anywhere.',
        '4. Compress heavy PDFs with instant before/after size comparison.',
        '5. Resize pages to A4, A3, A5, Letter, Legal, or Custom dimensions.',
        '6. Merge 2 or more PDF files with optional custom page ranges.',
      ],
      accent: rgb(0.85, 0.22, 0.16),
    },
    {
      badge: 'PAGE 02 / INVOICE SAMPLE',
      title: 'Project Proposal & Estimate',
      subtitle: 'Client: Bharat Digital Solutions   |   Ref: PW-2026-042',
      body: [
        'Item Description                     Qty        Rate        Amount',
        '------------------------------------------------------------------',
        'Design System & UI Layout             1       $1,200      $1,200',
        'High-Capacity Virtual Grid Engine     1       $1,800      $1,800',
        'Text Editing & Unicode Export         1       $1,500      $1,500',
        'Compression & Resizer Module          1         $900        $900',
        '------------------------------------------------------------------',
        'Total Payable Amount:                                     $5,400',
        '',
        'Tip: Try editing the amount or client name with the Edit Text tool!',
      ],
      accent: rgb(0.11, 0.31, 0.85),
    },
    {
      badge: 'PAGE 03 / NOTES & CHECKLIST',
      title: 'Team Meeting Summary',
      subtitle: 'Date: December 29, 2026   |   Location: New Delhi Studio',
      body: [
        'Agenda Items Discussed:',
        '- Finalize release checklist for PDF World v1.0',
        '- Verify smooth scrolling with 1,000+ pages in Organize mode',
        '- Confirm Devanagari text rendering exports cleanly to PDF',
        '- Review compression presets (Low, Medium, High, Lossless)',
        '',
        'Next Steps:',
        'Use the Organize tab to drag this page to Position 1 or rotate it.',
      ],
      accent: rgb(0.08, 0.5, 0.24),
    },
    {
      badge: 'PAGE 04 / ARCHIVE',
      title: 'Document Ready for Export',
      subtitle: '100% Client-Side Processing — Zero Server Uploads',
      body: [
        'Every edit, merge, resize, and compression runs privately on your device.',
        'When finished, click the red Download button in the top-right corner',
        'to save your updated PDF file immediately.',
        '',
        'Need more pages? Click "+ New Page" or "Bulk Add" to insert up to',
        '5,000 blank, ruled, grid, or dotted pages in one click!',
      ],
      accent: rgb(0.6, 0.28, 0.08),
    },
  ];

  for (const data of pagesData) {
    const p = doc.addPage([PAGE_SIZES.A4.w, PAGE_SIZES.A4.h]);
    const { width, height } = p.getSize();

    // Header band
    p.drawRectangle({ x: 0, y: height - 10, width, height: 10, color: data.accent });
    p.drawText(data.badge, { x: 48, y: height - 58, size: 10, font: bold, color: data.accent });
    p.drawText(data.title, { x: 48, y: height - 98, size: 24, font: bold, color: rgb(0.09, 0.09, 0.11) });
    p.drawText(data.subtitle, { x: 48, y: height - 122, size: 11.5, font, color: rgb(0.36, 0.36, 0.41) });

    p.drawLine({
      start: { x: 48, y: height - 140 },
      end: { x: width - 48, y: height - 140 },
      thickness: 1,
      color: rgb(0.86, 0.86, 0.88),
    });

    let y = height - 180;
    for (const line of data.body) {
      if (line) {
        p.drawText(line, { x: 48, y, size: 12, font, color: rgb(0.16, 0.16, 0.19) });
      }
      y -= 24;
    }

    // Subtle footer card
    p.drawRectangle({
      x: 48,
      y: 62,
      width: width - 96,
      height: 54,
      color: rgb(0.96, 0.96, 0.95),
      borderColor: rgb(0.86, 0.86, 0.88),
      borderWidth: 1,
    });
    p.drawText('PDF World Sample Document  —  Editable Vector Text', {
      x: 66,
      y: 84,
      size: 11,
      font: bold,
      color: rgb(0.3, 0.3, 0.34),
    });
  }

  return await doc.save();
}
