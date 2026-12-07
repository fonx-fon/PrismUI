import { t } from '../core/i18n.js';
import { $, el, toast } from '../core/dom.js';
import { renderHistory, showImage } from './stage.js';

// ======================================================================
// スタジオ内ギャラリーピッカー（モーダル）
// スタジオ画面を離れず保存済み／一時保存から検索・絞り込みして対象画像を選ぶ
// ======================================================================
const PAGE_SIZE = 80;

const gp = {
  scope: 'all', // 'all' | 'saved' | 'temp'
  q: '',
  day: '',
  model: '',
  items: [],
  total: 0,
  counts: { saved: 0, temp: 0 },
  selIdx: -1,
  seq: 0,
  loading: false,
};

function gpQuery(offset) {
  const u = new URLSearchParams({ scope: gp.scope, offset: String(offset), limit: String(PAGE_SIZE) });
  if (gp.q) u.set('q', gp.q);
  if (gp.day && gp.scope !== 'temp') u.set('day', gp.day);
  if (gp.model) u.set('model', gp.model);
  return '/api/gallery?' + u;
}

function renderScopeCounts() {
  const saved = gp.counts.saved || 0;
  const temp = gp.counts.temp || 0;
  $('gpCntAll').textContent = String(saved + temp);
  $('gpCntSaved').textContent = String(saved);
  $('gpCntTemp').textContent = String(temp);
  for (const b of $('gpScopeSw').querySelectorAll('button[data-scope]')) {
    b.setAttribute('aria-pressed', String(b.dataset.scope === gp.scope));
  }
  $('gpDay').hidden = gp.scope === 'temp';
}

function renderFacets(days, models) {
  const daySel = $('gpDay');
  const curDay = gp.day;
  daySel.innerHTML = '';
  daySel.add(new Option(t('studio.galleryPicker.allDates'), ''));
  for (const [d, n] of days || []) {
    const lbl = d || t('gallery.noDate');
    daySel.add(new Option(`${lbl} (${n})`, d));
  }
  if (curDay && ![...daySel.options].some(o => o.value === curDay)) {
    daySel.add(new Option(curDay, curDay));
  }
  daySel.value = curDay;

  const modSel = $('gpModel');
  const curMod = gp.model;
  modSel.innerHTML = '';
  modSel.add(new Option(t('studio.galleryPicker.allModels'), ''));
  for (const [m, n] of models || []) {
    modSel.add(new Option(`${m} (${n})`, m));
  }
  if (curMod && ![...modSel.options].some(o => o.value === curMod)) {
    modSel.add(new Option(curMod, curMod));
  }
  modSel.value = curMod;
}

function syncSelectionUI() {
  const it = gp.items[gp.selIdx] || null;
  $('gpApply').disabled = !it;
  for (const card of $('gpGrid').querySelectorAll('.gp-item')) {
    card.classList.toggle('sel', Number(card.dataset.i) === gp.selIdx);
  }
  const info = $('gpSelInfo');
  if (!it) {
    info.textContent = t('studio.galleryPicker.hint');
    return;
  }
  const fname = (it.rel || '').split('/').pop() || '';
  const dim = (it.w && it.h) ? `${it.w}×${it.h}` : '';
  const model = it.params?.model || '';
  info.textContent = [fname, dim, model].filter(Boolean).join(' · ');
}

function applyItem(it) {
  if (!it || !it.url) return;
  $('gpDlg').close();
  showImage(it.url, it.params || null, {
    rel: it.rel,
    temp: !!it.temp,
    width: it.w || 0,
    height: it.h || 0,
  });
  renderHistory();
}

