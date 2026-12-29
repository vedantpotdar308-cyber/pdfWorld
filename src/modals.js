import { t, getLang } from './i18n.js';
import { icons } from './icons.js';
import {
  PAGE_SIZES,
  ptToUnit,
  unitToPt,
  formatBytes,
  parsePageRange,
  downloadBytes,
  escapeHtml,
  clamp,
} from './utils.js';
import {
  createBlankDescriptor,
  mergeExternalFiles,
  compressDocument,
  exportDocument,
  loadPdfBytes,
} from './pdfEngine.js';
import {
  BROWSE_ACCEPT,
  detectFileKind,
  getFileBadge,
  importFilesAsPageDescriptors,
} from './fileImporter.js';
import { PDFDocument } from 'pdf-lib';

let globalBackToMenu = null;
export function setBackToMenuHandler(fn) {
  globalBackToMenu = fn;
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
    globalBackToMenu?.();
  });
  root.querySelector('#active-modal-backdrop').addEventListener('click', (e) => {
    if (e.target.id === 'active-modal-backdrop') close();
  });
  return { root, modal: root.querySelector('.modal'), close };
}

/**
 * 1. Add Local Files (JPG, PNG, PDF, TXT, CBR, CBZ, etc.) OR Bulk Blank Pages Modal
 */
