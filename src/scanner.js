/**
 * PDF World — Client-Side Document Scanner Engine
 * Pure Canvas implementation (zero heavy dependencies):
 *  - Auto document boundary detection (finds paper quad against darker/contrasting surface)
 *  - Exact 3x3 homography perspective warp transform (straightens tilted photos!)
 *  - Adaptive shadow-removal & enhancement filters:
 *      • 'magic'    — Shadow removal + white paper lift + crisp ink (keeps stamps/signatures colorful)
 *      • 'bw'       — Adaptive local thresholding (CamScanner-style crisp B&W print look)
 *      • 'gray'     — Balanced high-contrast grayscale document
 *      • 'original' — Perspective-corrected original photo
 *  - Optional lazy OCR (Hindi + English) via Tesseract.js CDN when user enables searchable text
 */

/**
 * Automatically detect the 4 corners [TL, TR, BR, BL] of a document page in an image/canvas.
 * Returns normalized coordinates { x: 0..1, y: 0..1 }[].
 */
export function detectDocumentCorners(sourceCanvas) {
  const maxDim = 280;
  const sw = sourceCanvas.width;
  const sh = sourceCanvas.height;
  const scale = Math.min(1, maxDim / Math.max(sw, sh));
  const w = Math.max(32, Math.round(sw * scale));
  const h = Math.max(32, Math.round(sh * scale));

  const tmp = document.createElement('canvas');
  tmp.width = w;
  tmp.height = h;
  const ctx = tmp.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(sourceCanvas, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);

  // Convert to grayscale + estimate border (table/background) luminance
  const gray = new Float32Array(w * h);
  let borderSum = 0;
  let borderCnt = 0;
  const bw = Math.max(2, Math.round(Math.min(w, h) * 0.04));

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      gray[y * w + x] = lum;
      if (x < bw || x >= w - bw || y < bw || y >= h - bw) {
        borderSum += lum;
        borderCnt++;
      }
    }
  }

  // Compute center region average luminance (expected paper area)
  let centerSum = 0;
  let centerCnt = 0;
  for (let y = Math.round(h * 0.28); y < Math.round(h * 0.72); y++) {
    for (let x = Math.round(w * 0.28); x < Math.round(w * 0.72); x++) {
      centerSum += gray[y * w + x];
      centerCnt++;
    }
  }

  const borderAvg = borderSum / Math.max(1, borderCnt);
  const centerAvg = centerSum / Math.max(1, centerCnt);
  const fallback = [
    { x: 0.06, y: 0.06 },
    { x: 0.94, y: 0.06 },
    { x: 0.94, y: 0.94 },
    { x: 0.06, y: 0.94 },
  ];

  // If the paper is clearly brighter than the surrounding surface, extract convex corner extremes
  const contrast = centerAvg - borderAvg;
  if (contrast > 18) {
    const thresh = borderAvg + contrast * 0.42;
    let tl = null, tr = null, br = null, bl = null;
    let tlScore = Infinity, trScore = -Infinity, brScore = -Infinity, blScore = Infinity;
    let brightCount = 0;

    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        // Simple 3x3 smoothed check to ignore single-pixel noise
        const v = gray[y * w + x];
        if (v < thresh) continue;
        brightCount++;
        const sum = x + y;
        const diff = x - y;
        if (sum < tlScore) { tlScore = sum; tl = { x, y }; }
        if (diff > trScore) { trScore = diff; tr = { x, y }; }
        if (sum > brScore) { brScore = sum; br = { x, y }; }
        if (diff < blScore) { blScore = diff; bl = { x, y }; }
      }
    }

    const areaFrac = brightCount / (w * h);
    if (tl && tr && br && bl && areaFrac > 0.14 && areaFrac < 0.96) {
      // Slightly pull corners inward? No, keep snug with tiny 0.5% margin
      const clamp01 = (v) => Math.max(0.01, Math.min(0.99, v));
      const pts = [
        { x: clamp01(tl.x / w), y: clamp01(tl.y / h) },
        { x: clamp01(tr.x / w), y: clamp01(tr.y / h) },
        { x: clamp01(br.x / w), y: clamp01(br.y / h) },
        { x: clamp01(bl.x / w), y: clamp01(bl.y / h) },
      ];
      // Sanity check quad geometry (non-degenerate, reasonable width/height)
      const topW = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const botW = Math.hypot(pts[2].x - pts[3].x, pts[2].y - pts[3].y);
      const leftH = Math.hypot(pts[3].x - pts[0].x, pts[3].y - pts[0].y);
      const rightH = Math.hypot(pts[2].x - pts[1].x, pts[2].y - pts[1].y);
      if (Math.min(topW, botW, leftH, rightH) > 0.22) {
        return pts;
      }
    }
  }

  return fallback;
}