function renderGrid(appendFrom = 0) {
  const grid = $('gpGrid');
  if (appendFrom === 0) grid.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (let i = appendFrom; i < gp.items.length; i++) {
    const it = gp.items[i];
    const btn = el('button', 'gp-item' + (i === gp.selIdx ? ' sel' : ''));
    btn.type = 'button';
    btn.dataset.i = String(i);
    const fname = (it.rel || '').split('/').pop() || '';
    const promptHead = (it.params?.positive || '').slice(0, 140);
    btn.title = [fname, (it.w && it.h) ? `${it.w}×${it.h}` : '', promptHead].filter(Boolean).join('\n');

    const im = document.createElement('img');
    im.src = it.thumb || it.url;
    im.loading = 'lazy';
    im.alt = fname;
    btn.append(im);

    if (it.temp) btn.append(el('span', 'gp-badge temp', 'TEMP'));
    if (it.w && it.h) btn.append(el('span', 'gp-dim num', `${it.w}×${it.h}`));

    btn.onclick = () => {
      gp.selIdx = i;
      syncSelectionUI();
    };
    btn.ondblclick = () => applyItem(it);
    frag.append(btn);
  }
  grid.append(frag);

  $('gpEmpty').hidden = gp.items.length > 0;
  const left = Math.max(0, gp.total - gp.items.length);
  $('gpMoreWrap').hidden = left === 0;
  if (left > 0) {
    $('gpMore').textContent = t('gallery.loadMoreLeft', { n: left });
  }
  $('gpCount').textContent = t('studio.galleryPicker.count', { n: gp.total });
  syncSelectionUI();
}

async function fetchPage(append = false) {
  const seq = ++gp.seq;
  gp.loading = true;
  if (!append) {
    gp.selIdx = -1;
    $('gpMore').disabled = true;
  } else {
    $('gpMore').disabled = true;
  }
  try {
    const offset = append ? gp.items.length : 0;
    const r = await fetch(gpQuery(offset));
    const j = await r.json().catch(() => ({}));
    if (seq !== gp.seq) return;
    if (!r.ok) throw new Error(j.detail || r.statusText);
    if (j.counts) gp.counts = j.counts;
    gp.total = j.total || 0;
    if (!append) {
      gp.items = j.items || [];
      renderScopeCounts();
      renderFacets(j.days, j.models);
      renderGrid(0);
    } else {
      const prevLen = gp.items.length;
      gp.items = gp.items.concat(j.items || []);
      renderGrid(prevLen);
    }
  } catch {
    if (seq === gp.seq) toast(t('gallery.canTLoadList'), 2600);
  } finally {
    if (seq === gp.seq) {
      gp.loading = false;
      $('gpMore').disabled = false;
    }
  }
}

export function openGalleryPicker() {
  const dlg = $('gpDlg');
  if (!dlg) return;
  if (!dlg.open) dlg.showModal();
  $('gpQ').value = gp.q;
  renderScopeCounts();
  fetchPage(false);
  requestAnimationFrame(() => $('gpQ').focus());
}

export function initGalleryPicker() {
  const dlg = $('gpDlg');
  if (!dlg) return;
  $('gpClose').onclick = () => dlg.close();
  $('gpCancel').onclick = () => dlg.close();
  $('gpApply').onclick = () => {
    const it = gp.items[gp.selIdx];
    if (it) applyItem(it);
  };
  dlg.addEventListener('click', e => {
    if (e.target === dlg) dlg.close();
  });
  dlg.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      const act = document.activeElement;
      if (act && act.matches('input, select, textarea, button:not(.gp-item)')) return;
      const idx = (act && act.classList.contains('gp-item')) ? Number(act.dataset.i) : gp.selIdx;
      const it = gp.items[idx];
      if (it) {
        e.preventDefault();
        applyItem(it);
      }
    }
  });

  for (const b of $('gpScopeSw').querySelectorAll('button[data-scope]')) {
    b.onclick = () => {
      const sc = b.dataset.scope;
      if (gp.scope === sc) return;
      gp.scope = sc;
      if (sc === 'temp') gp.day = '';
      renderScopeCounts();
      fetchPage(false);
    };
  }

  let qTimer = null;
  $('gpQ').addEventListener('input', () => {
    clearTimeout(qTimer);
    qTimer = setTimeout(() => {
      const next = $('gpQ').value.trim();
      if (next === gp.q) return;
      gp.q = next;
      fetchPage(false);
    }, 220);
  });
  $('gpQ').addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      clearTimeout(qTimer);
      gp.q = $('gpQ').value.trim();
      fetchPage(false);
    }
  });

  $('gpDay').onchange = () => {
    gp.day = $('gpDay').value;
    fetchPage(false);
  };
  $('gpModel').onchange = () => {
    gp.model = $('gpModel').value;
    fetchPage(false);
  };
  $('gpMore').onclick = () => {
    if (!gp.loading) fetchPage(true);
  };
}
