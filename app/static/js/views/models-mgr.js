import { t } from '../core/i18n.js';
import { $, askConfirm, el, postJSON, setViewHash, store, toast } from '../core/dom.js';
import { appState } from '../core/state.js';
import { addToPrompt, civModelUrl, nsfwOk, openDetail } from '../studio/detail.js';
import { browsers, loadCheckpoints, loadComponents, loadLoras, loraTags, stemOf, switchProfile, toggleLora } from '../studio/models.js';
import { refreshOutpaintMethod } from '../studio/outpaint.js';
import { openLb } from '../studio/stage.js';
import { cv, cvEnsureBrowse, cvRender } from './downloads.js';
import { clearUpdateCache, mountUpdateBox } from './model-update.js';

const KIND_SHORT = { ckpt: 'CKPT', lora: 'LoRA', vae: 'VAE', te: 'TE' };
const KIND_FULL = { ckpt: 'Checkpoint', lora: 'LoRA', vae: 'VAE', te: 'Text Encoder' };
const SOURCE_META = {
  manual: [t('modelsMgr.manual'), 'acc'],
  civitai: ['Civitai', 'ok'],
  header: [t('modelsMgr.fromHeader'), ''],
  unknown: [t('modelsMgr.uncategorized'), 'warn'],
};
const UNCLASSIFIED = '__unclassified__';

const mm = {
  sub: 'list',          // 'list' | 'dl'
  items: [],
  knownBases: [],
  syncedAt: 0,
  errors: [],
  loaded: false,
  loading: false,
  base: store.get('mm:base', 'all'),
  kind: store.get('mm:kind', 'all'),
  state: 'all',         // 'all' | 'unclassified' | 'no_info' | 'no_preview' | 'referenced'
  folderKey: '',        // '' | '<root_label>' | '<root_label>/<sub...>'
  closed: new Set(store.get('mm:closed', [])),
  sort: store.get('mm:sort', 'name'),
  selId: null,
  multi: false,
  checked: new Set(),
  detailCache: new Map(),
  thumbBust: new Map(),
  enrichBusy: null,
  lastStatus: new Map(),
  batch: { running: false, stop: false, done: 0, total: 0, ok: 0, fail: 0, cur: '' },
};

