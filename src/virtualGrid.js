import { getThumbnailDataUrl } from './pdfEngine.js';
import { icons } from './icons.js';
import { escapeHtml } from './utils.js';
import { getLang } from './i18n.js';

/**
 * Ultra-fast Virtualized Sidebar Thumbnail Strip
 * Mounts only visible rows (+ overscan), so 5,000+ pages scroll smoothly at 60fps!
 */
export class VirtualSidebarList {
  constructor(scrollEl, callbacks) {
    this.scrollEl = scrollEl;
    this.cb = callbacks;
    this.pages = [];
    this.activeIndex = 0;
    this.itemHeight = 196;
    this.rendered = new Map(); // index -> DOM node
    this.dragSrcIdx = null;
    this.rafId = null;

    this.host = document.createElement('div');
    this.host.className = 'virtual-spacer';
    this.scrollEl.innerHTML = '';
    this.scrollEl.appendChild(this.host);

    this.onScroll = () => {
      if (this.rafId) return;
      this.rafId = requestAnimationFrame(() => {
        this.rafId = null;
        this.renderVisible();
      });
    };
    this.scrollEl.addEventListener('scroll', this.onScroll, { passive: true });
    this.resizeObs = new ResizeObserver(() => this.renderVisible());
    this.resizeObs.observe(this.scrollEl);
  }

  update(pages, activeIndex, forceRedraw = false) {
    this.pages = pages;
    this.activeIndex = activeIndex;
    this.host.style.height = `${Math.max(1, pages.length * this.itemHeight)}px`;
    if (forceRedraw) {
      for (const el of this.rendered.values()) el.remove();
      this.rendered.clear();
    }
    this.renderVisible();
  }

  scrollToIndex(index) {
    const top = index * this.itemHeight;
    const viewH = this.scrollEl.clientHeight || 500;
    if (top < this.scrollEl.scrollTop || top + this.itemHeight > this.scrollEl.scrollTop + viewH) {
      this.scrollEl.scrollTop = Math.max(0, top - viewH / 2 + this.itemHeight / 2);
    }
    this.renderVisible();
  }

  renderVisible() {
    const total = this.pages.length;
    if (!total) {
      for (const el of this.rendered.values()) el.remove();
      this.rendered.clear();
      return;
    }
    const scrollTop = this.scrollEl.scrollTop;
    const viewH = this.scrollEl.clientHeight || 600;
    const overscan = 3;
    const start = Math.max(0, Math.floor(scrollTop / this.itemHeight) - overscan);
    const end = Math.min(total - 1, Math.ceil((scrollTop + viewH) / this.itemHeight) + overscan);

    // Unmount offscreen
    for (const [idx, el] of this.rendered.entries()) {
      if (idx < start || idx > end) {
        el.remove();
        this.rendered.delete(idx);
      }
    }

    for (let i = start; i <= end; i++) {
      const page = this.pages[i];
      let el = this.rendered.get(i);
      if (!el || el.dataset.pageId !== page.id) {
        if (el) el.remove();
        el = this.createRow(page, i);
        this.host.appendChild(el);
        this.rendered.set(i, el);
        this.loadThumb(page, el);
      } else {
        el.style.top = `${i * this.itemHeight}px`;
        el.classList.toggle('active', i === this.activeIndex);
        const dot = el.querySelector('.thumb-edit-dot');
        if (dot) dot.style.display = page.edits?.length ? 'inline-block' : 'none';
      }
    }
  }

