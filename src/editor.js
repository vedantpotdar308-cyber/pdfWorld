import { renderPageToCanvas, extractPageTextItems, getEffectivePageSize } from './pdfEngine.js';
import { t } from './i18n.js';
import { icons } from './icons.js';
import { uid, clamp, ptToUnit, sampleCanvasBgColor, escapeHtml } from './utils.js';

/**
 * Interactive single-page PDF editor supporting:
 * - In-place PDF text editing (detects real text lines via pdf.js)
 * - Adding new text (full Hindi Devanagari + English support)
 * - Whiteout, Highlighter, Freehand Pen, Rectangle, Circle, Image/Signature
 * - Drag, resize, delete, inline double-click edit
 */
export class PageEditor {
  constructor(stageEl, inspectorEl, callbacks) {
    this.stageEl = stageEl;
    this.inspectorEl = inspectorEl;
    this.cb = callbacks;

    this.page = null;
    this.tool = 'select';
    this.zoom = 1; // 1 = fit nicely around 700px wide
    this.baseWidth = 680;
    this.selectedEditId = null;
    this.editingInlineId = null;
    this.detectedTexts = [];
    this.renderToken = 0;

    // Default tool styling
    this.defaults = {
      fontSize: 15,
      color: '#18181B',
      bgColor: 'transparent',
      pdfFont: 'sans',
      bold: false,
      italic: false,
      align: 'left',
      strokeColor: '#D93829',
      fillColor: 'transparent',
      strokeWidth: 2.5,
      highlightColor: '#FACC15',
      opacity: 1,
    };

    this.buildStage();
  }

  buildStage() {
    this.stageEl.innerHTML = `
      <canvas class="pdf-base-canvas"></canvas>
      <svg class="page-stage-svg" preserveAspectRatio="none"></svg>
      <div class="text-detect-layer"></div>
      <div class="page-stage-overlay"></div>
    `;
    this.canvas = this.stageEl.querySelector('.pdf-base-canvas');
    this.svgLayer = this.stageEl.querySelector('.page-stage-svg');
    this.textLayer = this.stageEl.querySelector('.text-detect-layer');
    this.overlay = this.stageEl.querySelector('.page-stage-overlay');

    this.bindPointerEvents();
  }

  getStageSize() {
    const eff = getEffectivePageSize(this.page);
    const cssWidth = Math.round(this.baseWidth * this.zoom);
    const scale = cssWidth / eff.width;
    const cssHeight = Math.round(eff.height * scale);
    return { cssWidth, cssHeight, scale, eff };
  }

  async load(page, zoom = this.zoom) {
    this.page = page;
    this.zoom = zoom;
    this.selectedEditId = null;
    this.editingInlineId = null;
    this.renderStage();
  }

  setTool(tool) {
    this.tool = tool;
    this.textLayer.classList.toggle('active', tool === 'textEdit');
    this.stageEl.style.cursor =
      tool === 'addText' ? 'text'
        : tool === 'draw' || tool === 'highlight' || tool === 'rect' || tool === 'circle' || tool === 'whiteout'
          ? 'crosshair'
          : 'default';
    if (tool !== 'select') {
      this.selectedEditId = null;
      this.renderOverlays();
    }
    if (tool === 'textEdit' && this.page) {
      this.renderTextDetectLayer();
    }
    this.renderInspector();
  }

  setZoom(zoom) {
    this.zoom = clamp(zoom, 0.35, 2.8);
    if (this.page) this.renderStage();
  }

  async renderStage() {
    if (!this.page) return;
    const token = ++this.renderToken;
    const { cssWidth, cssHeight } = this.getStageSize();
    this.stageEl.style.width = `${cssWidth}px`;
    this.stageEl.style.height = `${cssHeight}px`;

    await renderPageToCanvas(this.page, this.canvas, cssWidth, window.devicePixelRatio || 1);
    if (token !== this.renderToken) return;

    this.renderOverlays();
    this.renderInspector();

    // Load detected PDF text asynchronously
    try {
      const items = await extractPageTextItems(this.page);
      if (token !== this.renderToken) return;
      this.detectedTexts = items;
      this.renderTextDetectLayer();
    } catch {
      this.detectedTexts = [];
    }
  }