const fmtBytes = b => {
  if (!b) return '0 B';
  if (b >= 1e9) return (b / 1e9).toFixed(2) + ' GB';
  if (b >= 1e6) return (b / 1e6).toFixed(b >= 1e8 ? 0 : 1) + ' MB';
  if (b >= 1e3) return (b / 1e3).toFixed(0) + ' KB';
  return b + ' B';
};
const fmtDateTime = ts => {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  return isNaN(d) ? '—' : d.toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
};
const fmtShortTime = ts => {
  if (!ts) return t('modelsMgr.notSynced');
  const d = new Date(ts * 1000);
  return isNaN(d) ? '—' : d.toLocaleString('ja-JP', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
};
const hasRefs = it => (it.refs?.dict?.length || 0) + (it.refs?.presets?.length || 0) > 0;
const itemById = id => mm.items.find(x => x.id === id) || null;
const itemFolderKey = it => it.folder ? `${it.root_label}/${it.folder}` : (it.root_label || '');

function thumbSrc(it) {
  if (!it.preview) return '';
  const bust = mm.thumbBust.get(it.id);
  return `/api/models/manage/thumb?id=${encodeURIComponent(it.id)}${bust ? '&v=' + bust : ''}`;
}

export function isModelsTabOpen() {
  return !$('modelsView')?.hidden;
}

export function setModelsSub(sub) {
  mm.sub = sub === 'dl' ? 'dl' : 'list';
  for (const b of $('mmSubTabs').querySelectorAll('button[data-sub]')) {
    const on = b.dataset.sub === mm.sub;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  }
  $('mmListPane').hidden = mm.sub !== 'list';
  $('mmListTools').hidden = mm.sub !== 'list';
  $('dlv').hidden = mm.sub !== 'dl';
  // 読み込み直してもこのサブタブに戻れるよう URL に書く（モデル管理を開いているときだけ）
  if (isModelsTabOpen()) setViewHash(mm.sub === 'dl' ? 'models/dl' : 'models');
  if (mm.sub === 'dl') {
    cvRender();
    cvEnsureBrowse();
    if (!cv.model) setTimeout(() => $('cvUrl').focus(), 0);
  } else if (!mm.loaded) {
    loadManagedModels({ silent: true });
  }
}

export async function openModelsView(sub = null, target = null) {
  const nextSub = sub ?? mm.sub;
  setModelsSub(nextSub);
  if (nextSub === 'list') {
    if (!mm.loaded) await loadManagedModels({ silent: true });
    if (target) focusManagedModel(target);
  }
}

function focusManagedModel({ profile, kind, name }) {
  const hit = mm.items.find(it =>
    it.kind === kind && it.name === name && (!profile || it.profiles?.includes(profile))
  ) || mm.items.find(it => it.kind === kind && it.name === name);
  if (!hit) return;
  mm.base = 'all';
  mm.kind = 'all';
  mm.state = 'all';
  mm.folderKey = '';
  store.set('mm:base', 'all');
  store.set('mm:kind', 'all');
  $('mmQ').value = '';
  mm.selId = hit.id;
  renderAll();
  const card = $('mmGrid').querySelector(`.mmcard[data-id="${CSS.escape(hit.id)}"]`);
  card?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

// ---------- 台帳読み込み・差分同期 ----------
function applyRegistryPayload(j) {
  mm.items = j.items || [];
  mm.knownBases = j.known_bases || [];
  mm.syncedAt = j.synced_at || 0;
  mm.errors = j.errors || [];
  mm.loaded = true;
  mm.detailCache.clear();

  const validIds = new Set(mm.items.map(x => x.id));
  for (const id of [...mm.checked]) if (!validIds.has(id)) mm.checked.delete(id);
  if (mm.selId && !validIds.has(mm.selId)) mm.selId = null;

  updateBaseDatalist();
  renderAll();
}

function updateBaseDatalist() {
  const dl = $('mmBaseList');
  if (!dl) return;
  const set = new Set(mm.knownBases);
  for (const it of mm.items) if (it.base_model) set.add(it.base_model);
  dl.innerHTML = '';
  for (const b of set) dl.append(new Option(b, b));
}

export async function loadManagedModels({ silent = true } = {}) {
  if (mm.loading) return;
  mm.loading = true;
  try {
    const r = await fetch('/api/models/manage');
    const j = await r.json();
    if (!r.ok) throw new Error(j.detail || r.statusText);
    applyRegistryPayload(j);
    if (!silent) toast(t('modelsMgr.modelRegistryLoaded', {n: mm.items.length}), 1600);
  } catch (e) {
    toast(t('modelsMgr.canTLoadModelRegistry') + e.message, 4500);
  } finally {
    mm.loading = false;
  }
}

export async function syncManagedModels({ silent = false } = {}) {
  if (mm.loading) return;
  mm.loading = true;
  const btn = $('mmSyncBtn');
  if (btn) { btn.disabled = true; btn.textContent = t('modelsMgr.syncing'); }
  try {
    const r = await postJSON('/api/models/manage/sync', {});
    const j = await r.json();
    if (!r.ok) throw new Error(j.detail || r.statusText);
    applyRegistryPayload(j);
    const s = j.sync || {};
    if (!silent) {
      const parts = [];
      if (s.added) parts.push(t('modelsMgr.new', {added: s.added}));
      if (s.updated) parts.push(t('modelsMgr.updated', {updated: s.updated}));
      if (s.removed) parts.push(t('modelsMgr.missing', {removed: s.removed}));
      toast(parts.length ? t('modelsMgr.registrySynced', {parts: parts.join(' · ')}) : t('modelsMgr.noChangesTotal', {n: s.total ?? mm.items.length}), 2600);
    }
    if ((s.added || s.removed || s.updated) > 0) clearUpdateCache();
    if ((s.added || s.removed) > 0) await syncStudioLists(null, null);
  } catch (e) {
    toast(t('modelsMgr.canTSyncRegistry') + e.message, 4500);
  } finally {
    mm.loading = false;
    if (btn) { btn.disabled = false; btn.textContent = t('modelsMgr.syncChanges'); }
  }
}

async function syncStudioLists(touchedKinds, touchedProfiles) {
  const cur = appState.curProfile;
  if (touchedProfiles && !touchedProfiles.has(cur)) return;
  const tasks = [];
  if (!touchedKinds || touchedKinds.has('ckpt')) tasks.push(loadCheckpoints());
  if (!touchedKinds || touchedKinds.has('lora')) tasks.push(loadLoras(), refreshOutpaintMethod({ refresh: true }));
  if (!touchedKinds || touchedKinds.has('vae') || touchedKinds.has('te')) tasks.push(loadComponents());
  await Promise.all(tasks);
}

// ---------- 絞り込み・並び替え ----------
function byKindItems() {
  return mm.kind === 'all' ? mm.items : mm.items.filter(it => it.kind === mm.kind);
}

function byBaseAndKindItems() {
  const list = byKindItems();
  if (mm.base === 'all') return list;
  if (mm.base === UNCLASSIFIED) return list.filter(it => !it.base_model);
  return list.filter(it => it.base_model === mm.base);
}

function itemHaystack(it) {
  return (it._hay ??= [
    it.name,
    it.filename,
    it.root_label,
    it.kind_label,
    it.base_model,
    it.memo,
    it.info?.model_name,
    it.info?.version_name,
    it.info?.base_model,
    ...(it.info?.tags || []),
    ...(it.info?.trained_words || []),
    ...(it.refs?.dict || []),
    ...(it.refs?.presets || []),
  ].filter(Boolean).join('\n').toLowerCase());
}

function filteredItems() {
  const word = ($('mmQ')?.value || '').trim().toLowerCase();
  const terms = word ? word.split(/\s+/).filter(Boolean) : [];
  let list = byBaseAndKindItems();
  if (mm.state === 'unclassified') list = list.filter(it => !it.base_model);
  else if (mm.state === 'no_info') list = list.filter(it => !it.has_info);
  else if (mm.state === 'no_preview') list = list.filter(it => !it.has_preview);
  else if (mm.state === 'referenced') list = list.filter(hasRefs);
  if (mm.folderKey) {
    list = list.filter(it => {
      const fk = itemFolderKey(it);
      return fk === mm.folderKey || fk.startsWith(mm.folderKey + '/');
    });
  }
  if (terms.length) list = list.filter(it => { const h = itemHaystack(it); return terms.every(tx => h.includes(tx)); });

  const out = [...list];
  if (mm.sort === 'size_desc') out.sort((a, b) => (b.total_size - a.total_size) || a.name.localeCompare(b.name, 'ja'));
  else if (mm.sort === 'mtime_desc') out.sort((a, b) => (b.mtime - a.mtime) || a.name.localeCompare(b.name, 'ja'));
  else if (mm.sort === 'no_info_first') out.sort((a, b) => (Number(a.has_info) - Number(b.has_info)) || a.name.localeCompare(b.name, 'ja'));
  else out.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  return out;
}

// ---------- 描画 ----------
function renderAll() {
  $('mmTotalBadge').textContent = mm.items.length;
  $('mmSyncInfo').textContent = t('modelsMgr.registry', {syncedAt: fmtShortTime(mm.syncedAt)});
  renderBaseFilter();
  renderCounts();
  renderFolderTree();
  renderErrors();
  renderGrid();
  renderSide();
  updateSelBar();
}

function renderBaseFilter() {
  const sel = $('mmBaseSel');
  if (!sel) return;
  const list = byKindItems();
  const counts = new Map();
  let uncls = 0;
  for (const it of list) {
    const bm = (it.base_model || '').trim();
    if (bm) counts.set(bm, (counts.get(bm) || 0) + 1);
    else uncls++;
  }
  if (mm.base !== 'all' && mm.base !== UNCLASSIFIED && !counts.has(mm.base)) {
    mm.base = 'all';
    store.set('mm:base', 'all');
  }
  if (mm.base === UNCLASSIFIED && uncls === 0) {
    mm.base = 'all';
    store.set('mm:base', 'all');
  }

  const orderIdx = name => {
    const i = mm.knownBases.indexOf(name);
    return i >= 0 ? i : 999;
  };
  const baseKeys = [...counts.keys()].sort((a, b) => (orderIdx(a) - orderIdx(b)) || a.localeCompare(b, 'ja'));

  sel.innerHTML = '';
  sel.add(new Option(t('modelsMgr.all', {n: list.length}), 'all'));
  for (const k of baseKeys) sel.add(new Option(`${k} (${counts.get(k)})`, k));
  if (uncls > 0) sel.add(new Option(t('modelsMgr.uncategorized2', {uncls}), UNCLASSIFIED));
  sel.value = mm.base;
  sel.classList.toggle('active', mm.base !== 'all');
}

function renderCounts() {
  const byKind = { ckpt: 0, lora: 0, vae: 0, te: 0 };
  for (const it of mm.items) byKind[it.kind] = (byKind[it.kind] || 0) + 1;

  $('mmCntAll').textContent = mm.items.length;
  $('mmCntCkpt').textContent = byKind.ckpt;
  $('mmCntLora').textContent = byKind.lora;
  $('mmCntVae').textContent = byKind.vae;
  $('mmCntTe').textContent = byKind.te;
  for (const b of $('mmKindSw').querySelectorAll('button[data-kind]')) {
    b.setAttribute('aria-pressed', String(b.dataset.kind === mm.kind));
  }

  const scoped = byBaseAndKindItems();
  let uncls = 0, noInfo = 0, noPrev = 0, refCnt = 0, totalBytes = 0;
  for (const it of scoped) {
    if (!it.base_model) uncls++;
    if (!it.has_info) noInfo++;
    if (!it.has_preview) noPrev++;
    if (hasRefs(it)) refCnt++;
    totalBytes += it.total_size || 0;
  }
  const stSel = $('mmStateSel');
  if (stSel) {
    const labels = {
      all: t('modelsMgr.all', {n: scoped.length}),
      unclassified: t('modelsMgr.noBaseModel', {uncls}),
      no_info: t('modelsMgr.noInfo', {noInfo}),
      no_preview: t('modelsMgr.noPreview', {noPrev}),
      referenced: t('modelsMgr.usedDictionaryPresets', {refCnt}),
    };
    for (const opt of stSel.options) {
      if (labels[opt.value]) opt.textContent = labels[opt.value];
    }
    stSel.value = mm.state;
    stSel.classList.toggle('active', mm.state !== 'all');
  }
  $('mmTotalSize').textContent = t('modelsMgr.total', {totalBytes: fmtBytes(totalBytes)});
  const batchBtn = $('mmBatchEnrich');
  const unenriched = scoped.filter(it => !it.has_info && !it.has_cm_info && (it.kind === 'ckpt' || it.kind === 'lora')).length;
  batchBtn.disabled = mm.batch.running || unenriched === 0;
  batchBtn.textContent = mm.batch.running ? t('modelsMgr.fetchingInfo') : t('modelsMgr.fetchMissingInfo', {unenriched});
}

function renderFolderTree() {
  const tree = $('mmTree');
  const list = byBaseAndKindItems();
  const root = { name: t('common.all'), path: '', kids: {}, n: 0 };
  for (const it of list) {
    root.n++;
    const fk = itemFolderKey(it);
    if (!fk) continue;
    let node = root;
    const acc = [];
    for (const part of fk.split('/')) {
      acc.push(part);
      node = node.kids[part] ??= { name: part, path: acc.join('/'), kids: {}, n: 0 };
      node.n++;
    }
  }
  if (mm.folderKey && !list.some(it => { const fk = itemFolderKey(it); return fk === mm.folderKey || fk.startsWith(mm.folderKey + '/'); })) {
    mm.folderKey = '';
  }
  tree.innerHTML = '';
  const walk = (node, depth) => {
    const kids = Object.values(node.kids).sort((a, b) => a.name.localeCompare(b.name, 'ja'));
    const closed = mm.closed.has(node.path);
    const row = el('div', 'node' + (mm.folderKey === node.path ? ' sel' : ''));
    row.style.paddingLeft = (6 + depth * 12) + 'px';
    row.title = node.path || t('common.all');
    const tw = el('span', 'tw', kids.length ? (closed ? '▸' : '▾') : '');
    const nm = el('span', 'nm', node.name);
    const cnt = el('span', 'n', String(node.n));
    tw.onclick = e => {
      if (!kids.length) return;
      e.stopPropagation();
      if (closed) mm.closed.delete(node.path); else mm.closed.add(node.path);
      store.set('mm:closed', [...mm.closed]);
      renderFolderTree();
    };
    row.onclick = () => {
      mm.folderKey = node.path;
      renderFolderTree();
      renderGrid();
      updateSelBar();
    };
    row.append(tw, nm, cnt);
    tree.append(row);
    if (!closed) for (const k of kids) walk(k, depth + 1);
  };
  walk(root, 0);
}

function renderErrors() {
  const E = $('mmErr');
  E.hidden = !mm.errors.length;
  E.textContent = mm.errors.join('\n');
}

function renderGrid() {
  const list = filteredItems();
  const shownBytes = list.reduce((a, b) => a + (b.total_size || 0), 0);
  $('mmCount').textContent = t('modelsMgr.text', {n: list.length, shownBytes: fmtBytes(shownBytes)});

  const G = $('mmGrid');
  G.innerHTML = '';
  if (!list.length) {
    G.append(el('div', 'none', mm.items.length
      ? t('modelsMgr.noModelsMatchTryChanging')
      : t('modelsMgr.registryHasNoModelsCheck')));
    G.firstChild.style.whiteSpace = 'pre-line';
    return;
  }

  for (const it of list) {
    const isSel = mm.selId === it.id;
    const isChk = mm.checked.has(it.id);
    const card = el('div', 'mmcard' + (isSel ? ' sel' : '') + (isChk ? ' checked' : ''));
    card.dataset.id = it.id;
    if (it.info?.nsfw) { card.dataset.nsfw = '1'; card.classList.toggle('blur', !nsfwOk()); }
    card.title = `${it.base_model || t('modelsMgr.uncategorized')} / ${it.kind_label}\n${it.root_label}/${it.name}\n${fmtBytes(it.total_size)}`;

    if (it.preview) {
      const im = el('img');
      im.loading = 'lazy';
      im.alt = '';
      im.src = thumbSrc(it);
      im.onerror = () => im.remove();
      card.append(im);
    } else {
      const ph = el('div', 'ph');
      ph.append(el('b', null, stemOf(it.name).slice(0, 2).toUpperCase()), el('span', null, KIND_SHORT[it.kind] || it.kind));
      card.append(ph);
    }

    const tb = el('div', 'top-badges');
    tb.append(el('span', 'kb ' + it.kind, KIND_SHORT[it.kind] || it.kind));
    if (it.base_model) {
      tb.append(el('span', 'kb ' + (it.base_source === 'manual' ? 'manual' : 'base'), it.base_model));
    } else if (it.kind === 'ckpt' || it.kind === 'lora') {
      tb.append(el('span', 'kb warn', t('modelsMgr.uncategorized')));
    }
    if (!it.has_info && (it.kind === 'ckpt' || it.kind === 'lora')) {
      tb.append(el('span', 'kb warn', t('modelsMgr.noInfo2')));
    }
    if (hasRefs(it)) {
      tb.append(el('span', 'kb ref', t('modelsMgr.inUse')));
    }
    card.append(tb);

    if (mm.multi) {
      card.append(el('span', 'chk', isChk ? '✓' : ''));
    }

    const cap = el('div', 'cap');
    cap.append(el('div', 'nm', it.info?.model_name || stemOf(it.name)));
    const sub = el('div', 'sub');
    sub.append(el('span', null, it.folder || it.root_label || t('modelsMgr.topLevel')), el('span', null, fmtBytes(it.total_size)));
    cap.append(sub);
    card.append(cap);

    card.onclick = e => {
      if (mm.multi || e.ctrlKey || e.metaKey) {
        if (!mm.multi) setMultiMode(true);
        if (mm.checked.has(it.id)) mm.checked.delete(it.id);
        else mm.checked.add(it.id);
        mm.selId = it.id;
        renderGrid();
        renderSide();
        updateSelBar();
        return;
      }
      mm.selId = it.id;
      for (const c of G.querySelectorAll('.mmcard.sel')) c.classList.remove('sel');
      card.classList.add('sel');
      renderSide();
    };
    G.append(card);
  }
}

function updateSelBar() {
  $('mmMultiBtn').setAttribute('aria-pressed', String(mm.multi));
  $('mmSelBar').hidden = !mm.multi;
  const n = mm.checked.size;
  let bytes = 0;
  for (const id of mm.checked) bytes += itemById(id)?.total_size || 0;
  $('mmSelCnt').textContent = n ? t('modelsMgr.selected', {n, bytes: fmtBytes(bytes)}) : t('modelsMgr.n0Selected');
  $('mmSelDel').disabled = n === 0;
  $('mmBulkBaseGo').disabled = n === 0;
}

function setMultiMode(on) {
  mm.multi = !!on;
  if (!mm.multi) mm.checked.clear();
  updateSelBar();
  renderGrid();
}

// ---------- 右ペイン：詳細インスペクタ ----------
function renderSide() {
  const S = $('mmSide');
  S.innerHTML = '';
  const it = itemById(mm.selId);
  if (!it) {
    const empty = el('div', 'mmr-empty');
    empty.append(el('b', null, t('modelsMgr.modelRegistry')));
    const stats = el('div', 'mmr-stats');
    const totalB = mm.items.reduce((a, b) => a + (b.total_size || 0), 0);
    const uncls = mm.items.filter(x => !x.base_model && (x.kind === 'ckpt' || x.kind === 'lora')).length;
    const noInfo = mm.items.filter(x => !x.has_info && (x.kind === 'ckpt' || x.kind === 'lora')).length;
    for (const [val, lbl] of [
      [String(mm.items.length), t('modelsMgr.modelsRegistry')],
      [fmtBytes(totalB), t('modelsMgr.totalDiskUsage')],
      [String(uncls), t('modelsMgr.noBaseModel2')],
      [String(noInfo), t('modelsMgr.noInfo2')],
    ]) {
      const st = el('div', 'mmr-stat');
      st.append(el('b', null, val), el('small', null, lbl));
      stats.append(st);
    }
    empty.append(stats);
    const addBtn = el('button', 'go', t('modelsMgr.addModelCivitai'));
    addBtn.type = 'button';
    addBtn.onclick = () => setModelsSub('dl');
    empty.append(addBtn);
    S.append(empty);
    return;
  }

  // プレビュー
  const pv = el('div', 'mmr-pv');
  if (it.preview) {
    const im = el('img');
    im.alt = '';
    im.src = thumbSrc(it);
    im.title = t('modelsMgr.clickEnlarge');
    if (it.info?.nsfw) { pv.dataset.nsfw = '1'; pv.classList.toggle('blur', !nsfwOk()); }
    im.onclick = () => {
      if (pv.classList.contains('blur')) { pv.classList.remove('blur'); return; }
      openLb(im.src);
    };
    pv.append(im);
  } else {
    pv.append(el('span', 'ph', t('modelsMgr.noPreviewImages')));
  }
  S.append(pv);

  // ヘッダー
  const head = el('div', 'mmr-head');
  head.append(el('h2', null, it.info?.model_name || stemOf(it.name)));
  head.append(el('div', 'path', `${it.root_label}/${it.name}`));
  const badges = el('div', 'mmr-badges');
  badges.append(el('span', 'mmr-b', KIND_FULL[it.kind] || it.kind));
  const [srcLbl, srcCls] = SOURCE_META[it.base_source] || [t('modelsMgr.uncategorized'), 'warn'];
  badges.append(el('span', 'mmr-b ' + srcCls, it.base_model ? t('modelsMgr.text2', {base_model: it.base_model, srcLbl}) : t('modelsMgr.noBaseModel2')));
  if (it.info?.version_name) badges.append(el('span', 'mmr-b', it.info.version_name));
  badges.append(el('span', 'mmr-b ' + (it.has_info ? 'ok' : 'warn'), it.has_info ? t('modelsMgr.hasInfo') : t('modelsMgr.noInfo2')));
  badges.append(el('span', 'mmr-b', fmtBytes(it.total_size)));
  head.append(badges);
  S.append(head);

  // クイックアクション
  const acts = el('div', 'mmr-acts');
  if (it.kind === 'ckpt' || it.kind === 'lora') {
    const isLoraActive = it.kind === 'lora' && loraTags()[stemOf(it.name).toLowerCase()] !== undefined;
    const useBtn = el('button', 'go', it.kind === 'lora'
      ? (isLoraActive ? t('modelsMgr.removePrompt') : t('modelsMgr.insertIntoStudio'))
      : t('modelsMgr.useStudio'));
    useBtn.type = 'button';
    useBtn.onclick = async () => {
      const targetProf = it.profiles?.includes(appState.curProfile) ? appState.curProfile : (it.profiles?.[0] || it.profile);
      if (targetProf && targetProf !== appState.curProfile) await switchProfile(targetProf);
      if (it.kind === 'lora') {
        toggleLora(it.name);
        toast(isLoraActive ? t('modelsMgr.removedPrompt') : t('modelsMgr.addedLora1StudioPrompt', {name: stemOf(it.name)}), 1800);
      } else {
        browsers.ckpt.click(it);
      }
      renderSide();
    };
    acts.append(useBtn);

    const detBtn = el('button', null, t('modelsMgr.samplesDetails'));
    detBtn.type = 'button';
    detBtn.title = t('modelsMgr.openCivitaiSamplesGalleryDictionary');
    detBtn.onclick = async () => {
      const targetProf = it.profiles?.includes(appState.curProfile) ? appState.curProfile : (it.profiles?.[0] || it.profile);
      if (targetProf && targetProf !== appState.curProfile) await switchProfile(targetProf);
      openDetail(it.kind, it);
    };
    acts.append(detBtn);
  }
  if (it.info?.model_id) {
    const a = el('a');
    a.target = '_blank';
    a.rel = 'noopener';
    a.href = civModelUrl(it.info.model_id, it.info.version_id, it.info.host, it.info.nsfw);
    const cb = el('button', null, 'Civitai');
    cb.type = 'button';
    a.append(cb);
    acts.append(a);
  }
  const revBtn = el('button', null, t('modelsMgr.folder'));
  revBtn.type = 'button';
  revBtn.title = t('modelsMgr.showFileExplorer');
  revBtn.onclick = async () => {
    const r = await postJSON('/api/models/manage/reveal', { id: it.id });
    if (!r.ok) toast(t('modelsMgr.couldnTOpenFolder'), 2500);
  };
  acts.append(revBtn);
  S.append(acts);

  // Civitai 更新チェック（model_id があるモデルのみ自動確認・キャッシュ利用。スクロール不要で見える位置に配置）
  if (it.info?.model_id) {
    const updSlot = el('div');
    S.append(updSlot);
    const targetId = it.id;
    mountUpdateBox(updSlot, { id: targetId }, {
      isCurrent: () => mm.selId === targetId,
      compact: false,
    });
  }

  // 台帳・分類カード（ベースモデル手動確定＆メモ）
  const regCard = el('div', 'mmr-card');
  const regH = el('h3', null, t('common.category'));
  if (it.base_source === 'manual') {
    const resetBtn = el('button', 'ghost', t('modelsMgr.resetAuto'));
    resetBtn.type = 'button';
    resetBtn.onclick = () => saveEntryPatch(it, { reset_base: true });
    regH.append(resetBtn);
  }
  regCard.append(regH);

  const bmRow = el('div', 'mmr-reg-row');
  const bmIn = el('input');
  bmIn.setAttribute('list', 'mmBaseList');
  bmIn.placeholder = t('modelsMgr.baseModelEGQwenImage');
  bmIn.value = it.base_model || '';
  bmIn.spellcheck = false;
  const bmSave = el('button', 'go', t('common.save'));
  bmSave.type = 'button';
  const memoTa = el('textarea', 'mmr-memo');
  memoTa.placeholder = t('common.note');
  memoTa.value = it.memo || '';

  const doSaveMeta = () => saveEntryPatch(it, { base_model: bmIn.value, memo: memoTa.value });
  bmSave.onclick = doSaveMeta;
  bmIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doSaveMeta(); } });
  bmRow.append(bmIn, bmSave);
  regCard.append(bmRow, memoTa);
  S.append(regCard);

  // 辞書・プリセット参照警告（LoRA）
  if (hasRefs(it)) {
    const rc = el('div', 'mmr-card');
    rc.append(el('h3', null, t('modelsMgr.usedDictionaryPresets2')));
    const chips = el('div', 'mmr-refs');
    for (const d of it.refs.dict || []) chips.append(el('span', 'mmr-refchip', d));
    for (const p of it.refs.presets || []) chips.append(el('span', 'mmr-refchip pr', t('modelsMgr.preset') + p));
    rc.append(chips);
    S.append(rc);
  }

  // Civitai 情報補完カード
  const ec = el('div', 'mmr-card');
  ec.append(el('h3', null, t('modelsMgr.civitaiInfo')));
  const busy = mm.enrichBusy === it.id || mm.batch.running;
  const ebtns = el('div', 'mmr-enrich-btns');
  const autoBtn = el('button', it.has_info ? '' : 'go', busy && mm.enrichBusy === it.id ? t('modelsMgr.lookingUp') : (it.has_cm_info ? t('modelsMgr.refetchHash') : t('modelsMgr.fetchHash')));
  autoBtn.type = 'button';
  autoBtn.disabled = busy;
  autoBtn.onclick = () => runEnrich(it, 'auto');

  const pvBtn = el('button', null, it.has_preview ? t('modelsMgr.refetchPreview') : t('modelsMgr.fetchPreviewOnly'));
  pvBtn.type = 'button';
  pvBtn.disabled = busy;
  pvBtn.onclick = () => runEnrich(it, 'preview_only');

  ebtns.append(autoBtn, pvBtn);
  ec.append(ebtns);

  const refRow = el('div', 'mmr-ref-row');
  const refIn = el('input');
  refIn.placeholder = t('modelsMgr.linkManuallyURLModelID');
  refIn.spellcheck = false;
  refIn.disabled = busy;
  const refGo = el('button', null, t('modelsMgr.link'));
  refGo.type = 'button';
  refGo.disabled = busy;
  const doRef = () => {
    const v = refIn.value.trim();
    if (!v) { toast(t('modelsMgr.enterCivitaiURLModelID')); refIn.focus(); return; }
    runEnrich(it, 'ref', v);
  };
  refGo.onclick = doRef;
  refIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doRef(); } });
  refRow.append(refIn, refGo);
  ec.append(refRow);

  const stMsg = mm.lastStatus.get(it.id);
  if (stMsg) ec.append(el('div', 'mmr-status ' + stMsg.cls, stMsg.text));
  S.append(ec);

  // トリガーワード
  const tw = it.info?.trained_words || [];
  if (tw.length) {
    const tc = el('div', 'mmr-card');
    const h = el('h3', null, t('modelsMgr.triggerWords'));
    const allBtn = el('button', 'ghost', t('modelsMgr.addAll'));
    allBtn.type = 'button';
    allBtn.onclick = () => addToPrompt(tw.join(', '));
    h.append(allBtn);
    tc.append(h);
    const box = el('div', 'tags');
    for (const w of tw) {
      const tx = el('span', 'tag', w);
      tx.title = t('modelsMgr.clickAddStudioPrompt');
      tx.onclick = () => addToPrompt(w);
      box.append(tx);
    }
    tc.append(box);
    S.append(tc);
  }

  // 詳細（学習タグ・学習情報・Civitaiタグ）スロット（遅延読込）
  const extraSlot = el('div');
  extraSlot.style.display = 'flex';
  extraSlot.style.flexDirection = 'column';
  extraSlot.style.gap = '12px';
  S.append(extraSlot);
  loadSideDetail(it, extraSlot);

  // ファイル情報・付随ファイル一覧
  const fc = el('div', 'mmr-card');
  fc.append(el('h3', null, t('modelsMgr.filesTotal', {n: 1 + (it.sidecars?.length || 0)})));
  const fl = el('div', 'mmr-files');
  const mainRow = el('div');
  mainRow.append(el('span', null, it.filename), el('small', null, fmtBytes(it.size)));
  fl.append(mainRow);
  for (const sc of it.sidecars || []) {
    const r = el('div');
    r.append(el('span', null, sc.split('/').pop()), el('small', null, t('modelsMgr.sidecar')));
    fl.append(r);
  }
  const mtRow = el('div');
  mtRow.append(el('small', null, t('modelsMgr.modified')), el('small', null, fmtDateTime(it.mtime)));
  fl.append(mtRow);
  if (it.sha256) {
    const shRow = el('div');
    shRow.append(el('small', null, 'SHA256'), el('small', null, it.sha256.slice(0, 16) + '…'));
    shRow.title = it.sha256;
    fl.append(shRow);
  }
  fc.append(fl);
  S.append(fc);

  // 危険操作：削除（確認ダイアログ必須）
  const dc = el('div', 'mmr-card mmr-danger');
  dc.append(el('h3', null, t('common.delete')));
  const delBtn = el('button', 'danger', t('modelsMgr.deleteModel', {total_size: fmtBytes(it.total_size)}));
  delBtn.type = 'button';
  delBtn.disabled = busy;
  delBtn.onclick = () => confirmAndDelete([it]);
  dc.append(delBtn);
  S.append(dc);
}

