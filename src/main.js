import './styles.css';
import { t, getLang, setLang } from './i18n.js';
import { icons } from './icons.js';
import {
  loadPdfBytes,
  loadImageFileAsPage,
  createSamplePdfBytes,
  exportDocument,
  clearThumbCacheForPage,
  invalidateAllThumbs,
  resetSources,
} from './pdfEngine.js';
import { VirtualSidebarList, VirtualOrganizeGrid } from './virtualGrid.js';
import { PageEditor } from './editor.js';
import {
  showAddPagesModal,
  showMergeModal,
  showCompressModal,
  showResizeModal,
  showMoveToModal,
  setBackToMenuHandler,
} from './modals.js';
import {
  showTranslateModal,
  showConvertModal,
  setExtraBackToMenuHandler,
} from './extraModals.js';
import { showScannerModal } from './scannerModal.js';
import { importFilesAsPageDescriptors } from './fileImporter.js';
import { uid, clamp, parsePageRange, downloadBytes, escapeHtml } from './utils.js';

// ================= Application State =================
const isMobileViewport = () => window.innerWidth <= 960;

const state = {
  mode: 'editor', // 'editor' | 'organize'
  docName: t('defaultDocName'),
  pages: [],
  activeIndex: 0,
  selectedIds: new Set(),
  lastSelectedIdx: null,
  tool: 'select',
  zoom: isMobileViewport() ? 0.56 : 1,
  density: 'med',
  sidebarOpen: !isMobileViewport(),
  inspectorOpen: !isMobileViewport(),
  mobileMenuOpen: false,
  installPrompt: null,
  isInstalled: window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true,
  theme: localStorage.getItem('pdfworld_theme') || 'light',
  lastSession: null,
  history: [],
  future: [],
};

function goToMainMenu() {
  if (state.pages.length > 0) {
    state.lastSession = {
      pages: state.pages,
      docName: state.docName,
      activeIndex: state.activeIndex,
      mode: state.mode,
    };
  }
  state.mobileMenuOpen = false;
  state.pages = [];
  state.selectedIds.clear();
  renderApp();
}

function resumeLastSession() {
  if (!state.lastSession?.pages?.length) return;
  state.pages = state.lastSession.pages;
  state.docName = state.lastSession.docName;
  state.activeIndex = clamp(state.lastSession.activeIndex || 0, 0, state.pages.length - 1);
  state.mode = state.lastSession.mode || 'editor';
  state.zoom = calcFitZoom();
  state.lastSession = null;
  renderApp();
}

setBackToMenuHandler(goToMainMenu);
setExtraBackToMenuHandler(goToMainMenu);

document.documentElement.setAttribute('data-theme', state.theme);

function calcFitZoom() {
  const w = window.innerWidth;
  if (w <= 640) return clamp((w - 28) / 680, 0.36, 0.9);
  if (w <= 960) return clamp((w - 48) / 680, 0.55, 1.15);
  const vp = document.getElementById('canvas-viewport');
  const availW = Math.max(300, (vp?.clientWidth || 760) - 64);
  return clamp(availW / 680, 0.5, 1.35);
}

// Register Service Worker for Chrome/Android/Desktop installability & offline caching
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    const swUrl = new URL('sw.js', document.baseURI).href;
    navigator.serviceWorker.register(swUrl).catch(() => {});
  });
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  state.installPrompt = e;
  renderInstallTriggers();
});

window.addEventListener('appinstalled', () => {
  state.installPrompt = null;
  state.isInstalled = true;
  renderInstallTriggers();
  toast(t('appInstalledToast'), 'ok');
});

async function triggerInstallApp() {
  if (state.installPrompt) {
    state.installPrompt.prompt();
    const { outcome } = await state.installPrompt.userChoice;
    if (outcome === 'accepted') {
      state.installPrompt = null;
      renderInstallTriggers();
    }
    return;
  }
  toast(t('installHintIos'), 'info');
}

function renderInstallTriggers() {
  document.querySelectorAll('.js-install-btn').forEach((btn) => {
    btn.style.display = state.isInstalled ? 'none' : 'inline-flex';
    btn.classList.toggle('install-ready', !!state.installPrompt);
  });
}

let sidebarList = null;
let orgGrid = null;
let pageEditor = null;

// ================= Toast & Progress Helpers =================
function toast(message, type = 'info') {
  const root = document.getElementById('toast-root');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.2s';
    setTimeout(() => el.remove(), 220);
  }, 2800);
}

function showProgress(title, done = 0, total = 100, onCancel = null) {
  const root = document.getElementById('progress-root');
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  let card = root.querySelector('.progress-card');
  if (!card) {
    root.innerHTML = `
      <div class="progress-backdrop">
        <div class="progress-card">
          <div class="progress-title">
            <span id="prog-title">${escapeHtml(title)}</span>
            <span id="prog-pct" class="mono">${pct}%</span>
          </div>
          <div class="progress-bar-track"><div class="progress-bar-fill" id="prog-fill" style="width:${pct}%"></div></div>
          <div style="display:flex;align-items:center;justify-content:space-between;">
            <span class="progress-sub" id="prog-sub">${done} / ${total}</span>
            ${onCancel ? `<button type="button" class="btn btn-sm btn-ghost" id="prog-cancel">${t('cancel')}</button>` : ''}
          </div>
        </div>
      </div>
    `;
    if (onCancel) {
      root.querySelector('#prog-cancel')?.addEventListener('click', onCancel);
    }
  } else {
    root.querySelector('#prog-title').textContent = title;
    root.querySelector('#prog-pct').textContent = `${pct}%`;
    root.querySelector('#prog-fill').style.width = `${pct}%`;
    root.querySelector('#prog-sub').textContent = `${done} / ${total}`;
  }
}

function hideProgress() {
  document.getElementById('progress-root').innerHTML = '';
}

// ================= History (Undo / Redo) =================
function clonePagesSnapshot() {
  return state.pages.map((p) => ({
    ...p,
    targetSize: p.targetSize ? { ...p.targetSize } : null,
    edits: (p.edits || []).map((e) => ({
      ...e,
      coverRect: e.coverRect ? { ...e.coverRect } : undefined,
      points: e.points ? e.points.map((pt) => ({ ...pt })) : undefined,
    })),
  }));
}

function pushHistory() {
  // Keep lightweight cap on history (avoid huge memory clones on 5,000-page docs)
  const cap = state.pages.length > 800 ? 6 : 25;
  state.history.push({ pages: clonePagesSnapshot(), activeIndex: state.activeIndex });
  if (state.history.length > cap) state.history.shift();
  state.future = [];
  updateUndoRedoButtons();
}

function undo() {
  if (!state.history.length) return;
  state.future.push({ pages: clonePagesSnapshot(), activeIndex: state.activeIndex });
  const prev = state.history.pop();
  state.pages = prev.pages;
  state.activeIndex = clamp(prev.activeIndex, 0, Math.max(0, state.pages.length - 1));
  invalidateAllThumbs();
  syncWorkspace(true);
}

