import { getLang, t } from './i18n.js';
import { icons } from './icons.js';
import { downloadBytes, PAGE_SIZES, clamp, yieldToUI } from './utils.js';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { loadPdfBytes } from './pdfEngine.js';
import {
  detectDocumentCorners,
  renderProcessedScan,
  rotateCanvas90,
  imageFileToCanvas,
  canvasToJpegBytes,
  recognizeScanText,
} from './scanner.js';

/**
 * Interactive Camera Document Scanner Modal:
 *  - Live rear camera preview (getUserMedia) + native mobile camera/photo fallback
 *  - Auto document edge detection + interactive 4-corner perspective crop handles
 *  - Enhancement filters: Magic Scan (shadow removal), B&W print, Grayscale, Original
 *  - Multi-page scan queue + optional Hindi+English OCR (searchable PDF text!)
 *  - Back to Main Menu button right in header
 */
export function showScannerModal({ hasActiveDoc, onAddScannedPages, onBackToMenu, showProgress, hideProgress, toast }) {
  const hi = getLang() === 'hi';
  const scannedPages = []; // { rawCanvas, corners, filter, thumbUrl }
  let activeIdx = 0;
  let viewMode = 'camera'; // 'camera' | 'review'
  let reviewMode = 'enhanced'; // 'crop' | 'enhanced'
  let mediaStream = null;
  let cameraError = '';

  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="modal-backdrop" id="active-modal-backdrop">
      <div class="modal modal-lg scanner-modal" role="dialog" aria-modal="true">
        <div class="modal-header">
          <div style="display:flex;align-items:center;gap:10px;min-width:0;">
            <button type="button" class="btn btn-sm btn-subtle" id="sc-back-btn" title="${hi ? 'मुख्य मेनू' : 'Main Menu'}">
              ${icons.arrowLeft(15)}<span>${hi ? 'मेनू' : 'Menu'}</span>
            </button>
            <div style="min-width:0;">
              <h2>${hi ? 'कैमरा डॉक्यूमेंट स्कैनर' : 'Camera Document Scanner'}</h2>
              <p>${hi ? 'ऑटो एज डिटेक्ट • परफेक्ट डॉक्यूमेंट एन्हांसमेंट • OCR' : 'Auto edge detect • Perspective flatten • Optional OCR'}</p>
            </div>
          </div>
          <button type="button" class="btn btn-icon btn-ghost" id="sc-close-x" aria-label="${t('close')}">${icons.x(18)}</button>
        </div>
        <div class="modal-body" id="sc-body" style="padding:14px 16px;"></div>
        <div class="modal-footer" id="sc-footer"></div>
      </div>
    </div>
  `;

  const stopCamera = () => {
    if (mediaStream) {
      mediaStream.getTracks().forEach((tr) => tr.stop());
      mediaStream = null;
    }
  };

  const cleanup = () => {
    stopCamera();
    for (const p of scannedPages) {
      if (p.thumbUrl) URL.revokeObjectURL(p.thumbUrl);
    }
    document.removeEventListener('keydown', onEsc);
  };

  const close = () => {
    cleanup();
    root.innerHTML = '';
  };

  const onEsc = (e) => {
    if (e.key === 'Escape') close();
  };
  document.addEventListener('keydown', onEsc);

  root.querySelector('#sc-close-x').addEventListener('click', close);
  root.querySelector('#sc-back-btn').addEventListener('click', () => {
    close();
    onBackToMenu?.();
  });
  root.querySelector('#active-modal-backdrop').addEventListener('click', (e) => {
    if (e.target.id === 'active-modal-backdrop') close();
  });

  const bodyEl = root.querySelector('#sc-body');
  const footerEl = root.querySelector('#sc-footer');

  async function updateThumb(entry) {
    if (entry.thumbUrl) URL.revokeObjectURL(entry.thumbUrl);
    const preview = renderProcessedScan(entry, 240);
    entry.thumbUrl = await new Promise((res) => {
      preview.toBlob((b) => res(b ? URL.createObjectURL(b) : ''), 'image/jpeg', 0.72);
    });
  }

  async function addCapturedCanvas(rawCanvas) {
    const corners = detectDocumentCorners(rawCanvas);
    const entry = {
      rawCanvas,
      corners,
      filter: 'magic', // Auto enhanced document!
      thumbUrl: '',
    };
    await updateThumb(entry);
    scannedPages.push(entry);
    activeIdx = scannedPages.length - 1;
    toast?.(hi ? `पेज ${scannedPages.length} स्कैन हुआ!` : `Page ${scannedPages.length} captured!`, 'ok');
  }

  async function startCamera() {
    cameraError = '';
    if (!navigator.mediaDevices?.getUserMedia) {
      cameraError = hi
        ? 'इस ब्राउज़र में लाइव कैमरा उपलब्ध नहीं है — नीचे "कैमरा / फ़ोटो चुनें" बटन दबाएं।'
        : 'Live camera preview is unavailable here — tap "Camera / Photo" below.';
      return;
    }
    try {
      stopCamera();
      mediaStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      });
    } catch {
      cameraError = hi
        ? 'कैमरा अनुमति नहीं मिली या डिवाइस पर कैमरा नहीं है। नीचे "फ़ोटो चुनें / फ़ोन कैमरा" उपयोग करें।'
        : 'Camera permission denied or no camera found. Use "Photo / Phone Camera" below.';
    }
  }

  async function renderCameraView() {
    viewMode = 'camera';
    bodyEl.innerHTML = `
      <div class="scanner-stage" id="sc-cam-stage">
        <video id="sc-video" autoplay playsinline muted class="scanner-video"></video>
        <div class="scanner-guide-frame"><span></span><span></span><span></span><span></span></div>
        <div class="scanner-cam-fallback" id="sc-cam-fallback" style="display:none;">
          <div style="color:var(--accent);margin-bottom:8px;">${icons.camera(36)}</div>
          <p id="sc-cam-err" style="margin:0 0 12px;max-width:340px;font-size:13px;color:#e4e4e7;"></p>
          <button type="button" class="btn btn-primary" id="sc-fb-pick">${icons.camera(16)} ${hi ? 'फ़ोन कैमरा / फ़ोटो चुनें' : 'Phone Camera / Choose Photo'}</button>
        </div>
      </div>

      <div class="scanner-controls-bar">
        <button type="button" class="btn btn-secondary btn-sm" id="sc-upload-btn">
          ${icons.image(15)}<span>${hi ? 'फ़ोटो चुनें' : 'Photo'}</span>
        </button>
        <button type="button" class="scanner-shutter" id="sc-shutter" title="${hi ? 'फ़ोटो लें' : 'Capture'}">
          <span></span>
        </button>
        <button type="button" class="btn btn-secondary btn-sm" id="sc-review-btn" ${scannedPages.length ? '' : 'disabled'}>
          ${icons.check(15)}<span>${hi ? `देखें (${scannedPages.length})` : `Review (${scannedPages.length})`}</span>
        </button>
      </div>
      <input type="file" id="sc-native-input" accept="image/*" capture="environment" multiple hidden />
      <input type="file" id="sc-gallery-input" accept="image/*" multiple hidden />
    `;

    footerEl.innerHTML = `
      <button type="button" class="btn btn-secondary" id="sc-ft-menu">${icons.arrowLeft(15)} ${hi ? 'मुख्य मेनू' : 'Main Menu'}</button>
      <button type="button" class="btn btn-primary" id="sc-ft-done" ${scannedPages.length ? '' : 'disabled'}>
        ${icons.scan(15)} ${hi ? `स्कैन देखें (${scannedPages.length})` : `Enhance & Export (${scannedPages.length})`}
      </button>
    `;

    footerEl.querySelector('#sc-ft-menu').addEventListener('click', () => {
      close();
      onBackToMenu?.();
    });
    footerEl.querySelector('#sc-ft-done').addEventListener('click', () => {
      if (scannedPages.length) {
        stopCamera();
        reviewMode = 'enhanced';
        renderReviewView();
      }
    });

    const nativeInput = bodyEl.querySelector('#sc-native-input');
    const galleryInput = bodyEl.querySelector('#sc-gallery-input');
    const handlePhotoFiles = async (files) => {
      const list = Array.from(files || []).filter((f) => f.type.startsWith('image/'));
      if (!list.length) return;
      showProgress?.(hi ? 'डॉक्यूमेंट पहचाना जा रहा है...' : 'Detecting document edges...', 0, list.length);
      for (let i = 0; i < list.length; i++) {
        const c = await imageFileToCanvas(list[i], 1800);
        await addCapturedCanvas(c);
        showProgress?.(hi ? 'डॉक्यूमेंट पहचाना जा रहा है...' : 'Detecting document edges...', i + 1, list.length);
        await yieldToUI();
      }
      hideProgress?.();
      stopCamera();
      reviewMode = 'enhanced';
      renderReviewView();
    };

    nativeInput.addEventListener('change', () => handlePhotoFiles(nativeInput.files));
    galleryInput.addEventListener('change', () => handlePhotoFiles(galleryInput.files));
    bodyEl.querySelector('#sc-upload-btn').addEventListener('click', () => galleryInput.click());
    bodyEl.querySelector('#sc-review-btn').addEventListener('click', () => {
      if (scannedPages.length) {
        stopCamera();
        reviewMode = 'enhanced';
        renderReviewView();
      }
    });

    const videoEl = bodyEl.querySelector('#sc-video');
    const fallbackEl = bodyEl.querySelector('#sc-cam-fallback');
    const shutterBtn = bodyEl.querySelector('#sc-shutter');

    await startCamera();
    if (!bodyEl.isConnected) return;

    if (mediaStream) {
      videoEl.srcObject = mediaStream;
      shutterBtn.addEventListener('click', async () => {
        if (!videoEl.videoWidth) return;
        const raw = document.createElement('canvas');
        const maxDim = 1800;
        const s = Math.min(1, maxDim / Math.max(videoEl.videoWidth, videoEl.videoHeight));
        raw.width = Math.round(videoEl.videoWidth * s);
        raw.height = Math.round(videoEl.videoHeight * s);
        raw.getContext('2d').drawImage(videoEl, 0, 0, raw.width, raw.height);
        await addCapturedCanvas(raw);
        renderCameraView();
      });
    } else {
      videoEl.style.display = 'none';
      bodyEl.querySelector('.scanner-guide-frame').style.display = 'none';
      fallbackEl.style.display = 'flex';
      bodyEl.querySelector('#sc-cam-err').textContent = cameraError;
      bodyEl.querySelector('#sc-fb-pick').addEventListener('click', () => nativeInput.click());
      shutterBtn.addEventListener('click', () => nativeInput.click());
    }
  }

  function renderReviewView() {
    viewMode = 'review';
    const entry = scannedPages[activeIdx];
    if (!entry) return renderCameraView();

    bodyEl.innerHTML = `
      <div class="scanner-top-bar">
        <div class="mode-switch">
          <button type="button" class="mode-tab${reviewMode === 'enhanced' ? ' active' : ''}" data-rmode="enhanced">
            ${icons.sparkles(14)}<span>${hi ? 'परफेक्ट प्रीव्यू' : 'Enhanced'}</span>
          </button>
          <button type="button" class="mode-tab${reviewMode === 'crop' ? ' active' : ''}" data-rmode="crop">
            ${icons.scan(14)}<span>${hi ? 'क्रॉप सुधारें' : 'Adjust Crop'}</span>
          </button>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button type="button" class="btn btn-sm btn-subtle" id="sc-auto-crop" title="${hi ? 'ऑटो डिटेक्ट' : 'Auto Detect'}">
            ${icons.scan(14)}<span>${hi ? 'ऑटो' : 'Auto'}</span>
          </button>
          <button type="button" class="btn btn-sm btn-subtle" id="sc-rotate" title="Rotate 90°">
            ${icons.rotateCw(14)}<span>90°</span>
          </button>
          <button type="button" class="btn btn-sm btn-danger" id="sc-del-pg" title="${t('delete')}">
            ${icons.trash(14)}
          </button>
        </div>
      </div>

      <div class="scanner-review-stage" id="sc-review-stage">
        <div class="scanner-canvas-wrap" id="sc-canvas-wrap">
          <canvas id="sc-preview-canvas"></canvas>
          <svg class="scanner-crop-svg" id="sc-crop-svg" style="display:none;"></svg>
        </div>
      </div>

      <div class="chip-row" style="justify-content:center;">
        ${[
          { id: 'magic', label: hi ? 'मैजिक स्कैन' : 'Magic Scan' },
          { id: 'bw', label: hi ? 'B&W डॉक्यूमेंट' : 'B&W Crisp' },
          { id: 'gray', label: hi ? 'ग्रेस्केल' : 'Grayscale' },
          { id: 'original', label: hi ? 'ओरिजिनल' : 'Original' },
        ]
          .map(
            (f) =>
              `<button type="button" class="chip${entry.filter === f.id ? ' active' : ''}" data-filter="${f.id}">${f.label}</button>`
          )
          .join('')}
      </div>

      <div class="scanner-thumbs-strip" id="sc-thumbs-strip">
        ${scannedPages
          .map(
            (p, idx) => `
            <button type="button" class="scanner-mini-thumb${idx === activeIdx ? ' active' : ''}" data-spg="${idx}">
              <img src="${p.thumbUrl}" alt="Page ${idx + 1}" />
              <span>${idx + 1}</span>
            </button>`
          )
          .join('')}
        <button type="button" class="scanner-mini-add" id="sc-add-more" title="${hi ? 'और पेज स्कैन करें' : 'Scan more'}">
          ${icons.camera(18)}
          <span>+ ${hi ? 'जोड़ें' : 'Add'}</span>
        </button>
      </div>

      <label class="check-row" style="justify-content:center;font-size:12.5px;">
        <input type="checkbox" id="sc-ocr-chk" />
        <span>${hi ? 'OCR टेक्स्ट पहचान जोड़ें (हिंदी + English — Searchable PDF)' : 'Run OCR text recognition (Hindi + English searchable PDF)'}</span>
      </label>
    `;

    footerEl.innerHTML = `
      <button type="button" class="btn btn-secondary" id="sc-ft-backcam">${icons.camera(15)} ${hi ? 'कैमरा' : 'Camera'}</button>
      <button type="button" class="btn btn-secondary" id="sc-ft-dl">${icons.download(15)} ${hi ? 'PDF डाउनलोड करें' : 'Download PDF'}</button>
      <button type="button" class="btn btn-primary" id="sc-ft-apply">
        ${icons.check(15)} ${hasActiveDoc ? (hi ? 'PDF में जोड़ें' : 'Add to PDF') : (hi ? 'PDF बनाएं' : 'Create PDF')}
      </button>
    `;

    const canvasWrap = bodyEl.querySelector('#sc-canvas-wrap');
    const previewCanvas = bodyEl.querySelector('#sc-preview-canvas');
    const cropSvg = bodyEl.querySelector('#sc-crop-svg');

    const drawReviewCanvas = () => {
      // Remove existing crop handles
      canvasWrap.querySelectorAll('.scanner-corner-handle').forEach((n) => n.remove());

      if (reviewMode === 'crop') {
        const src = entry.rawCanvas;
        const maxW = Math.min(540, (bodyEl.clientWidth || 560) - 24);
        const maxH = 330;
        const s = Math.min(maxW / src.width, maxH / src.height);
        const dw = Math.max(120, Math.round(src.width * s));
        const dh = Math.max(120, Math.round(src.height * s));
        previewCanvas.width = src.width;
        previewCanvas.height = src.height;
        previewCanvas.style.width = `${dw}px`;
        previewCanvas.style.height = `${dh}px`;
        previewCanvas.getContext('2d').drawImage(src, 0, 0);

        cropSvg.style.display = 'block';
        cropSvg.setAttribute('viewBox', `0 0 ${dw} ${dh}`);
        cropSvg.style.width = `${dw}px`;
        cropSvg.style.height = `${dh}px`;

        const updateQuad = () => {
          const ptsStr = entry.corners.map((p) => `${(p.x * dw).toFixed(1)},${(p.y * dh).toFixed(1)}`).join(' ');
          cropSvg.innerHTML = `<polygon points="${ptsStr}" fill="rgba(217,56,41,0.14)" stroke="#D93829" stroke-width="2.5" />`;
        };
        updateQuad();

        entry.corners.forEach((pt, idx) => {
          const handle = document.createElement('div');
          handle.className = 'scanner-corner-handle';
          handle.style.left = `${pt.x * dw}px`;
          handle.style.top = `${pt.y * dh}px`;

          const onDown = (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            const onMove = (e) => {
              const r = previewCanvas.getBoundingClientRect();
              pt.x = clamp((e.clientX - r.left) / r.width, 0.01, 0.99);
              pt.y = clamp((e.clientY - r.top) / r.height, 0.01, 0.99);
              handle.style.left = `${pt.x * dw}px`;
              handle.style.top = `${pt.y * dh}px`;
              updateQuad();
            };
            const onUp = async () => {
              window.removeEventListener('pointermove', onMove);
              window.removeEventListener('pointerup', onUp);
              await updateThumb(entry);
              const img = bodyEl.querySelector(`[data-spg="${activeIdx}"] img`);
              if (img) img.src = entry.thumbUrl;
            };
            window.addEventListener('pointermove', onMove);
            window.addEventListener('pointerup', onUp);
          };

          handle.addEventListener('pointerdown', onDown);
          canvasWrap.appendChild(handle);
        });
      } else {
        cropSvg.style.display = 'none';
        const out = renderProcessedScan(entry, 1100);
        const maxW = Math.min(540, (bodyEl.clientWidth || 560) - 24);
        const maxH = 330;
        const s = Math.min(maxW / out.width, maxH / out.height);
        const dw = Math.max(120, Math.round(out.width * s));
        const dh = Math.max(120, Math.round(out.height * s));
        previewCanvas.width = out.width;
        previewCanvas.height = out.height;
        previewCanvas.style.width = `${dw}px`;
        previewCanvas.style.height = `${dh}px`;
        previewCanvas.getContext('2d').drawImage(out, 0, 0);
      }
    };

    drawReviewCanvas();

    bodyEl.querySelectorAll('[data-rmode]').forEach((b) => {
      b.addEventListener('click', () => {
        reviewMode = b.dataset.rmode;
        bodyEl.querySelectorAll('[data-rmode]').forEach((x) => x.classList.toggle('active', x === b));
        drawReviewCanvas();
      });
    });

    bodyEl.querySelectorAll('[data-filter]').forEach((chip) => {
      chip.addEventListener('click', async () => {
        entry.filter = chip.dataset.filter;
        reviewMode = 'enhanced';
        bodyEl.querySelectorAll('[data-filter]').forEach((c) => c.classList.toggle('active', c === chip));
        bodyEl.querySelectorAll('[data-rmode]').forEach((x) => x.classList.toggle('active', x.dataset.rmode === 'enhanced'));
        drawReviewCanvas();
        await updateThumb(entry);
        const img = bodyEl.querySelector(`[data-spg="${activeIdx}"] img`);
        if (img) img.src = entry.thumbUrl;
      });
    });

    bodyEl.querySelector('#sc-auto-crop').addEventListener('click', async () => {
      entry.corners = detectDocumentCorners(entry.rawCanvas);
      await updateThumb(entry);
      renderReviewView();
      toast?.(hi ? 'डॉक्यूमेंट के किनारे अपने-आप सेट हुए!' : 'Document corners auto-detected!', 'ok');
    });

    bodyEl.querySelector('#sc-rotate').addEventListener('click', async () => {
      entry.rawCanvas = rotateCanvas90(entry.rawCanvas);
      entry.corners = entry.corners.map((p) => ({ x: 1 - p.y, y: p.x }));
      // Re-order rotated corners [TL, TR, BR, BL]
      entry.corners = [entry.corners[3], entry.corners[0], entry.corners[1], entry.corners[2]];
      await updateThumb(entry);
      renderReviewView();
    });

    bodyEl.querySelector('#sc-del-pg').addEventListener('click', () => {
      if (entry.thumbUrl) URL.revokeObjectURL(entry.thumbUrl);
      scannedPages.splice(activeIdx, 1);
      activeIdx = Math.max(0, activeIdx - 1);
      if (!scannedPages.length) renderCameraView();
      else renderReviewView();
    });

    bodyEl.querySelectorAll('[data-spg]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeIdx = Number(btn.dataset.spg);
        renderReviewView();
      });
    });

    bodyEl.querySelector('#sc-add-more').addEventListener('click', () => renderCameraView());
    footerEl.querySelector('#sc-ft-backcam').addEventListener('click', () => renderCameraView());

    const buildScannedPdf = async (runOcr) => {
      const pdfDoc = await PDFDocument.create();
      pdfDoc.setCreator('PDF World');
      const font = runOcr ? await pdfDoc.embedFont(StandardFonts.Helvetica) : null;
      const ocrTexts = [];

      showProgress?.(hi ? 'परफेक्ट PDF तैयार हो रहा है...' : 'Creating scanned PDF...', 0, scannedPages.length);
      for (let i = 0; i < scannedPages.length; i++) {
        const p = scannedPages[i];
        const processed = renderProcessedScan(p, 1650);
        const jpgBytes = await canvasToJpegBytes(processed, 0.88);
        const jpg = await pdfDoc.embedJpg(jpgBytes);

        // Fit nicely onto A4 matching orientation
        const isLand = processed.width > processed.height;
        const pw = isLand ? PAGE_SIZES.A4.h : PAGE_SIZES.A4.w;
        const ph = isLand ? PAGE_SIZES.A4.w : PAGE_SIZES.A4.h;
        const pad = 12;
        const s = Math.min((pw - pad * 2) / processed.width, (ph - pad * 2) / processed.height);
        const dw = processed.width * s;
        const dh = processed.height * s;
        const pdfPage = pdfDoc.addPage([pw, ph]);
        pdfPage.drawImage(jpg, {
          x: (pw - dw) / 2,
          y: (ph - dh) / 2,
          width: dw,
          height: dh,
        });

        if (runOcr) {
          try {
            const text = await recognizeScanText(processed, 'eng+hin', (st) => {
              showProgress?.(`${hi ? 'पेज' : 'Page'} ${i + 1}: ${st}`, i, scannedPages.length);
            });
            if (text) {
              ocrTexts.push(`=== Page ${i + 1} ===\n${text}`);
              // Embed subtle searchable ASCII text layer behind/at bottom if WinAnsi safe
              const cleanAscii = text.replace(/[^\x20-\x7E\n]/g, ' ').trim();
              if (cleanAscii && font) {
                pdfPage.drawText(cleanAscii.slice(0, 1200), {
                  x: 16,
                  y: 16,
                  size: 4,
                  font,
                  color: rgb(1, 1, 1),
                  opacity: 0.01,
                  maxWidth: pw - 32,
                });
              }
            }
          } catch {
            toast?.(hi ? 'OCR लोड नहीं हो सका — स्कैन PDF सुरक्षित है।' : 'OCR unavailable offline — scan PDF saved cleanly.', 'error');
          }
        }

        showProgress?.(hi ? 'परफेक्ट PDF तैयार हो रहा है...' : 'Creating scanned PDF...', i + 1, scannedPages.length);
        await yieldToUI();
      }

      const bytes = await pdfDoc.save({ useObjectStreams: true });
      return { bytes, ocrText: ocrTexts.join('\n\n') };
    };

    footerEl.querySelector('#sc-ft-dl').addEventListener('click', async () => {
      const runOcr = bodyEl.querySelector('#sc-ocr-chk')?.checked || false;
      try {
        const { bytes, ocrText } = await buildScannedPdf(runOcr);
        hideProgress?.();
        downloadBytes(bytes, 'scanned-pdf-world.pdf');
        if (ocrText) {
          navigator.clipboard?.writeText(ocrText).catch(() => {});
          toast?.(hi ? 'स्कैन PDF डाउनलोड हुआ व OCR टेक्स्ट कॉपी किया गया!' : 'Scan PDF downloaded & OCR text copied!', 'ok');
        } else {
          toast?.(t('doneToast'), 'ok');
        }
      } catch (err) {
        hideProgress?.();
        console.error(err);
        toast?.(hi ? 'स्कैन PDF बनाने में त्रुटि।' : 'Failed to build scanned PDF.', 'error');
      }
    });

    footerEl.querySelector('#sc-ft-apply').addEventListener('click', async () => {
      const runOcr = bodyEl.querySelector('#sc-ocr-chk')?.checked || false;
      try {
        const { bytes, ocrText } = await buildScannedPdf(runOcr);
        const loaded = await loadPdfBytes(bytes, 'scanned-document.pdf');
        hideProgress?.();
        if (ocrText) {
          navigator.clipboard?.writeText(ocrText).catch(() => {});
        }
        onAddScannedPages(loaded.descriptors, 'scanned-document.pdf');
        toast?.(hi ? `${loaded.pageCount} स्कैन पेज जोड़े गए!` : `Added ${loaded.pageCount} scanned page(s)!`, 'ok');
        close();
      } catch (err) {
        hideProgress?.();
        console.error(err);
        toast?.(hi ? 'स्कैन PDF बनाने में त्रुटि।' : 'Failed to build scanned PDF.', 'error');
      }
    });
  }

  renderCameraView();
}