export function showAddPagesModal({
  totalPages,
  activeIndex,
  defaultPos = 'after',
  defaultTab = 'files',
  showProgress,
  hideProgress,
  toast,
  onAdd,
  onOpenScanner,
}) {
  const hi = getLang() === 'hi';
  let activeTab = defaultTab; // 'files' | 'blank'
  const fileQueue = []; // { file, kind, badge, previewUrl }

  const positionSelectHtml = (idPrefix) => `
    <div class="field-row">
      <div class="field">
        <label>${t('positionLabel')}</label>
        <select class="select" id="${idPrefix}-pos">
          <option value="end"${defaultPos === 'end' ? ' selected' : ''}>${t('posEnd')} (${totalPages})</option>
          <option value="start"${defaultPos === 'start' ? ' selected' : ''}>${t('posStart')} (1)</option>
          ${totalPages > 0 ? `<option value="before"${defaultPos === 'before' ? ' selected' : ''}>${t('posBefore')} (#${activeIndex + 1})</option>` : ''}
          ${totalPages > 0 ? `<option value="after"${defaultPos === 'after' ? ' selected' : ''}>${t('posAfter')} (#${activeIndex + 1})</option>` : ''}
          <option value="custom">${t('posCustom')}</option>
        </select>
      </div>
      <div class="field" id="${idPrefix}-custom-wrap" style="display:none;">
        <label>Page #</label>
        <input type="number" class="input mono" id="${idPrefix}-custom-pos" min="1" max="${totalPages + 1}" value="${totalPages + 1}" />
      </div>
    </div>
  `;

  const body = `
    <div class="mode-switch" style="width:100%;" role="tablist">
      <button type="button" class="mode-tab${activeTab === 'files' ? ' active' : ''}" data-ap-tab="files" style="flex:1;justify-content:center;" role="tab">
        ${icons.upload(15)}<span>${hi ? 'फ़ाइलें जोड़ें (JPG, PDF...)' : 'Add Local Files'}</span>
      </button>
      <button type="button" class="mode-tab${activeTab === 'blank' ? ' active' : ''}" data-ap-tab="blank" style="flex:1;justify-content:center;" role="tab">
        ${icons.filePlus(15)}<span>${hi ? 'खाली / बल्क पेज' : 'Blank / Bulk Pages'}</span>
      </button>
    </div>

    <div id="ap-panel-files" style="display:${activeTab === 'files' ? 'flex' : 'none'};flex-direction:column;gap:14px;">
      <div class="merge-drop" id="ap-file-drop">
        <div style="color:var(--accent);margin-bottom:4px;">${icons.upload(24)}</div>
        <div style="font-weight:600;font-size:14px;">${hi ? 'कंप्यूटर / फ़ोन से फ़ाइलें ब्राउज़ करें' : 'Browse local files from your device'}</div>
        <div style="font-size:12px;color:var(--ink-muted);margin-top:3px;">
          ${hi ? 'PDF, JPG, PNG, WebP, GIF, SVG, TXT, MD, CSV, CBR, CBZ — कई फ़ाइलें एक साथ चुनें' : 'PDF, JPG, PNG, WebP, GIF, SVG, TXT, MD, CSV, CBR, CBZ — multi-select supported'}
        </div>
        <div style="margin-top:10px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
          <button type="button" class="btn btn-sm btn-secondary" id="ap-browse-btn">${icons.files(14)} ${hi ? 'फ़ाइलें चुनें (Browse)' : 'Browse Files'}</button>
          <button type="button" class="btn btn-sm btn-primary" id="ap-scan-btn">${icons.camera(14)} ${hi ? 'कैमरा से स्कैन करें' : 'Scan with Camera'}</button>
        </div>
        <input type="file" id="ap-file-input" accept="${BROWSE_ACCEPT}" multiple hidden />
      </div>

      <div class="img-queue-list" id="ap-file-list"></div>

      <div class="field-row">
        <div class="field">
          <label>${t('presetLabel')}</label>
          <select class="select" id="apf-size">
            <option value="A4" selected>A4 (210 × 297 mm)</option>
            <option value="fit">${hi ? 'इमेज के बराबर (Fit Image)' : 'Match Image Size'}</option>
            <option value="Letter">Letter (8.5 × 11 in)</option>
            <option value="Legal">Legal (8.5 × 14 in)</option>
            <option value="A3">A3 (297 × 420 mm)</option>
            <option value="A5">A5 (148 × 210 mm)</option>
          </select>
        </div>
        <div class="field">
          <label>${t('orientationLabel')}</label>
          <select class="select" id="apf-orient">
            <option value="auto" selected>${t('auto')}</option>
            <option value="portrait">${t('portrait')}</option>
            <option value="landscape">${t('landscape')}</option>
          </select>
        </div>
      </div>

      ${positionSelectHtml('apf')}
    </div>

    <div id="ap-panel-blank" style="display:${activeTab === 'blank' ? 'flex' : 'none'};flex-direction:column;gap:14px;">
      <div class="field">
        <label>${t('pageCountLabel')}</label>
        <div class="chip-row" style="margin-bottom:6px;">
          ${[1, 5, 10, 50, 100, 500, 1000]
            .map((n) => `<button type="button" class="chip${n === 1 ? ' active' : ''}" data-count="${n}">${n}</button>`)
            .join('')}
        </div>
        <input type="number" class="input mono" id="ap-count" min="1" max="5000" value="1" />
      </div>
      <div class="field-row">
        <div class="field">
          <label>${t('templateLabel')}</label>
          <select class="select" id="ap-tpl">
            <option value="blank">${t('tplBlank')}</option>
            <option value="ruled">${t('tplRuled')}</option>
            <option value="grid">${t('tplGrid')}</option>
            <option value="dot">${t('tplDot')}</option>
          </select>
        </div>
        <div class="field">
          <label>${t('presetLabel')}</label>
          <select class="select" id="ap-size">
            ${Object.entries(PAGE_SIZES)
              .filter(([k]) => k !== 'Custom')
              .map(([k, v]) => `<option value="${k}">${v.label}</option>`)
              .join('')}
          </select>
        </div>
      </div>
      <div class="field-row">
        <div class="field">
          <label>${t('orientationLabel')}</label>
          <select class="select" id="ap-orient">
            <option value="portrait">${t('portrait')}</option>
            <option value="landscape">${t('landscape')}</option>
          </select>
        </div>
        <div class="field">
          <label>${t('bgColorLabel')}</label>
          <div class="chip-row" style="align-items:center;">
            ${['#FFFFFF', '#FFFBEB', '#F8FAFC', '#F0FDF4', '#FEF2F2']
              .map(
                (c, i) =>
                  `<button type="button" class="chip${i === 0 ? ' active' : ''}" data-bg="${c}" style="background:${c};width:30px;padding:0;border-color:var(--border-strong);"></button>`
              )
              .join('')}
            <input type="color" id="ap-bg" value="#FFFFFF" style="width:32px;height:28px;border:none;background:none;cursor:pointer;" />
          </div>
        </div>
      </div>
      ${positionSelectHtml('ap')}
    </div>
  `;

  const footer = `
    <button type="button" class="btn btn-secondary" id="ap-cancel">${t('cancel')}</button>
    <button type="button" class="btn btn-primary" id="ap-submit">${icons.plus(16)} <span id="ap-submit-lbl">${hi ? 'PDF में जोड़ें' : 'Add to PDF'}</span></button>
  `;

  const modalTitle = hi ? 'PDF बनाएं / फ़ाइलें व पेज जोड़ें' : 'Create PDF / Add Files or Pages';
  const { modal, close } = openModalShell(modalTitle, '', body, footer, 'modal-lg');

  const cleanupPreviews = () => {
    for (const item of fileQueue) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
  };
  const safeClose = () => {
    cleanupPreviews();
    close();
  };

  const panelFiles = modal.querySelector('#ap-panel-files');
  const panelBlank = modal.querySelector('#ap-panel-blank');
  const submitLbl = modal.querySelector('#ap-submit-lbl');

  const syncSubmitLabel = () => {
    if (activeTab === 'files') {
      submitLbl.textContent = fileQueue.length
        ? (hi ? `${fileQueue.length} फ़ाइल जोड़ें` : `Add ${fileQueue.length} File(s)`)
        : (hi ? 'PDF में जोड़ें' : 'Add to PDF');
    } else {
      submitLbl.textContent = t('addBtn');
    }
  };

  modal.querySelectorAll('[data-ap-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeTab = btn.dataset.apTab;
      modal.querySelectorAll('[data-ap-tab]').forEach((b) => b.classList.toggle('active', b === btn));
      panelFiles.style.display = activeTab === 'files' ? 'flex' : 'none';
      panelBlank.style.display = activeTab === 'blank' ? 'flex' : 'none';
      syncSubmitLabel();
    });
  });

  // Wire position custom toggle for both panels
  ['apf', 'ap'].forEach((prefix) => {
    const posEl = modal.querySelector(`#${prefix}-pos`);
    const cw = modal.querySelector(`#${prefix}-custom-wrap`);
    posEl?.addEventListener('change', () => {
      cw.style.display = posEl.value === 'custom' ? 'flex' : 'none';
    });
  });

  const getInsertAt = (prefix) => {
    const posVal = modal.querySelector(`#${prefix}-pos`).value;
    if (posVal === 'start') return 0;
    if (posVal === 'before') return activeIndex;
    if (posVal === 'after') return Math.min(totalPages, activeIndex + 1);
    if (posVal === 'custom') {
      return clamp((parseInt(modal.querySelector(`#${prefix}-custom-pos`).value, 10) || 1) - 1, 0, totalPages);
    }
    return totalPages;
  };

  // ===== Tab 1: Local File Browser Queue =====
  const fileDrop = modal.querySelector('#ap-file-drop');
  const fileInput = modal.querySelector('#ap-file-input');
  const fileListEl = modal.querySelector('#ap-file-list');

  const renderFileQueue = () => {
    syncSubmitLabel();
    if (!fileQueue.length) {
      fileListEl.innerHTML = '';
      return;
    }
    fileListEl.innerHTML = fileQueue
      .map(
        (it, i) => `
        <div class="img-queue-item">
          ${it.previewUrl
            ? `<img class="img-queue-thumb" src="${it.previewUrl}" alt="" />`
            : `<div class="file-kind-badge kind-${it.kind}">${escapeHtml(it.badge)}</div>`}
          <div class="merge-item-info">
            <div class="merge-item-name" title="${escapeHtml(it.file.name)}">${escapeHtml(it.file.name)}</div>
            <div class="merge-item-meta">${escapeHtml(it.badge)} • ${formatBytes(it.file.size)}</div>
          </div>
          <button type="button" class="btn btn-icon btn-ghost" data-fup="${i}" ${i === 0 ? 'disabled' : ''}>${icons.arrowUp(14)}</button>
          <button type="button" class="btn btn-icon btn-ghost" data-fdn="${i}" ${i === fileQueue.length - 1 ? 'disabled' : ''}>${icons.arrowDown(14)}</button>
          <button type="button" class="btn btn-icon btn-danger" data-frm="${i}">${icons.x(14)}</button>
        </div>`
      )
      .join('');

    fileListEl.querySelectorAll('[data-fup]').forEach((b) =>
      b.addEventListener('click', () => {
        const i = Number(b.dataset.fup);
        [fileQueue[i - 1], fileQueue[i]] = [fileQueue[i], fileQueue[i - 1]];
        renderFileQueue();
      })
    );
    fileListEl.querySelectorAll('[data-fdn]').forEach((b) =>
      b.addEventListener('click', () => {
        const i = Number(b.dataset.fdn);
        [fileQueue[i + 1], fileQueue[i]] = [fileQueue[i], fileQueue[i + 1]];
        renderFileQueue();
      })
    );
    fileListEl.querySelectorAll('[data-frm]').forEach((b) =>
      b.addEventListener('click', () => {
        const i = Number(b.dataset.frm);
        if (fileQueue[i].previewUrl) URL.revokeObjectURL(fileQueue[i].previewUrl);
        fileQueue.splice(i, 1);
        renderFileQueue();
      })
    );
  };

  const addLocalFiles = (files) => {
    for (const file of Array.from(files || [])) {
      const kind = detectFileKind(file);
      const badge = getFileBadge(kind, file.name);
      const previewUrl = kind === 'image' ? URL.createObjectURL(file) : null;
      fileQueue.push({ file, kind, badge, previewUrl });
    }
    renderFileQueue();
  };

  modal.querySelector('#ap-browse-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });
  modal.querySelector('#ap-scan-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    safeClose();
    onOpenScanner?.();
  });
  fileDrop.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    addLocalFiles(fileInput.files);
    fileInput.value = '';
  });
  fileDrop.addEventListener('dragover', (e) => {
    e.preventDefault();
    fileDrop.classList.add('dragover');
  });
  fileDrop.addEventListener('dragleave', () => fileDrop.classList.remove('dragover'));
  fileDrop.addEventListener('drop', (e) => {
    e.preventDefault();
    fileDrop.classList.remove('dragover');
    addLocalFiles(e.dataTransfer.files);
  });

  // ===== Tab 2: Blank / Bulk Pages =====
  const countEl = modal.querySelector('#ap-count');
  const bgEl = modal.querySelector('#ap-bg');

  modal.querySelectorAll('[data-count]').forEach((btn) => {
    btn.addEventListener('click', () => {
      modal.querySelectorAll('[data-count]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      countEl.value = btn.dataset.count;
    });
  });
  countEl.addEventListener('input', () => {
    modal.querySelectorAll('[data-count]').forEach((b) => {
      b.classList.toggle('active', b.dataset.count === countEl.value);
    });
  });
  modal.querySelectorAll('[data-bg]').forEach((btn) => {
    btn.addEventListener('click', () => {
      modal.querySelectorAll('[data-bg]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      bgEl.value = btn.dataset.bg;
    });
  });

  modal.querySelector('#ap-cancel').addEventListener('click', safeClose);
  modal.querySelector('#modal-close-x')?.addEventListener('click', cleanupPreviews);

  modal.querySelector('#ap-submit').addEventListener('click', async () => {
    if (activeTab === 'files') {
      if (!fileQueue.length) {
        fileInput.click();
        return;
      }
      const pageSize = modal.querySelector('#apf-size').value;
      const orientation = modal.querySelector('#apf-orient').value;
      const insertAt = getInsertAt('apf');

      showProgress?.(hi ? 'फ़ाइलें PDF में जोड़ी जा रही हैं...' : 'Adding files to PDF...', 0, fileQueue.length);
      try {
        const result = await importFilesAsPageDescriptors(
          fileQueue.map((q) => q.file),
          { pageSize, orientation },
          (fname, done, tot) => {
            showProgress?.(`${hi ? 'जोड़ रहे हैं' : 'Adding'}: ${fname}`, Math.round(done * 10) / 10, tot);
          }
        );
        hideProgress?.();

        if (result.skippedFiles.length) {
          toast?.(
            hi
              ? `ये फ़ाइलें सपोर्ट नहीं हुईं: ${result.skippedFiles.join(', ')}`
              : `Skipped unsupported file(s): ${result.skippedFiles.join(', ')}`,
            'error'
          );
        }
        if (!result.descriptors.length) return;

        onAdd(result.descriptors, insertAt, result.firstName);
        safeClose();
      } catch (err) {
        hideProgress?.();
        console.error(err);
        toast?.(hi ? 'फ़ाइलें जोड़ने में त्रुटि आई।' : 'Failed to add files.', 'error');
      }
      return;
    }

    // Blank / Bulk pages
    const count = clamp(parseInt(countEl.value, 10) || 1, 1, 5000);
    const sizeKey = modal.querySelector('#ap-size').value;
    const orient = modal.querySelector('#ap-orient').value;
    const base = PAGE_SIZES[sizeKey] || PAGE_SIZES.A4;
    const w = orient === 'landscape' ? Math.max(base.w, base.h) : Math.min(base.w, base.h);
    const h = orient === 'landscape' ? Math.min(base.w, base.h) : Math.max(base.w, base.h);
    const template = modal.querySelector('#ap-tpl').value;
    const bgColor = bgEl.value || '#FFFFFF';
    const insertAt = getInsertAt('ap');

    const newDescs = [];
    for (let i = 0; i < count; i++) {
      newDescs.push(createBlankDescriptor({ width: w, height: h, template, bgColor }));
    }
    onAdd(newDescs, insertAt, '');
    safeClose();
  });

  syncSubmitLabel();
}

/**
 * 2. Merge Two or More PDFs Modal
 */
export function showMergeModal({ hasActiveDoc, onAppendToEditor, showProgress, hideProgress, toast }) {
  const files = []; // { id, name, bytes, size, pageCount, range }

  const body = `
    <div class="merge-drop" id="mg-drop">
      <div style="color:var(--accent);margin-bottom:4px;">${icons.upload(22)}</div>
      <div style="font-weight:600;font-size:13.5px;">${t('addFilesBtn')} (PDF)</div>
      <div style="font-size:12px;color:var(--ink-muted);margin-top:2px;">${t('emptyMerge')}</div>
      <input type="file" id="mg-input" accept=".pdf,application/pdf" multiple hidden />
    </div>
    <div class="merge-list" id="mg-list"></div>
    <div id="mg-summary" style="font-size:12.5px;color:var(--ink-secondary);font-family:var(--font-mono);text-align:right;"></div>
  `;
  const footer = `
    <button type="button" class="btn btn-secondary" id="mg-cancel">${t('cancel')}</button>
    ${hasActiveDoc ? `<button type="button" class="btn btn-secondary" id="mg-append">${icons.plus(15)} ${t('mergeAppend')}</button>` : ''}
    <button type="button" class="btn btn-primary" id="mg-download">${icons.merge(15)} ${t('mergeDownload')}</button>
  `;

  const { modal, close } = openModalShell(t('mergeTitle'), t('mergeSub'), body, footer, 'modal-lg');
  const dropEl = modal.querySelector('#mg-drop');
  const inputEl = modal.querySelector('#mg-input');
  const listEl = modal.querySelector('#mg-list');
  const summaryEl = modal.querySelector('#mg-summary');

  const renderList = () => {
    if (!files.length) {
      listEl.innerHTML = '';
      summaryEl.textContent = '';
      return;
    }
    let totalEst = 0;
    listEl.innerHTML = files
      .map((f, idx) => {
        const cnt = parsePageRange(f.range, f.pageCount).length;
        totalEst += cnt;
        return `
          <div class="merge-item" data-idx="${idx}">
            <div class="merge-item-idx">${idx + 1}</div>
            <div class="merge-item-info">
              <div class="merge-item-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</div>
              <div class="merge-item-meta">${f.pageCount}p • ${formatBytes(f.size)} → ${cnt}p</div>
            </div>
            <input type="text" class="merge-range-input" data-range="${idx}" value="${escapeHtml(f.range)}" placeholder="${t('rangeLabel')}" title="${t('rangeLabel')}" />
            <div style="display:flex;gap:2px;">
              <button type="button" class="btn btn-icon btn-ghost" data-up="${idx}" ${idx === 0 ? 'disabled' : ''}>${icons.arrowUp(14)}</button>
              <button type="button" class="btn btn-icon btn-ghost" data-dn="${idx}" ${idx === files.length - 1 ? 'disabled' : ''}>${icons.arrowDown(14)}</button>
              <button type="button" class="btn btn-icon btn-danger" data-rm="${idx}">${icons.x(14)}</button>
            </div>
          </div>
        `;
      })
      .join('');
    summaryEl.textContent = t('totalPagesEst', { n: totalEst });

    listEl.querySelectorAll('[data-range]').forEach((inp) => {
      inp.addEventListener('change', (e) => {
        const i = Number(e.target.dataset.range);
        files[i].range = e.target.value;
        renderList();
      });
    });
    listEl.querySelectorAll('[data-up]').forEach((b) => {
      b.addEventListener('click', () => {
        const i = Number(b.dataset.up);
        if (i > 0) {
          [files[i - 1], files[i]] = [files[i], files[i - 1]];
          renderList();
        }
      });
    });
    listEl.querySelectorAll('[data-dn]').forEach((b) => {
      b.addEventListener('click', () => {
        const i = Number(b.dataset.dn);
        if (i < files.length - 1) {
          [files[i + 1], files[i]] = [files[i], files[i + 1]];
          renderList();
        }
      });
    });
    listEl.querySelectorAll('[data-rm]').forEach((b) => {
      b.addEventListener('click', () => {
        files.splice(Number(b.dataset.rm), 1);
        renderList();
      });
    });
  };

  const addPdfFiles = async (fileList) => {
    for (const file of Array.from(fileList)) {
      if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') continue;
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
        files.push({
          name: file.name,
          bytes,
          size: bytes.byteLength,
          pageCount: doc.getPageCount(),
          range: '',
        });
      } catch {
        toast(`Could not read ${file.name}`, 'error');
      }
    }
    renderList();
  };

  dropEl.addEventListener('click', () => inputEl.click());
  inputEl.addEventListener('change', () => {
    addPdfFiles(inputEl.files);
    inputEl.value = '';
  });
  dropEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropEl.classList.add('dragover');
  });
  dropEl.addEventListener('dragleave', () => dropEl.classList.remove('dragover'));
  dropEl.addEventListener('drop', (e) => {
    e.preventDefault();
    dropEl.classList.remove('dragover');
    addPdfFiles(e.dataTransfer.files);
  });

  modal.querySelector('#mg-cancel').addEventListener('click', close);

  modal.querySelector('#mg-download').addEventListener('click', async () => {
    if (files.length < 2) {
      toast(t('needTwoFilesToast'), 'error');
      return;
    }
    showProgress(t('mergingPdf'), 0, files.length);
    try {
      const merged = await mergeExternalFiles(files, (done, total) => {
        showProgress(t('mergingPdf'), done, total);
      });
      hideProgress();
      downloadBytes(merged, 'merged-pdf-world.pdf');
      toast(t('mergedToast', { n: files.length }), 'ok');
      close();
    } catch {
      hideProgress();
      toast('Merge failed', 'error');
    }
  });

  modal.querySelector('#mg-append')?.addEventListener('click', async () => {
    if (!files.length) {
      toast(t('needTwoFilesToast'), 'error');
      return;
    }
    showProgress(t('mergingPdf'), 0, files.length);
    try {
      const merged = await mergeExternalFiles(files, (done, total) => {
        showProgress(t('mergingPdf'), done, total);
      });
      const loaded = await loadPdfBytes(merged, files.length === 1 ? files[0].name : 'merged.pdf');
      hideProgress();
      onAppendToEditor(loaded.descriptors);
      toast(t('mergedToast', { n: files.length }), 'ok');
      close();
    } catch {
      hideProgress();
      toast('Merge failed', 'error');
    }
  });
}

