import { $, askConfirm, el, postJSON, store, toast } from '../core/dom.js';
import { appState } from '../core/state.js';
import { addToPrompt, civModelUrl, openDetail } from '../studio/detail.js';
import { browsers, loadCheckpoints, loadComponents, loadLoras, loraTags, stemOf, switchProfile, toggleLora } from '../studio/models.js';
import { openLb } from '../studio/stage.js';
import { cv, cvRender } from './downloads.js';

const KIND_SHORT = { ckpt: 'CKPT', lora: 'LoRA', vae: 'VAE', te: 'TE' };
const KIND_FULL = { ckpt: 'Checkpoint / モデル本体', lora: 'LoRA', vae: 'VAE', te: 'Text Encoder' };
const SOURCE_META = {
  manual: ['手動確定', 'acc'],
  civitai: ['Civitai', 'ok'],
  header: ['ヘッダ推定', ''],
  unknown: ['未分類', 'warn'],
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
  if (!ts) return '未同期';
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
  if (mm.sub === 'dl') {
    cvRender();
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
    if (!silent) toast(`台帳を読み込みました（${mm.items.length} 件）`, 1600);
  } catch (e) {
    toast('モデル台帳を取得できません: ' + e.message, 4500);
  } finally {
    mm.loading = false;
  }
}

export async function syncManagedModels({ silent = false } = {}) {
  if (mm.loading) return;
  mm.loading = true;
  const btn = $('mmSyncBtn');
  if (btn) { btn.disabled = true; btn.textContent = '同期中…'; }
  try {
    const r = await postJSON('/api/models/manage/sync', {});
    const j = await r.json();
    if (!r.ok) throw new Error(j.detail || r.statusText);
    applyRegistryPayload(j);
    const s = j.sync || {};
    if (!silent) {
      const parts = [];
      if (s.added) parts.push(`新規 ${s.added}`);
      if (s.updated) parts.push(`更新 ${s.updated}`);
      if (s.removed) parts.push(`消失 ${s.removed}`);
      toast(parts.length ? `台帳を同期しました（${parts.join(' · ')}）` : `変更はありません（全 ${s.total ?? mm.items.length} 件）`, 2600);
    }
    if ((s.added || s.removed) > 0) await syncStudioLists(null, null);
  } catch (e) {
    toast('台帳を同期できません: ' + e.message, 4500);
  } finally {
    mm.loading = false;
    if (btn) { btn.disabled = false; btn.textContent = '↻ 差分同期'; }
  }
}

async function syncStudioLists(touchedKinds, touchedProfiles) {
  const cur = appState.curProfile;
  if (touchedProfiles && !touchedProfiles.has(cur)) return;
  const tasks = [];
  if (!touchedKinds || touchedKinds.has('ckpt')) tasks.push(loadCheckpoints());
  if (!touchedKinds || touchedKinds.has('lora')) tasks.push(loadLoras());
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
  if (terms.length) list = list.filter(it => { const h = itemHaystack(it); return terms.every(t => h.includes(t)); });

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
  $('mmSyncInfo').textContent = `台帳 ${fmtShortTime(mm.syncedAt)}`;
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
  sel.add(new Option(`すべて (${list.length})`, 'all'));
  for (const k of baseKeys) sel.add(new Option(`${k} (${counts.get(k)})`, k));
  if (uncls > 0) sel.add(new Option(`未分類 (${uncls})`, UNCLASSIFIED));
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
      all: `すべて (${scoped.length})`,
      unclassified: `ベース未分類 (${uncls})`,
      no_info: `情報なし (${noInfo})`,
      no_preview: `プレビューなし (${noPrev})`,
      referenced: `辞書・プリセット参照中 (${refCnt})`,
    };
    for (const opt of stSel.options) {
      if (labels[opt.value]) opt.textContent = labels[opt.value];
    }
    stSel.value = mm.state;
    stSel.classList.toggle('active', mm.state !== 'all');
  }
  $('mmTotalSize').textContent = `合計 ${fmtBytes(totalBytes)}`;
  const batchBtn = $('mmBatchEnrich');
  const unenriched = scoped.filter(it => !it.has_info && !it.has_cm_info && (it.kind === 'ckpt' || it.kind === 'lora')).length;
  batchBtn.disabled = mm.batch.running || unenriched === 0;
  batchBtn.textContent = mm.batch.running ? '一括補完中…' : `未取得を一括補完 (${unenriched})`;
}