function redo() {
  if (!state.future.length) return;
  state.history.push({ pages: clonePagesSnapshot(), activeIndex: state.activeIndex });
  const next = state.future.pop();
  state.pages = next.pages;
  state.activeIndex = clamp(next.activeIndex, 0, Math.max(0, state.pages.length - 1));
  invalidateAllThumbs();
  syncWorkspace(true);
}

function updateUndoRedoButtons() {
  const u = document.getElementById('btn-undo');
  const r = document.getElementById('btn-redo');
  if (u) u.disabled = state.history.length === 0;
  if (r) r.disabled = state.future.length === 0;
}

// ================= File Loading Helpers =================
async function openFiles(fileList, append = false) {
  const arr = Array.from(fileList || []);
  if (!arr.length) return;

  const hi = getLang() === 'hi';
  showProgress(t('loadingPdf'), 0, arr.length);

  try {
    const { descriptors: newDescs, skippedFiles, firstName } = await importFilesAsPageDescriptors(
      arr,
      { pageSize: 'A4', orientation: 'auto' },
      (fname, done, tot) => {
        showProgress(`${t('loadingPdf')} (${fname})`, Math.round(done * 10) / 10, tot);
      }
    );
    hideProgress();

    if (skippedFiles.length) {
      toast(
        hi
          ? `ये फ़ाइलें सपोर्ट नहीं हुईं: ${skippedFiles.join(', ')}`
          : `Skipped unsupported file(s): ${skippedFiles.join(', ')}`,
        'error'
      );
    }
    if (!newDescs.length) return;

    if (!append || !state.pages.length) {
      state.history = [];
      state.future = [];
      state.selectedIds.clear();
      state.pages = newDescs;
      state.activeIndex = 0;
      state.zoom = calcFitZoom();
      state.docName = (firstName || 'document').replace(/\.[^.]+$/, '') + '.pdf';
      renderApp();
    } else {
      pushHistory();
      state.pages.push(...newDescs);
      toast(t('pagesAddedToast', { n: newDescs.length }), 'ok');
      syncWorkspace();
    }
  } catch (err) {
    hideProgress();
    toast(hi ? 'फ़ाइल लोड नहीं हो सकी।' : 'Failed to load file(s).', 'error');
    console.error(err);
  }
}

async function openSamplePdf() {
  showProgress(t('loadingPdf'), 0, 1);
  try {
    const bytes = await createSamplePdfBytes();
    const loaded = await loadPdfBytes(bytes, 'pdf-world-sample.pdf');
    hideProgress();
    state.history = [];
    state.future = [];
    state.selectedIds.clear();
    state.pages = loaded.descriptors;
    state.activeIndex = 0;
    state.zoom = calcFitZoom();
    state.docName = 'PDF-World-Sample.pdf';
    state.mode = 'editor';
    state.tool = 'textEdit';
    renderApp();
  } catch (err) {
    hideProgress();
    console.error(err);
    toast('Could not generate sample PDF', 'error');
  }
}

// ================= Page Operations =================
function rotatePages(indices, deltaDeg) {
  if (!indices.length) return;
  pushHistory();
  for (const idx of indices) {
    const p = state.pages[idx];
    if (!p) continue;
    p.rotation = (((p.rotation || 0) + deltaDeg) % 360 + 360) % 360;
    clearThumbCacheForPage(p.id);
  }
  syncWorkspace(true);
}

function duplicatePages(indices) {
  if (!indices.length) return;
  pushHistory();
  const sorted = [...indices].sort((a, b) => b - a);
  for (const idx of sorted) {
    const orig = state.pages[idx];
    if (!orig) continue;
    const copy = {
      ...orig,
      id: uid('pg'),
      targetSize: orig.targetSize ? { ...orig.targetSize } : null,
      edits: (orig.edits || []).map((e) => ({ ...e, id: uid('ed') })),
    };
    state.pages.splice(idx + 1, 0, copy);
  }
  toast(t('pagesAddedToast', { n: indices.length }), 'ok');
  syncWorkspace();
}

function deletePages(indices) {
  if (!indices.length) return;
  if (state.pages.length - indices.length < 1) {
    toast(t('cannotDeleteAllToast'), 'error');
    return;
  }
  pushHistory();
  const idxSet = new Set(indices);
  state.pages = state.pages.filter((p, i) => {
    if (idxSet.has(i)) {
      state.selectedIds.delete(p.id);
      return false;
    }
    return true;
  });
  state.activeIndex = clamp(state.activeIndex, 0, state.pages.length - 1);
  toast(t('pagesDeletedToast', { n: indices.length }), 'ok');
  syncWorkspace(true);
}

function reorderPage(fromIdx, toIdx) {
  if (fromIdx === toIdx || fromIdx < 0 || fromIdx >= state.pages.length) return;
  pushHistory();
  const [moved] = state.pages.splice(fromIdx, 1);
  const adjusted = toIdx > fromIdx ? toIdx - 1 : toIdx;
  const clamped = clamp(adjusted, 0, state.pages.length);
  state.pages.splice(clamped, 0, moved);
  state.activeIndex = clamped;
  syncWorkspace(true);
}

function moveSelectedToPosition(targetIdx) {
  const selected = state.pages.filter((p) => state.selectedIds.has(p.id));
  if (!selected.length) return;
  pushHistory();
  const remaining = state.pages.filter((p) => !state.selectedIds.has(p.id));
  const pos = clamp(targetIdx, 0, remaining.length);
  remaining.splice(pos, 0, ...selected);
  state.pages = remaining;
  state.activeIndex = pos;
  toast(t('doneToast'), 'ok');
  syncWorkspace(true);
}

async function extractSelectedPages() {
  const chosen = state.pages.filter((p) => state.selectedIds.has(p.id));
  if (!chosen.length) {
    toast(t('noSelectionToast'), 'error');
    return;
  }
  showProgress(t('exportingPdf'), 0, chosen.length);
  try {
    const bytes = await exportDocument(chosen, (d, tot) => showProgress(t('exportingPdf'), d, tot));
    hideProgress();
    const base = state.docName.replace(/\.pdf$/i, '');
    downloadBytes(bytes, `${base}-extracted.pdf`);
    toast(t('doneToast'), 'ok');
  } catch {
    hideProgress();
    toast('Extract failed', 'error');
  }
}

async function downloadFullPdf() {
  if (!state.pages.length) {
    toast(t('noDocToast'), 'error');
    return;
  }
  showProgress(t('exportingPdf'), 0, state.pages.length);
  try {
    const bytes = await exportDocument(state.pages, (d, tot) => showProgress(t('exportingPdf'), d, tot));
    hideProgress();
    downloadBytes(bytes, state.docName || t('defaultDocName'));
    toast(t('doneToast'), 'ok');
  } catch (err) {
    hideProgress();
    console.error(err);
    toast('Export failed', 'error');
  }
}