/**
 * 3. Compress PDF Modal (Lossless + Low/Medium/High JPEG + Grayscale + Before/After comparison!)
 */
export function showCompressModal({ pages, selectedIds, docName, onApplyCompressed, showProgress, hideProgress, toast }) {
  let lastResult = null;
  let preset = 'medium';
  let cancelled = false;

  const presetValues = {
    lossless: { mode: 'lossless', scale: 1.5, quality: 0.9 },
    low: { mode: 'raster', scale: 1.85, quality: 0.82 },
    medium: { mode: 'raster', scale: 1.35, quality: 0.60 },
    high: { mode: 'raster', scale: 0.95, quality: 0.38 },
  };

  const body = `
    <div class="field">
      <label>${t('compressModeLabel')}</label>
      <div class="preset-grid">
        <button type="button" class="preset-card" data-preset="lossless">
          <strong>${t('modeLossless')}</strong>
          <small>${t('modeLosslessDesc')}</small>
        </button>
        <button type="button" class="preset-card" data-preset="low">
          <strong>${t('modeLow')}</strong>
          <small>Scale 1.85× • JPEG 82%</small>
        </button>
        <button type="button" class="preset-card active" data-preset="medium">
          <strong>${t('modeMedium')}</strong>
          <small>Scale 1.35× • JPEG 60%</small>
        </button>
        <button type="button" class="preset-card" data-preset="high">
          <strong>${t('modeHigh')}</strong>
          <small>Scale 0.95× • JPEG 38%</small>
        </button>
      </div>
    </div>
    <div id="cp-custom-sliders">
      <div class="field-row">
        <div class="field">
          <label>${t('qualityLabel')}</label>
          <div class="range-row">
            <input type="range" id="cp-quality" min="0.2" max="0.95" step="0.02" value="0.60" />
            <span id="cp-quality-val">60%</span>
          </div>
        </div>
        <div class="field">
          <label>${t('scaleLabel')}</label>
          <div class="range-row">
            <input type="range" id="cp-scale" min="0.6" max="2.4" step="0.05" value="1.35" />
            <span id="cp-scale-val">1.35×</span>
          </div>
        </div>
      </div>
      <div style="margin-top:8px;">
        <label class="check-row">
          <input type="checkbox" id="cp-gray" />
          <span>${t('grayscaleLabel')}</span>
        </label>
      </div>
    </div>
    <div class="field-row">
      <div class="field">
        <label>${t('scopeLabel')}</label>
        <select class="select" id="cp-scope">
          <option value="all">${t('scopeAll')} (${pages.length})</option>
          ${selectedIds.size > 0 ? `<option value="selected">${t('scopeSelected')} (${selectedIds.size})</option>` : ''}
          <option value="range">${t('scopeRange')}</option>
        </select>
      </div>
      <div class="field" id="cp-range-wrap" style="display:none;">
        <label>${t('rangePlaceholder')}</label>
        <input type="text" class="input mono" id="cp-range" placeholder="1-10, 15" />
      </div>
    </div>
    <div id="cp-result-area"></div>
  `;
  const footer = `
    <button type="button" class="btn btn-secondary" id="cp-cancel">${t('cancel')}</button>
    <button type="button" class="btn btn-secondary" id="cp-apply" style="display:none;">${t('compressApply')}</button>
    <button type="button" class="btn btn-secondary" id="cp-dl" style="display:none;">${icons.download(15)} ${t('download')}</button>
    <button type="button" class="btn btn-primary" id="cp-run">${icons.compress(15)} ${t('compressRun')}</button>
  `;

  const { modal, close } = openModalShell(t('compressTitle'), t('compressSub'), body, footer);
  const qEl = modal.querySelector('#cp-quality');
  const qVal = modal.querySelector('#cp-quality-val');
  const sEl = modal.querySelector('#cp-scale');
  const sVal = modal.querySelector('#cp-scale-val');
  const grayEl = modal.querySelector('#cp-gray');
  const slidersWrap = modal.querySelector('#cp-custom-sliders');
  const scopeEl = modal.querySelector('#cp-scope');
  const rangeWrap = modal.querySelector('#cp-range-wrap');
  const resArea = modal.querySelector('#cp-result-area');
  const applyBtn = modal.querySelector('#cp-apply');
  const dlBtn = modal.querySelector('#cp-dl');

  modal.querySelectorAll('[data-preset]').forEach((card) => {
    card.addEventListener('click', () => {
      modal.querySelectorAll('[data-preset]').forEach((c) => c.classList.remove('active'));
      card.classList.add('active');
      preset = card.dataset.preset;
      const cfg = presetValues[preset];
      slidersWrap.style.display = preset === 'lossless' ? 'none' : 'block';
      qEl.value = String(cfg.quality);
      qVal.textContent = `${Math.round(cfg.quality * 100)}%`;
      sEl.value = String(cfg.scale);
      sVal.textContent = `${cfg.scale.toFixed(2)}×`;
    });
  });

  qEl.addEventListener('input', () => {
    qVal.textContent = `${Math.round(Number(qEl.value) * 100)}%`;
  });
  sEl.addEventListener('input', () => {
    sVal.textContent = `${Number(sEl.value).toFixed(2)}×`;
  });
  scopeEl.addEventListener('change', () => {
    rangeWrap.style.display = scopeEl.value === 'range' ? 'flex' : 'none';
  });

  modal.querySelector('#cp-cancel').addEventListener('click', () => {
    cancelled = true;
    close();
  });

  modal.querySelector('#cp-run').addEventListener('click', async () => {
    let indices = null;
    if (scopeEl.value === 'selected') {
      indices = pages.map((p, i) => (selectedIds.has(p.id) ? i : -1)).filter((i) => i >= 0);
    } else if (scopeEl.value === 'range') {
      indices = parsePageRange(modal.querySelector('#cp-range').value, pages.length);
    }

    cancelled = false;
    showProgress(t('compressingPdf'), 0, pages.length, () => {
      cancelled = true;
    });

    try {
      const result = await compressDocument(
        pages,
        {
          mode: preset === 'lossless' ? 'lossless' : 'raster',
          scale: Number(sEl.value),
          quality: Number(qEl.value),
          grayscale: grayEl.checked,
          indices,
        },
        (done, total) => showProgress(t('compressingPdf'), done, total, () => (cancelled = true)),
        () => cancelled
      );
      hideProgress();
      lastResult = result;
      const savedBytes = result.beforeSize - result.afterSize;
      const isSmaller = savedBytes > 0;
      const pct = result.beforeSize > 0 ? Math.round((Math.abs(savedBytes) / result.beforeSize) * 100) : 0;

      resArea.innerHTML = `
        <div class="result-banner" style="${isSmaller ? '' : 'background:var(--warn-soft);border-color:rgba(180,83,9,0.28);'}">
          <div><small>${t('beforeSize')}</small><strong>${formatBytes(result.beforeSize)}</strong></div>
          <div><small>${t('afterSize')}</small><strong>${formatBytes(result.afterSize)}</strong></div>
          <div class="${isSmaller ? 'saved' : ''}"><small>${isSmaller ? t('savedLabel') : 'बदलाव'}</small><strong style="${isSmaller ? '' : 'color:var(--warn);'}">${isSmaller ? `-${pct}%` : `+${pct}%`}</strong></div>
        </div>
        ${isSmaller ? '' : `<p style="margin:8px 0 0;font-size:12px;color:var(--warn);">यह फ़ाइल पहले से बहुत छोटी वेक्टर PDF है। टेक्स्ट फ़ाइलों के लिए <strong>लॉसलेस (टेक्स्ट सुरक्षित)</strong> स्तर चुनें — इमेज/स्कैन PDF में JPEG कम्प्रेशन भारी बचत देता है।</p>`}
      `;
      applyBtn.style.display = 'inline-flex';
      dlBtn.style.display = 'inline-flex';
      toast(t('doneToast'), 'ok');
    } catch (err) {
      hideProgress();
      if (err?.message !== 'CANCELLED') toast('Compression failed', 'error');
    }
  });

  dlBtn.addEventListener('click', () => {
    if (!lastResult) return;
    const base = docName.replace(/\.pdf$/i, '');
    downloadBytes(lastResult.bytes, `${base}-compressed.pdf`);
  });

  applyBtn.addEventListener('click', async () => {
    if (!lastResult) return;
    const loaded = await loadPdfBytes(lastResult.bytes, docName);
    onApplyCompressed(loaded.descriptors);
    close();
  });
}

