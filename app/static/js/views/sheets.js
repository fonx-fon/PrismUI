// LoRA シート専用管理画面（独立タブ #sheetsView）
import { t } from '../core/i18n.js';
import { $, askConfirm, copyText, el, store, toast } from '../core/dom.js';
import { openCtxMenu, pick } from '../core/menus.js';
import { appState } from '../core/state.js';
import { loadPrompts, sheetByName, sheetByStem, sheetCat, sheetLoraParts, sheetsForProfile } from '../prompt/prompts-core.js';
import { createSheet, sheetDefaultName } from '../studio/lorasheet.js';
import { openDetail } from '../studio/detail.js';
import { browsers, stemOf } from '../studio/models.js';
import { setMode } from './prompts.js';

let curProf = null;
let curName = null;
let hasEditor = false;
let curView = null, curStem = '';   // 開いている編集画面と、その LoRA ファイル名（一覧が後から読めたときにトリガーワードを足すため）
let openingTarget = false;
let listEl = null, mainEl = null, qEl = null, cntEl = null, profBar = null;
const loraCache = new Map();   // profile -> [{name, preview, info}, ...]
const shvClosed = new Set(store.get('shvClosed', []));

function activeProf(){
  return curProf || appState.curProfile || 'sdxl';
}

function profThumbUrl(it, prof){
  return it?.preview ? `/api/thumb/lora/` + it.preview.split('/').map(encodeURIComponent).join('/') + '?profile=' + encodeURIComponent(prof) : null;
}

function lorasOf(prof){
  if(prof === appState.curProfile && (browsers.lora?.items?.() || []).length) return browsers.lora.items();
  return loraCache.get(prof) || [];
}

function loraByStemIn(stem, prof){
  const k = (stem || '').toLowerCase();
  if(!k) return null;
  return lorasOf(prof).find(it => stemOf(it.name).toLowerCase() === k) || null;
}

async function ensureLoras(prof){
  if(prof === appState.curProfile && (browsers.lora?.items?.() || []).length) return browsers.lora.items();
  if(loraCache.has(prof)) return loraCache.get(prof);
  try{
    const r = await fetch('/api/loras?profile=' + encodeURIComponent(prof));
    const j = await r.json();
    const items = r.ok ? (j.items || []) : [];
    loraCache.set(prof, items);
    if(activeProf() === prof){
      renderList();
      const lo = curView && curStem ? loraByStemIn(curStem, prof) : null;
      if(lo) curView.fillTriggerWords?.(lo.info?.trained_words || []);
      curView?.syncDetailBtn?.();
    }
    return items;
  }catch{
    return [];
  }
}

function sheetHaystack(s){
  const parts = [s.name, sheetCat(s), s.lora_stem || ''];
  for(const c of s.chars || []){
    parts.push(c.name || '');
    for(const o of c.outfits || []) parts.push(o.name || '');
  }
  return parts.join(' ').toLowerCase();
}

async function openLoraPicker(anchor){
  const prof = activeProf();
  const list = await ensureLoras(prof);
  const items = list.map(it => {
    const stem = stemOf(it.name);
    const ex = sheetByStem(stem, prof);
    return {
      label: it.info?.model_name || stem,
      sub: ex ? t('studio.sheet.alreadyHasSheet', {name: ex.name}) : it.name,
      thumb: profThumbUrl(it, prof),
      it,
    };
  });
  pick(anchor, items, sel => openNewForLora(sel.it, prof), {placeholder: t('studio.sheet.pickLoraTitle')});
}

function renderEmpty(noSheets){
  if(!mainEl) return;
  hasEditor = false;
  curView = null; curStem = '';
  const box = el('div', 'shv-empty');
  box.append(el('div', 'shv-empty-ico', '%'));
  box.append(el('div', 'hint', noSheets ? t('studio.sheet.noSheetsShort') : t('studio.sheet.selectSheetHint')));
  if(noSheets){
    const btn = el('button', 'go', t('studio.sheet.newFromLora'));
    btn.type = 'button'; btn.dataset.popbtn = '1';
    btn.onclick = () => openLoraPicker(btn);
    box.append(btn);
  }
  mainEl.replaceChildren(box);
}