// ================= Tool Modal Launchers =================
function openAddPages(defaultPos = 'after', defaultTab = 'files') {
  showAddPagesModal({
    totalPages: state.pages.length,
    activeIndex: state.activeIndex,
    defaultPos: state.pages.length ? defaultPos : 'end',
    defaultTab,
    showProgress,
    hideProgress,
    toast,
    onOpenScanner: openScanner,
    onAdd: (newDescs, insertAt, firstName = '') => {
      if (!state.pages.length) {
        state.history = [];
        state.future = [];
        state.pages = newDescs;
        state.activeIndex = 0;
        state.zoom = calcFitZoom();
        state.docName = firstName ? `${firstName.replace(/\.[^.]+$/, '')}.pdf` : t('defaultDocName');
        state.mode = newDescs.length > 20 ? 'organize' : 'editor';
        toast(t('pagesAddedToast', { n: newDescs.length }), 'ok');
        renderApp();
      } else {
        pushHistory();
        state.pages.splice(insertAt, 0, ...newDescs);
        state.activeIndex = insertAt;
        toast(t('pagesAddedToast', { n: newDescs.length }), 'ok');
        syncWorkspace(true);
        if (state.mode === 'editor') sidebarList?.scrollToIndex(insertAt);
        else orgGrid?.scrollToIndex(insertAt);
      }
    },
  });
}

function openScanner() {
  showScannerModal({
    hasActiveDoc: state.pages.length > 0,
    onBackToMenu: goToMainMenu,
    showProgress,
    hideProgress,
    toast,
    onAddScannedPages: (descs, name) => {
      if (!state.pages.length) {
        state.history = [];
        state.future = [];
        state.pages = descs;
        state.activeIndex = 0;
        state.zoom = calcFitZoom();
        state.docName = name || 'scanned-document.pdf';
        state.mode = 'editor';
        renderApp();
      } else {
        pushHistory();
        state.pages.push(...descs);
        state.activeIndex = state.pages.length - descs.length;
        syncWorkspace(true);
        if (state.mode === 'editor') sidebarList?.scrollToIndex(state.activeIndex);
        else orgGrid?.scrollToIndex(state.activeIndex);
      }
    },
  });
}

function openMerge() {
  showMergeModal({
    hasActiveDoc: state.pages.length > 0,
    onAppendToEditor: (descs) => {
      pushHistory();
      state.pages.push(...descs);
      if (state.pages.length === descs.length) renderApp();
      else syncWorkspace(true);
    },
    showProgress,
    hideProgress,
    toast,
  });
}

function openCompress() {
  if (!state.pages.length) {
    toast(t('noDocToast'), 'error');
    return;
  }
  showCompressModal({
    pages: state.pages,
    selectedIds: state.selectedIds,
    docName: state.docName,
    onApplyCompressed: (newDescs) => {
      pushHistory();
      state.pages = newDescs;
      state.activeIndex = clamp(state.activeIndex, 0, Math.max(0, state.pages.length - 1));
      state.selectedIds.clear();
      invalidateAllThumbs();
      syncWorkspace(true);
    },
    showProgress,
    hideProgress,
    toast,
  });
}

function openResize() {
  if (!state.pages.length) {
    toast(t('noDocToast'), 'error');
    return;
  }
  showResizeModal({
    pages: state.pages,
    activeIndex: state.activeIndex,
    selectedIds: state.selectedIds,
    docName: state.docName,
    onApplyResize: (indices, buildSpec) => {
      pushHistory();
      for (const idx of indices) {
        const p = state.pages[idx];
        if (!p) continue;
        p.targetSize = buildSpec(p);
        clearThumbCacheForPage(p.id);
      }
      syncWorkspace(true);
    },
    showProgress,
    hideProgress,
    toast,
  });
}

function openTranslate() {
  showTranslateModal({
    pages: state.pages,
    activeIndex: state.activeIndex,
    selectedIds: state.selectedIds,
    docName: state.docName,
    onApplyTranslations: (results) => {
      pushHistory();
      for (const r of results) {
        const pg = state.pages[r.pageIndex];
        if (!pg || !r.items.length) continue;
        pg.edits = [...(pg.edits || []), ...r.items.map((it) => it.edit)];
        clearThumbCacheForPage(pg.id);
      }
      syncWorkspace(true);
    },
    onLoadTranslatedDoc: (newDescs, name) => {
      state.history = [];
      state.future = [];
      state.selectedIds.clear();
      state.pages = newDescs;
      state.activeIndex = 0;
      state.docName = name;
      state.mode = 'editor';
      renderApp();
    },
    showProgress,
    hideProgress,
    toast,
  });
}

function openConvert(initialMode = 'pdf-to-jpg') {
  showConvertModal({
    pages: state.pages,
    activeIndex: state.activeIndex,
    selectedIds: state.selectedIds,
    docName: state.docName,
    initialMode: state.pages.length ? initialMode : 'img-to-pdf',
    onOpenConvertedPdf: (descs, name) => {
      state.history = [];
      state.future = [];
      state.selectedIds.clear();
      state.pages = descs;
      state.activeIndex = 0;
      state.docName = name;
      state.mode = 'editor';
      renderApp();
    },
    showProgress,
    hideProgress,
    toast,
  });
}

