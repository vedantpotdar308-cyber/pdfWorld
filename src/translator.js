import { extractPageTextItems, renderPageToCanvas, getEffectivePageSize } from './pdfEngine.js';
import { uid, clamp, sampleCanvasBgColor, yieldToUI } from './utils.js';

export const TRANSLATE_LANGS = [
  { code: 'hi', name: 'हिंदी (Hindi)' },
  { code: 'en', name: 'English' },
  { code: 'mr', name: 'मराठी (Marathi)' },
  { code: 'gu', name: 'ગુજરાતી (Gujarati)' },
  { code: 'bn', name: 'বাংলা (Bengali)' },
  { code: 'ta', name: 'தமிழ் (Tamil)' },
  { code: 'te', name: 'తెలుగు (Telugu)' },
  { code: 'kn', name: 'ಕನ್ನಡ (Kannada)' },
  { code: 'ml', name: 'മലയാളം (Malayalam)' },
  { code: 'pa', name: 'ਪੰਜਾਬੀ (Punjabi)' },
  { code: 'ur', name: 'اردو (Urdu)' },
  { code: 'es', name: 'Español (Spanish)' },
  { code: 'fr', name: 'Français (French)' },
  { code: 'de', name: 'Deutsch (German)' },
  { code: 'ar', name: 'العربية (Arabic)' },
  { code: 'zh-CN', name: '中文 (Chinese)' },
  { code: 'ja', name: '日本語 (Japanese)' },
  { code: 'ko', name: '한국어 (Korean)' },
  { code: 'ru', name: 'Русский (Russian)' },
  { code: 'pt', name: 'Português (Portuguese)' },
];

const translationCache = new Map();

function cacheKey(src, tgt, text) {
  return `${src}|${tgt}|${text.trim()}`;
}

/**
 * Translate a single string using free CORS-friendly Google GTX endpoint,
 * with automatic fallback to MyMemory API.
 */
async function translateSingle(text, sourceLang = 'auto', targetLang = 'hi') {
  const clean = text.trim();
  if (!clean) return '';
  // Skip pure numbers/symbols/lines
  if (!/[\p{L}]/u.test(clean)) return text;

  const key = cacheKey(sourceLang, targetLang, clean);
  if (translationCache.has(key)) return translationCache.get(key);

  // Provider 1: Google Translate GTX (fast, supports Devanagari/auto-detect)
  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(
      sourceLang
    )}&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(clean)}`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      const translated = Array.isArray(data?.[0])
        ? data[0].map((part) => part?.[0] || '').join('').trim()
        : '';
      if (translated) {
        translationCache.set(key, translated);
        return translated;
      }
    }
  } catch {
    // Fallback to MyMemory below
  }

  // Provider 2: MyMemory free translation API
  try {
    const sl = sourceLang === 'auto' ? 'en' : sourceLang;
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(clean)}&langpair=${encodeURIComponent(
      sl
    )}|${encodeURIComponent(targetLang)}`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      const translated = data?.responseData?.translatedText?.trim();
      if (translated && !translated.toUpperCase().includes('QUERY LENGTH LIMIT')) {
        translationCache.set(key, translated);
        return translated;
      }
    }
  } catch {
    // Keep original text if offline/blocked
  }

  return text;
}

/**
 * Batch-translate an array of strings quickly (reduces HTTP requests 10x!).
 */