function openLoraDetail(stem, prof){
  const lo = loraByStemIn(stem, prof);
  if(lo) openDetail('lora', lo, { profile: prof, hideSheet: true, refOnly: true });
}

function mountEditor(ctx){
  if(!mainEl) return;
  hasEditor = true;
  const prof = ctx.profile || activeProf();
  const view = createSheet(ctx, {
    standalone: true,
    hasLora: stem => !!loraByStemIn(stem, prof),
    onOpenDetail: stem => openLoraDetail(stem, prof),
    onSaved: name => {
      curName = name;
      const saved = sheetByName(name, activeProf());
      if(saved){
        const k = `${activeProf()}:${sheetCat(saved)}`;
        if(shvClosed.delete(k)) store.set('shvClosed', [...shvClosed]);
      }
      renderProfBar(); renderList();
    },
    onDeleted: () => { curName = null; renderProfBar(); renderList(); renderEmpty(!sheetsForProfile(activeProf()).length); },
  });
  mainEl.replaceChildren(view);
  curView = view; curStem = ctx.stem || '';
}

function openExisting(name, prof = activeProf()){
  const s = sheetByName(name, prof);
  if(!s){ curName = null; renderList(); renderEmpty(!sheetsForProfile(prof).length); return; }
  curProf = prof;
  curName = s.name;
  renderProfBar();
  renderList();
  const lp = sheetLoraParts(s);
  const lo = lp.stem ? loraByStemIn(lp.stem, prof) : null;
  mountEditor({
    stem: lp.stem || '',
    profile: prof,
    versionId: lo?.info?.version_id || null,
    trainedWords: lo?.info?.trained_words || [],
    defaultName: s.name,
    existing: s,
  });
}

function openNewForLora(it, prof = activeProf()){
  const stem = stemOf(it.name);
  const ex = sheetByStem(stem, prof);
  if(ex){ openExisting(ex.name, prof); return; }
  curProf = prof;
  curName = null;
  renderProfBar();
  renderList();
  mountEditor({
    stem,
    profile: prof,
    versionId: it.info?.version_id || null,
    trainedWords: it.info?.trained_words || [],
    defaultName: sheetDefaultName(it),
  });
}

const profSig = () => (appState.profList || []).map(p => `${p.id}:${p.label}`).join('|');
let profBarSig = '';   // 並べたときのプロファイルの一覧
function renderProfBar(){
  if(!profBar) return;
  profBarSig = profSig();
  const profs = (appState.profList || []).length ? appState.profList : [{id: activeProf()}];   // 一覧が届く前は今のものだけ
  const cur = activeProf();
  profBar.innerHTML = '';
  for(const p of profs){
    const b = el('button', 'shv-pbtn' + (p.id === cur ? ' on' : ''));
    b.type = 'button';
    const n = sheetsForProfile(p.id).length;
    b.append(document.createTextNode(p.label || p.id), el('small', null, String(n)));
    b.onclick = () => {
      if(curProf === p.id) return;
      curProf = p.id;
      curName = null;
      renderProfBar();
      renderList();
      ensureLoras(p.id);
      const first = sheetsForProfile(p.id)[0];
      if(first) openExisting(first.name, p.id);
      else renderEmpty(true);
    };
    profBar.append(b);
  }
}