// ================= Rendering =================
function renderHeader() {
  const hasDoc = state.pages.length > 0;
  const hi = getLang() === 'hi';
  return `
    <header class="topbar">
      <div class="topbar-left">
        ${hasDoc ? `
          <button type="button" class="btn btn-sm btn-subtle hdr-back-btn" id="btn-back-menu" title="${hi ? 'मुख्य मेनू पर वापस जाएं' : 'Back to Main Menu'}">
            ${icons.arrowLeft(15)}<span class="hide-xs">${hi ? 'मेनू' : 'Menu'}</span>
          </button>
        ` : ''}
        <button type="button" class="brand-btn" id="btn-home" title="${t('brand')}">
          ${icons.logo}
          <span class="brand-name">${t('brand')}</span>
        </button>
        ${hasDoc ? `
          <div class="doc-divider hide-sm"></div>
          <input type="text" class="doc-title-input hide-sm" id="doc-name-input" value="${escapeHtml(state.docName)}" aria-label="Document name" />
          <span class="page-pill hide-xs" id="header-page-pill">${t('pagesCount', { n: state.pages.length })}</span>
        ` : ''}
      </div>

      ${hasDoc ? `
        <div class="topbar-center">
          <div class="mode-switch" role="tablist">
            <button type="button" class="mode-tab ${state.mode === 'editor' ? 'active' : ''}" data-mode="editor" role="tab">
              ${icons.edit(15)}<span>${t('editor')}</span>
            </button>
            <button type="button" class="mode-tab ${state.mode === 'organize' ? 'active' : ''}" data-mode="organize" role="tab">
              ${icons.grid(15)}<span>${t('organize')}</span>
            </button>
          </div>
        </div>
      ` : ''}

      <div class="topbar-right">
        <button type="button" class="btn btn-sm btn-ghost desktop-tool-btn" id="hdr-scan" title="${hi ? 'कैमरा से स्कैन करें' : 'Scan Document'}">${icons.camera(15)}<span>${hi ? 'स्कैन' : 'Scan'}</span></button>
        <button type="button" class="btn btn-sm btn-ghost desktop-tool-btn" id="hdr-translate" title="${t('translate')}">${icons.languages(15)}<span>${t('translate')}</span></button>
        <button type="button" class="btn btn-sm btn-ghost desktop-tool-btn" id="hdr-convert" title="${t('convert')}">${icons.convert(15)}<span>${t('convert')}</span></button>
        <button type="button" class="btn btn-sm btn-ghost desktop-tool-btn" id="hdr-merge" title="${t('merge')}">${icons.merge(15)}<span>${t('merge')}</span></button>
        <button type="button" class="btn btn-sm btn-ghost desktop-tool-btn" id="hdr-compress" title="${t('compress')}">${icons.compress(15)}<span>${t('compress')}</span></button>
        <button type="button" class="btn btn-sm btn-ghost desktop-tool-btn" id="hdr-resize" title="${t('resize')}">${icons.resize(15)}<span>${t('resize')}</span></button>
        <button type="button" class="btn btn-sm btn-subtle desktop-tool-btn js-install-btn" id="hdr-install" style="display:${state.isInstalled ? 'none' : 'inline-flex'};" title="${t('installApp')}">${icons.install(15)}<span>${t('installShort')}</span></button>
        <div class="doc-divider desktop-tool-btn"></div>
        <button type="button" class="lang-btn desktop-tool-btn" id="hdr-lang" title="Switch language">${hi ? 'EN' : 'हि'}</button>
        <button type="button" class="btn btn-icon btn-ghost desktop-tool-btn" id="hdr-theme" title="Theme">${state.theme === 'dark' ? icons.sun(16) : icons.moon(16)}</button>
        <button type="button" class="btn btn-icon btn-subtle mobile-menu-btn" id="hdr-mobile-menu" title="${t('toolsMenu')}" aria-expanded="${state.mobileMenuOpen}">${icons.menu(18)}</button>
        ${hasDoc ? `
          <button type="button" class="btn btn-primary" id="hdr-download">${icons.download(16)}<span class="hide-sm">${t('download')}</span></button>
        ` : `
          <button type="button" class="btn btn-primary" id="hdr-open">${icons.upload(16)}<span class="hide-xs">${t('openPdf')}</span></button>
        `}
      </div>
    </header>
    <div class="mobile-menu-panel${state.mobileMenuOpen ? ' open' : ''}" id="mobile-menu-panel">
      <div class="mobile-menu-grid">
        ${hasDoc ? `<button type="button" class="mobile-menu-item" id="mm-home">${icons.arrowLeft(18)}<span>${hi ? 'मुख्य मेनू' : 'Main Menu'}</span></button>` : ''}
        <button type="button" class="mobile-menu-item" id="mm-scan">${icons.camera(18)}<span>${hi ? 'कैमरा स्कैन' : 'Scan'}</span></button>
        <button type="button" class="mobile-menu-item" id="mm-translate">${icons.languages(18)}<span>${t('translate')}</span></button>
        <button type="button" class="mobile-menu-item" id="mm-convert">${icons.convert(18)}<span>${t('convert')}</span></button>
        <button type="button" class="mobile-menu-item" id="mm-merge">${icons.merge(18)}<span>${t('merge')}</span></button>
        <button type="button" class="mobile-menu-item" id="mm-compress">${icons.compress(18)}<span>${t('compress')}</span></button>
        <button type="button" class="mobile-menu-item" id="mm-resize">${icons.resize(18)}<span>${t('resize')}</span></button>
        <button type="button" class="mobile-menu-item js-install-btn" id="mm-install" style="display:${state.isInstalled ? 'none' : 'inline-flex'};">${icons.install(18)}<span>${t('installApp')}</span></button>
        <button type="button" class="mobile-menu-item" id="mm-lang">${icons.edit(16)}<span>${hi ? 'English' : 'हिंदी'}</span></button>
        <button type="button" class="mobile-menu-item" id="mm-theme">${state.theme === 'dark' ? icons.sun(18) : icons.moon(18)}<span>${state.theme === 'dark' ? 'Light' : 'Dark'}</span></button>
      </div>
    </div>
  `;
}

function renderWelcome() {
  const hi = getLang() === 'hi';
  return `
    <main class="welcome-screen">
      <div class="welcome-card">
        <div class="welcome-hero">
          <h1>${icons.logo} ${t('brand')}</h1>
          <p>${t('tagline')}</p>
        </div>

        ${state.lastSession?.pages?.length ? `
          <button type="button" class="resume-pill" id="wl-resume">
            ${icons.edit(15)}
            <span>${hi ? 'पिछला PDF वापस खोलें:' : 'Resume:'} <strong>${escapeHtml(state.lastSession.docName)}</strong> (${state.lastSession.pages.length}p)</span>
          </button>
        ` : ''}

        <div class="dropzone" id="welcome-drop">
          <div class="dropzone-icon">${icons.upload(28)}</div>
          <div class="dropzone-title">${t('dropTitle')}</div>
          <div class="dropzone-sub">${t('dropSub')}</div>
          <div class="dropzone-actions">
            <button type="button" class="btn btn-primary btn-lg" id="wl-open">${icons.upload(18)} ${t('openPdf')}</button>
            <button type="button" class="btn btn-secondary btn-lg" id="wl-scan">${icons.camera(18)} ${hi ? 'कैमरा से स्कैन करें' : 'Scan with Camera'}</button>
            <button type="button" class="btn btn-secondary btn-lg" id="wl-sample">${icons.sparkles(18)} ${t('samplePdf')}</button>
            <button type="button" class="btn btn-subtle btn-lg js-install-btn" id="wl-install" style="display:${state.isInstalled ? 'none' : 'inline-flex'};">${icons.install(18)} ${t('installApp')}</button>
          </div>
        </div>

        <div class="quick-tools">
          <button type="button" class="quick-tool-btn" id="qt-blank">
            <div class="quick-tool-icon">${icons.filePlus(18)}</div>
            <div class="quick-tool-title">${hi ? 'PDF बनाएं / फ़ाइलें जोड़ें' : 'Create PDF / Add Files'}</div>
            <div class="quick-tool-desc">${hi ? 'JPG, PNG, PDF, TXT, स्कैन या खाली पेज' : 'JPG, PNG, PDF, TXT, Scan or blank'}</div>
          </button>
          <button type="button" class="quick-tool-btn" id="qt-translate">
            <div class="quick-tool-icon">${icons.languages(18)}</div>
            <div class="quick-tool-title">${t('translate')}</div>
            <div class="quick-tool-desc">${getLang() === 'hi' ? 'लेआउट सुरक्षित ट्रांसलेट (एज इट इज)' : 'Layout-preserving PDF translate'}</div>
          </button>
          <button type="button" class="quick-tool-btn" id="qt-convert">
            <div class="quick-tool-icon">${icons.convert(18)}</div>
            <div class="quick-tool-title">${t('convert')}</div>
            <div class="quick-tool-desc">JPG, PNG, WebP, CBR/CBZ, TXT</div>
          </button>
          <button type="button" class="quick-tool-btn" id="qt-merge">
            <div class="quick-tool-icon">${icons.merge(18)}</div>
            <div class="quick-tool-title">${t('merge')}</div>
            <div class="quick-tool-desc">${getLang() === 'hi' ? '2+ PDF फ़ाइलें जोड़ें' : 'Combine 2+ PDFs cleanly'}</div>
          </button>
          <button type="button" class="quick-tool-btn" id="qt-compress">
            <div class="quick-tool-icon">${icons.compress(18)}</div>
            <div class="quick-tool-title">${t('compress')}</div>
            <div class="quick-tool-desc">${getLang() === 'hi' ? 'PDF साइज़ छोटा करें' : 'Shrink file size fast'}</div>
          </button>
          <button type="button" class="quick-tool-btn" id="qt-resize">
            <div class="quick-tool-icon">${icons.resize(18)}</div>
            <div class="quick-tool-title">${t('resize')}</div>
            <div class="quick-tool-desc">${getLang() === 'hi' ? 'A4, लेटर, लीगल, कस्टम' : 'A4, Letter, Legal, Custom'}</div>
          </button>
        </div>

        <div class="privacy-note">${icons.lock(14)} ${t('privacyBadge')}</div>
      </div>
    </main>
  `;
}