async function saveEntryPatch(it, patch) {
  try {
    const r = await fetch('/api/models/manage/entry', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: it.id, ...patch }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.detail || r.statusText);
    applyUpdatedItem(it, j.item);
    updateBaseDatalist();
    renderAll();
    toast(patch.reset_base ? t('modelsMgr.resetAuto2') : t('modelsMgr.savedRegistry'), 1600);
  } catch (e) {
    toast(t('modelsMgr.couldnTSave') + e.message, 4000);
  }
}

async function runBulkBase() {
  const ids = [...mm.checked];
  if (!ids.length) return;
  const val = $('mmBulkBase').value.trim();
  if (!val) {
    const ok = await askConfirm({
      title: t('modelsMgr.clearBaseModel'),
      message: t('modelsMgr.clearBaseModelSelectedModels', {n: ids.length}),
      okLabel: t('modelsMgr.clear'),
    });
    if (!ok) return;
  }
  try {
    const r = await postJSON('/api/models/manage/bulk-base', { ids, base_model: val });
    const j = await r.json();
    if (!r.ok) throw new Error(j.detail || r.statusText);
    for (const upd of j.items || []) {
      const old = itemById(upd.id);
      if (old) applyUpdatedItem(old, upd);
    }
    updateBaseDatalist();
    renderAll();
    toast(val ? t('modelsMgr.setTo', {count: j.count, val}) : t('modelsMgr.cleared', {count: j.count}), 2400);
  } catch (e) {
    toast(t('modelsMgr.couldnTSet') + e.message, 4000);
  }
}