export function renderList(){
  if(!listEl) return;
  const prof = activeProf();
  const q = (qEl?.value || '').trim().toLowerCase();
  const all = sheetsForProfile(prof);
  const items = q ? all.filter(s => sheetHaystack(s).includes(q)) : all;
  if(cntEl) cntEl.textContent = String(all.length);
  listEl.innerHTML = '';
  if(!items.length){
    listEl.append(el('div', 'hint shv-none', all.length ? t('studio.models.noMatches') : t('studio.sheet.noSheetsShort')));
    return;
  }
  const makeCard = s => {
    const card = el('button', 'shv-item' + (s.name === curName ? ' on' : ''));
    card.type = 'button';
    const lp = sheetLoraParts(s);
    const lo = lp.stem ? loraByStemIn(lp.stem, prof) : null;
    const tu = lo ? profThumbUrl(lo, prof) : null;
    const th = el('div', 'shv-th');
    if(tu){ const im = el('img'); im.loading = 'lazy'; im.src = tu; th.append(im); }
    else th.textContent = '%';
    const info = el('div', 'shv-info');
    const top = el('div', 'shv-top');
    top.append(el('b', null, '%' + s.name));
    if(lp.stem){
      const wText = lp.clip_weight != null && Math.abs(lp.clip_weight - lp.weight) > 1e-6 ? `${lp.weight}:${lp.clip_weight}` : String(lp.weight);
      top.append(el('span', 'shv-w', `:${wText}`));
    }
    const chars = s.chars || [], outs = chars.reduce((a, c) => a + (c.outfits?.length || 0), 0);
    const cnt = chars.length > 1 ? t('prompt.assist.sheetChars', {c: chars.length, n: outs}) : t('prompt.assist.sheetOutfits', {n: outs});
    info.append(top, el('div', 'shv-sub', cnt), el('div', 'shv-stem', lp.stem || ''));
    card.append(th, info);
    card.onclick = () => openExisting(s.name, prof);
    card.oncontextmenu = e => { e.preventDefault(); openSheetCtx(e.clientX, e.clientY, s.name, prof); };
    return card;
  };

  // 分類が 1 つでも使われていれば分類ごとの折りたたみフォルダで並べる
  const hasCats = all.some(s => sheetCat(s));
  if(!hasCats){
    for(const s of items) listEl.append(makeCard(s));
    return;
  }
  const byCat = new Map();
  for(const s of items){
    const c = sheetCat(s);
    if(!byCat.has(c)) byCat.set(c, []);
    byCat.get(c).push(s);
  }
  const catKeys = [...byCat.keys()].sort((a, b) => {
    if(!a) return 1;
    if(!b) return -1;
    return a.localeCompare(b, 'ja');
  });
  for(const c of catKeys){
    const grp = byCat.get(c);
    const key = `${prof}:${c}`;
    const closed = !q && shvClosed.has(key);
    const hd = el('button', 'shv-grp' + (closed ? ' closed' : ''));
    hd.type = 'button';
    hd.append(el('span', 'tw', closed ? '▸' : '▾'), el('span', 'shv-gname', c || t('core.menus.uncategorized')), el('span', 'shv-gcnt', String(grp.length)));
    hd.onclick = () => {
      if(shvClosed.has(key)) shvClosed.delete(key); else shvClosed.add(key);
      store.set('shvClosed', [...shvClosed]);
      renderList();
    };
    listEl.append(hd);
    if(!closed){
      for(const s of grp) listEl.append(makeCard(s));
    }
  }
}

// カードの右クリック（右上の削除ボタンまで行かなくても消せるように）
function openSheetCtx(x, y, name, prof){
  const tok = '%' + name;
  const s = sheetByName(name, prof);
  const stem = s ? sheetLoraParts(s).stem : '';
  const lo = stem ? loraByStemIn(stem, prof) : null;
  openCtxMenu(x, y, [
    {label: t('prompts.ctx.open'), action: () => openExisting(name, prof)},
    lo && {label: t('studio.sheet.openLoraDetail'), action: () => openLoraDetail(stem, prof)},
    {label: t('prompts.copyToken', {tok}), action: () => copyText(tok, tok)},
    {sep: true},
    {label: t('common.delete'), cls: 'danger', action: () => deleteSheet(name, prof)},
  ]);
}