  renderTextDetectLayer() {
    this.textLayer.innerHTML = '';
    this.textLayer.classList.toggle('active', this.tool === 'textEdit');
    if (!this.detectedTexts.length) return;

    const frag = document.createDocumentFragment();
    for (const item of this.detectedTexts) {
      const box = document.createElement('div');
      box.className = 'pdf-text-hitbox';
      box.style.left = `${item.nx * 100}%`;
      box.style.top = `${item.ny * 100}%`;
      box.style.width = `${Math.max(1.5, item.nw * 100)}%`;
      box.style.height = `${Math.max(1.5, item.nh * 100)}%`;
      box.title = item.str;
      box.addEventListener('click', (e) => {
        if (this.tool !== 'textEdit') return;
        e.stopPropagation();
        this.startReplacingDetectedText(item);
      });
      frag.appendChild(box);
    }
    this.textLayer.appendChild(frag);
  }

  startReplacingDetectedText(item) {
    const { eff } = this.getStageSize();
    // Sample surrounding canvas color so whiteout mask blends seamlessly on colored headers too!
    const px = item.nx * this.canvas.width;
    const py = item.ny * this.canvas.height;
    const pw = item.nw * this.canvas.width;
    const ph = item.nh * this.canvas.height;
    const sampledBg = sampleCanvasBgColor(this.canvas, px, py, pw, ph);

    const newEdit = {
      id: uid('ed'),
      type: 'text',
      nx: item.nx,
      ny: item.ny,
      nw: Math.max(item.nw + 0.02, 0.14),
      nh: Math.max(item.nh + 0.008, 0.032),
      text: item.str,
      fontSize: Math.round(clamp(item.fontSize || 12, 7, 72)),
      color: '#18181B',
      bgColor: sampledBg,
      pdfFont: 'sans',
      bold: false,
      italic: false,
      align: 'left',
      opacity: 1,
      coverRect: {
        nx: item.nx,
        ny: item.ny,
        nw: item.nw,
        nh: item.nh,
      },
      // Keep original text for reference
      originalText: item.str,
      pageWidthPt: eff.width,
    };

    this.cb.pushHistory();
    this.page.edits.push(newEdit);
    this.selectedEditId = newEdit.id;
    this.cb.onEditsChange();
    this.renderOverlays();
    this.openInlineTextEditor(newEdit);
    this.renderInspector();
  }