async function loadSideDetail(it, slot) {
  let d = mm.detailCache.get(it.id);
  if (!d) {
    try {
      const r = await fetch(`/api/models/manage/detail?id=${encodeURIComponent(it.id)}`);
      if (!r.ok) return;
      d = await r.json();
      mm.detailCache.set(it.id, d);
    } catch { return; }
  }
  if (mm.selId !== it.id) return;
  slot.innerHTML = '';

  const tr = d.training || {};
  const kv = [
    [t('modelsMgr.trainedOn'), tr.sd_model_name],
    [t('modelsMgr.baseFamily'), tr.base_model_version],
    [t('modelsMgr.resolution'), tr.resolution],
    [t('modelsMgr.epochs'), tr.epochs],
    [t('modelsMgr.trainingImages'), tr.images],
    ['dim / alpha', tr.network_dim ? `${tr.network_dim} / ${tr.network_alpha ?? '-'}` : null],
  ].filter(([, v]) => v);
  if (kv.length) {
    const c = el('div', 'mmr-card');
    c.append(el('h3', null, t('modelsMgr.trainingInfo')));
    const dl = el('dl', 'kv');
    for (const [k, v] of kv) dl.append(el('dt', null, k), el('dd', null, String(v)));
    c.append(dl);
    slot.append(c);
  }
  if (tr.tags?.length) {
    const c = el('div', 'mmr-card');
    c.append(el('h3', null, t('modelsMgr.trainingTagsTop', {n: Math.min(24, tr.tags.length), n2: tr.tags.length})));
    const box = el('div', 'tags');
    for (const [tx, n] of tr.tags.slice(0, 24)) {
      const b = el('span', 'tag', tx);
      if (n) b.append(el('small', null, String(n)));
      b.title = t('modelsMgr.clickAddStudioPrompt');
      b.onclick = () => addToPrompt(tx);
      box.append(b);
    }
    c.append(box);
    slot.append(c);
  }
  if (d.info?.tags?.length) {
    const c = el('div', 'mmr-card');
    c.append(el('h3', null, t('modelsMgr.civitaiTags')));
    c.append(el('div', 'hint', d.info.tags.join(', ')));
    slot.append(c);
  }
}

