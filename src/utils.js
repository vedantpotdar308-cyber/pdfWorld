let idCounter = 1;
export function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${(idCounter++).toString(36)}`;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, i);
  return `${value.toFixed(i === 0 ? 0 : value >= 100 ? 0 : 1)} ${units[i]}`;
}

export function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

// Parse page range strings like "1-5, 8, 12-20" into sorted unique 0-based indices
export function parsePageRange(input, maxPages) {
  if (!input || !input.trim()) {
    return Array.from({ length: maxPages }, (_, i) => i);
  }
  const result = new Set();
  const parts = input.split(/[,;\s]+/).filter(Boolean);
  for (const part of parts) {
    const match = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (match) {
      let a = parseInt(match[1], 10);
      let b = parseInt(match[2], 10);
      if (a > b) [a, b] = [b, a];
      for (let i = Math.max(1, a); i <= Math.min(maxPages, b); i++) {
        result.add(i - 1);
      }
    } else if (/^\d+$/.test(part)) {
      const n = parseInt(part, 10);
      if (n >= 1 && n <= maxPages) result.add(n - 1);
    }
  }
  return Array.from(result).sort((a, b) => a - b);
}

// Standard PDF page sizes in points (1 pt = 1/72 inch)
export const PAGE_SIZES = {
  A4: { label: 'A4 (210 × 297 mm)', w: 595.28, h: 841.89 },
  A3: { label: 'A3 (297 × 420 mm)', w: 841.89, h: 1190.55 },
  A5: { label: 'A5 (148 × 210 mm)', w: 419.53, h: 595.28 },
  Letter: { label: 'Letter (8.5 × 11 in)', w: 612, h: 792 },
  Legal: { label: 'Legal (8.5 × 14 in)', w: 612, h: 1008 },
  Tabloid: { label: 'Tabloid (11 × 17 in)', w: 792, h: 1224 },
  Square: { label: 'Square (1:1)', w: 612, h: 612 },
  Custom: { label: 'Custom', w: 595.28, h: 841.89 },
};

export const UNIT_TO_PT = {
  pt: 1,
  in: 72,
  cm: 72 / 2.54,
  mm: 72 / 25.4,
};

export function ptToUnit(pt, unit = 'mm') {
  return +(pt / (UNIT_TO_PT[unit] || 1)).toFixed(unit === 'pt' ? 0 : 1);
}

export function unitToPt(val, unit = 'mm') {
  return Math.max(36, Number(val) * (UNIT_TO_PT[unit] || 1));
}

export function hexToRgbNorm(hex) {
  const clean = (hex || '#000000').replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.padEnd(6, '0');
  const n = parseInt(full, 16);
  return {
    r: ((n >> 16) & 255) / 255,
    g: ((n >> 8) & 255) / 255,
    b: (n & 255) / 255,
  };
}

// Detect if text contains only basic ASCII/WinAnsi safe characters
export function isWinAnsiSafe(text) {
  // Standard PDF WinAnsi safe printable subset (basic ASCII + common punctuation)
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 13 || code === 9) continue;
    if (code < 32 || code > 126) {
      // Allow a few common symbols like bullet, en/em dash, smart quotes, degree, copyright
      const ok = [0x2022, 0x2013, 0x2014, 0x2018, 0x2019, 0x201c, 0x201d, 0x00b0, 0x00a9, 0x00ae, 0x20ac, 0x00d7, 0x00f7];
      if (!ok.includes(code)) return false;
    }
  }
  return true;
}

export function downloadBytes(bytes, filename) {
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.endsWith('.pdf') ? filename : `${filename}.pdf`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1000);
}

export function yieldToUI() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function sampleCanvasBgColor(canvas, x, y, w, h) {
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const cw = canvas.width;
    const ch = canvas.height;
    const pts = [
      [clamp(Math.round(x - 3), 0, cw - 1), clamp(Math.round(y + h / 2), 0, ch - 1)],
      [clamp(Math.round(x + w + 3), 0, cw - 1), clamp(Math.round(y + h / 2), 0, ch - 1)],
      [clamp(Math.round(x + w / 2), 0, cw - 1), clamp(Math.round(y - 3), 0, ch - 1)],
      [clamp(Math.round(x + w / 2), 0, cw - 1), clamp(Math.round(y + h + 3), 0, ch - 1)],
    ];
    let r = 0, g = 0, b = 0;
    for (const [px, py] of pts) {
      const d = ctx.getImageData(px, py, 1, 1).data;
      r += d[0];
      g += d[1];
      b += d[2];
    }
    const toHex = (n) => Math.round(n / pts.length).toString(16).padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
  } catch {
    return '#FFFFFF';
  }
}

export function debounce(fn, wait = 100) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}