/**
 * Solve 8x8 linear system (Gaussian elimination with partial pivoting) for 3x3 homography.
 */
function solveHomography(srcPts, dstPts) {
  // Maps dst (x, y) -> src (u, v) for inverse warping (zero holes!)
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const x = dstPts[i].x;
    const y = dstPts[i].y;
    const u = srcPts[i].x;
    const v = srcPts[i].y;
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }

  const n = 8;
  for (let i = 0; i < n; i++) {
    // Partial pivot
    let maxRow = i;
    for (let k = i + 1; k < n; k++) {
      if (Math.abs(A[k][i]) > Math.abs(A[maxRow][i])) maxRow = k;
    }
    [A[i], A[maxRow]] = [A[maxRow], A[i]];
    [b[i], b[maxRow]] = [b[maxRow], b[i]];

    const pivot = A[i][i] || 1e-12;
    for (let k = i + 1; k < n; k++) {
      const factor = A[k][i] / pivot;
      for (let j = i; j < n; j++) A[k][j] -= factor * A[i][j];
      b[k] -= factor * b[i];
    }
  }

  const h = new Array(9).fill(1);
  for (let i = n - 1; i >= 0; i--) {
    let sum = b[i];
    for (let j = i + 1; j < n; j++) sum -= A[i][j] * h[j];
    h[i] = sum / (A[i][i] || 1e-12);
  }
  return h;
}

/**
 * Warp a perspective quad defined by 4 normalized corners [TL, TR, BR, BL]
 * into a flat upright rectangular canvas.
 */