// ---------- Civitai 情報補完（上書き時は必ず確認ダイアログ） ----------
async function runEnrich(it, mode, ref = '') {
  let overwrite = false;
  if (mode === 'preview_only' && it.has_preview) {
    const ok = await askConfirm({
      title: t('modelsMgr.overwritePreview'),
      message: t('modelsMgr.alreadyHasPreviewImageRefetch', {filename: it.filename}),
      okLabel: t('modelsMgr.overwrite'),
    });
    if (!ok) return;
    overwrite = true;
  } else if (mode !== 'preview_only' && it.has_cm_info) {
    const ok = await askConfirm({
      title: t('modelsMgr.overwriteInfoFile'),
      message: mode === 'ref'
        ? t('modelsMgr.alreadyHasCmInfoJson', {name: it.filename})
        : t('modelsMgr.alreadyHasCmInfoJsonOverwriteHashLookup', {name: it.filename}),
      okLabel: t('modelsMgr.overwrite'),
    });
    if (!ok) return;
    overwrite = true;
  }

  mm.enrichBusy = it.id;
  mm.lastStatus.set(it.id, { cls: '', text: mode === 'ref' ? t('modelsMgr.fetchingInfoCivitai') : t('modelsMgr.lookingUpCivitaiCivArchive') });
  renderSide();
  try {
    const r = await postJSON('/api/models/manage/enrich', { id: it.id, mode, ref, overwrite });
    const j = await r.json();
    if (!r.ok) throw new Error(j.detail || r.statusText);
    applyUpdatedItem(it, j.item);
    updateBaseDatalist();
    const msg = mode === 'preview_only'
      ? t('modelsMgr.previewFrom', {source: j.source, preview_status: j.preview_status})
      : t('modelsMgr.infoFetchedPreview', {source: j.source, preview_status: j.preview_status});
    mm.lastStatus.set(it.id, { cls: 'ok', text: msg });
    toast(msg, 3000);
    await syncStudioLists(new Set([it.kind]), new Set(it.profiles || [it.profile]));
  } catch (e) {
    mm.lastStatus.set(it.id, { cls: 'err', text: e.message });
    toast(t('modelsMgr.couldnTFetchInfo') + e.message, 4500);
  } finally {
    mm.enrichBusy = null;
    renderAll();
  }
}