async function deleteSheet(name, prof){
  if(!await askConfirm({title: t('studio.sheet.delete'), message: t('studio.sheet.deleteConfirm', {name}), okLabel: t('studio.sheet.delete')})) return;   // OK ボタンは askConfirm が赤くする
  try{
    const r = await fetch('/api/lora-sheets/' + encodeURIComponent(name) + '?profile=' + encodeURIComponent(prof), {method: 'DELETE'});
    if(!r.ok) throw new Error((await r.json()).detail || r.statusText);
  }catch(e){ toast(t('studio.sheet.canTDelete') + e.message, 5000); return; }
  await loadPrompts();
  if(curName === name && activeProf() === prof){
    // 開いていたシートを消したら、編集画面も閉じる（消えたシートを保存し直してしまわないように）
    curName = null;
    renderEmpty(!sheetsForProfile(prof).length);
  }else if(!hasEditor && activeProf() === prof && !sheetsForProfile(prof).length){
    renderEmpty(true);   // 何も開いていないまま最後の 1 件を消したら、右の案内も「まだありません」にする
  }
  renderProfBar(); renderList();
  toast(t('studio.sheet.deleted', {name}), 2200);
}

export function openSheetsView(name = null, profile = null){
  const targetProf = profile || appState.curProfile || curProf || 'sdxl';
  const profChanged = curProf && curProf !== targetProf;
  curProf = targetProf;
  openingTarget = true;
  try{ setMode('sheets'); } finally { openingTarget = false; }
  renderProfBar();
  renderList();
  ensureLoras(curProf);
  if(name && sheetByName(name, curProf)){ openExisting(name, curProf); return; }
  if(!profChanged && hasEditor && (!curName || sheetByName(curName, curProf))){ renderList(); return; }
  const first = sheetsForProfile(curProf)[0];
  if(first) openExisting(first.name, curProf);
  else renderEmpty(true);
}

export function initSheetsView(){
  const root = $('sheetsView');
  if(!root) return;
  const left = el('aside', 'shv-l');
  const head = el('div', 'shv-lhead');
  profBar = el('div', 'shv-prof');
  qEl = el('input'); qEl.type = 'search'; qEl.placeholder = t('studio.sheet.searchSheets'); qEl.autocomplete = 'off';
  qEl.addEventListener('input', renderList);
  const bNew = el('button', 'go', t('studio.sheet.newFromLora')); bNew.type = 'button'; bNew.dataset.popbtn = '1';
  bNew.onclick = () => openLoraPicker(bNew);
  const hrow = el('div', 'shv-hrow');
  cntEl = el('span', 'shv-cnt', '0');
  hrow.append(el('span', 'shv-ttl', t('nav.sheets')), cntEl, bNew);
  head.append(hrow, profBar, qEl);
  listEl = el('div', 'shv-list');
  left.append(head, listEl);

  mainEl = el('div', 'shv-m');
  root.replaceChildren(left, mainEl);
  renderEmpty(true);

  window.addEventListener('modechange', e => {
    if(e.detail !== 'sheets' || openingTarget) return;
    if(!curProf) curProf = appState.curProfile || 'sdxl';
    renderProfBar();
    renderList();
    ensureLoras(curProf);
    if(hasEditor && (!curName || sheetByName(curName, curProf))) return;
    const first = sheetsForProfile(curProf)[0];
    if(first) openExisting(first.name, curProf);
    else renderEmpty(true);
  });
  window.addEventListener('hub:open-sheets', e => openSheetsView(e.detail?.name || null, e.detail?.profile || null));
  // プロファイルの一覧は状態の問い合わせで届く。届く前に開いていたら並べ直す
  window.addEventListener('hub:status-updated', () => {
    if(!root.hidden && profBarSig !== profSig()) renderProfBar();
  });
  window.addEventListener('hub:prompts-loaded', () => {
    if(!root.hidden){ renderProfBar(); renderList(); }
  });
  window.addEventListener('hub:models-changed', () => {
    loraCache.clear();
    if(!root.hidden){
      renderList();
      curView?.syncDetailBtn?.();
      ensureLoras(activeProf());
    }
  });
}