  createRow(page, index) {
    const el = document.createElement('div');
    el.className = `thumb-row-item${index === this.activeIndex ? ' active' : ''}`;
    el.style.top = `${index * this.itemHeight}px`;
    el.style.height = `${this.itemHeight}px`;
    el.dataset.pageId = page.id;
    el.dataset.index = String(index);
    el.draggable = true;

    el.innerHTML = `
      <div class="thumb-frame">
        <span class="thumb-placeholder">${index + 1}</span>
        <div class="thumb-quick-actions">
          <button type="button" data-act="rot" title="Rotate">${icons.rotateCw(12)}</button>
          <button type="button" data-act="dup" title="Duplicate">${icons.copy(12)}</button>
          <button type="button" data-act="del" title="Delete">${icons.trash(12)}</button>
        </div>
      </div>
      <div class="thumb-meta">
        <span>${index + 1}</span>
        <span class="thumb-edit-dot" style="display:${page.edits?.length ? 'inline-block' : 'none'}"></span>
      </div>
    `;

    el.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-act]');
      if (btn) {
        e.stopPropagation();
        this.cb.onQuickAction(btn.dataset.act, index);
        return;
      }
      this.cb.onSelect(index);
    });

    el.addEventListener('dragstart', (e) => {
      this.dragSrcIdx = index;
      el.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(index));
    });
    el.addEventListener('dragend', () => {
      this.dragSrcIdx = null;
      el.classList.remove('dragging');
      this.host.querySelectorAll('.drag-over-top,.drag-over-bottom').forEach((n) => {
        n.classList.remove('drag-over-top', 'drag-over-bottom');
      });
    });
    el.addEventListener('dragover', (e) => {
      if (this.dragSrcIdx === null || this.dragSrcIdx === index) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const topHalf = e.clientY < rect.top + rect.height / 2;
      el.classList.toggle('drag-over-top', topHalf);
      el.classList.toggle('drag-over-bottom', !topHalf);
    });
    el.addEventListener('dragleave', () => {
      el.classList.remove('drag-over-top', 'drag-over-bottom');
    });
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      el.classList.remove('drag-over-top', 'drag-over-bottom');
      if (this.dragSrcIdx === null || this.dragSrcIdx === index) return;
      const rect = el.getBoundingClientRect();
      const after = e.clientY >= rect.top + rect.height / 2;
      this.cb.onReorder(this.dragSrcIdx, after ? index + 1 : index);
      this.dragSrcIdx = null;
    });

    return el;
  }

  async loadThumb(page, el) {
    const url = await getThumbnailDataUrl(page, 140);
    if (!url || !el.isConnected || el.dataset.pageId !== page.id) return;
    const frame = el.querySelector('.thumb-frame');
    const placeholder = frame?.querySelector('.thumb-placeholder');
    if (placeholder) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = `Page`;
      img.loading = 'lazy';
      placeholder.replaceWith(img);
    }
  }

  destroy() {
    this.scrollEl.removeEventListener('scroll', this.onScroll);
    this.resizeObs.disconnect();
  }
}

/**
 * Ultra-fast Virtualized Organize Grid
 * Renders only visible rows of cards — handles 5,000+ pages with instant scrolling!
 */
export class VirtualOrganizeGrid {
  constructor(scrollEl, callbacks) {
    this.scrollEl = scrollEl;
    this.cb = callbacks;
    this.pages = [];
    this.selectedIds = new Set();
    this.density = 'med'; // 'small' | 'med' | 'large'
    this.rendered = new Map();
    this.dragSrcIdx = null;
    this.rafId = null;

    this.host = document.createElement('div');
    this.host.className = 'org-virtual-host';
    this.scrollEl.innerHTML = '';
    this.scrollEl.appendChild(this.host);

    this.onScroll = () => {
      if (this.rafId) return;
      this.rafId = requestAnimationFrame(() => {
        this.rafId = null;
        this.renderVisible();
      });
    };
    this.scrollEl.addEventListener('scroll', this.onScroll, { passive: true });
    this.resizeObs = new ResizeObserver(() => this.renderVisible(true));
    this.resizeObs.observe(this.scrollEl);
  }

  getMetrics() {
    const rawW = this.scrollEl.clientWidth || 960;
    const isNarrow = rawW < 560;
    const padX = isNarrow ? 20 : 40;
    const availW = Math.max(240, rawW - padX);
    const gap = isNarrow ? 10 : (this.density === 'small' ? 10 : this.density === 'large' ? 18 : 14);
    const minCardW = isNarrow
      ? (this.density === 'small' ? 100 : this.density === 'large' ? 160 : 128)
      : (this.density === 'small' ? 116 : this.density === 'large' ? 220 : 162);
    const cols = Math.max(isNarrow ? 2 : 1, Math.floor((availW + gap) / (minCardW + gap)));
    const cardW = (availW - gap * (cols - 1)) / cols;
    const cardH = Math.round(cardW * 1.32 + 28);
    return { cols, gap, cardW, cardH, rowH: cardH + gap };
  }

  update(pages, selectedIds, density = this.density, forceRedraw = false) {
    this.pages = pages;
    this.selectedIds = selectedIds;
    const densityChanged = density !== this.density;
    this.density = density;
    this.renderVisible(forceRedraw || densityChanged);
  }

  scrollToIndex(index) {
    const { cols, rowH } = this.getMetrics();
    const row = Math.floor(index / cols);
    this.scrollEl.scrollTop = Math.max(0, row * rowH - 20);
    this.renderVisible();
  }

