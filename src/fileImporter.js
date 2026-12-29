import { loadPdfBytes } from './pdfEngine.js';
import { convertImagesToPdf, convertComicArchiveToPdf, convertTextToPdf } from './converter.js';
import { PAGE_SIZES, yieldToUI } from './utils.js';

const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|bmp|svg|avif)$/i;
const COMIC_EXT_RE = /\.(cbr|cbz)$/i;
const TEXT_EXT_RE = /\.(txt|md|markdown|csv|tsv|log|json|xml|html?|css|js|mjs|ts|py|java|c|cpp|h|ini|ya?ml)$/i;

export const BROWSE_ACCEPT =
  '.pdf,.jpg,.jpeg,.png,.webp,.gif,.bmp,.svg,.avif,.txt,.md,.csv,.log,.json,.xml,.html,.cbr,.cbz,application/pdf,image/*,text/*';

export function detectFileKind(file) {
  const name = (file.name || '').toLowerCase();
  const type = (file.type || '').toLowerCase();
  if (type === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  if (type.startsWith('image/') || IMAGE_EXT_RE.test(name)) return 'image';
  if (COMIC_EXT_RE.test(name)) return 'comic';
  if (type.startsWith('text/') || type === 'application/json' || type === 'application/xml' || TEXT_EXT_RE.test(name)) {
    return 'text';
  }
  return 'unknown';
}

export function getFileBadge(kind, name = '') {
  if (kind === 'pdf') return 'PDF';
  if (kind === 'image') return (name.split('.').pop() || 'IMG').toUpperCase().slice(0, 4);
  if (kind === 'comic') return (name.split('.').pop() || 'CBZ').toUpperCase().slice(0, 4);
  if (kind === 'text') return (name.split('.').pop() || 'TXT').toUpperCase().slice(0, 4);
  return 'FILE';
}

/**
 * Convert an image File (including SVG, GIF, BMP, AVIF, WebP, JPG, PNG)
 * into clean PNG/JPEG bytes that pdf-lib embeds reliably.
 */
async function normalizeImageFile(file) {
  const mime = (file.type || '').toLowerCase();
  const lower = (file.name || '').toLowerCase();
  const isNativeJpg = mime === 'image/jpeg' || lower.endsWith('.jpg') || lower.endsWith('.jpeg');
  const isNativePng = mime === 'image/png' || lower.endsWith('.png');

  if (isNativeJpg || isNativePng) {
    return {
      name: file.name,
      bytes: new Uint8Array(await file.arrayBuffer()),
      mime: isNativeJpg ? 'image/jpeg' : 'image/png',
    };
  }

  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    const w = img.naturalWidth || 800;
    const h = img.naturalHeight || 600;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
    return {
      name: file.name,
      bytes: new Uint8Array(await blob.arrayBuffer()),
      mime: 'image/png',
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Convert any array of local Files (PDF, JPG, PNG, WebP, GIF, BMP, SVG, TXT, MD, CSV, CBR, CBZ, etc.)
 * into PDF page descriptors so they can be combined into ONE single PDF!
 *
 * Returns { descriptors, skippedFiles, firstName }
 */
export async function importFilesAsPageDescriptors(
  files,
  { pageSize = 'A4', orientation = 'auto', margin = 12 } = {},
  onProgress
) {
  const list = Array.from(files || []);
  const descriptors = [];
  const skippedFiles = [];
  let firstName = '';

  const textPagePreset = PAGE_SIZES[pageSize] ? pageSize : 'A4';

  for (let i = 0; i < list.length; i++) {
    const file = list[i];
    if (!firstName) firstName = file.name;
    const kind = detectFileKind(file);

    try {
      if (kind === 'pdf') {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const loaded = await loadPdfBytes(bytes, file.name, (done, tot) => {
          onProgress?.(`${file.name}`, i + done / Math.max(1, tot), list.length);
        });
        descriptors.push(...loaded.descriptors);
      } else if (kind === 'image') {
        const norm = await normalizeImageFile(file);
        const pdfBytes = await convertImagesToPdf([norm], {
          pageSize,
          orientation,
          margin: pageSize === 'fit' ? 0 : margin,
        });
        const loaded = await loadPdfBytes(pdfBytes, file.name);
        descriptors.push(...loaded.descriptors);
      } else if (kind === 'comic') {
        const res = await convertComicArchiveToPdf(file, {
          pageSize,
          orientation,
          margin: pageSize === 'fit' ? 0 : margin,
        });
        const loaded = await loadPdfBytes(res.bytes, file.name);
        descriptors.push(...loaded.descriptors);
      } else if (kind === 'text') {
        const content = await file.text();
        const pdfBytes = await convertTextToPdf(content || ' ', {
          pageSize: textPagePreset,
          fontSize: 12.5,
          margin: 42,
        });
        const loaded = await loadPdfBytes(pdfBytes, file.name);
        descriptors.push(...loaded.descriptors);
      } else {
        skippedFiles.push(file.name);
      }
    } catch (err) {
      console.error(`Failed to import ${file.name}:`, err);
      skippedFiles.push(file.name);
    }

    onProgress?.(file.name, i + 1, list.length);
    await yieldToUI();
  }

  return { descriptors, skippedFiles, firstName };
}