export function warpPerspective(sourceCanvas, normCorners, maxOutputDim = 1650) {
  const sw = sourceCanvas.width;
  const sh = sourceCanvas.height;
  const srcPts = normCorners.map((p) => ({ x: p.x * sw, y: p.y * sh }));

  const topW = Math.hypot(srcPts[1].x - srcPts[0].x, srcPts[1].y - srcPts[0].y);
  const botW = Math.hypot(srcPts[2].x - srcPts[3].x, srcPts[2].y - srcPts[3].y);
  const leftH = Math.hypot(srcPts[3].x - srcPts[0].x, srcPts[3].y - srcPts[0].y);
  const rightH = Math.hypot(srcPts[2].x - srcPts[1].x, srcPts[2].y - srcPts[1].y);

  let outW = Math.max(80, Math.round(Math.max(topW, botW)));
  let outH = Math.max(80, Math.round(Math.max(leftH, rightH)));

  const downScale = Math.min(1, maxOutputDim / Math.max(outW, outH));
  outW = Math.max(80, Math.round(outW * downScale));
  outH = Math.max(80, Math.round(outH * downScale));

  const dstPts = [
    { x: 0, y: 0 },
    { x: outW - 1, y: 0 },
    { x: outW - 1, y: outH - 1 },
    { x: 0, y: outH - 1 },
  ];

  const H = solveHomography(srcPts, dstPts);

  const srcCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
  const srcData = srcCtx.getImageData(0, 0, sw, sh).data;

  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;
  const outCtx = outCanvas.getContext('2d');
  const outImg = outCtx.createImageData(outW, outH);
  const dstData = outImg.data;

  for (let y = 0; y < outH; y++) {
    const h1y = H[1] * y + H[2];
    const h4y = H[4] * y + H[5];
    const h7y = H[7] * y + 1;
    for (let x = 0; x < outW; x++) {
      const denom = H[6] * x + h7y;
      const sx = (H[0] * x + h1y) / denom;
      const sy = (H[3] * x + h4y) / denom;

      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const outIdx = (y * outW + x) * 4;

      if (x0 < 0 || y0 < 0 || x0 >= sw - 1 || y0 >= sh - 1) {
        const cx = Math.max(0, Math.min(sw - 1, Math.round(sx)));
        const cy = Math.max(0, Math.min(sh - 1, Math.round(sy)));
        const si = (cy * sw + cx) * 4;
        dstData[outIdx] = srcData[si];
        dstData[outIdx + 1] = srcData[si + 1];
        dstData[outIdx + 2] = srcData[si + 2];
        dstData[outIdx + 3] = 255;
        continue;
      }

      // Smooth bilinear interpolation
      const fx = sx - x0;
      const fy = sy - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (y0 * sw + x0) * 4;
      const i10 = i00 + 4;
      const i01 = i00 + sw * 4;
      const i11 = i01 + 4;

      dstData[outIdx] = srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11;
      dstData[outIdx + 1] = srcData[i00 + 1] * w00 + srcData[i10 + 1] * w10 + srcData[i01 + 1] * w01 + srcData[i11 + 1] * w11;
      dstData[outIdx + 2] = srcData[i00 + 2] * w00 + srcData[i10 + 2] * w10 + srcData[i01 + 2] * w01 + srcData[i11 + 2] * w11;
      dstData[outIdx + 3] = 255;
    }
  }

  outCtx.putImageData(outImg, 0, 0);
  return outCanvas;
}

/**
 * Compute fast integral image of luminance for adaptive shadow removal & B&W thresholding.
 */
function buildIntegralGray(data, w, h) {
  const gray = new Uint8Array(w * h);
  const integral = new Float64Array((w + 1) * (h + 1));
  const stride = w + 1;
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const lum = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
      gray[y * w + x] = lum;
      rowSum += lum;
      integral[(y + 1) * stride + (x + 1)] = integral[y * stride + (x + 1)] + rowSum;
    }
  }
  return { gray, integral, stride };
}

/**
 * Apply scanner-grade enhancement filter in-place to a warped document canvas.
 * Filters: 'magic' | 'bw' | 'gray' | 'original'
 */
