// LoRA シート専用管理画面（独立タブ #sheetsView）
import { t } from '../core/i18n.js';
import { $, askConfirm, copyText, el, toast } from '../core/dom.js';
import { openCtxMenu, pick } from '../core/menus.js';
import { appState } from '../core/state.js';
import { loadSozai, sheetByName, sheetByStem, sheetLoraParts, sheetsForProfile } from '../prompt/sozai-core.js';
import { createSheet } from '../studio/lorasheet.js';
import { browsers, stemOf } from '../studio/models.js';
import { setMode } from './sozai.js';

let curProf = null;
let curName = null;
let hasEditor = false;
let curView = null, curStem = '';   // 開いている編集画面と、その LoRA ファイル名（一覧が後から読めたときにトリガーワードを足すため）
let openingTarget = false;
let listEl = null, mainEl = null, qEl = null, cntEl = null, profBar = null;
const loraCache = new Map();   // profile -> [{name, preview, info}, ...]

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
    }
    return items;
  }catch{
    return [];
  }
}

function defaultNameOf(it){
  const mn = (it?.info?.model_name || '').split(/\s[(\-–|]|\(/)[0].trim().replace(/[^A-Za-z0-9_\-\u3040-\u30ff\u3400-\u9fff\uff00-\uffef]+/g, '_').replace(/^_|_$/g, '');
  if(mn) return mn;
  return stemOf(it?.name || '').replace(/[^A-Za-z0-9_\-\u3040-\u30ff\u3400-\u9fff\uff00-\uffef]+/g, '_').slice(0, 40);
}

function sheetHaystack(s){
  const parts = [s.name, s.lora_stem || ''];
  for(const c of s.chars || []){
    parts.push(c.name || '');
    for(const o of c.outfits || []) parts.push(o.name || '');
  }
  return parts.join(' ').toLowerCase();
}

function renderEmpty(noSheets){
  if(!mainEl) return;
  hasEditor = false;
  curView = null; curStem = '';
  mainEl.replaceChildren(el('div', 'shv-empty hint', noSheets ? t('studio.sheet.noSheetsYet') : t('studio.sheet.selectSheetHint')));
}

function mountEditor(ctx){
  if(!mainEl) return;
  hasEditor = true;
  const view = createSheet(ctx, {
    standalone: true,
    onSaved: name => { curName = name; renderProfBar(); renderList(); },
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
    defaultName: defaultNameOf(it),
  });
}

function renderProfBar(){
  if(!profBar) return;
  const profs = (appState.profList || []).length ? appState.profList : [{id: 'sdxl', label: 'SDXL'}, {id: 'anima', label: 'Anima'}];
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
    listEl.append(el('div', 'hint shv-none', all.length ? t('studio.models.noMatches') : t('studio.sheet.noSheetsYet')));
    return;
  }
  for(const s of items){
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
    listEl.append(card);
  }
}

// カードの右クリック（右上の削除ボタンまで行かなくても消せるように）
function openSheetCtx(x, y, name, prof){
  const tok = '%' + name;
  openCtxMenu(x, y, [
    {label: t('sozai.ctx.open'), action: () => openExisting(name, prof)},
    {label: t('sozai.copyToken', {tok}), action: () => copyText(tok, tok)},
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
  await loadSozai();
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
  bNew.onclick = async () => {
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
    pick(bNew, items, sel => openNewForLora(sel.it, prof), {placeholder: t('studio.sheet.pickLoraTitle')});
  };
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
  window.addEventListener('hub:sozai-loaded', () => {
    if(!root.hidden){ renderProfBar(); renderList(); }
  });
}