function applyUpdatedItem(oldIt, newIt) {
  if (!newIt) return;
  const idx = mm.items.findIndex(x => x.id === oldIt.id);
  if (idx >= 0) mm.items[idx] = newIt;
  mm.detailCache.delete(oldIt.id);
  mm.thumbBust.set(oldIt.id, Date.now());
  clearUpdateCache();
}

// ---------- 未取得モデルの一括補完（上書きなし・中断可） ----------
async function runBatchEnrich() {
  if (mm.batch.running) return;
  const targets = byBaseAndKindItems().filter(
    it => !it.has_info && !it.has_cm_info && (it.kind === 'ckpt' || it.kind === 'lora')
  );
  if (!targets.length) {
    toast(t('modelsMgr.everyModelAlreadyHasInfo'), 2000);
    return;
  }
  const ok = await askConfirm({
    title: t('modelsMgr.fetchInfoModelsWithout'),
    message: t('modelsMgr.fetchInfoPreviewImagesCivitai', {n: targets.length}),
    okLabel: t('modelsMgr.fetch', {n: targets.length}),
  });
  if (!ok) return;

  mm.batch = { running: true, stop: false, done: 0, total: targets.length, ok: 0, fail: 0, cur: '' };
  $('mmBatchBar').hidden = false;
  updateBatchUI();
  renderCounts();

  const touchedKinds = new Set();
  const touchedProfiles = new Set();
  for (const it of targets) {
    if (mm.batch.stop) break;
    mm.batch.cur = it.name;
    updateBatchUI();
    try {
      const r = await postJSON('/api/models/manage/enrich', { id: it.id, mode: 'auto', overwrite: false });
      const j = await r.json();
      if (!r.ok) throw new Error(j.detail || r.statusText);
      applyUpdatedItem(it, j.item);
      mm.lastStatus.set(it.id, { cls: 'ok', text: t('modelsMgr.fetchedPreview', {source: j.source, preview_status: j.preview_status}) });
      mm.batch.ok++;
      touchedKinds.add(it.kind);
      for (const p of it.profiles || [it.profile]) touchedProfiles.add(p);
    } catch (e) {
      mm.lastStatus.set(it.id, { cls: 'err', text: e.message });
      mm.batch.fail++;
    }
    mm.batch.done++;
    updateBatchUI();
    renderBaseFilter();
    renderCounts();
    renderGrid();
    if (mm.selId === it.id) renderSide();
  }

  const stopped = mm.batch.stop;
  const { ok: okCnt, fail: failCnt } = mm.batch;
  mm.batch.running = false;
  $('mmBatchBar').hidden = true;
  updateBaseDatalist();
  renderAll();
  if (okCnt > 0) await syncStudioLists(touchedKinds, touchedProfiles);
  toast(
    (stopped ? t('modelsMgr.fetchingStopped') : t('modelsMgr.fetchingFinished')) + t('modelsMgr.succeededUnmatchedFailed', {ok: okCnt, fail: failCnt}),
    4500
  );
}