  renderVisible(forceReset = false) {
    const total = this.pages.length;
    const { cols, gap, cardW, cardH, rowH } = this.getMetrics();
    const rows = Math.ceil(total / cols);
    this.host.style.height = `${Math.max(120, rows * rowH)}px`;

    if (forceReset) {
      for (const el of this.rendered.values()) el.remove();
      this.rendered.clear();
    }

    if (!total) return;

    const scrollTop = this.scrollEl.scrollTop;
    const viewH = this.scrollEl.clientHeight || 700;
    const overscanRows = 2;
    const startRow = Math.max(0, Math.floor(scrollTop / rowH) - overscanRows);
    const endRow = Math.min(rows - 1, Math.ceil((scrollTop + viewH) / rowH) + overscanRows);
    const startIdx = startRow * cols;
    const endIdx = Math.min(total - 1, (endRow + 1) * cols - 1);

    for (const [idx, el] of this.rendered.entries()) {
      if (idx < startIdx || idx > endIdx) {
        el.remove();
        this.rendered.delete(idx);
      }
    }

    for (let i = startIdx; i <= endIdx; i++) {
      const page = this.pages[i];
      const r = Math.floor(i / cols);
      const c = i % cols;
      const x = c * (cardW + gap);
      const y = r * rowH;

      let el = this.rendered.get(i);
      if (!el || el.dataset.pageId !== page.id) {
        if (el) el.remove();
        el = this.createCard(page, i);
        this.host.appendChild(el);
        this.rendered.set(i, el);
        this.loadThumb(page, el);
      }

      el.style.left = `${x}px`;
      el.style.top = `${y}px`;
      el.style.width = `${cardW}px`;
      el.style.height = `${cardH}px`;
      el.classList.toggle('selected', this.selectedIds.has(page.id));
    }
  }

  createCard(page, index) {
    const el = document.createElement('div');
    el.className = `org-card${this.selectedIds.has(page.id) ? ' selected' : ''}`;
    el.dataset.pageId = page.id;
    el.draggable = true;

    const tplLabels = {
      blank: getLang() === 'hi' ? 'खाली' : 'blank',
      ruled: getLang() === 'hi' ? 'लाइन' : 'ruled',
      grid: getLang() === 'hi' ? 'ग्रिड' : 'grid',
      dot: getLang() === 'hi' ? 'डॉट' : 'dot',
    };
    const tag = page.kind === 'blank'
      ? (tplLabels[page.template || 'blank'] || page.template)
      : (page.targetSize ? (getLang() === 'hi' ? 'रिसाइज़' : 'resized') : page.sourceName);

    el.innerHTML = `
      <div class="org-check">${icons.check(12)}</div>
      <div class="org-thumb-box">
        <span class="thumb-placeholder">${index + 1}</span>
        <div class="thumb-quick-actions">
          <button type="button" data-act="edit" title="Edit">${icons.edit(11)}</button>
          <button type="button" data-act="rot" title="Rotate">${icons.rotateCw(11)}</button>
          <button type="button" data-act="dup" title="Duplicate">${icons.copy(11)}</button>
          <button type="button" data-act="del" title="Delete">${icons.trash(11)}</button>
        </div>
      </div>
      <div class="org-card-foot">
        <span class="org-page-num">${index + 1}</span>
        <span class="org-page-tag" title="${escapeHtml(tag)}">${escapeHtml(tag)}</span>
      </div>
    `;

    el.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-act]');
      if (btn) {
        e.stopPropagation();
        this.cb.onQuickAction(btn.dataset.act, index);
        return;
      }
      if (e.target.closest('.org-check')) {
        e.stopPropagation();
        this.cb.onToggleSelect(index, e.shiftKey, true);
        return;
      }
      this.cb.onToggleSelect(index, e.shiftKey, false);
    });

    el.addEventListener('dblclick', (e) => {
      if (e.target.closest('button')) return;
      this.cb.onOpenEditor(index);
    });

    el.addEventListener('dragstart', (e) => {
      this.dragSrcIdx = index;
      el.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(index));
    });
    el.addEventListener('dragend', () => {
      this.dragSrcIdx = null;
      el.classList.remove('dragging');
      this.host.querySelectorAll('.drag-over').forEach((n) => n.classList.remove('drag-over'));
    });
    el.addEventListener('dragover', (e) => {
      if (this.dragSrcIdx === null || this.dragSrcIdx === index) return;
      e.preventDefault();
      el.classList.add('drag-over');
    });
    el.addEventListener('dragleave', () => {
      el.classList.remove('drag-over');
    });
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      el.classList.remove('drag-over');
      if (this.dragSrcIdx === null || this.dragSrcIdx === index) return;
      this.cb.onReorder(this.dragSrcIdx, index);
      this.dragSrcIdx = null;
    });

    return el;
  }

  async loadThumb(page, el) {
    const thumbW = this.density === 'large' ? 230 : this.density === 'small' ? 120 : 170;
    const url = await getThumbnailDataUrl(page, thumbW);
    if (!url || !el.isConnected || el.dataset.pageId !== page.id) return;
    const box = el.querySelector('.org-thumb-box');
    const ph = box?.querySelector('.thumb-placeholder');
    if (ph) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = 'Page thumbnail';
      ph.replaceWith(img);
    }
  }

  destroy() {
    this.scrollEl.removeEventListener('scroll', this.onScroll);
    this.resizeObs.disconnect();
  }
}