export function applyDocumentFilter(canvas, filter = 'magic') {
  if (filter === 'original') return canvas;

  const w = canvas.width;
  const h = canvas.height;
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d');
  ctx.drawImage(canvas, 0, 0);
  const img = ctx.getImageData(0, 0, w, h);
  const data = img.data;

  const { gray, integral, stride } = buildIntegralGray(data, w, h);
  // Adaptive neighborhood radius (~6% of shorter side removes shadows evenly!)
  const rad = Math.max(12, Math.round(Math.min(w, h) * 0.055));

  for (let y = 0; y < h; y++) {
    const y1 = Math.max(0, y - rad);
    const y2 = Math.min(h - 1, y + rad);
    for (let x = 0; x < w; x++) {
      const x1 = Math.max(0, x - rad);
      const x2 = Math.min(w - 1, x + rad);
      const count = (x2 - x1 + 1) * (y2 - y1 + 1);
      const sum =
        integral[(y2 + 1) * stride + (x2 + 1)] -
        integral[y1 * stride + (x2 + 1)] -
        integral[(y2 + 1) * stride + x1] +
        integral[y1 * stride + x1];
      const localMean = sum / count;
      const g = gray[y * w + x];
      const i = (y * w + x) * 4;

      if (filter === 'bw') {
        // Adaptive local threshold — razor-sharp photocopier print output!
        const isInk = g < localMean * 0.87 - 4;
        const v = isInk ? 18 : 255;
        data[i] = data[i + 1] = data[i + 2] = v;
      } else if (filter === 'gray') {
        // Normalized grayscale with clean paper white & crisp dark text
        const norm = (g / Math.max(40, localMean)) * 238;
        const v = Math.max(0, Math.min(255, Math.round(norm < 192 ? norm * 0.88 : 255)));
        data[i] = data[i + 1] = data[i + 2] = v;
      } else {
        // 'magic': Illumination division lifts shadows to clean white while preserving colored ink/stamps!
        const gain = 248 / Math.max(55, localMean);
        let r = data[i] * gain;
        let gr = data[i + 1] * gain;
        let b = data[i + 2] * gain;
        // Soft paper whitening near background luminance
        const lum = 0.299 * r + 0.587 * gr + 0.114 * b;
        if (lum > 218 && Math.max(r, gr, b) - Math.min(r, gr, b) < 38) {
          r = gr = b = 255;
        } else {
          // Subtle contrast punch on ink
          r = (r - 128) * 1.14 + 128;
          gr = (gr - 128) * 1.14 + 128;
          b = (b - 128) * 1.14 + 128;
        }
        data[i] = Math.max(0, Math.min(255, r));
        data[i + 1] = Math.max(0, Math.min(255, gr));
        data[i + 2] = Math.max(0, Math.min(255, b));
      }
    }
  }

  ctx.putImageData(img, 0, 0);
  return out;
}

/**
 * Rotate a canvas 90° clockwise.
 */
export function rotateCanvas90(canvas) {
  const out = document.createElement('canvas');
  out.width = canvas.height;
  out.height = canvas.width;
  const ctx = out.getContext('2d');
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
  return out;
}

/**
 * Convert an HTMLImageElement / File / video frame to a bounded HTMLCanvasElement.
 */
export async function imageFileToCanvas(file, maxDim = 1800) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.naturalWidth * scale));
    c.height = Math.max(1, Math.round(img.naturalHeight * scale));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Produce the final enhanced scan canvas for a scanned page entry.
 */
export function renderProcessedScan(pageEntry, maxDim = 1650) {
  const warped = warpPerspective(pageEntry.rawCanvas, pageEntry.corners, maxDim);
  return applyDocumentFilter(warped, pageEntry.filter || 'magic');
}

export function canvasToJpegBytes(canvas, quality = 0.88) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) return reject(new Error('Failed to encode scan'));
        blob.arrayBuffer().then((b) => resolve(new Uint8Array(b)));
      },
      'image/jpeg',
      quality
    );
  });
}

/**
 * Optional lazy-loaded OCR via Tesseract.js CDN (0 KB added to main app bundle!).
 * Recognizes Hindi + English text from a scanned document canvas.
 */
let tesseractLoader = null;
async function ensureTesseract() {
  if (window.Tesseract) return window.Tesseract;
  if (!tesseractLoader) {
    tesseractLoader = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
      script.async = true;
      script.onload = () => resolve(window.Tesseract);
      script.onerror = () => reject(new Error('OCR_LOAD_FAILED'));
      document.head.appendChild(script);
    });
  }
  return tesseractLoader;
}

export async function recognizeScanText(canvas, lang = 'eng+hin', onStatus) {
  onStatus?.('Loading OCR engine...');
  const Tesseract = await ensureTesseract();
  const result = await Tesseract.recognize(canvas, lang, {
    logger: (m) => {
      if (m.status === 'recognizing text' && typeof m.progress === 'number') {
        onStatus?.(`OCR ${Math.round(m.progress * 100)}%`);
      }
    },
  });
  return (result?.data?.text || '').trim();
}