function renderFolderTree() {
  const tree = $('mmTree');
  const list = byBaseAndKindItems();
  const root = { name: 'すべて', path: '', kids: {}, n: 0 };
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
    row.title = node.path || 'すべて';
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
  $('mmCount').textContent = `${list.length} 件 · ${fmtBytes(shownBytes)}`;

  const G = $('mmGrid');
  G.innerHTML = '';
  if (!list.length) {
    G.append(el('div', 'none', mm.items.length
      ? '条件に一致するモデルがありません。\n左側の絞り込みや検索ワードを変更してみてください。'
      : '管理台帳にモデルがありません。\n⚙ 設定 → モデル・フォルダ を確認して「↻ 差分同期」するか、「＋ Civitaiから追加」からダウンロードしてください。'));
    G.firstChild.style.whiteSpace = 'pre-line';
    return;
  }

  for (const it of list) {
    const isSel = mm.selId === it.id;
    const isChk = mm.checked.has(it.id);
    const card = el('div', 'mmcard' + (isSel ? ' sel' : '') + (isChk ? ' checked' : ''));
    card.dataset.id = it.id;
    card.title = `${it.base_model || '未分類'} / ${it.kind_label}\n${it.root_label}/${it.name}\n${fmtBytes(it.total_size)}`;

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
      tb.append(el('span', 'kb warn', '未分類'));
    }
    if (!it.has_info && (it.kind === 'ckpt' || it.kind === 'lora')) {
      tb.append(el('span', 'kb warn', '情報なし'));
    }
    if (hasRefs(it)) {
      tb.append(el('span', 'kb ref', '参照'));
    }
    card.append(tb);

    if (mm.multi) {
      card.append(el('span', 'chk', isChk ? '✓' : ''));
    }

    const cap = el('div', 'cap');
    cap.append(el('div', 'nm', it.info?.model_name || stemOf(it.name)));
    const sub = el('div', 'sub');
    sub.append(el('span', null, it.folder || it.root_label || '直下'), el('span', null, fmtBytes(it.total_size)));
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
  $('mmSelCnt').textContent = n ? `${n}件選択（${fmtBytes(bytes)}）` : '0件選択';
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
    empty.append(el('b', null, 'モデル管理台帳'));
    empty.append(el('p', null, '台帳（userdata/models_registry.json）に登録されたモデルを表示しています。選ぶとベースモデルの確定・メモ・Civitai情報補完・削除ができます。'));
    const stats = el('div', 'mmr-stats');
    const totalB = mm.items.reduce((a, b) => a + (b.total_size || 0), 0);
    const uncls = mm.items.filter(x => !x.base_model && (x.kind === 'ckpt' || x.kind === 'lora')).length;
    const noInfo = mm.items.filter(x => !x.has_info && (x.kind === 'ckpt' || x.kind === 'lora')).length;
    for (const [val, lbl] of [
      [String(mm.items.length), '台帳登録モデル数'],
      [fmtBytes(totalB), '合計ディスク容量'],
      [String(uncls), 'ベース未分類（CKPT/LoRA）'],
      [String(noInfo), '情報なし（CKPT/LoRA）'],
    ]) {
      const st = el('div', 'mmr-stat');
      st.append(el('b', null, val), el('small', null, lbl));
      stats.append(st);
    }
    empty.append(stats);
    const addBtn = el('button', 'go', '＋ Civitai からモデルを追加');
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
    im.title = 'クリックで拡大';
    im.onclick = () => openLb(im.src);
    pv.append(im);
  } else {
    pv.append(el('span', 'ph', 'プレビュー画像がありません'));
  }
  S.append(pv);

  // ヘッダー
  const head = el('div', 'mmr-head');
  head.append(el('h2', null, it.info?.model_name || stemOf(it.name)));
  head.append(el('div', 'path', `${it.root_label}/${it.name}`));
  const badges = el('div', 'mmr-badges');
  badges.append(el('span', 'mmr-b', KIND_FULL[it.kind] || it.kind));
  const [srcLbl, srcCls] = SOURCE_META[it.base_source] || ['未分類', 'warn'];
  badges.append(el('span', 'mmr-b ' + srcCls, it.base_model ? `${it.base_model}（${srcLbl}）` : 'ベース未分類'));
  if (it.info?.version_name) badges.append(el('span', 'mmr-b', it.info.version_name));
  badges.append(el('span', 'mmr-b ' + (it.has_info ? 'ok' : 'warn'), it.has_info ? '情報あり' : '情報なし'));
  badges.append(el('span', 'mmr-b', fmtBytes(it.total_size)));
  head.append(badges);
  S.append(head);

  // クイックアクション
  const acts = el('div', 'mmr-acts');
  if (it.kind === 'ckpt' || it.kind === 'lora') {
    const isLoraActive = it.kind === 'lora' && loraTags()[stemOf(it.name).toLowerCase()] !== undefined;
    const useBtn = el('button', 'go', it.kind === 'lora'
      ? (isLoraActive ? 'プロンプトから外す' : 'スタジオへ挿入')
      : 'スタジオで使う');
    useBtn.type = 'button';
    useBtn.onclick = async () => {
      const targetProf = it.profiles?.includes(appState.curProfile) ? appState.curProfile : (it.profiles?.[0] || it.profile);
      if (targetProf && targetProf !== appState.curProfile) await switchProfile(targetProf);
      if (it.kind === 'lora') {
        toggleLora(it.name);
        toast(isLoraActive ? 'プロンプトから外しました' : `スタジオのプロンプトに <lora:${stemOf(it.name)}:1> を追加しました`, 1800);
      } else {
        browsers.ckpt.click(it);
      }
      renderSide();
    };
    acts.append(useBtn);

    const detBtn = el('button', null, 'サンプル・詳細');
    detBtn.type = 'button';
    detBtn.title = 'Civitai のサンプル画像・ギャラリー・辞書登録を開く';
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
  const revBtn = el('button', null, '📂 フォルダ');
  revBtn.type = 'button';
  revBtn.title = 'エクスプローラーでファイルを表示';
  revBtn.onclick = async () => {
    const r = await postJSON('/api/models/manage/reveal', { id: it.id });
    if (!r.ok) toast('フォルダを開けませんでした', 2500);
  };
  acts.append(revBtn);
  S.append(acts);

  // 台帳・分類カード（ベースモデル手動確定＆メモ）
  const regCard = el('div', 'mmr-card');
  const regH = el('h3', null, '台帳・分類（再同期でも保持）');
  if (it.base_source === 'manual') {
    const resetBtn = el('button', 'ghost', '自動判定に戻す');
    resetBtn.type = 'button';
    resetBtn.title = '手動確定を解除してサイドカー／ヘッダ判定へ戻します';
    resetBtn.onclick = () => saveEntryPatch(it, { reset_base: true });
    regH.append(resetBtn);
  }
  regCard.append(regH);

  const bmRow = el('div', 'mmr-reg-row');
  const bmIn = el('input');
  bmIn.setAttribute('list', 'mmBaseList');
  bmIn.placeholder = 'ベースモデル（例: QwenImage, Anima, SDXL…）';
  bmIn.value = it.base_model || '';
  bmIn.spellcheck = false;
  const bmSave = el('button', 'go', '保存');
  bmSave.type = 'button';
  const memoTa = el('textarea', 'mmr-memo');
  memoTa.placeholder = 'メモ（用途・推奨設定・入手元など自由に記録）';
  memoTa.value = it.memo || '';

  const doSaveMeta = () => saveEntryPatch(it, { base_model: bmIn.value, memo: memoTa.value });
  bmSave.onclick = doSaveMeta;
  bmIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doSaveMeta(); } });
  bmRow.append(bmIn, bmSave);
  regCard.append(bmRow, memoTa);
  regCard.append(el('div', 'hint', it.base_source === 'manual'
    ? 'このベースモデルは手動確定済みです（差分同期や補完で上書きされません）。'
    : 'ベースモデルを変更して保存すると「手動確定」になり、再同期しても上書きされません。'));
  S.append(regCard);

  // 辞書・プリセット参照警告（LoRA）
  if (hasRefs(it)) {
    const rc = el('div', 'mmr-card');
    rc.append(el('h3', null, '辞書・プリセットからの参照'));
    const chips = el('div', 'mmr-refs');
    for (const d of it.refs.dict || []) chips.append(el('span', 'mmr-refchip', d));
    for (const p of it.refs.presets || []) chips.append(el('span', 'mmr-refchip pr', 'プリセット: ' + p));
    rc.append(chips);
    S.append(rc);
  }

  // Civitai 情報補完カード
  const ec = el('div', 'mmr-card');
  ec.append(el('h3', null, 'Civitai 情報補完'));
  const busy = mm.enrichBusy === it.id || mm.batch.running;
  const ebtns = el('div', 'mmr-enrich-btns');
  const autoBtn = el('button', it.has_info ? '' : 'go', busy && mm.enrichBusy === it.id ? '照会中…' : (it.has_cm_info ? 'ハッシュで再取得' : 'ハッシュで自動補完'));
  autoBtn.type = 'button';
  autoBtn.disabled = busy;
  autoBtn.title = 'SHA256 で Civitai API（未登録なら CivArchive）から .cm-info.json とプレビュー画像を取得します（計算済みハッシュは台帳から再利用）';
  autoBtn.onclick = () => runEnrich(it, 'auto');

  const pvBtn = el('button', null, it.has_preview ? 'プレビュー再取得' : 'プレビューのみ取得');
  pvBtn.type = 'button';
  pvBtn.disabled = busy;
  pvBtn.title = 'プレビュー画像（.preview.*）のみ Civitai / CivArchive から取得します';
  pvBtn.onclick = () => runEnrich(it, 'preview_only');

  ebtns.append(autoBtn, pvBtn);
  ec.append(ebtns);

  const refRow = el('div', 'mmr-ref-row');
  const refIn = el('input');
  refIn.placeholder = 'URL または モデルID で手動紐付け';
  refIn.spellcheck = false;
  refIn.disabled = busy;
  const refGo = el('button', null, '紐付け');
  refGo.type = 'button';
  refGo.disabled = busy;
  const doRef = () => {
    const v = refIn.value.trim();
    if (!v) { toast('Civitai の URL または モデルID を入力してください'); refIn.focus(); return; }
    runEnrich(it, 'ref', v);
  };
  refGo.onclick = doRef;
  refIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doRef(); } });
  refRow.append(refIn, refGo);
  ec.append(refRow);

  const stMsg = mm.lastStatus.get(it.id);
  if (stMsg) ec.append(el('div', 'mmr-status ' + stMsg.cls, stMsg.text));
  else ec.append(el('div', 'hint', 'Civitai で見つからない削除済みモデルは自動で CivArchive から復元を試みます。'));
  S.append(ec);

  // トリガーワード
  const tw = it.info?.trained_words || [];
  if (tw.length) {
    const tc = el('div', 'mmr-card');
    const h = el('h3', null, 'トリガーワード');
    const allBtn = el('button', 'ghost', 'まとめて追加');
    allBtn.type = 'button';
    allBtn.onclick = () => addToPrompt(tw.join(', '));
    h.append(allBtn);
    tc.append(h);
    const box = el('div', 'tags');
    for (const w of tw) {
      const t = el('span', 'tag', w);
      t.title = 'クリックでスタジオのプロンプトへ追加';
      t.onclick = () => addToPrompt(w);
      box.append(t);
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
  fc.append(el('h3', null, `ファイル構成（計 ${1 + (it.sidecars?.length || 0)} ファイル）`));
  const fl = el('div', 'mmr-files');
  const mainRow = el('div');
  mainRow.append(el('span', null, it.filename), el('small', null, fmtBytes(it.size)));
  fl.append(mainRow);
  for (const sc of it.sidecars || []) {
    const r = el('div');
    r.append(el('span', null, sc.split('/').pop()), el('small', null, '付随'));
    fl.append(r);
  }
  const mtRow = el('div');
  mtRow.append(el('small', null, '更新日時'), el('small', null, fmtDateTime(it.mtime)));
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
  dc.append(el('h3', null, '削除'));
  const delBtn = el('button', 'danger', `このモデルを削除（${fmtBytes(it.total_size)}）`);
  delBtn.type = 'button';
  delBtn.disabled = busy;
  delBtn.onclick = () => confirmAndDelete([it]);
  dc.append(delBtn, el('div', 'hint', 'モデル本体と同一フォルダ内の付随ファイル（.cm-info.json / プレビュー等）をまとめて削除し、台帳からも外します。'));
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
    toast(patch.reset_base ? '自動判定に戻しました' : '台帳に保存しました', 1600);
  } catch (e) {
    toast('保存できませんでした: ' + e.message, 4000);
  }
}