function getToolHint() {
  switch (state.tool) {
    case 'textEdit': return t('hintTextEdit');
    case 'addText': return t('hintAddText');
    case 'draw':
    case 'highlight': return t('hintDraw');
    case 'rect':
    case 'circle': return t('hintShape');
    case 'whiteout': return t('hintWhiteout');
    default: return '';
  }
}

function renderEditorView() {
  const hint = getToolHint();
  const toolBtn = (id, iconFn, labelKey, compactHide = false) =>
    `<button type="button" class="tool-btn${state.tool === id ? ' active' : ''}${compactHide ? ' compact-hide' : ''}" data-tool="${id}" title="${t(labelKey)}">${iconFn(16)}<span>${t(labelKey)}</span></button>`;

  return `
    <div class="workspace">
      <div class="drawer-backdrop${isMobileViewport() && (state.sidebarOpen || state.inspectorOpen) ? ' open' : ''}" id="drawer-backdrop"></div>
      <aside class="sidebar${state.sidebarOpen ? '' : ' collapsed'}" id="ed-sidebar">
        <div class="sidebar-head">
          <div class="sidebar-jump">
            <input type="number" id="sb-jump" min="1" max="${state.pages.length}" value="${state.activeIndex + 1}" title="${t('jumpPlaceholder')}" />
            <span id="sb-total">/ ${state.pages.length}</span>
            <button type="button" class="btn btn-icon btn-ghost" style="margin-left:auto;" id="sb-add-pdf" title="${getLang() === 'hi' ? 'फ़ाइलें जोड़ें (JPG, PDF, TXT...)' : 'Add Files (JPG, PDF, TXT...)'}">${icons.files(15)}</button>
          </div>
          <div class="sidebar-add-row">
            <button type="button" class="btn btn-sm btn-secondary" id="sb-add-page">${icons.plus(14)} ${getLang() === 'hi' ? 'पेज / फ़ाइल' : 'Page / File'}</button>
          </div>
        </div>
        <div class="sidebar-scroll" id="sb-scroll"></div>
      </aside>

      <main class="editor-main">
        <div class="tool-ribbon">
          <div class="tool-group">
            <button type="button" class="btn btn-icon btn-ghost" id="btn-toggle-sb" title="Pages">${icons.sidebar(16)}</button>
            <div class="tool-sep"></div>
            ${toolBtn('select', icons.pointer, 'toolSelect')}
            ${toolBtn('textEdit', icons.textCursor, 'toolTextEdit')}
            ${toolBtn('addText', icons.textEdit, 'toolAddText')}
            ${toolBtn('whiteout', icons.eraser, 'toolWhiteout', true)}
            ${toolBtn('highlight', icons.highlighter, 'toolHighlight', true)}
            ${toolBtn('draw', icons.pen, 'toolDraw', true)}
            ${toolBtn('rect', icons.square, 'toolRect', true)}
            ${toolBtn('circle', icons.circle, 'toolCircle', true)}
            <button type="button" class="tool-btn compact-hide" id="btn-insert-img" title="${t('toolImage')}">${icons.image(16)}<span>${t('toolImage')}</span></button>
          </div>

          <div class="tool-group">
            <button type="button" class="btn btn-icon btn-ghost" id="btn-undo" title="${t('undo')} (Ctrl+Z)" ${state.history.length ? '' : 'disabled'}>${icons.undo(16)}</button>
            <button type="button" class="btn btn-icon btn-ghost" id="btn-redo" title="${t('redo')} (Ctrl+Y)" ${state.future.length ? '' : 'disabled'}>${icons.redo(16)}</button>
            <div class="tool-sep"></div>
            <button type="button" class="btn btn-icon btn-ghost" id="btn-zoom-out" title="Zoom Out">${icons.minus(15)}</button>
            <span class="zoom-readout" id="zoom-readout">${Math.round(state.zoom * 100)}%</span>
            <button type="button" class="btn btn-icon btn-ghost" id="btn-zoom-in" title="Zoom In">${icons.plus(15)}</button>
            <button type="button" class="btn btn-sm btn-ghost" id="btn-zoom-fit" title="${t('zoomFit')}">${icons.fit(14)}</button>
            <button type="button" class="btn btn-icon btn-ghost mobile-insp-btn" id="btn-toggle-insp" title="${t('settingsPanel')}">${icons.sliders(15)}</button>
          </div>
        </div>

        <div class="tool-hint-bar" id="tool-hint-bar" style="display:${hint ? 'flex' : 'none'};">
          <span id="tool-hint-text">${hint}</span>
        </div>

        <div class="canvas-viewport" id="canvas-viewport">
          <div style="display:flex;flex-direction:column;align-items:center;gap:18px;width:100%;">
            <div class="page-stage" id="page-stage"></div>
            <div class="floating-page-nav">
              <button type="button" class="btn btn-icon btn-ghost" id="nav-prev">${icons.chevronLeft(16)}</button>
              <span id="nav-label">${t('pageOf', { cur: state.activeIndex + 1, total: state.pages.length })}</span>
              <button type="button" class="btn btn-icon btn-ghost" id="nav-next">${icons.chevronRight(16)}</button>
            </div>
          </div>
        </div>
      </main>

      <aside class="inspector${state.inspectorOpen ? '' : ' closed'}" id="ed-inspector"></aside>
    </div>
  `;
}