async function translateBatch(texts, sourceLang, targetLang, isCancelled) {
  const results = new Array(texts.length);
  const sep = '\n###PW###\n';
  const uncachedIndices = [];

  for (let i = 0; i < texts.length; i++) {
    const clean = texts[i].trim();
    if (!clean || !/[\p{L}]/u.test(clean)) {
      results[i] = texts[i];
      continue;
    }
    const key = cacheKey(sourceLang, targetLang, clean);
    if (translationCache.has(key)) {
      results[i] = translationCache.get(key);
    } else {
      uncachedIndices.push(i);
    }
  }

  // Send chunks of ~12 lines / <= 1800 chars together
  let cursor = 0;
  while (cursor < uncachedIndices.length) {
    if (isCancelled?.()) throw new Error('CANCELLED');
    const chunkIdxs = [];
    let len = 0;
    while (cursor < uncachedIndices.length && chunkIdxs.length < 12) {
      const idx = uncachedIndices[cursor];
      const tLen = texts[idx].trim().length;
      if (chunkIdxs.length > 0 && len + tLen + sep.length > 1700) break;
      chunkIdxs.push(idx);
      len += tLen + sep.length;
      cursor++;
    }

    const joined = chunkIdxs.map((i) => texts[i].trim()).join(sep);
    let split = null;
    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(
        sourceLang
      )}&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(joined)}`;
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        const full = Array.isArray(data?.[0]) ? data[0].map((p) => p?.[0] || '').join('') : '';
        const parts = full.split(/\s*###\s*PW\s*###\s*/i);
        if (parts.length === chunkIdxs.length) {
          split = parts;
        }
      }
    } catch {
      split = null;
    }

    if (split) {
      for (let j = 0; j < chunkIdxs.length; j++) {
        const idx = chunkIdxs[j];
        const tr = split[j].trim() || texts[idx];
        results[idx] = tr;
        translationCache.set(cacheKey(sourceLang, targetLang, texts[idx].trim()), tr);
      }
    } else {
      // Safe per-line fallback if delimiter count differed
      for (const idx of chunkIdxs) {
        if (isCancelled?.()) throw new Error('CANCELLED');
        results[idx] = await translateSingle(texts[idx], sourceLang, targetLang);
      }
    }
    await yieldToUI();
  }

  return results;
}

/**
 * Compute optimal font size so translated text fits cleanly inside the original box width.
 */
function fitFontSize(text, origFontSize, boxWidthPt, measureCtx) {
  let fs = clamp(origFontSize || 11, 7, 64);
  const minFs = Math.max(6.5, fs * 0.56);
  while (fs > minFs) {
    measureCtx.font = `400 ${fs}px 'Noto Sans Devanagari', 'Inter', sans-serif`;
    if (measureCtx.measureText(text).width <= boxWidthPt * 1.08) break;
    fs -= 0.7;
  }
  return Math.max(6.5, Math.round(fs * 2) / 2);
}

/**
 * Translate selected PDF pages while preserving exact page layout, colors & positions ("as-is").
 * Returns an array of { pageIndex, items: [{ edit, original, translated }] }
 */
export async function translatePdfPages(
  descriptors,
  indices,
  { sourceLang = 'auto', targetLang = 'hi' },
  onProgress,
  isCancelled
) {
  const measureCanvas = document.createElement('canvas');
  const measureCtx = measureCanvas.getContext('2d');
  const pageResults = [];

  for (let i = 0; i < indices.length; i++) {
    if (isCancelled?.()) throw new Error('CANCELLED');
    const pageIndex = indices[i];
    const desc = descriptors[pageIndex];
    const textItems = await extractPageTextItems(desc);

    if (!textItems.length) {
      pageResults.push({ pageIndex, items: [] });
      if (onProgress) onProgress(i + 1, indices.length);
      continue;
    }

    // Render page at small scale once to sample accurate surrounding background color per line
    const eff = getEffectivePageSize(desc);
    const bgCanvas = document.createElement('canvas');
    await renderPageToCanvas(desc, bgCanvas, 520, 1);

    const originals = textItems.map((it) => it.str);
    const translatedList = await translateBatch(originals, sourceLang, targetLang, isCancelled);

    const built = textItems.map((it, idx) => {
      const translated = translatedList[idx] ?? it.str;
      const bgHex = sampleCanvasBgColor(
        bgCanvas,
        it.nx * bgCanvas.width,
        it.ny * bgCanvas.height,
        it.nw * bgCanvas.width,
        it.nh * bgCanvas.height
      );
      const boxWidthPt = Math.max(it.nw * eff.width, (1 - it.nx - 0.04) * eff.width * 0.85);
      const maxSingleLineW = Math.max(it.nw * eff.width, Math.min(eff.width * (0.94 - it.nx), it.nw * eff.width * 1.18));
      const fittedFs = fitFontSize(translated, it.fontSize, maxSingleLineW, measureCtx);

      // Compute clean dark/light text contrast against sampled background
      const r = parseInt(bgHex.slice(1, 3), 16) || 255;
      const g = parseInt(bgHex.slice(3, 5), 16) || 255;
      const b = parseInt(bgHex.slice(5, 7), 16) || 255;
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      const textColor = luma < 128 ? '#FFFFFF' : '#18181B';

      const edit = {
        id: uid('tr'),
        type: 'text',
        nx: it.nx,
        ny: it.ny,
        nw: clamp(maxSingleLineW / eff.width, it.nw, Math.max(it.nw, 0.96 - it.nx)),
        nh: Math.max(it.nh, (fittedFs * 1.32) / eff.height),
        text: translated,
        fontSize: fittedFs,
        color: textColor,
        bgColor: bgHex,
        pdfFont: 'sans',
        bold: (it.fontSize || 11) >= 16,
        italic: false,
        align: 'left',
        opacity: 1,
        coverRect: {
          nx: it.nx,
          ny: it.ny,
          nw: it.nw,
          nh: it.nh,
        },
        originalText: it.str,
        pageWidthPt: eff.width,
        boxWidthPt,
      };

      return { original: it.str, translated, edit };
    });

    pageResults.push({ pageIndex, items: built });
    if (onProgress) onProgress(i + 1, indices.length);
    await yieldToUI();
  }

  return pageResults;
}