function updateBatchUI() {
  const b = mm.batch;
  $('mmBatchTitle').textContent = b.stop ? t('modelsMgr.stopping') : t('modelsMgr.fetchingInfoCivitaiCivArchive');
  $('mmBatchStat').textContent = t('modelsMgr.okFailed', {done: b.done, total: b.total, ok: b.ok, fail: b.fail});
  $('mmBatchFill').style.width = (b.total ? Math.round((b.done / b.total) * 100) : 0) + '%';
  $('mmBatchCur').textContent = b.cur ? t('modelsMgr.processing', {cur: b.cur}) : '';
  $('mmBatchStop').disabled = b.stop;
}

// ---------- 削除（確認ダイアログ必須・参照チェック警告付き） ----------
async function confirmAndDelete(targets) {
  if (!targets.length) return;
  const fileCnt = targets.reduce((a, it) => a + 1 + (it.sidecars?.length || 0), 0);
  const totalBytes = targets.reduce((a, it) => a + (it.total_size || 0), 0);

  const refWarnings = [];
  for (const it of targets) {
    if (!hasRefs(it)) continue;
    const parts = [];
    if (it.refs.dict?.length) parts.push(t('modelsMgr.dictionary') + it.refs.dict.join(', '));
    if (it.refs.presets?.length) parts.push(t('modelsMgr.preset2') + it.refs.presets.join(', '));
    refWarnings.push(`- ${it.filename} → ${parts.join(' / ')}`);
  }

  const lines = [];
  if (targets.length === 1) {
    const tx = targets[0];
    lines.push(t('modelsMgr.permanentlyDeleteSidecarFilesFiles', {filename: tx.filename, fileCnt, totalBytes: fmtBytes(totalBytes)}));
    lines.push(t('modelsMgr.location', {root_label: tx.root_label, name: tx.name}));
  } else {
    lines.push(t('modelsMgr.permanentlyDeleteSelectedModelsFiles', {n: targets.length, fileCnt, totalBytes: fmtBytes(totalBytes)}));
    const preview = targets.slice(0, 5).map(tx => t('modelsMgr.text3') + tx.filename);
    if (targets.length > 5) preview.push(t('modelsMgr.andMore', {n: targets.length - 5}));
    lines.push('\n' + preview.join('\n'));
  }
  if (refWarnings.length) {
    lines.push(t('modelsMgr.usedTheseDictionaryEntriesPresets') + refWarnings.slice(0, 5).join('\n') + (refWarnings.length > 5 ? t('modelsMgr.andMore2', {n: refWarnings.length - 5}) : ''));
  }
  lines.push(t('modelsMgr.canTUndone'));

  const ok = await askConfirm({
    title: targets.length === 1 ? t('modelsMgr.deleteModel2') : t('modelsMgr.deleteModels', {n: targets.length}),
    message: lines.join('\n'),
    okLabel: targets.length === 1 ? t('common.deleteAction') : t('modelsMgr.delete', {n: targets.length}),
  });
  if (!ok) return;

  try {
    const r = await postJSON('/api/models/manage/delete', {
      ids: targets.map(tx => tx.id),
      include_sidecars: true,
    });
    const j = await r.json();
    if (!r.ok && !j.deleted?.length) throw new Error(j.detail || (j.errors || []).join(' / ') || r.statusText);

    const delIds = new Set((j.deleted || []).map(d => d.id));
    const touchedKinds = new Set();
    const touchedProfiles = new Set();
    for (const tx of targets) {
      if (delIds.has(tx.id)) {
        touchedKinds.add(tx.kind);
        for (const p of tx.profiles || [tx.profile]) touchedProfiles.add(p);
        mm.checked.delete(tx.id);
        mm.detailCache.delete(tx.id);
        mm.lastStatus.delete(tx.id);
        if (mm.selId === tx.id) mm.selId = null;
      }
    }
    mm.items = mm.items.filter(it => !delIds.has(it.id));
    renderAll();

    if (j.deleted?.length) {
      clearUpdateCache();
      await syncStudioLists(touchedKinds, touchedProfiles);
      toast(t('modelsMgr.deletedModelsFreed', {n: j.deleted.length, freed_bytes: fmtBytes(j.freed_bytes)}), 3500);
    }
    if (j.errors?.length) {
      toast(t('modelsMgr.someCouldnTDeleted') + j.errors[0], 5500);
    }
  } catch (e) {
    toast(t('modelsMgr.couldnTDelete') + e.message, 5000);
  }
}