function renderOrganizeView() {
  const selCount = state.selectedIds.size;
  return `
    <div class="organize-view">
      <div class="organize-toolbar">
        <div class="org-group">
          <span class="page-pill" id="org-sel-pill">${t('selectedCount', { n: selCount })}</span>
          <button type="button" class="btn btn-sm btn-subtle" id="org-sel-all">${t('selectAll')}</button>
          <button type="button" class="btn btn-sm btn-subtle" id="org-sel-none">${t('selectNone')}</button>
          <button type="button" class="btn btn-sm btn-subtle" id="org-sel-inv">${t('invertSel')}</button>
          <form class="org-range-form" id="org-range-form">
            <input type="text" id="org-range-in" placeholder="${t('rangePlaceholder')}" />
            <button type="submit" class="btn btn-sm btn-secondary">${t('selectRange')}</button>
          </form>
        </div>

        <div class="org-group">
          <button type="button" class="btn btn-sm btn-secondary" id="org-add-pages">${icons.plus(14)} ${t('bulkAdd')}</button>
          <button type="button" class="btn btn-sm btn-secondary" id="org-add-pdf">${icons.files(14)} ${getLang() === 'hi' ? 'फ़ाइलें जोड़ें' : 'Add Files'}</button>
          <div class="tool-sep"></div>
          <button type="button" class="btn btn-sm btn-subtle" id="org-move" ${selCount ? '' : 'disabled'}>${icons.move(14)} ${t('moveTo')}</button>
          <button type="button" class="btn btn-icon btn-subtle" id="org-rot-l" title="${t('rotateLeft')}" ${selCount ? '' : 'disabled'}>${icons.rotateCcw(14)}</button>
          <button type="button" class="btn btn-icon btn-subtle" id="org-rot-r" title="${t('rotateRight')}" ${selCount ? '' : 'disabled'}>${icons.rotateCw(14)}</button>
          <button type="button" class="btn btn-icon btn-subtle" id="org-dup" title="${t('duplicate')}" ${selCount ? '' : 'disabled'}>${icons.copy(14)}</button>
          <button type="button" class="btn btn-sm btn-subtle" id="org-extract" ${selCount ? '' : 'disabled'}>${icons.scissors(14)} ${t('extract')}</button>
          <button type="button" class="btn btn-icon btn-danger" id="org-del" title="${t('delete')}" ${selCount ? '' : 'disabled'}>${icons.trash(14)}</button>
          <div class="tool-sep"></div>
          <div class="mode-switch">
            <button type="button" class="mode-tab ${state.density === 'small' ? 'active' : ''}" data-dens="small" style="padding:3px 8px;font-size:11.5px;">${t('densitySmall')}</button>
            <button type="button" class="mode-tab ${state.density === 'med' ? 'active' : ''}" data-dens="med" style="padding:3px 8px;font-size:11.5px;">${t('densityMed')}</button>
            <button type="button" class="mode-tab ${state.density === 'large' ? 'active' : ''}" data-dens="large" style="padding:3px 8px;font-size:11.5px;">${t('densityLarge')}</button>
          </div>
        </div>
      </div>

      <div class="organize-scroll" id="org-scroll"></div>
    </div>
  `;
}

function destroyViews() {
  sidebarList?.destroy();
  sidebarList = null;
  orgGrid?.destroy();
  orgGrid = null;
  pageEditor = null;
}

function renderApp() {
  destroyViews();
  const app = document.getElementById('app');
  const hasDoc = state.pages.length > 0;

  app.innerHTML = renderHeader() + (hasDoc ? (state.mode === 'editor' ? renderEditorView() : renderOrganizeView()) : renderWelcome());
  bindHeaderEvents();

  if (!hasDoc) {
    bindWelcomeEvents();
    return;
  }

  if (state.mode === 'editor') {
    mountEditorView();
  } else {
    mountOrganizeView();
  }
}

function syncWorkspace(forceRedraw = false) {
  const pill = document.getElementById('header-page-pill');
  if (pill) pill.textContent = t('pagesCount', { n: state.pages.length });
  updateUndoRedoButtons();

  if (state.mode === 'editor') {
    const sbJump = document.getElementById('sb-jump');
    const sbTot = document.getElementById('sb-total');
    const navLbl = document.getElementById('nav-label');
    if (sbJump) {
      sbJump.max = String(state.pages.length);
      sbJump.value = String(state.activeIndex + 1);
    }
    if (sbTot) sbTot.textContent = `/ ${state.pages.length}`;
    if (navLbl) navLbl.textContent = t('pageOf', { cur: state.activeIndex + 1, total: state.pages.length });
    sidebarList?.update(state.pages, state.activeIndex, forceRedraw);
    if (forceRedraw && pageEditor && state.pages[state.activeIndex]) {
      pageEditor.load(state.pages[state.activeIndex], state.zoom);
    }
  } else {
    const selCount = state.selectedIds.size;
    const selPill = document.getElementById('org-sel-pill');
    if (selPill) selPill.textContent = t('selectedCount', { n: selCount });
    ['org-move', 'org-rot-l', 'org-rot-r', 'org-dup', 'org-extract', 'org-del'].forEach((id) => {
      const btn = document.getElementById(id);
      if (btn) btn.disabled = selCount === 0;
    });
    orgGrid?.update(state.pages, state.selectedIds, state.density, forceRedraw);
  }
}

function bindHeaderEvents() {
  document.getElementById('btn-back-menu')?.addEventListener('click', goToMainMenu);
  document.getElementById('btn-home')?.addEventListener('click', () => {
    if (!state.pages.length) return;
    goToMainMenu();
  });
  document.getElementById('doc-name-input')?.addEventListener('change', (e) => {
    state.docName = e.target.value.trim() || t('defaultDocName');
  });
  document.querySelectorAll('.mode-tab[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.mode === btn.dataset.mode) return;
      state.mode = btn.dataset.mode;
      renderApp();
    });
  });
  const closeMobileMenu = () => {
    state.mobileMenuOpen = false;
    document.getElementById('mobile-menu-panel')?.classList.remove('open');
  };

  document.getElementById('hdr-mobile-menu')?.addEventListener('click', () => {
    state.mobileMenuOpen = !state.mobileMenuOpen;
    document.getElementById('mobile-menu-panel')?.classList.toggle('open', state.mobileMenuOpen);
  });
  document.getElementById('hdr-scan')?.addEventListener('click', openScanner);
  document.getElementById('hdr-translate')?.addEventListener('click', openTranslate);
  document.getElementById('hdr-convert')?.addEventListener('click', () => openConvert());
  document.getElementById('hdr-merge')?.addEventListener('click', openMerge);
  document.getElementById('hdr-compress')?.addEventListener('click', openCompress);
  document.getElementById('hdr-resize')?.addEventListener('click', openResize);
  document.getElementById('hdr-install')?.addEventListener('click', triggerInstallApp);

  document.getElementById('mm-home')?.addEventListener('click', () => { closeMobileMenu(); goToMainMenu(); });
  document.getElementById('mm-scan')?.addEventListener('click', () => { closeMobileMenu(); openScanner(); });
  document.getElementById('mm-translate')?.addEventListener('click', () => { closeMobileMenu(); openTranslate(); });
  document.getElementById('mm-convert')?.addEventListener('click', () => { closeMobileMenu(); openConvert(); });
  document.getElementById('mm-merge')?.addEventListener('click', () => { closeMobileMenu(); openMerge(); });
  document.getElementById('mm-compress')?.addEventListener('click', () => { closeMobileMenu(); openCompress(); });
  document.getElementById('mm-resize')?.addEventListener('click', () => { closeMobileMenu(); openResize(); });
  document.getElementById('mm-install')?.addEventListener('click', () => { closeMobileMenu(); triggerInstallApp(); });
  document.getElementById('mm-lang')?.addEventListener('click', () => {
    state.mobileMenuOpen = false;
    setLang(getLang() === 'hi' ? 'en' : 'hi');
    renderApp();
  });
  document.getElementById('mm-theme')?.addEventListener('click', () => {
    state.mobileMenuOpen = false;
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', state.theme);
    localStorage.setItem('pdfworld_theme', state.theme);
    renderApp();
  });

  document.getElementById('hdr-download')?.addEventListener('click', downloadFullPdf);
  document.getElementById('hdr-open')?.addEventListener('click', () => {
    const inp = document.getElementById('global-pdf-input');
    inp.dataset.append = '0';
    inp.click();
  });
  document.getElementById('hdr-lang')?.addEventListener('click', () => {
    setLang(getLang() === 'hi' ? 'en' : 'hi');
    renderApp();
  });
  document.getElementById('hdr-theme')?.addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', state.theme);
    localStorage.setItem('pdfworld_theme', state.theme);
    renderApp();
  });
}