  openInlineTextEditor(edit) {
    this.editingInlineId = edit.id;
    // Remove any existing inline textarea
    this.overlay.querySelectorAll('.annot-inline-editor').forEach((n) => n.remove());
    const { scale, cssWidth, cssHeight } = this.getStageSize();

    const ta = document.createElement('textarea');
    ta.className = 'annot-inline-editor';
    ta.value = edit.text || '';
    ta.style.left = `${edit.nx * cssWidth}px`;
    ta.style.top = `${edit.ny * cssHeight}px`;
    ta.style.width = `${Math.max(88, edit.nw * cssWidth)}px`;
    ta.style.height = `${Math.max(30, edit.nh * cssHeight)}px`;
    ta.style.fontSize = `${Math.max(10, (edit.fontSize || 14) * scale)}px`;
    ta.style.color = edit.color || '#18181B';
    ta.style.background = edit.bgColor && edit.bgColor !== 'transparent' ? edit.bgColor : '#FFFFFF';
    ta.style.fontWeight = edit.bold ? '700' : '400';
    ta.style.fontStyle = edit.italic ? 'italic' : 'normal';
    ta.style.textAlign = edit.align || 'left';

    const autoGrow = () => {
      ta.style.height = 'auto';
      ta.style.height = `${Math.max(30, ta.scrollHeight + 4)}px`;
    };

    const commit = () => {
      if (this.editingInlineId !== edit.id) return;
      this.editingInlineId = null;
      edit.text = ta.value;
      const newW = ta.offsetWidth / cssWidth;
      const newH = ta.offsetHeight / cssHeight;
      if (newW > 0.02) edit.nw = clamp(newW, 0.03, 1 - edit.nx);
      if (newH > 0.015) edit.nh = clamp(newH, 0.02, 1 - edit.ny);
      ta.remove();
      // Remove brand-new empty non-replacement text
      if (!edit.text.trim() && !edit.coverRect) {
        this.page.edits = this.page.edits.filter((e) => e.id !== edit.id);
        this.selectedEditId = null;
      }
      this.cb.onEditsChange();
      this.renderOverlays();
      this.renderInspector();
    };

    ta.addEventListener('input', autoGrow);
    ta.addEventListener('blur', commit);
    ta.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        commit();
      }
    });

    this.overlay.appendChild(ta);
    ta.focus();
    ta.select();
    autoGrow();
  }

  renderOverlays() {
    if (!this.page) return;
    const { cssWidth, cssHeight, scale } = this.getStageSize();

    // Render SVG strokes (freehand draw & highlight)
    this.svgLayer.setAttribute('viewBox', `0 0 ${cssWidth} ${cssHeight}`);
    const svgParts = [];
    for (const e of this.page.edits || []) {
      if ((e.type === 'draw' || e.type === 'highlight') && e.points?.length > 1) {
        const d = e.points
          .map((p, i) => `${i === 0 ? 'M' : 'L'} ${(p.nx * cssWidth).toFixed(1)} ${(p.ny * cssHeight).toFixed(1)}`)
          .join(' ');
        const sw = (e.strokeWidth || (e.type === 'highlight' ? 14 : 2.5)) * scale;
        const op = e.type === 'highlight' ? (e.opacity ?? 0.35) : (e.opacity ?? 1);
        svgParts.push(
          `<path d="${d}" fill="none" stroke="${e.strokeColor}" stroke-width="${sw}" stroke-opacity="${op}" stroke-linecap="round" stroke-linejoin="round" />`
        );
      }
    }
    this.svgLayer.innerHTML = svgParts.join('');

    // Preserve inline textarea if open
    const activeTa = this.overlay.querySelector('.annot-inline-editor');
    this.overlay.innerHTML = '';

    for (const edit of this.page.edits || []) {
      if (edit.type === 'draw' || edit.type === 'highlight') continue;

      // Render cover rect under replaced PDF text first
      if (edit.coverRect) {
        const cover = document.createElement('div');
        cover.style.position = 'absolute';
        cover.style.left = `${edit.coverRect.nx * 100}%`;
        cover.style.top = `${edit.coverRect.ny * 100}%`;
        cover.style.width = `${edit.coverRect.nw * 100}%`;
        cover.style.height = `${edit.coverRect.nh * 100}%`;
        cover.style.background = edit.bgColor && edit.bgColor !== 'transparent' ? edit.bgColor : '#FFFFFF';
        cover.style.pointerEvents = 'none';
        cover.style.zIndex = '13';
        this.overlay.appendChild(cover);
      }

      const el = document.createElement('div');
      el.className = `annot-item${edit.id === this.selectedEditId ? ' selected' : ''}`;
      el.dataset.editId = edit.id;
      el.style.left = `${edit.nx * 100}%`;
      el.style.top = `${edit.ny * 100}%`;
      el.style.width = `${edit.nw * 100}%`;
      el.style.height = `${edit.nh * 100}%`;
      el.style.opacity = String(edit.opacity ?? 1);
      el.style.zIndex = edit.id === this.selectedEditId ? '25' : '15';

      if (edit.type === 'whiteout') {
        el.style.background = edit.fillColor || '#FFFFFF';
      } else if (edit.type === 'rect') {
        el.style.background = edit.fillColor && edit.fillColor !== 'transparent' ? edit.fillColor : 'transparent';
        el.style.border = `${Math.max(1, (edit.strokeWidth || 2) * scale)}px solid ${edit.strokeColor || '#D93829'}`;
        el.style.borderRadius = '2px';
      } else if (edit.type === 'circle') {
        el.style.background = edit.fillColor && edit.fillColor !== 'transparent' ? edit.fillColor : 'transparent';
        el.style.border = `${Math.max(1, (edit.strokeWidth || 2) * scale)}px solid ${edit.strokeColor || '#D93829'}`;
        el.style.borderRadius = '50%';
      } else if (edit.type === 'image') {
        const img = document.createElement('img');
        img.className = 'annot-image-el';
        img.src = edit.dataUrl;
        img.alt = 'Inserted image';
        el.appendChild(img);
      } else if (edit.type === 'text') {
        const box = document.createElement('div');
        box.className = 'annot-text-box';
        box.textContent = edit.text || '';
        box.style.fontSize = `${Math.max(7, (edit.fontSize || 14) * scale)}px`;
        box.style.color = edit.color || '#18181B';
        box.style.background = !edit.coverRect && edit.bgColor && edit.bgColor !== 'transparent' ? edit.bgColor : 'transparent';
        box.style.fontWeight = edit.bold ? '700' : '400';
        box.style.fontStyle = edit.italic ? 'italic' : 'normal';
        box.style.textAlign = edit.align || 'left';
        box.style.fontFamily =
          edit.pdfFont === 'serif' ? `'Times New Roman', 'Noto Sans Devanagari', serif`
            : edit.pdfFont === 'mono' ? `'JetBrains Mono', monospace`
              : `'Noto Sans Devanagari', 'Inter', sans-serif`;
        el.appendChild(box);
      }

      if (edit.id === this.selectedEditId) {
        const rh = document.createElement('div');
        rh.className = 'annot-resize-handle';
        rh.addEventListener('pointerdown', (ev) => this.startResize(ev, edit));
        el.appendChild(rh);

        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'annot-delete-badge';
        del.innerHTML = icons.x(12);
        del.addEventListener('click', (ev) => {
          ev.stopPropagation();
          this.deleteEdit(edit.id);
        });
        el.appendChild(del);
      }

      el.addEventListener('pointerdown', (ev) => {
        if (ev.target.closest('.annot-resize-handle,.annot-delete-badge')) return;
        if (this.tool === 'draw' || this.tool === 'highlight') return;
        ev.stopPropagation();
        this.selectedEditId = edit.id;
        this.renderOverlays();
        this.renderInspector();
        this.startDrag(ev, edit);
      });

      el.addEventListener('dblclick', (ev) => {
        if (edit.type !== 'text') return;
        ev.stopPropagation();
        this.openInlineTextEditor(edit);
      });

      this.overlay.appendChild(el);
    }

    if (activeTa && this.editingInlineId) {
      this.overlay.appendChild(activeTa);
    }
  }

  startDrag(ev, edit) {
    const startX = ev.clientX;
    const startY = ev.clientY;
    const origNx = edit.nx;
    const origNy = edit.ny;
    const { cssWidth, cssHeight } = this.getStageSize();
    let pushed = false;

    const onMove = (e) => {
      const dx = (e.clientX - startX) / cssWidth;
      const dy = (e.clientY - startY) / cssHeight;
      if (!pushed && (Math.abs(dx) > 0.002 || Math.abs(dy) > 0.002)) {
        this.cb.pushHistory();
        pushed = true;
      }
      edit.nx = clamp(origNx + dx, 0, Math.max(0, 1 - edit.nw));
      edit.ny = clamp(origNy + dy, 0, Math.max(0, 1 - edit.nh));
      const domEl = this.overlay.querySelector(`[data-edit-id="${edit.id}"]`);
      if (domEl) {
        domEl.style.left = `${edit.nx * 100}%`;
        domEl.style.top = `${edit.ny * 100}%`;
      }
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (pushed) this.cb.onEditsChange();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  startResize(ev, edit) {
    ev.stopPropagation();
    const startX = ev.clientX;
    const startY = ev.clientY;
    const origNw = edit.nw;
    const origNh = edit.nh;
    const { cssWidth, cssHeight } = this.getStageSize();
    this.cb.pushHistory();

    const onMove = (e) => {
      const dw = (e.clientX - startX) / cssWidth;
      const dh = (e.clientY - startY) / cssHeight;
      edit.nw = clamp(origNw + dw, 0.025, 1 - edit.nx);
      edit.nh = clamp(origNh + dh, 0.018, 1 - edit.ny);
      const domEl = this.overlay.querySelector(`[data-edit-id="${edit.id}"]`);
      if (domEl) {
        domEl.style.width = `${edit.nw * 100}%`;
        domEl.style.height = `${edit.nh * 100}%`;
      }
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      this.cb.onEditsChange();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  bindPointerEvents() {
    this.stageEl.addEventListener('pointerdown', (e) => {
      if (!this.page) return;
      if (e.target.closest('.annot-item,.annot-inline-editor,.pdf-text-hitbox')) return;

      const rect = this.stageEl.getBoundingClientRect();
      const nx = clamp((e.clientX - rect.left) / rect.width, 0, 1);
      const ny = clamp((e.clientY - rect.top) / rect.height, 0, 1);

      if (this.tool === 'select' || this.tool === 'textEdit') {
        if (this.selectedEditId) {
          this.selectedEditId = null;
          this.renderOverlays();
          this.renderInspector();
        }
        return;
      }

      if (this.tool === 'addText') {
        const newEdit = {
          id: uid('ed'),
          type: 'text',
          nx: clamp(nx, 0, 0.72),
          ny: clamp(ny, 0, 0.92),
          nw: 0.28,
          nh: 0.055,
          text: '',
          fontSize: this.defaults.fontSize,
          color: this.defaults.color,
          bgColor: this.defaults.bgColor,
          pdfFont: this.defaults.pdfFont,
          bold: this.defaults.bold,
          italic: this.defaults.italic,
          align: this.defaults.align,
          opacity: this.defaults.opacity,
        };
        this.cb.pushHistory();
        this.page.edits.push(newEdit);
        this.selectedEditId = newEdit.id;
        this.renderOverlays();
        this.openInlineTextEditor(newEdit);
        this.renderInspector();
        return;
      }

      if (this.tool === 'draw' || this.tool === 'highlight') {
        this.cb.pushHistory();
        const strokeEdit = {
          id: uid('ed'),
          type: this.tool,
          points: [{ nx, ny }],
          strokeColor: this.tool === 'highlight' ? this.defaults.highlightColor : this.defaults.strokeColor,
          strokeWidth: this.tool === 'highlight' ? 14 : this.defaults.strokeWidth,
          opacity: this.tool === 'highlight' ? 0.36 : this.defaults.opacity,
        };
        this.page.edits.push(strokeEdit);

        const onMove = (ev) => {
          const r = this.stageEl.getBoundingClientRect();
          const px = clamp((ev.clientX - r.left) / r.width, 0, 1);
          const py = clamp((ev.clientY - r.top) / r.height, 0, 1);
          const last = strokeEdit.points[strokeEdit.points.length - 1];
          if (Math.hypot(px - last.nx, py - last.ny) > 0.003) {
            strokeEdit.points.push({ nx: px, ny: py });
            this.renderOverlays();
          }
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          this.cb.onEditsChange();
          this.renderInspector();
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        return;
      }

      if (this.tool === 'rect' || this.tool === 'circle' || this.tool === 'whiteout') {
        const preview = document.createElement('div');
        preview.className = 'draw-preview-box';
        this.overlay.appendChild(preview);

        let curX = nx, curY = ny;
        const updateBox = () => {
          const x = Math.min(nx, curX);
          const y = Math.min(ny, curY);
          const w = Math.abs(curX - nx);
          const h = Math.abs(curY - ny);
          preview.style.left = `${x * 100}%`;
          preview.style.top = `${y * 100}%`;
          preview.style.width = `${w * 100}%`;
          preview.style.height = `${h * 100}%`;
          if (this.tool === 'circle') preview.style.borderRadius = '50%';
        };

        const onMove = (ev) => {
          const r = this.stageEl.getBoundingClientRect();
          curX = clamp((ev.clientX - r.left) / r.width, 0, 1);
          curY = clamp((ev.clientY - r.top) / r.height, 0, 1);
          updateBox();
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          preview.remove();
          const x = Math.min(nx, curX);
          const y = Math.min(ny, curY);
          const w = Math.abs(curX - nx);
          const h = Math.abs(curY - ny);
          if (w < 0.01 || h < 0.01) return;

          this.cb.pushHistory();
          const shape = {
            id: uid('ed'),
            type: this.tool,
            nx: x,
            ny: y,
            nw: w,
            nh: h,
            strokeColor: this.tool === 'whiteout' ? '#FFFFFF' : this.defaults.strokeColor,
            fillColor: this.tool === 'whiteout' ? '#FFFFFF' : this.defaults.fillColor,
            strokeWidth: this.defaults.strokeWidth,
            opacity: this.tool === 'whiteout' ? 1 : this.defaults.opacity,
          };
          this.page.edits.push(shape);
          this.selectedEditId = shape.id;
          this.cb.onEditsChange();
          this.renderOverlays();
          this.renderInspector();
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      }
    });
  }

  insertImageDataUrl(dataUrl, natW, natH) {
    if (!this.page) return;
    const { eff } = this.getStageSize();
    const aspect = natW && natH ? natH / natW : 0.6;
    const nw = clamp(0.32, 0.1, 0.7);
    const nh = clamp((nw * eff.width * aspect) / eff.height, 0.05, 0.65);

    this.cb.pushHistory();
    const imgEdit = {
      id: uid('ed'),
      type: 'image',
      nx: (1 - nw) / 2,
      ny: (1 - nh) / 2,
      nw,
      nh,
      dataUrl,
      opacity: 1,
    };
    this.page.edits.push(imgEdit);
    this.selectedEditId = imgEdit.id;
    this.cb.onEditsChange();
    this.renderOverlays();
    this.renderInspector();
  }

  deleteEdit(id) {
    if (!this.page) return;
    this.cb.pushHistory();
    this.page.edits = (this.page.edits || []).filter((e) => e.id !== id);
    if (this.selectedEditId === id) this.selectedEditId = null;
    this.cb.onEditsChange();
    this.renderOverlays();
    this.renderInspector();
  }

  deleteSelectedEdit() {
    if (this.selectedEditId) this.deleteEdit(this.selectedEditId);
  }

  getSelectedEdit() {
    return (this.page?.edits || []).find((e) => e.id === this.selectedEditId) || null;
  }

  renderInspector() {
    if (!this.inspectorEl || !this.page) return;
    const sel = this.getSelectedEdit();

    if (sel && sel.type === 'text') {
      this.inspectorEl.innerHTML = `
        <div class="inspector-head">
          <span>${t('inspectorText')}</span>
          <button type="button" class="btn btn-icon btn-danger" id="insp-del-btn" title="${t('delete')}">${icons.trash(15)}</button>
        </div>
        <div class="inspector-body">
          <div class="field">
            <label>${t('content')}</label>
            <textarea class="textarea" id="insp-text">${escapeHtml(sel.text || '')}</textarea>
          </div>
          <div class="field-row">
            <div class="field">
              <label>${t('fontFamily')}</label>
              <select class="select" id="insp-font">
                <option value="sans"${sel.pdfFont === 'sans' ? ' selected' : ''}>Sans / हिंदी</option>
                <option value="serif"${sel.pdfFont === 'serif' ? ' selected' : ''}>Serif</option>
                <option value="mono"${sel.pdfFont === 'mono' ? ' selected' : ''}>Mono</option>
              </select>
            </div>
            <div class="field">
              <label>${t('fontSize')}</label>
              <input type="number" class="input mono" id="insp-fs" min="6" max="120" value="${sel.fontSize || 14}" />
            </div>
          </div>
          <div class="field">
            <label>Style & ${t('textAlign')}</label>
            <div class="btn-group">
              <button type="button" class="btn btn-sm btn-subtle ${sel.bold ? 'active' : ''}" id="insp-bold">${icons.bold(14)}</button>
              <button type="button" class="btn btn-sm btn-subtle ${sel.italic ? 'active' : ''}" id="insp-italic">${icons.italic(14)}</button>
              <button type="button" class="btn btn-sm btn-subtle ${sel.align === 'left' ? 'active' : ''}" data-align="left">${icons.alignLeft(14)}</button>
              <button type="button" class="btn btn-sm btn-subtle ${sel.align === 'center' ? 'active' : ''}" data-align="center">${icons.alignCenter(14)}</button>
              <button type="button" class="btn btn-sm btn-subtle ${sel.align === 'right' ? 'active' : ''}" data-align="right">${icons.alignRight(14)}</button>
            </div>
          </div>
          <div class="field-row">
            <div class="field">
              <label>${t('textColor')}</label>
              <div class="color-input-wrap">
                <input type="color" id="insp-color" value="${sel.color || '#18181B'}" />
                <span>${sel.color || '#18181B'}</span>
              </div>
            </div>
            <div class="field">
              <label>${t('bgCover')}</label>
              <div class="color-input-wrap">
                <input type="color" id="insp-bg" value="${sel.bgColor && sel.bgColor !== 'transparent' ? sel.bgColor : '#FFFFFF'}" />
                <button type="button" class="btn btn-sm btn-ghost" id="insp-bg-clear" title="Transparent" style="height:22px;padding:0 4px;font-size:11px;">${sel.bgColor === 'transparent' ? 'Off' : '×'}</button>
              </div>
            </div>
          </div>
          <div class="field">
            <label>${t('opacity')}</label>
            <div class="range-row">
              <input type="range" id="insp-op" min="0.1" max="1" step="0.05" value="${sel.opacity ?? 1}" />
              <span>${Math.round((sel.opacity ?? 1) * 100)}%</span>
            </div>
          </div>
        </div>
      `;

      const bind = (id, ev, fn) => this.inspectorEl.querySelector(`#${id}`)?.addEventListener(ev, fn);
      bind('insp-del-btn', 'click', () => this.deleteEdit(sel.id));
      bind('insp-text', 'input', (e) => {
        sel.text = e.target.value;
        this.renderOverlays();
        this.cb.onEditsChange();
      });
      bind('insp-font', 'change', (e) => {
        sel.pdfFont = e.target.value;
        this.renderOverlays();
        this.cb.onEditsChange();
      });
      bind('insp-fs', 'input', (e) => {
        sel.fontSize = clamp(Number(e.target.value) || 14, 6, 120);
        this.defaults.fontSize = sel.fontSize;
        this.renderOverlays();
        this.cb.onEditsChange();
      });
      bind('insp-bold', 'click', () => {
        sel.bold = !sel.bold;
        this.renderOverlays();
        this.renderInspector();
        this.cb.onEditsChange();
      });
      bind('insp-italic', 'click', () => {
        sel.italic = !sel.italic;
        this.renderOverlays();
        this.renderInspector();
        this.cb.onEditsChange();
      });
      this.inspectorEl.querySelectorAll('[data-align]').forEach((b) => {
        b.addEventListener('click', () => {
          sel.align = b.dataset.align;
          this.renderOverlays();
          this.renderInspector();
          this.cb.onEditsChange();
        });
      });
      bind('insp-color', 'input', (e) => {
        sel.color = e.target.value;
        this.defaults.color = sel.color;
        this.renderOverlays();
        this.cb.onEditsChange();
        e.target.nextElementSibling.textContent = e.target.value;
      });
      bind('insp-bg', 'input', (e) => {
        sel.bgColor = e.target.value;
        this.renderOverlays();
        this.cb.onEditsChange();
      });
      bind('insp-bg-clear', 'click', () => {
        sel.bgColor = sel.bgColor === 'transparent' ? '#FFFFFF' : 'transparent';
        this.renderOverlays();
        this.renderInspector();
        this.cb.onEditsChange();
      });
      bind('insp-op', 'input', (e) => {
        sel.opacity = Number(e.target.value);
        e.target.nextElementSibling.textContent = `${Math.round(sel.opacity * 100)}%`;
        this.renderOverlays();
        this.cb.onEditsChange();
      });
      return;
    }

    if (sel && (sel.type === 'rect' || sel.type === 'circle' || sel.type === 'whiteout')) {
      this.inspectorEl.innerHTML = `
        <div class="inspector-head">
          <span>${t('inspectorStyle')}</span>
          <button type="button" class="btn btn-icon btn-danger" id="insp-del-btn">${icons.trash(15)}</button>
        </div>
        <div class="inspector-body">
          ${sel.type !== 'whiteout' ? `
            <div class="field-row">
              <div class="field">
                <label>${t('strokeColor')}</label>
                <div class="color-input-wrap">
                  <input type="color" id="insp-sc" value="${sel.strokeColor || '#D93829'}" />
                  <span>${sel.strokeColor || '#D93829'}</span>
                </div>
              </div>
              <div class="field">
                <label>${t('thickness')}</label>
                <input type="number" class="input mono" id="insp-sw" min="1" max="24" value="${sel.strokeWidth || 2}" />
              </div>
            </div>
          ` : ''}
          <div class="field">
            <label>${t('fillColor')}</label>
            <div class="color-input-wrap">
              <input type="color" id="insp-fc" value="${sel.fillColor && sel.fillColor !== 'transparent' ? sel.fillColor : '#FFFFFF'}" />
              <button type="button" class="btn btn-sm btn-ghost" id="insp-fc-toggle">${sel.fillColor === 'transparent' ? 'Off' : 'Fill'}</button>
            </div>
          </div>
          <div class="field">
            <label>${t('opacity')}</label>
            <div class="range-row">
              <input type="range" id="insp-op" min="0.1" max="1" step="0.05" value="${sel.opacity ?? 1}" />
              <span>${Math.round((sel.opacity ?? 1) * 100)}%</span>
            </div>
          </div>
        </div>
      `;
      this.inspectorEl.querySelector('#insp-del-btn')?.addEventListener('click', () => this.deleteEdit(sel.id));
      this.inspectorEl.querySelector('#insp-sc')?.addEventListener('input', (e) => {
        sel.strokeColor = e.target.value;
        e.target.nextElementSibling.textContent = e.target.value;
        this.renderOverlays();
        this.cb.onEditsChange();
      });
      this.inspectorEl.querySelector('#insp-sw')?.addEventListener('input', (e) => {
        sel.strokeWidth = clamp(Number(e.target.value) || 2, 1, 24);
        this.renderOverlays();
        this.cb.onEditsChange();
      });
      this.inspectorEl.querySelector('#insp-fc')?.addEventListener('input', (e) => {
        sel.fillColor = e.target.value;
        this.renderOverlays();
        this.cb.onEditsChange();
      });
      this.inspectorEl.querySelector('#insp-fc-toggle')?.addEventListener('click', () => {
        sel.fillColor = sel.fillColor === 'transparent' ? '#FFFFFF' : 'transparent';
        this.renderOverlays();
        this.renderInspector();
        this.cb.onEditsChange();
      });
      this.inspectorEl.querySelector('#insp-op')?.addEventListener('input', (e) => {
        sel.opacity = Number(e.target.value);
        e.target.nextElementSibling.textContent = `${Math.round(sel.opacity * 100)}%`;
        this.renderOverlays();
        this.cb.onEditsChange();
      });
      return;
    }

    if (sel && sel.type === 'image') {
      this.inspectorEl.innerHTML = `
        <div class="inspector-head">
          <span>${t('inspectorImage')}</span>
          <button type="button" class="btn btn-icon btn-danger" id="insp-del-btn">${icons.trash(15)}</button>
        </div>
        <div class="inspector-body">
          <div class="field">
            <label>${t('opacity')}</label>
            <div class="range-row">
              <input type="range" id="insp-op" min="0.1" max="1" step="0.05" value="${sel.opacity ?? 1}" />
              <span>${Math.round((sel.opacity ?? 1) * 100)}%</span>
            </div>
          </div>
        </div>
      `;
      this.inspectorEl.querySelector('#insp-del-btn')?.addEventListener('click', () => this.deleteEdit(sel.id));
      this.inspectorEl.querySelector('#insp-op')?.addEventListener('input', (e) => {
        sel.opacity = Number(e.target.value);
        e.target.nextElementSibling.textContent = `${Math.round(sel.opacity * 100)}%`;
        this.renderOverlays();
        this.cb.onEditsChange();
      });
      return;
    }

    // Default: active tool quick settings + active page properties
    const eff = getEffectivePageSize(this.page);
    const editsCount = this.page.edits?.length || 0;
    const isDrawingTool = this.tool === 'draw' || this.tool === 'highlight' || this.tool === 'rect' || this.tool === 'circle';

    this.inspectorEl.innerHTML = `
      <div class="inspector-head">
        <span>${t('inspectorPage')}</span>
      </div>
      <div class="inspector-body">
        ${isDrawingTool ? `
          <div class="field-row">
            <div class="field">
              <label>${t('strokeColor')}</label>
              <div class="color-input-wrap">
                <input type="color" id="def-sc" value="${this.tool === 'highlight' ? this.defaults.highlightColor : this.defaults.strokeColor}" />
                <span>${this.tool === 'highlight' ? this.defaults.highlightColor : this.defaults.strokeColor}</span>
              </div>
            </div>
            <div class="field">
              <label>${t('thickness')}</label>
              <input type="number" class="input mono" id="def-sw" min="1" max="32" value="${this.tool === 'highlight' ? 14 : this.defaults.strokeWidth}" />
            </div>
          </div>
          <hr style="border:none;border-top:1px solid var(--border);margin:0;" />
        ` : ''}
        <div>
          <div class="info-kv"><span>${t('size')}</span><span>${ptToUnit(eff.width, 'mm')} × ${ptToUnit(eff.height, 'mm')} mm</span></div>
          <div class="info-kv"><span>${t('rotation')}</span><span>${eff.rotation}°</span></div>
          <div class="info-kv"><span>${t('editsOnPage')}</span><span>${editsCount}</span></div>
        </div>
        <div class="field">
          <div class="btn-group">
            <button type="button" class="btn btn-sm btn-subtle" id="pg-rot-l">${icons.rotateCcw(14)} 90°</button>
            <button type="button" class="btn btn-sm btn-subtle" id="pg-rot-r">${icons.rotateCw(14)} 90°</button>
          </div>
        </div>
        <div class="field" style="gap:6px;">
          <button type="button" class="btn btn-sm btn-secondary" id="pg-ins-before">${icons.filePlus(14)} ${t('insertBefore')}</button>
          <button type="button" class="btn btn-sm btn-secondary" id="pg-ins-after">${icons.filePlus(14)} ${t('insertAfter')}</button>
          <button type="button" class="btn btn-sm btn-secondary" id="pg-dup">${icons.copy(14)} ${t('duplicate')}</button>
          <button type="button" class="btn btn-sm btn-secondary" id="pg-resize">${icons.resize(14)} ${t('resize')}</button>
          ${editsCount > 0 ? `<button type="button" class="btn btn-sm btn-danger" id="pg-clear-edits">${icons.eraser(14)} ${t('clearEdits')}</button>` : ''}
        </div>
      </div>
    `;

    this.inspectorEl.querySelector('#def-sc')?.addEventListener('input', (e) => {
      if (this.tool === 'highlight') this.defaults.highlightColor = e.target.value;
      else this.defaults.strokeColor = e.target.value;
      e.target.nextElementSibling.textContent = e.target.value;
    });
    this.inspectorEl.querySelector('#def-sw')?.addEventListener('input', (e) => {
      this.defaults.strokeWidth = clamp(Number(e.target.value) || 2.5, 1, 32);
    });
    this.inspectorEl.querySelector('#pg-rot-l')?.addEventListener('click', () => this.cb.onPageAction('rotL'));
    this.inspectorEl.querySelector('#pg-rot-r')?.addEventListener('click', () => this.cb.onPageAction('rotR'));
    this.inspectorEl.querySelector('#pg-ins-before')?.addEventListener('click', () => this.cb.onPageAction('insBefore'));
    this.inspectorEl.querySelector('#pg-ins-after')?.addEventListener('click', () => this.cb.onPageAction('insAfter'));
    this.inspectorEl.querySelector('#pg-dup')?.addEventListener('click', () => this.cb.onPageAction('dup'));
    this.inspectorEl.querySelector('#pg-resize')?.addEventListener('click', () => this.cb.onPageAction('resize'));
    this.inspectorEl.querySelector('#pg-clear-edits')?.addEventListener('click', () => {
      this.cb.pushHistory();
      this.page.edits = [];
      this.selectedEditId = null;
      this.renderOverlays();
      this.renderInspector();
      this.cb.onEditsChange();
    });
  }
}