async function runBulkBase() {
  const ids = [...mm.checked];
  if (!ids.length) return;
  const val = $('mmBulkBase').value.trim();
  if (!val) {
    const ok = await askConfirm({
      title: 'ベースモデルを未分類に戻す',
      message: `選択中の ${ids.length} 件のベースモデルを空（未分類）に戻しますか？`,
      okLabel: '未分類に戻す',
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
    toast(val ? `${j.count} 件を「${val}」に設定しました` : `${j.count} 件を未分類に戻しました`, 2400);
  } catch (e) {
    toast('一括設定できませんでした: ' + e.message, 4000);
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
    ['学習モデル', tr.sd_model_name],
    ['ベース系統', tr.base_model_version],
    ['解像度', tr.resolution],
    ['エポック', tr.epochs],
    ['学習枚数', tr.images],
    ['dim / alpha', tr.network_dim ? `${tr.network_dim} / ${tr.network_alpha ?? '-'}` : null],
  ].filter(([, v]) => v);
  if (kv.length) {
    const c = el('div', 'mmr-card');
    c.append(el('h3', null, '学習情報（safetensors ヘッダ）'));
    const dl = el('dl', 'kv');
    for (const [k, v] of kv) dl.append(el('dt', null, k), el('dd', null, String(v)));
    c.append(dl);
    slot.append(c);
  }
  if (tr.tags?.length) {
    const c = el('div', 'mmr-card');
    c.append(el('h3', null, `学習タグ（上位 ${Math.min(24, tr.tags.length)} / ${tr.tags.length}）`));
    const box = el('div', 'tags');
    for (const [t, n] of tr.tags.slice(0, 24)) {
      const b = el('span', 'tag', t);
      if (n) b.append(el('small', null, String(n)));
      b.title = 'クリックでスタジオのプロンプトへ追加';
      b.onclick = () => addToPrompt(t);
      box.append(b);
    }
    c.append(box);
    slot.append(c);
  }
  if (d.info?.tags?.length) {
    const c = el('div', 'mmr-card');
    c.append(el('h3', null, 'Civitai タグ'));
    c.append(el('div', 'hint', d.info.tags.join(', ')));
    slot.append(c);
  }
}

// ---------- Civitai 情報補完（上書き時は必ず確認ダイアログ） ----------
async function runEnrich(it, mode, ref = '') {
  let overwrite = false;
  if (mode === 'preview_only' && it.has_preview) {
    const ok = await askConfirm({
      title: 'プレビュー画像を上書き',
      message: `「${it.filename}」には既にプレビュー画像があります。\nCivitai / CivArchive から再取得して上書きしますか？\nこの操作は元に戻せません。`,
      okLabel: '上書きして取得',
    });
    if (!ok) return;
    overwrite = true;
  } else if (mode !== 'preview_only' && it.has_cm_info) {
    const ok = await askConfirm({
      title: '情報ファイルを上書き',
      message: `「${it.filename}」には既に .cm-info.json があります。\n${mode === 'ref' ? '指定した URL / ID の情報で' : 'ハッシュ照合の結果で'}上書きしますか？\n（プレビュー画像も同時に更新されます。この操作は元に戻せません）`,
      okLabel: '上書きして取得',
    });
    if (!ok) return;
    overwrite = true;
  }

  mm.enrichBusy = it.id;
  mm.lastStatus.set(it.id, { cls: '', text: mode === 'ref' ? 'Civitai から情報を取得中…' : 'Civitai / CivArchive へ照会中…' });
  renderSide();
  try {
    const r = await postJSON('/api/models/manage/enrich', { id: it.id, mode, ref, overwrite });
    const j = await r.json();
    if (!r.ok) throw new Error(j.detail || r.statusText);
    applyUpdatedItem(it, j.item);
    updateBaseDatalist();
    const msg = mode === 'preview_only'
      ? `${j.source} からプレビュー画像を処理しました（${j.preview_status}）`
      : `${j.source} から情報を補完しました（プレビュー: ${j.preview_status}）`;
    mm.lastStatus.set(it.id, { cls: 'ok', text: msg });
    toast(msg, 3000);
    await syncStudioLists(new Set([it.kind]), new Set(it.profiles || [it.profile]));
  } catch (e) {
    mm.lastStatus.set(it.id, { cls: 'err', text: e.message });
    toast('補完できませんでした: ' + e.message, 4500);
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
}

// ---------- 未取得モデルの一括補完（上書きなし・中断可） ----------
async function runBatchEnrich() {
  if (mm.batch.running) return;
  const targets = byBaseAndKindItems().filter(
    it => !it.has_info && !it.has_cm_info && (it.kind === 'ckpt' || it.kind === 'lora')
  );
  if (!targets.length) {
    toast('情報未取得のモデルはありません', 2000);
    return;
  }
  const ok = await askConfirm({
    title: '未取得モデルを一括補完',
    message: `情報ファイル（.cm-info.json）がない ${targets.length} 件のモデルについて、Civitai / CivArchive から情報とプレビュー画像を順番に取得し、台帳へ反映します。\n\n※ 既存ファイルや手動確定した分類は上書きしません。途中で中断できます。`,
    okLabel: `${targets.length}件を補完開始`,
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
      mm.lastStatus.set(it.id, { cls: 'ok', text: `${j.source} から一括補完（プレビュー: ${j.preview_status}）` });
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
    `${stopped ? '一括補完を中断しました' : '一括補完が完了しました'}（成功 ${okCnt} 件 / 未一致・失敗 ${failCnt} 件）`,
    4500
  );
}

function updateBatchUI() {
  const b = mm.batch;
  $('mmBatchTitle').textContent = b.stop ? '中断処理中…' : 'Civitai / CivArchive 情報を一括補完中…';
  $('mmBatchStat').textContent = `${b.done} / ${b.total}（成功 ${b.ok} · 失敗 ${b.fail}）`;
  $('mmBatchFill').style.width = (b.total ? Math.round((b.done / b.total) * 100) : 0) + '%';
  $('mmBatchCur').textContent = b.cur ? `処理中: ${b.cur}` : '';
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
    if (it.refs.dict?.length) parts.push('辞書 ' + it.refs.dict.join(', '));
    if (it.refs.presets?.length) parts.push('プリセット ' + it.refs.presets.join(', '));
    refWarnings.push(`・${it.filename} → ${parts.join(' / ')}`);
  }

  const lines = [];
  if (targets.length === 1) {
    const t = targets[0];
    lines.push(`「${t.filename}」と付随ファイル（計 ${fileCnt} ファイル / ${fmtBytes(totalBytes)}）を完全に削除しますか？`);
    lines.push(`場所: ${t.root_label}/${t.name}`);
  } else {
    lines.push(`選択した ${targets.length} 件のモデル（付随ファイル込み計 ${fileCnt} ファイル / ${fmtBytes(totalBytes)}）を完全に削除しますか？`);
    const preview = targets.slice(0, 5).map(t => '・' + t.filename);
    if (targets.length > 5) preview.push(`…ほか ${targets.length - 5} 件`);
    lines.push('\n' + preview.join('\n'));
  }
  if (refWarnings.length) {
    lines.push('\n⚠ 以下の辞書・プリセットから参照されています：\n' + refWarnings.slice(0, 5).join('\n') + (refWarnings.length > 5 ? `\n…ほか ${refWarnings.length - 5} 件` : ''));
  }
  lines.push('\nこの操作は元に戻せません。');

  const ok = await askConfirm({
    title: targets.length === 1 ? 'モデルを削除' : `${targets.length} 件のモデルを削除`,
    message: lines.join('\n'),
    okLabel: targets.length === 1 ? '削除する' : `${targets.length}件を削除する`,
  });
  if (!ok) return;

  try {
    const r = await postJSON('/api/models/manage/delete', {
      ids: targets.map(t => t.id),
      include_sidecars: true,
    });
    const j = await r.json();
    if (!r.ok && !j.deleted?.length) throw new Error(j.detail || (j.errors || []).join(' / ') || r.statusText);

    const delIds = new Set((j.deleted || []).map(d => d.id));
    const touchedKinds = new Set();
    const touchedProfiles = new Set();
    for (const t of targets) {
      if (delIds.has(t.id)) {
        touchedKinds.add(t.kind);
        for (const p of t.profiles || [t.profile]) touchedProfiles.add(p);
        mm.checked.delete(t.id);
        mm.detailCache.delete(t.id);
        mm.lastStatus.delete(t.id);
        if (mm.selId === t.id) mm.selId = null;
      }
    }
    mm.items = mm.items.filter(it => !delIds.has(it.id));
    renderAll();

    if (j.deleted?.length) {
      await syncStudioLists(touchedKinds, touchedProfiles);
      toast(`${j.deleted.length} 件のモデルを削除しました（${fmtBytes(j.freed_bytes)} 解放）`, 3500);
    }
    if (j.errors?.length) {
      toast('一部削除できませんでした: ' + j.errors[0], 5500);
    }
  } catch (e) {
    toast('削除できませんでした: ' + e.message, 5000);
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
  window.addEventListener('hub:models-changed', e => {
    if (!mm.loaded && !isModelsTabOpen()) return;
    if (e.detail?.sync) syncManagedModels({ silent: true });
    else loadManagedModels({ silent: true });
  });
}
