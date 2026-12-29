import { t, getLang } from './i18n.js';
import { icons } from './icons.js';
import { parsePageRange, formatBytes, downloadBytes, escapeHtml, PAGE_SIZES } from './utils.js';
import { loadPdfBytes, exportDocument } from './pdfEngine.js';
import {
  convertPdfToImages,
  convertPdfToComicArchive,
  convertImagesToPdf,
  convertComicArchiveToPdf,
  convertPdfToText,
  convertTextToPdf,
  triggerBlobDownload,
} from './converter.js';
import { TRANSLATE_LANGS, translatePdfPages } from './translator.js';

let extraBackToMenu = null;
export function setExtraBackToMenuHandler(fn) {
  extraBackToMenu = fn;
}

function openModalShell(title, subtitle, bodyHtml, footerHtml, extraClass = '') {
  const hi = getLang() === 'hi';
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="modal-backdrop" id="active-modal-backdrop">
      <div class="modal ${extraClass}" role="dialog" aria-modal="true">
        <div class="modal-header">
          <div style="display:flex;align-items:center;gap:10px;min-width:0;">
            <button type="button" class="btn btn-sm btn-subtle modal-back-btn" id="modal-back-menu" title="${hi ? 'मुख्य मेनू पर वापस जाएं' : 'Back to Main Menu'}">
              ${icons.arrowLeft(15)}<span>${hi ? 'मेनू' : 'Menu'}</span>
            </button>
            <div style="min-width:0;">
              <h2>${title}</h2>
              ${subtitle ? `<p>${subtitle}</p>` : ''}
            </div>
          </div>
          <button type="button" class="btn btn-icon btn-ghost" id="modal-close-x" aria-label="${t('close')}">${icons.x(18)}</button>
        </div>
        <div class="modal-body">${bodyHtml}</div>
        <div class="modal-footer">${footerHtml}</div>
      </div>
    </div>
  `;
  const close = () => {
    root.innerHTML = '';
    document.removeEventListener('keydown', onEsc);
  };
  const onEsc = (e) => {
    if (e.key === 'Escape') close();
  };
  document.addEventListener('keydown', onEsc);
  root.querySelector('#modal-close-x').addEventListener('click', close);
  root.querySelector('#modal-back-menu').addEventListener('click', () => {
    close();
    extraBackToMenu?.();
  });
  root.querySelector('#active-modal-backdrop').addEventListener('click', (e) => {
    if (e.target.id === 'active-modal-backdrop') close();
  });
  return { modal: root.querySelector('.modal'), close };
}

/**
 * 1. Layout-Preserving PDF Translator Modal ("As-Is" translation)
 */
export function showTranslateModal({
  pages,
  activeIndex,
  selectedIds,
  docName,
  onApplyTranslations,
  onLoadTranslatedDoc,
  showProgress,
  hideProgress,
  toast,
}) {
  let workingPages = pages;
  let workingName = docName;
  let translatedResults = null; // [{ pageIndex, items: [{ original, translated, edit }] }]
  let cancelled = false;
  const hi = getLang() === 'hi';

  const hasDoc = workingPages.length > 0;
  const langOptions = (selected) =>
    TRANSLATE_LANGS.map((l) => `<option value="${l.code}"${l.code === selected ? ' selected' : ''}>${l.name}</option>`).join('');

  const body = `
    ${!hasDoc ? `
      <div class="merge-drop" id="tr-upload-drop">
        <div style="color:var(--accent);margin-bottom:4px;">${icons.upload(22)}</div>
        <div style="font-weight:600;font-size:13.5px;">${hi ? 'ट्रांसलेट करने के लिए PDF चुनें' : 'Choose a PDF to translate'}</div>
        <div style="font-size:12px;color:var(--ink-muted);margin-top:2px;" id="tr-file-label">${hi ? 'या सीधे यहां ड्रॉप करें' : 'or drop it right here'}</div>
        <input type="file" id="tr-file-input" accept=".pdf,application/pdf" hidden />
      </div>
    ` : `
      <div class="info-note">
        ${hi
          ? `डॉक्यूमेंट: <strong>${escapeHtml(workingName)}</strong> (${workingPages.length} पेज) — मूल लेआउट, रंग और जगह सुरक्षित रखते हुए टेक्स्ट अनुवाद किया जाएगा।`
          : `Document: <strong>${escapeHtml(workingName)}</strong> (${workingPages.length} pages) — text will be replaced in place while keeping layout and colors as-is.`}
      </div>
    `}
    <div class="field-row">
      <div class="field">
        <label>${t('sourceLang')}</label>
        <select class="select" id="tr-src">
          <option value="auto" selected>${t('autoDetect')}</option>
          ${langOptions('')}
        </select>
      </div>
      <div class="field">
        <label>${t('targetLang')}</label>
        <select class="select" id="tr-tgt">
          ${langOptions(hi ? 'hi' : 'en')}
        </select>
      </div>
    </div>
    <div class="field-row">
      <div class="field">
        <label>${t('scopeLabel')}</label>
        <select class="select" id="tr-scope">
          <option value="all">${t('scopeAll')}${hasDoc ? ` (${workingPages.length})` : ''}</option>
          ${hasDoc ? `<option value="current">${hi ? 'वर्तमान पेज' : 'Current Page'} (#${activeIndex + 1})</option>` : ''}
          ${selectedIds?.size > 0 ? `<option value="selected">${t('scopeSelected')} (${selectedIds.size})</option>` : ''}
          <option value="range">${t('scopeRange')}</option>
        </select>
      </div>
      <div class="field" id="tr-range-wrap" style="display:none;">
        <label>${t('rangePlaceholder')}</label>
        <input type="text" class="input mono" id="tr-range" placeholder="1-5" />
      </div>
    </div>
    <div id="tr-preview-area"></div>
  `;

  const footer = `
    <button type="button" class="btn btn-secondary" id="tr-cancel">${t('cancel')}</button>
    <button type="button" class="btn btn-secondary" id="tr-apply" style="display:none;">${t('translateApply')}</button>
    <button type="button" class="btn btn-secondary" id="tr-dl" style="display:none;">${icons.download(15)} ${t('translateDownload')}</button>
    <button type="button" class="btn btn-primary" id="tr-run">${icons.languages(15)} ${t('translateRun')}</button>
  `;

  const { modal, close } = openModalShell(t('translateTitle'), t('translateSub'), body, footer, 'modal-lg');
  const scopeEl = modal.querySelector('#tr-scope');
  const rangeWrap = modal.querySelector('#tr-range-wrap');
  const previewArea = modal.querySelector('#tr-preview-area');
  const applyBtn = modal.querySelector('#tr-apply');
  const dlBtn = modal.querySelector('#tr-dl');

  scopeEl.addEventListener('change', () => {
    rangeWrap.style.display = scopeEl.value === 'range' ? 'flex' : 'none';
  });

  // Standalone file picker when opened from welcome screen
  const dropEl = modal.querySelector('#tr-upload-drop');
  const fileInput = modal.querySelector('#tr-file-input');
  if (dropEl && fileInput) {
    const handleFile = async (file) => {
      if (!file) return;
      try {
        showProgress(t('loadingPdf'), 0, 1);
        const bytes = new Uint8Array(await file.arrayBuffer());
        const loaded = await loadPdfBytes(bytes, file.name);
        hideProgress();
        workingPages = loaded.descriptors;
        workingName = file.name;
        modal.querySelector('#tr-file-label').innerHTML = `<strong>${escapeHtml(file.name)}</strong> (${loaded.pageCount}p)`;
        scopeEl.options[0].textContent = `${t('scopeAll')} (${loaded.pageCount})`;
      } catch {
        hideProgress();
        toast('Could not read PDF file', 'error');
      }
    };
    dropEl.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => handleFile(fileInput.files?.[0]));
    dropEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropEl.classList.add('dragover');
    });
    dropEl.addEventListener('dragleave', () => dropEl.classList.remove('dragover'));
    dropEl.addEventListener('drop', (e) => {
      e.preventDefault();
      dropEl.classList.remove('dragover');
      handleFile(e.dataTransfer.files?.[0]);
    });
  }

  modal.querySelector('#tr-cancel').addEventListener('click', () => {
    cancelled = true;
    close();
  });

  modal.querySelector('#tr-run').addEventListener('click', async () => {
    if (!workingPages.length) {
      toast(t('noDocToast'), 'error');
      return;
    }
    let indices = workingPages.map((_, i) => i);
    if (scopeEl.value === 'current') indices = [activeIndex];
    else if (scopeEl.value === 'selected') {
      indices = workingPages.map((p, i) => (selectedIds.has(p.id) ? i : -1)).filter((i) => i >= 0);
    } else if (scopeEl.value === 'range') {
      indices = parsePageRange(modal.querySelector('#tr-range').value, workingPages.length);
    }
    if (!indices.length) {
      toast(t('noSelectionToast'), 'error');
      return;
    }

    const sourceLang = modal.querySelector('#tr-src').value;
    const targetLang = modal.querySelector('#tr-tgt').value;
    cancelled = false;
    showProgress(t('translatingPdf'), 0, indices.length, () => (cancelled = true));

    try {
      const results = await translatePdfPages(
        workingPages,
        indices,
        { sourceLang, targetLang },
        (done, total) => showProgress(t('translatingPdf'), done, total, () => (cancelled = true)),
        () => cancelled
      );
      hideProgress();
      translatedResults = results;

      const totalLines = results.reduce((sum, r) => sum + r.items.length, 0);
      if (totalLines === 0) {
        previewArea.innerHTML = `<div class="warn-note">${t('noTextFound')}</div>`;
        return;
      }

      const rowsHtml = results
        .map((res) => {
          if (!res.items.length) return '';
          const header = `<div class="tr-page-badge">${hi ? `पेज ${res.pageIndex + 1}` : `Page ${res.pageIndex + 1}`} (${res.items.length})</div>`;
          const rows = res.items
            .slice(0, 60)
            .map(
              (it, idx) => `
              <div class="tr-preview-row">
                <div class="tr-orig">${escapeHtml(it.original)}</div>
                <input type="text" class="tr-edit-input" data-pg="${res.pageIndex}" data-idx="${idx}" value="${escapeHtml(it.translated)}" />
              </div>`
            )
            .join('');
          return header + rows;
        })
        .join('');

      previewArea.innerHTML = `
        <div style="font-size:12px;color:var(--ink-secondary);margin-bottom:4px;">
          ${hi
            ? `कुल <strong>${totalLines}</strong> टेक्स्ट लाइनें ट्रांसलेट हुईं — नीचे चाहें तो किसी भी लाइन को एडिट करें:`
            : `Translated <strong>${totalLines}</strong> lines — review or tweak any line below before applying:`}
        </div>
        <div class="tr-preview-list">${rowsHtml}</div>
      `;

      previewArea.querySelectorAll('.tr-edit-input').forEach((inp) => {
        inp.addEventListener('input', (e) => {
          const pg = Number(e.target.dataset.pg);
          const idx = Number(e.target.dataset.idx);
          const found = translatedResults.find((r) => r.pageIndex === pg);
          if (found?.items[idx]) {
            found.items[idx].translated = e.target.value;
            found.items[idx].edit.text = e.target.value;
          }
        });
      });

      applyBtn.style.display = 'inline-flex';
      dlBtn.style.display = 'inline-flex';
      toast(t('translatedToast', { n: results.length }), 'ok');
    } catch (err) {
      hideProgress();
      if (err?.message !== 'CANCELLED') {
        console.error(err);
        toast('Translation failed (check internet connection)', 'error');
      }
    }
  });

  const buildTranslatedClone = () =>
    workingPages.map((p, idx) => {
      const match = translatedResults.find((r) => r.pageIndex === idx);
      if (!match || !match.items.length) return p;
      return {
        ...p,
        edits: [...(p.edits || []), ...match.items.map((it) => it.edit)],
      };
    });

  applyBtn.addEventListener('click', () => {
    if (!translatedResults) return;
    if (hasDoc) {
      onApplyTranslations(translatedResults);
    } else {
      onLoadTranslatedDoc(buildTranslatedClone(), workingName);
    }
    toast(t('doneToast'), 'ok');
    close();
  });

  dlBtn.addEventListener('click', async () => {
    if (!translatedResults) return;
    const targetLang = modal.querySelector('#tr-tgt').value;
    const cloned = buildTranslatedClone();
    showProgress(t('exportingPdf'), 0, cloned.length);
    try {
      const bytes = await exportDocument(cloned, (d, tot) => showProgress(t('exportingPdf'), d, tot));
      hideProgress();
      const base = (workingName || 'document.pdf').replace(/\.pdf$/i, '');
      downloadBytes(bytes, `${base}-${targetLang}.pdf`);
      toast(t('doneToast'), 'ok');
    } catch (err) {
      hideProgress();
      console.error(err);
      toast('Export failed', 'error');
    }
  });
}

/**
 * 2. All-in-One File Converter Modal:
 *    PDF -> JPG | PDF -> PNG | PDF -> WebP | PDF -> CBZ/CBR
 *    JPG/PNG -> PDF | CBR/CBZ -> PDF | PDF -> TXT | TXT -> PDF
 */
export function showConvertModal({
  pages,
  activeIndex,
  selectedIds,
  docName,
  onOpenConvertedPdf,
  showProgress,
  hideProgress,
  toast,
  initialMode = 'pdf-to-jpg',
}) {
  const hi = getLang() === 'hi';
  let mode = initialMode;
  let imgQueue = []; // { name, bytes, mime, previewUrl }
  let comicFile = null;
  let cancelled = false;

  const modes = [
    { id: 'pdf-to-jpg', label: 'PDF → JPG', sub: hi ? 'इमेज / ZIP' : 'Image / ZIP' },
    { id: 'pdf-to-png', label: 'PDF → PNG', sub: hi ? 'शार्प लॉसलेस' : 'Lossless' },
    { id: 'pdf-to-webp', label: 'PDF → WebP', sub: hi ? 'छोटा साइज़' : 'Compact' },
    { id: 'pdf-to-cbz', label: 'PDF → CBZ/CBR', sub: hi ? 'कॉमिक आर्काइव' : 'Comic' },
    { id: 'img-to-pdf', label: 'JPG/PNG → PDF', sub: hi ? 'मल्टी-इमेज' : 'Multi-image' },
    { id: 'cbr-to-pdf', label: 'CBR/CBZ → PDF', sub: 'RAR / ZIP' },
    { id: 'pdf-to-txt', label: 'PDF → TXT', sub: hi ? 'टेक्स्ट निकालें' : 'Extract Text' },
    { id: 'txt-to-pdf', label: 'TXT → PDF', sub: hi ? 'हिंदी सपोर्ट' : 'Unicode PDF' },
  ];

  const body = `
    <div class="conv-grid" id="cv-tabs">
      ${modes
        .map(
          (m) => `
          <button type="button" class="conv-tab${m.id === mode ? ' active' : ''}" data-cmode="${m.id}">
            <span>${m.label}</span>
            <small>${m.sub}</small>
          </button>`
        )
        .join('')}
    </div>
    <div id="cv-panel" style="display:flex;flex-direction:column;gap:12px;"></div>
  `;

  const footer = `
    <button type="button" class="btn btn-secondary" id="cv-cancel">${t('cancel')}</button>
    <button type="button" class="btn btn-secondary" id="cv-open-ed" style="display:none;">${t('openInEditor')}</button>
    <button type="button" class="btn btn-primary" id="cv-run">${icons.convert(15)} ${hi ? 'कन्वर्ट करें' : 'Convert'}</button>
  `;

  const { modal, close } = openModalShell(t('convertTitle'), t('convertSub'), body, footer, 'modal-lg');
  const panelEl = modal.querySelector('#cv-panel');
  const openEdBtn = modal.querySelector('#cv-open-ed');
  const runBtn = modal.querySelector('#cv-run');

  const cleanupThumbs = () => {
    for (const it of imgQueue) {
      try {
        URL.revokeObjectURL(it.previewUrl);
      } catch {
        // ignore
      }
    }
  };

  const renderScopeRow = () => `
    <div class="field-row">
      <div class="field">
        <label>${t('scopeLabel')}</label>
        <select class="select" id="cv-scope">
          <option value="all">${t('scopeAll')} (${pages.length})</option>
          <option value="current">${hi ? 'वर्तमान पेज' : 'Current Page'} (#${activeIndex + 1})</option>
          ${selectedIds.size > 0 ? `<option value="selected">${t('scopeSelected')} (${selectedIds.size})</option>` : ''}
          <option value="range">${t('scopeRange')}</option>
        </select>
      </div>
      <div class="field" id="cv-range-wrap" style="display:none;">
        <label>${t('rangePlaceholder')}</label>
        <input type="text" class="input mono" id="cv-range" placeholder="1-10" />
      </div>
    </div>
  `;

  const getSelectedIndices = () => {
    const scopeEl = panelEl.querySelector('#cv-scope');
    if (!scopeEl) return [];
    if (scopeEl.value === 'current') return [activeIndex];
    if (scopeEl.value === 'selected') {
      return pages.map((p, i) => (selectedIds.has(p.id) ? i : -1)).filter((i) => i >= 0);
    }
    if (scopeEl.value === 'range') {
      return parsePageRange(panelEl.querySelector('#cv-range')?.value || '', pages.length);
    }
    return pages.map((_, i) => i);
  };

  const bindScopeToggle = () => {
    const scopeEl = panelEl.querySelector('#cv-scope');
    const rWrap = panelEl.querySelector('#cv-range-wrap');
    scopeEl?.addEventListener('change', () => {
      if (rWrap) rWrap.style.display = scopeEl.value === 'range' ? 'flex' : 'none';
    });
  };

  const renderPanel = () => {
    const isPdfOut = mode === 'img-to-pdf' || mode === 'cbr-to-pdf' || mode === 'txt-to-pdf';
    openEdBtn.style.display = isPdfOut ? 'inline-flex' : 'none';
    runBtn.innerHTML = `${icons.convert(15)} ${hi ? 'कन्वर्ट करें' : 'Convert'}`;

    if (mode === 'pdf-to-jpg' || mode === 'pdf-to-png' || mode === 'pdf-to-webp') {
      if (!pages.length) {
        panelEl.innerHTML = `<div class="warn-note">${t('noDocToast')}</div>`;
        return;
      }
      panelEl.innerHTML = `
        <div class="field-row">
          <div class="field">
            <label>${t('scaleLabel')}</label>
            <select class="select" id="cv-scale">
              <option value="1">1× (Standard / 72 DPI)</option>
              <option value="1.5" selected>1.5× (Crisp / 108 DPI)</option>
              <option value="2">2× (HD / 144 DPI)</option>
              <option value="3">3× (Print / 216 DPI)</option>
            </select>
          </div>
          ${mode !== 'pdf-to-png' ? `
            <div class="field">
              <label>${t('qualityLabel')}</label>
              <div class="range-row">
                <input type="range" id="cv-qual" min="0.5" max="0.98" step="0.02" value="0.88" />
                <span id="cv-qual-val">88%</span>
              </div>
            </div>
          ` : `<div class="field"><label>${t('formatLabel')}</label><div class="input" style="background:var(--bg-subtle);color:var(--ink-secondary);">PNG (Lossless)</div></div>`}
        </div>
        ${renderScopeRow()}
        <div class="info-note">
          ${hi ? '1 पेज होने पर सीधी इमेज डाउनलोड होगी; 2+ पेज होने पर सभी इमेज एक <strong>.zip</strong> फ़ाइल में मिलेंगी।' : 'Single page downloads directly as an image; multiple pages are bundled into a <strong>.zip</strong> archive.'}
        </div>
      `;
      bindScopeToggle();
      panelEl.querySelector('#cv-qual')?.addEventListener('input', (e) => {
        panelEl.querySelector('#cv-qual-val').textContent = `${Math.round(Number(e.target.value) * 100)}%`;
      });
      return;
    }

    if (mode === 'pdf-to-cbz') {
      if (!pages.length) {
        panelEl.innerHTML = `<div class="warn-note">${t('noDocToast')}</div>`;
        return;
      }
      panelEl.innerHTML = `
        <div class="field-row">
          <div class="field">
            <label>${t('formatLabel')}</label>
            <select class="select" id="cv-comic-ext">
              <option value="cbz" selected>.cbz (${hi ? 'अनुशंसित / Universal' : 'Recommended'})</option>
              <option value="cbr">.cbr (ZIP-compatible)</option>
            </select>
          </div>
          <div class="field">
            <label>${t('scaleLabel')}</label>
            <select class="select" id="cv-scale">
              <option value="1.25">1.25× (${hi ? 'छोटा' : 'Compact'})</option>
              <option value="1.6" selected>1.6× (${hi ? 'अनुशंसित' : 'Recommended'})</option>
              <option value="2.1">2.1× (HD)</option>
            </select>
          </div>
        </div>
        ${renderScopeRow()}
        <div class="info-note">${t('archiveExtNote')}</div>
      `;
      bindScopeToggle();
      return;
    }

    if (mode === 'img-to-pdf') {
      panelEl.innerHTML = `
        <div class="merge-drop" id="cv-img-drop">
          <div style="color:var(--accent);margin-bottom:4px;">${icons.image(22)}</div>
          <div style="font-weight:600;font-size:13.5px;">${hi ? 'JPG, PNG, या WebP इमेज चुनें' : 'Select JPG, PNG, or WebP images'}</div>
          <div style="font-size:12px;color:var(--ink-muted);margin-top:2px;">${hi ? 'एक साथ कई इमेज चुन सकते हैं' : 'Multi-select supported'}</div>
          <input type="file" id="cv-img-input" accept="image/jpeg,image/png,image/webp,image/gif,image/bmp" multiple hidden />
        </div>
        <div class="img-queue-list" id="cv-img-list"></div>
        <div class="field-row">
          <div class="field">
            <label>${t('presetLabel')}</label>
            <select class="select" id="cv-ps">
              <option value="fit" selected>${hi ? 'इमेज के बराबर (Fit Image)' : 'Match Image Size'}</option>
              <option value="A4">A4 (210 × 297 mm)</option>
              <option value="Letter">Letter (8.5 × 11 in)</option>
              <option value="A3">A3</option>
            </select>
          </div>
          <div class="field">
            <label>${t('orientationLabel')}</label>
            <select class="select" id="cv-orient">
              <option value="auto">${t('auto')}</option>
              <option value="portrait">${t('portrait')}</option>
              <option value="landscape">${t('landscape')}</option>
            </select>
          </div>
        </div>
      `;
      const listEl = panelEl.querySelector('#cv-img-list');
      const renderImgQueue = () => {
        listEl.innerHTML = imgQueue
          .map(
            (it, i) => `
            <div class="img-queue-item">
              <img class="img-queue-thumb" src="${it.previewUrl}" alt="" />
              <div class="merge-item-info">
                <div class="merge-item-name">${escapeHtml(it.name)}</div>
                <div class="merge-item-meta">${formatBytes(it.bytes.byteLength)}</div>
              </div>
              <button type="button" class="btn btn-icon btn-ghost" data-iup="${i}" ${i === 0 ? 'disabled' : ''}>${icons.arrowUp(14)}</button>
              <button type="button" class="btn btn-icon btn-ghost" data-idn="${i}" ${i === imgQueue.length - 1 ? 'disabled' : ''}>${icons.arrowDown(14)}</button>
              <button type="button" class="btn btn-icon btn-danger" data-irm="${i}">${icons.x(14)}</button>
            </div>`
          )
          .join('');
        listEl.querySelectorAll('[data-iup]').forEach((b) =>
          b.addEventListener('click', () => {
            const i = Number(b.dataset.iup);
            [imgQueue[i - 1], imgQueue[i]] = [imgQueue[i], imgQueue[i - 1]];
            renderImgQueue();
          })
        );
        listEl.querySelectorAll('[data-idn]').forEach((b) =>
          b.addEventListener('click', () => {
            const i = Number(b.dataset.idn);
            [imgQueue[i + 1], imgQueue[i]] = [imgQueue[i], imgQueue[i + 1]];
            renderImgQueue();
          })
        );
        listEl.querySelectorAll('[data-irm]').forEach((b) =>
          b.addEventListener('click', () => {
            const i = Number(b.dataset.irm);
            URL.revokeObjectURL(imgQueue[i].previewUrl);
            imgQueue.splice(i, 1);
            renderImgQueue();
          })
        );
      };
      const addImgs = async (fileList) => {
        for (const f of Array.from(fileList || [])) {
          if (!f.type.startsWith('image/')) continue;
          const bytes = new Uint8Array(await f.arrayBuffer());
          imgQueue.push({ name: f.name, bytes, mime: f.type, previewUrl: URL.createObjectURL(f) });
        }
        renderImgQueue();
      };
      const drop = panelEl.querySelector('#cv-img-drop');
      const inp = panelEl.querySelector('#cv-img-input');
      drop.addEventListener('click', () => inp.click());
      inp.addEventListener('change', () => {
        addImgs(inp.files);
        inp.value = '';
      });
      drop.addEventListener('dragover', (e) => {
        e.preventDefault();
        drop.classList.add('dragover');
      });
      drop.addEventListener('dragleave', () => drop.classList.remove('dragover'));
      drop.addEventListener('drop', (e) => {
        e.preventDefault();
        drop.classList.remove('dragover');
        addImgs(e.dataTransfer.files);
      });
      renderImgQueue();
      return;
    }

    if (mode === 'cbr-to-pdf') {
      panelEl.innerHTML = `
        <div class="merge-drop" id="cv-comic-drop">
          <div style="color:var(--accent);margin-bottom:4px;">${icons.archive(22)}</div>
          <div style="font-weight:600;font-size:13.5px;">${hi ? '.CBR (RAR) या .CBZ (ZIP) फ़ाइल चुनें' : 'Select a .CBR (RAR) or .CBZ (ZIP) file'}</div>
          <div style="font-size:12px;color:var(--ink-muted);margin-top:2px;" id="cv-comic-name">${comicFile ? escapeHtml(comicFile.name) : hi ? 'असली RAR4/RAR5 और ZIP कॉमिक्स सपोर्ट' : 'Real RAR4/RAR5 & ZIP comic support'}</div>
          <input type="file" id="cv-comic-input" accept=".cbr,.cbz,.rar,.zip" hidden />
        </div>
        <div class="field-row">
          <div class="field">
            <label>${t('presetLabel')}</label>
            <select class="select" id="cv-ps">
              <option value="fit" selected>${hi ? 'इमेज के बराबर (Fit Image)' : 'Match Image Size'}</option>
              <option value="A4">A4 (210 × 297 mm)</option>
              <option value="Letter">Letter</option>
            </select>
          </div>
          <div class="field">
            <label>${t('orientationLabel')}</label>
            <select class="select" id="cv-orient">
              <option value="auto">${t('auto')}</option>
              <option value="portrait">${t('portrait')}</option>
              <option value="landscape">${t('landscape')}</option>
            </select>
          </div>
        </div>
      `;
      const drop = panelEl.querySelector('#cv-comic-drop');
      const inp = panelEl.querySelector('#cv-comic-input');
      const setComic = (f) => {
        if (!f) return;
        comicFile = f;
        panelEl.querySelector('#cv-comic-name').innerHTML = `<strong>${escapeHtml(f.name)}</strong> (${formatBytes(f.size)})`;
      };
      drop.addEventListener('click', () => inp.click());
      inp.addEventListener('change', () => setComic(inp.files?.[0]));
      drop.addEventListener('dragover', (e) => {
        e.preventDefault();
        drop.classList.add('dragover');
      });
      drop.addEventListener('dragleave', () => drop.classList.remove('dragover'));
      drop.addEventListener('drop', (e) => {
        e.preventDefault();
        drop.classList.remove('dragover');
        setComic(e.dataTransfer.files?.[0]);
      });
      return;
    }

    if (mode === 'pdf-to-txt') {
      if (!pages.length) {
        panelEl.innerHTML = `<div class="warn-note">${t('noDocToast')}</div>`;
        return;
      }
      panelEl.innerHTML = `
        ${renderScopeRow()}
        <div id="cv-txt-out"></div>
      `;
      bindScopeToggle();
      return;
    }

    if (mode === 'txt-to-pdf') {
      panelEl.innerHTML = `
        <div class="field">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <label>${hi ? 'टेक्स्ट लिखें / पेस्ट करें या .txt फ़ाइल अपलोड करें' : 'Write/paste text or load a .txt file'}</label>
            <button type="button" class="btn btn-sm btn-subtle" id="cv-load-txt">${icons.upload(13)} .txt</button>
            <input type="file" id="cv-txt-file" accept=".txt,.md,text/plain" hidden />
          </div>
          <textarea class="textarea" id="cv-txt-input" style="min-height:170px;" placeholder="${hi ? 'नमस्ते! यहाँ हिंदी या इंग्लिश में अपना टेक्स्ट लिखें...' : 'Type or paste Hindi/English text here...'}"></textarea>
        </div>
        <div class="field-row">
          <div class="field">
            <label>${t('presetLabel')}</label>
            <select class="select" id="cv-ps">
              ${Object.entries(PAGE_SIZES)
                .filter(([k]) => ['A4', 'Letter', 'Legal', 'A5'].includes(k))
                .map(([k, v]) => `<option value="${k}">${v.label}</option>`)
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>${t('fontSize')}</label>
            <input type="number" class="input mono" id="cv-fs" min="8" max="36" value="13" />
          </div>
        </div>
      `;
      const fInp = panelEl.querySelector('#cv-txt-file');
      panelEl.querySelector('#cv-load-txt').addEventListener('click', () => fInp.click());
      fInp.addEventListener('change', async () => {
        const f = fInp.files?.[0];
        if (!f) return;
        panelEl.querySelector('#cv-txt-input').value = await f.text();
      });
    }
  };

  modal.querySelectorAll('[data-cmode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      modal.querySelectorAll('[data-cmode]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      mode = btn.dataset.cmode;
      renderPanel();
    });
  });

  modal.querySelector('#cv-cancel').addEventListener('click', () => {
    cancelled = true;
    cleanupThumbs();
    close();
  });

  const executeConversion = async (openInEd = false) => {
    cancelled = false;
    try {
      if (mode === 'pdf-to-jpg' || mode === 'pdf-to-png' || mode === 'pdf-to-webp') {
        const indices = getSelectedIndices();
        if (!indices.length) return toast(t('noSelectionToast'), 'error');
        const fmt = mode.replace('pdf-to-', '');
        const scale = Number(panelEl.querySelector('#cv-scale')?.value || 1.5);
        const quality = Number(panelEl.querySelector('#cv-qual')?.value || 0.88);
        showProgress(t('converting'), 0, indices.length, () => (cancelled = true));
        const res = await convertPdfToImages(
          pages,
          indices,
          { format: fmt, scale, quality, baseName: docName },
          (d, tot) => showProgress(t('converting'), d, tot, () => (cancelled = true)),
          () => cancelled
        );
        hideProgress();
        triggerBlobDownload(res.blob, res.filename);
        toast(t('doneToast'), 'ok');
        return;
      }

      if (mode === 'pdf-to-cbz') {
        const indices = getSelectedIndices();
        if (!indices.length) return toast(t('noSelectionToast'), 'error');
        const ext = panelEl.querySelector('#cv-comic-ext')?.value || 'cbz';
        const scale = Number(panelEl.querySelector('#cv-scale')?.value || 1.6);
        showProgress(t('converting'), 0, indices.length, () => (cancelled = true));
        const res = await convertPdfToComicArchive(
          pages,
          indices,
          { scale, ext, baseName: docName },
          (d, tot) => showProgress(t('converting'), d, tot, () => (cancelled = true)),
          () => cancelled
        );
        hideProgress();
        triggerBlobDownload(res.blob, res.filename);
        toast(t('doneToast'), 'ok');
        return;
      }

      if (mode === 'img-to-pdf') {
        if (!imgQueue.length) return toast(hi ? 'कम से कम 1 इमेज जोड़ें।' : 'Add at least 1 image.', 'error');
        const pageSize = panelEl.querySelector('#cv-ps').value;
        const orientation = panelEl.querySelector('#cv-orient').value;
        showProgress(t('converting'), 0, imgQueue.length, () => (cancelled = true));
        const bytes = await convertImagesToPdf(
          imgQueue,
          { pageSize, orientation },
          (d, tot) => showProgress(t('converting'), d, tot, () => (cancelled = true)),
          () => cancelled
        );
        hideProgress();
        if (openInEd) {
          const loaded = await loadPdfBytes(bytes, 'images.pdf');
          onOpenConvertedPdf(loaded.descriptors, 'images.pdf');
          cleanupThumbs();
          close();
        } else {
          downloadBytes(bytes, 'images-pdf-world.pdf');
        }
        toast(t('doneToast'), 'ok');
        return;
      }

      if (mode === 'cbr-to-pdf') {
        if (!comicFile) return toast(hi ? 'कृपया .cbr या .cbz फ़ाइल चुनें।' : 'Select a .cbr or .cbz file.', 'error');
        const pageSize = panelEl.querySelector('#cv-ps').value;
        const orientation = panelEl.querySelector('#cv-orient').value;
        showProgress(t('converting'), 0, 1, () => (cancelled = true));
        const res = await convertComicArchiveToPdf(
          comicFile,
          { pageSize, orientation },
          (d, tot) => showProgress(t('converting'), d, tot, () => (cancelled = true)),
          () => cancelled
        );
        hideProgress();
        if (openInEd) {
          const loaded = await loadPdfBytes(res.bytes, res.filename);
          onOpenConvertedPdf(loaded.descriptors, res.filename);
          close();
        } else {
          downloadBytes(res.bytes, res.filename);
        }
        toast(t('doneToast'), 'ok');
        return;
      }

      if (mode === 'pdf-to-txt') {
        const indices = getSelectedIndices();
        if (!indices.length) return toast(t('noSelectionToast'), 'error');
        showProgress(t('converting'), 0, indices.length, () => (cancelled = true));
        const text = await convertPdfToText(
          pages,
          indices,
          (d, tot) => showProgress(t('converting'), d, tot, () => (cancelled = true)),
          () => cancelled
        );
        hideProgress();
        const outEl = panelEl.querySelector('#cv-txt-out');
        outEl.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
            <strong style="font-size:12.5px;">${hi ? 'निकाला गया टेक्स्ट' : 'Extracted Text'}</strong>
            <div style="display:flex;gap:6px;">
              <button type="button" class="btn btn-sm btn-subtle" id="cv-copy-txt">${icons.copy(13)} ${t('copyText')}</button>
              <button type="button" class="btn btn-sm btn-primary" id="cv-dl-txt">${icons.download(13)} .txt</button>
            </div>
          </div>
          <div class="conv-txt-preview">${escapeHtml(text || t('noTextFound'))}</div>
        `;
        outEl.querySelector('#cv-copy-txt').addEventListener('click', () => {
          navigator.clipboard?.writeText(text);
          toast(t('copiedToast'), 'ok');
        });
        outEl.querySelector('#cv-dl-txt').addEventListener('click', () => {
          const base = (docName || 'pdf-world').replace(/\.pdf$/i, '');
          triggerBlobDownload(new Blob([text], { type: 'text/plain;charset=utf-8' }), `${base}.txt`);
        });
        toast(t('doneToast'), 'ok');
        return;
      }

      if (mode === 'txt-to-pdf') {
        const text = panelEl.querySelector('#cv-txt-input').value;
        if (!text.trim()) return toast(hi ? 'कृपया कुछ टेक्स्ट लिखें।' : 'Please enter some text.', 'error');
        const pageSize = panelEl.querySelector('#cv-ps').value;
        const fontSize = Number(panelEl.querySelector('#cv-fs').value) || 13;
        showProgress(t('converting'), 0, 1);
        const bytes = await convertTextToPdf(text, { pageSize, fontSize }, (d, tot) => showProgress(t('converting'), d, tot));
        hideProgress();
        if (openInEd) {
          const loaded = await loadPdfBytes(bytes, 'text-document.pdf');
          onOpenConvertedPdf(loaded.descriptors, 'text-document.pdf');
          close();
        } else {
          downloadBytes(bytes, 'text-pdf-world.pdf');
        }
        toast(t('doneToast'), 'ok');
      }
    } catch (err) {
      hideProgress();
      if (err?.message === 'NO_IMAGES_IN_ARCHIVE') {
        toast(hi ? 'इस आर्काइव में कोई इमेज नहीं मिली।' : 'No images found in archive.', 'error');
      } else if (err?.message !== 'CANCELLED') {
        console.error(err);
        toast(hi ? 'कन्वर्ज़न विफल हुआ — फ़ाइल फ़ॉर्मेट जांचें।' : 'Conversion failed — check file format.', 'error');
      }
    }
  };

  runBtn.addEventListener('click', () => executeConversion(false));
  openEdBtn.addEventListener('click', () => executeConversion(true));

  renderPanel();
}