// ---------- 初期化 ----------
export function initModelsMgr() {
  for (const b of $('mmSubTabs').querySelectorAll('button[data-sub]')) {
    b.onclick = () => setModelsSub(b.dataset.sub);
  }
  for (const b of $('mmKindSw').querySelectorAll('button[data-kind]')) {
    b.onclick = () => {
      mm.kind = b.dataset.kind;
      mm.folderKey = '';
      store.set('mm:kind', mm.kind);
      renderAll();
    };
  }
  $('mmBaseSel').onchange = () => {
    mm.base = $('mmBaseSel').value;
    mm.folderKey = '';
    store.set('mm:base', mm.base);
    renderAll();
  };
  $('mmStateSel').onchange = () => {
    mm.state = $('mmStateSel').value;
    renderCounts();
    renderGrid();
    updateSelBar();
  };
  $('mmQ').addEventListener('input', () => { renderGrid(); updateSelBar(); });
  $('mmSort').value = mm.sort;
  $('mmSort').onchange = () => {
    mm.sort = $('mmSort').value;
    store.set('mm:sort', mm.sort);
    renderGrid();
  };
  $('mmSyncBtn').onclick = () => syncManagedModels();
  $('mmBatchEnrich').onclick = runBatchEnrich;
  $('mmBatchStop').onclick = () => { mm.batch.stop = true; updateBatchUI(); };
  $('mmMultiBtn').onclick = () => setMultiMode(!mm.multi);
  $('mmSelAll').onclick = () => {
    for (const it of filteredItems()) mm.checked.add(it.id);
    renderGrid();
    updateSelBar();
  };
  $('mmSelNone').onclick = () => {
    mm.checked.clear();
    renderGrid();
    updateSelBar();
  };
  $('mmBulkBaseGo').onclick = runBulkBase;
  $('mmBulkBase').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); runBulkBase(); } });
  $('mmSelDel').onclick = () => {
    const targets = [...mm.checked].map(itemById).filter(Boolean);
    confirmAndDelete(targets);
  };
  window.addEventListener('hub:models-changed', async e => {
    const rr = e.detail?.replace_result;
    const prevSel = mm.selId;
    const followId = (rr && prevSel && (prevSel === rr.old_entry_id || (rr.old_rel && itemById(prevSel)?.name === rr.old_rel)))
      ? rr.new_entry_id
      : null;
    if (rr) {
      const now = Date.now();
      if (rr.new_entry_id) mm.thumbBust.set(rr.new_entry_id, now);
      if (rr.old_entry_id) mm.thumbBust.set(rr.old_entry_id, now);
    }
    if (!mm.loaded && !isModelsTabOpen()) return;
    if (e.detail?.sync) await syncManagedModels({ silent: true });
    else await loadManagedModels({ silent: true });
    if (followId && (mm.selId === prevSel || mm.selId === null) && itemById(followId)) {
      mm.selId = followId;
      renderAll();
    }
  });
}