function bindWelcomeEvents() {
  document.getElementById('wl-resume')?.addEventListener('click', resumeLastSession);
  const drop = document.getElementById('welcome-drop');
  const openPick = () => {
    const inp = document.getElementById('global-pdf-input');
    inp.dataset.append = '0';
    inp.click();
  };
  document.getElementById('wl-open')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openPick();
  });
  document.getElementById('wl-scan')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openScanner();
  });
  document.getElementById('wl-sample')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openSamplePdf();
  });
  document.getElementById('wl-install')?.addEventListener('click', (e) => {
    e.stopPropagation();
    triggerInstallApp();
  });
  drop?.addEventListener('click', openPick);
  drop?.addEventListener('dragover', (e) => {
    e.preventDefault();
    drop.classList.add('dragover');
  });
  drop?.addEventListener('dragleave', () => drop.classList.remove('dragover'));
  drop?.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('dragover');
    openFiles(e.dataTransfer.files, false);
  });

  document.getElementById('qt-blank')?.addEventListener('click', () => openAddPages('end'));
  document.getElementById('qt-translate')?.addEventListener('click', openTranslate);
  document.getElementById('qt-convert')?.addEventListener('click', () => openConvert('img-to-pdf'));
  document.getElementById('qt-merge')?.addEventListener('click', openMerge);
  document.getElementById('qt-compress')?.addEventListener('click', openCompress);
  document.getElementById('qt-resize')?.addEventListener('click', openResize);
}

function mountEditorView() {
  const syncBackdrop = () => {
    const bd = document.getElementById('drawer-backdrop');
    if (bd) bd.classList.toggle('open', isMobileViewport() && (state.sidebarOpen || state.inspectorOpen));
  };

  // Sidebar Virtual List
  const sbScroll = document.getElementById('sb-scroll');
  sidebarList = new VirtualSidebarList(sbScroll, {
    onSelect: (idx) => {
      state.activeIndex = idx;
      if (isMobileViewport()) {
        state.sidebarOpen = false;
        document.getElementById('ed-sidebar')?.classList.add('collapsed');
        syncBackdrop();
      }
      syncWorkspace(false);
      pageEditor.load(state.pages[idx], state.zoom);
      sidebarList.scrollToIndex(idx);
    },
    onReorder: (from, to) => reorderPage(from, to),
    onQuickAction: (act, idx) => {
      if (act === 'rot') rotatePages([idx], 90);
      else if (act === 'dup') duplicatePages([idx]);
      else if (act === 'del') deletePages([idx]);
    },
  });
  sidebarList.update(state.pages, state.activeIndex);

  // Page Editor
  const stageEl = document.getElementById('page-stage');
  const inspEl = document.getElementById('ed-inspector');
  pageEditor = new PageEditor(stageEl, inspEl, {
    pushHistory,
    onEditsChange: () => {
      sidebarList?.update(state.pages, state.activeIndex);
      updateUndoRedoButtons();
    },
    onPageAction: (act) => {
      if (act === 'rotL') rotatePages([state.activeIndex], -90);
      else if (act === 'rotR') rotatePages([state.activeIndex], 90);
      else if (act === 'insBefore') openAddPages('before');
      else if (act === 'insAfter') openAddPages('after');
      else if (act === 'dup') duplicatePages([state.activeIndex]);
      else if (act === 'resize') openResize();
    },
  });
  pageEditor.setTool(state.tool);
  pageEditor.load(state.pages[state.activeIndex], state.zoom);

  // Drawer Backdrop tap-to-close on mobile
  document.getElementById('drawer-backdrop')?.addEventListener('click', () => {
    state.sidebarOpen = false;
    state.inspectorOpen = false;
    document.getElementById('ed-sidebar')?.classList.add('collapsed');
    document.getElementById('ed-inspector')?.classList.add('closed');
    syncBackdrop();
  });

  // Sidebar & Inspector Controls
  document.getElementById('btn-toggle-sb')?.addEventListener('click', () => {
    state.sidebarOpen = !state.sidebarOpen;
    if (isMobileViewport() && state.sidebarOpen) {
      state.inspectorOpen = false;
      document.getElementById('ed-inspector')?.classList.add('closed');
    }
    document.getElementById('ed-sidebar')?.classList.toggle('collapsed', !state.sidebarOpen);
    syncBackdrop();
  });
  document.getElementById('btn-toggle-insp')?.addEventListener('click', () => {
    state.inspectorOpen = !state.inspectorOpen;
    if (isMobileViewport() && state.inspectorOpen) {
      state.sidebarOpen = false;
      document.getElementById('ed-sidebar')?.classList.add('collapsed');
    }
    document.getElementById('ed-inspector')?.classList.toggle('closed', !state.inspectorOpen);
    syncBackdrop();
  });
  document.getElementById('sb-add-page')?.addEventListener('click', () => openAddPages('after'));
  document.getElementById('sb-add-pdf')?.addEventListener('click', () => {
    const inp = document.getElementById('global-pdf-input');
    inp.dataset.append = '1';
    inp.click();
  });
  document.getElementById('sb-jump')?.addEventListener('change', (e) => {
    const n = clamp((parseInt(e.target.value, 10) || 1) - 1, 0, state.pages.length - 1);
    state.activeIndex = n;
    syncWorkspace(false);
    pageEditor.load(state.pages[n], state.zoom);
    sidebarList.scrollToIndex(n);
  });

  // Ribbon Tool Buttons
  document.querySelectorAll('.tool-btn[data-tool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.tool = btn.dataset.tool;
      document.querySelectorAll('.tool-btn[data-tool]').forEach((b) => b.classList.toggle('active', b === btn));
      pageEditor.setTool(state.tool);
      const hint = getToolHint();
      const bar = document.getElementById('tool-hint-bar');
      const txt = document.getElementById('tool-hint-text');
      if (bar && txt) {
        bar.style.display = hint ? 'flex' : 'none';
        txt.textContent = hint;
      }
    });
  });

  document.getElementById('btn-insert-img')?.addEventListener('click', () => {
    document.getElementById('insert-image-input').click();
  });
  document.getElementById('btn-undo')?.addEventListener('click', undo);
  document.getElementById('btn-redo')?.addEventListener('click', redo);

  const updateZoom = (z) => {
    state.zoom = clamp(z, 0.35, 2.5);
    pageEditor.setZoom(state.zoom);
    const zr = document.getElementById('zoom-readout');
    if (zr) zr.textContent = `${Math.round(state.zoom * 100)}%`;
  };
  document.getElementById('btn-zoom-in')?.addEventListener('click', () => updateZoom(state.zoom + 0.15));
  document.getElementById('btn-zoom-out')?.addEventListener('click', () => updateZoom(state.zoom - 0.15));
  document.getElementById('btn-zoom-fit')?.addEventListener('click', () => {
    updateZoom(calcFitZoom());
  });

  // Floating page nav
  document.getElementById('nav-prev')?.addEventListener('click', () => {
    if (state.activeIndex > 0) {
      state.activeIndex--;
      syncWorkspace(false);
      pageEditor.load(state.pages[state.activeIndex], state.zoom);
      sidebarList.scrollToIndex(state.activeIndex);
    }
  });
  document.getElementById('nav-next')?.addEventListener('click', () => {
    if (state.activeIndex < state.pages.length - 1) {
      state.activeIndex++;
      syncWorkspace(false);
      pageEditor.load(state.pages[state.activeIndex], state.zoom);
      sidebarList.scrollToIndex(state.activeIndex);
    }
  });
}