/**
 * 4. PDF Resizer Modal (Presets + Custom mm/cm/in/pt + Fit/Fill/Stretch + Live Preview!)
 */
export function showResizeModal({ pages, activeIndex, selectedIds, docName, onApplyResize, showProgress, hideProgress, toast }) {
  const firstPage = pages[activeIndex] || pages[0];
  let unit = 'mm';

  const body = `
    <div class="resize-preview-wrap">
      <div class="resize-sheet" id="rs-preview-sheet" style="width:74px;height:104px;">
        <div class="resize-inner" id="rs-preview-inner" style="width:85%;height:85%;">A4</div>
      </div>
    </div>
    <div class="field-row">
      <div class="field">
        <label>${t('presetLabel')}</label>
        <select class="select" id="rs-preset">
          ${Object.entries(PAGE_SIZES)
            .map(([k, v]) => `<option value="${k}">${v.label}</option>`)
            .join('')}
        </select>
      </div>
      <div class="field">
        <label>${t('orientationLabel')}</label>
        <select class="select" id="rs-orient">
          <option value="auto">${t('auto')}</option>
          <option value="portrait">${t('portrait')}</option>
          <option value="landscape">${t('landscape')}</option>
        </select>
      </div>
    </div>
    <div class="field-row" style="grid-template-columns:1fr 1fr 0.75fr;">
      <div class="field">
        <label>${t('widthLabel')}</label>
        <input type="number" class="input mono" id="rs-w" step="0.5" value="210" />
      </div>
      <div class="field">
        <label>${t('heightLabel')}</label>
        <input type="number" class="input mono" id="rs-h" step="0.5" value="297" />
      </div>
      <div class="field">
        <label>${t('unitLabel')}</label>
        <select class="select" id="rs-unit">
          <option value="mm" selected>mm</option>
          <option value="cm">cm</option>
          <option value="in">in</option>
          <option value="pt">pt</option>
        </select>
      </div>
    </div>
    <div class="field-row">
      <div class="field">
        <label>${t('fitModeLabel')}</label>
        <select class="select" id="rs-fit">
          <option value="contain">${t('fitContain')}</option>
          <option value="cover">${t('fitCover')}</option>
          <option value="stretch">${t('fitStretch')}</option>
        </select>
      </div>
      <div class="field">
        <label>${t('marginLabel')} (pt)</label>
        <div class="range-row">
          <input type="range" id="rs-margin" min="0" max="72" value="0" />
          <span id="rs-margin-val">0</span>
        </div>
      </div>
    </div>
    <div class="field-row">
      <div class="field">
        <label>${t('scopeLabel')}</label>
        <select class="select" id="rs-scope">
          <option value="all">${t('scopeAll')} (${pages.length})</option>
          <option value="current">${t('posBefore').includes('वर्तमान') ? 'वर्तमान पेज' : 'Current Page'} (#${activeIndex + 1})</option>
          ${selectedIds.size > 0 ? `<option value="selected">${t('scopeSelected')} (${selectedIds.size})</option>` : ''}
          <option value="range">${t('scopeRange')}</option>
        </select>
      </div>
      <div class="field" id="rs-range-wrap" style="display:none;">
        <label>${t('rangePlaceholder')}</label>
        <input type="text" class="input mono" id="rs-range" placeholder="1-10" />
      </div>
      <div class="field">
        <label>${t('bgColorLabel')}</label>
        <div class="color-input-wrap">
          <input type="color" id="rs-bg" value="#FFFFFF" />
          <span>#FFFFFF</span>
        </div>
      </div>
    </div>
  `;
  const footer = `
    <button type="button" class="btn btn-secondary" id="rs-cancel">${t('cancel')}</button>
    <button type="button" class="btn btn-secondary" id="rs-download">${icons.download(15)} ${t('resizeDownload')}</button>
    <button type="button" class="btn btn-primary" id="rs-apply">${icons.resize(15)} ${t('applyWorkspace')}</button>
  `;

  const { modal, close } = openModalShell(t('resizeTitle'), t('resizeSub'), body, footer);
  const presetEl = modal.querySelector('#rs-preset');
  const orientEl = modal.querySelector('#rs-orient');
  const wEl = modal.querySelector('#rs-w');
  const hEl = modal.querySelector('#rs-h');
  const unitEl = modal.querySelector('#rs-unit');
  const fitEl = modal.querySelector('#rs-fit');
  const marginEl = modal.querySelector('#rs-margin');
  const marginVal = modal.querySelector('#rs-margin-val');
  const scopeEl = modal.querySelector('#rs-scope');
  const rangeWrap = modal.querySelector('#rs-range-wrap');
  const bgEl = modal.querySelector('#rs-bg');
  const prevSheet = modal.querySelector('#rs-preview-sheet');
  const prevInner = modal.querySelector('#rs-preview-inner');

  const updatePreview = () => {
    const wPt = unitToPt(wEl.value, unit);
    const hPt = unitToPt(hEl.value, unit);
    const maxDim = 96;
    const s = Math.min(maxDim / wPt, maxDim / hPt);
    prevSheet.style.width = `${Math.max(36, Math.round(wPt * s))}px`;
    prevSheet.style.height = `${Math.max(36, Math.round(hPt * s))}px`;
    prevSheet.style.background = bgEl.value;
    const mPct = Math.round((Number(marginEl.value) / Math.max(wPt, hPt)) * 100);
    prevInner.style.width = `${Math.max(30, 100 - mPct * 2)}%`;
    prevInner.style.height = `${Math.max(30, 100 - mPct * 2)}%`;
    prevInner.textContent = presetEl.value === 'Custom' ? `${wEl.value}×${hEl.value}` : presetEl.value;
  };

  const syncPreset = () => {
    const key = presetEl.value;
    if (key === 'Custom') return updatePreview();
    const base = PAGE_SIZES[key];
    let wPt = base.w, hPt = base.h;
    if (orientEl.value === 'landscape') {
      wPt = Math.max(base.w, base.h);
      hPt = Math.min(base.w, base.h);
    } else if (orientEl.value === 'portrait') {
      wPt = Math.min(base.w, base.h);
      hPt = Math.max(base.w, base.h);
    } else if (firstPage && firstPage.width > firstPage.height) {
      wPt = Math.max(base.w, base.h);
      hPt = Math.min(base.w, base.h);
    }
    wEl.value = String(ptToUnit(wPt, unit));
    hEl.value = String(ptToUnit(hPt, unit));
    updatePreview();
  };

  presetEl.addEventListener('change', syncPreset);
  orientEl.addEventListener('change', syncPreset);
  wEl.addEventListener('input', () => {
    presetEl.value = 'Custom';
    updatePreview();
  });
  hEl.addEventListener('input', () => {
    presetEl.value = 'Custom';
    updatePreview();
  });
  unitEl.addEventListener('change', () => {
    const oldW = unitToPt(wEl.value, unit);
    const oldH = unitToPt(hEl.value, unit);
    unit = unitEl.value;
    wEl.value = String(ptToUnit(oldW, unit));
    hEl.value = String(ptToUnit(oldH, unit));
    updatePreview();
  });
  marginEl.addEventListener('input', () => {
    marginVal.textContent = marginEl.value;
    updatePreview();
  });
  bgEl.addEventListener('input', () => {
    bgEl.nextElementSibling.textContent = bgEl.value;
    updatePreview();
  });
  scopeEl.addEventListener('change', () => {
    rangeWrap.style.display = scopeEl.value === 'range' ? 'flex' : 'none';
  });

  syncPreset();

  const getTargetIndices = () => {
    if (scopeEl.value === 'current') return [activeIndex];
    if (scopeEl.value === 'selected') {
      return pages.map((p, i) => (selectedIds.has(p.id) ? i : -1)).filter((i) => i >= 0);
    }
    if (scopeEl.value === 'range') {
      return parsePageRange(modal.querySelector('#rs-range').value, pages.length);
    }
    return pages.map((_, i) => i);
  };

  const buildSpec = (page) => {
    const wPt = unitToPt(wEl.value, unit);
    const hPt = unitToPt(hEl.value, unit);
    let finalW = wPt;
    let finalH = hPt;
    if (orientEl.value === 'auto') {
      const pageLand = page.width > page.height;
      finalW = pageLand ? Math.max(wPt, hPt) : Math.min(wPt, hPt);
      finalH = pageLand ? Math.min(wPt, hPt) : Math.max(wPt, hPt);
    } else if (orientEl.value === 'landscape') {
      finalW = Math.max(wPt, hPt);
      finalH = Math.min(wPt, hPt);
    } else {
      finalW = Math.min(wPt, hPt);
      finalH = Math.max(wPt, hPt);
    }
    return {
      w: finalW,
      h: finalH,
      fitMode: fitEl.value,
      margin: Number(marginEl.value) || 0,
      bgColor: bgEl.value || '#FFFFFF',
    };
  };

  modal.querySelector('#rs-cancel').addEventListener('click', close);

  modal.querySelector('#rs-apply').addEventListener('click', () => {
    const indices = getTargetIndices();
    if (!indices.length) {
      toast(t('noSelectionToast'), 'error');
      return;
    }
    onApplyResize(indices, buildSpec);
    toast(t('resizedToast', { n: indices.length }), 'ok');
    close();
  });

  modal.querySelector('#rs-download').addEventListener('click', async () => {
    const indices = getTargetIndices();
    if (!indices.length) {
      toast(t('noSelectionToast'), 'error');
      return;
    }
    const idxSet = new Set(indices);
    const cloned = pages.map((p, i) => (idxSet.has(i) ? { ...p, targetSize: buildSpec(p) } : p));
    showProgress(t('resizingPdf'), 0, cloned.length);
    try {
      const bytes = await exportDocument(cloned, (done, total) => showProgress(t('resizingPdf'), done, total));
      hideProgress();
      const base = docName.replace(/\.pdf$/i, '');
      downloadBytes(bytes, `${base}-resized.pdf`);
      toast(t('resizedToast', { n: indices.length }), 'ok');
      close();
    } catch {
      hideProgress();
      toast('Resize failed', 'error');
    }
  });
}

/**
 * 5. Move Selected Pages to Exact Position Modal (Crucial for 1,000+ page reordering!)
 */
export function showMoveToModal({ count, total, onMove }) {
  const body = `
    <div class="field">
      <label>${t('moveDesc', { n: count, max: total })}</label>
      <input type="number" class="input mono" id="mv-pos" min="1" max="${total}" value="1" />
    </div>
  `;
  const footer = `
    <button type="button" class="btn btn-secondary" id="mv-cancel">${t('cancel')}</button>
    <button type="button" class="btn btn-primary" id="mv-ok">${icons.move(15)} ${t('moveBtn')}</button>
  `;
  const { modal, close } = openModalShell(t('moveTitle'), '', body, footer);
  const posEl = modal.querySelector('#mv-pos');
  posEl.focus();
  posEl.select();
  modal.querySelector('#mv-cancel').addEventListener('click', close);
  modal.querySelector('#mv-ok').addEventListener('click', () => {
    const target = clamp((parseInt(posEl.value, 10) || 1) - 1, 0, total - 1);
    onMove(target);
    close();
  });
  posEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') modal.querySelector('#mv-ok').click();
  });
}