function mountOrganizeView() {
  const scrollEl = document.getElementById('org-scroll');
  orgGrid = new VirtualOrganizeGrid(scrollEl, {
    onToggleSelect: (idx, shiftKey) => {
      const p = state.pages[idx];
      if (!p) return;
      if (shiftKey && state.lastSelectedIdx !== null) {
        const a = Math.min(state.lastSelectedIdx, idx);
        const b = Math.max(state.lastSelectedIdx, idx);
        for (let i = a; i <= b; i++) state.selectedIds.add(state.pages[i].id);
      } else {
        if (state.selectedIds.has(p.id)) state.selectedIds.delete(p.id);
        else state.selectedIds.add(p.id);
        state.lastSelectedIdx = idx;
      }
      syncWorkspace(false);
    },
    onOpenEditor: (idx) => {
      state.activeIndex = idx;
      state.mode = 'editor';
      renderApp();
    },
    onReorder: (from, to) => reorderPage(from, to),
    onQuickAction: (act, idx) => {
      if (act === 'edit') {
        state.activeIndex = idx;
        state.mode = 'editor';
        renderApp();
      } else if (act === 'rot') rotatePages([idx], 90);
      else if (act === 'dup') duplicatePages([idx]);
      else if (act === 'del') deletePages([idx]);
    },
  });
  orgGrid.update(state.pages, state.selectedIds, state.density);

  const selectedIndices = () => state.pages.map((p, i) => (state.selectedIds.has(p.id) ? i : -1)).filter((i) => i >= 0);

  document.getElementById('org-sel-all')?.addEventListener('click', () => {
    state.pages.forEach((p) => state.selectedIds.add(p.id));
    syncWorkspace(false);
  });
  document.getElementById('org-sel-none')?.addEventListener('click', () => {
    state.selectedIds.clear();
    syncWorkspace(false);
  });
  document.getElementById('org-sel-inv')?.addEventListener('click', () => {
    for (const p of state.pages) {
      if (state.selectedIds.has(p.id)) state.selectedIds.delete(p.id);
      else state.selectedIds.add(p.id);
    }
    syncWorkspace(false);
  });
  document.getElementById('org-range-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = document.getElementById('org-range-in').value;
    const indices = parsePageRange(val, state.pages.length);
    state.selectedIds.clear();
    for (const i of indices) state.selectedIds.add(state.pages[i].id);
    syncWorkspace(false);
    if (indices.length) orgGrid.scrollToIndex(indices[0]);
  });

  document.getElementById('org-add-pages')?.addEventListener('click', () => openAddPages('end'));
  document.getElementById('org-add-pdf')?.addEventListener('click', () => {
    const inp = document.getElementById('global-pdf-input');
    inp.dataset.append = '1';
    inp.click();
  });
  document.getElementById('org-move')?.addEventListener('click', () => {
    const idxs = selectedIndices();
    if (!idxs.length) return;
    showMoveToModal({
      count: idxs.length,
      total: state.pages.length,
      onMove: (target) => moveSelectedToPosition(target),
    });
  });
  document.getElementById('org-rot-l')?.addEventListener('click', () => rotatePages(selectedIndices(), -90));
  document.getElementById('org-rot-r')?.addEventListener('click', () => rotatePages(selectedIndices(), 90));
  document.getElementById('org-dup')?.addEventListener('click', () => duplicatePages(selectedIndices()));
  document.getElementById('org-extract')?.addEventListener('click', extractSelectedPages);
  document.getElementById('org-del')?.addEventListener('click', () => deletePages(selectedIndices()));

  document.querySelectorAll('[data-dens]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.density = btn.dataset.dens;
      document.querySelectorAll('[data-dens]').forEach((b) => b.classList.toggle('active', b === btn));
      orgGrid.update(state.pages, state.selectedIds, state.density, true);
    });
  });
}

// ================= Global Inputs & Shortcuts =================
document.getElementById('global-pdf-input').addEventListener('change', (e) => {
  const append = e.target.dataset.append === '1';
  openFiles(e.target.files, append);
  e.target.value = '';
});

document.getElementById('insert-image-input').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file || !pageEditor) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      pageEditor.insertImageDataUrl(reader.result, img.naturalWidth, img.naturalHeight);
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
});

window.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea, select')) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo();
    else undo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    redo();
    return;
  }
  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (state.mode === 'editor' && pageEditor?.selectedEditId) {
      e.preventDefault();
      pageEditor.deleteSelectedEdit();
    }
  }
});

// Boot!
renderApp();
renderInstallTriggers();

// Handle installed PWA app shortcuts (?action=translate|convert|merge)
const bootAction = new URLSearchParams(window.location.search).get('action');
if (bootAction === 'translate') openTranslate();
else if (bootAction === 'convert') openConvert('img-to-pdf');
else if (bootAction === 'merge') openMerge();
