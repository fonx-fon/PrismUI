import { t } from '../core/i18n.js';
import { $, askConfirm, el, isTempUrl, postJSON, toast } from '../core/dom.js';
import { openFolder } from '../core/folders.js';
import { applyPromotedToHistory, openGalleryCtx, removeFromStageHistory } from '../core/menus.js';
import { appState } from '../core/state.js';
import { runAdOnlyOnItem, sendItemToI2I } from '../studio/i2i-canvas.js';
import { infoText, lbShow, openLb, renderHistory, showImage, syncStageTempUI, useParamsOf } from '../studio/stage.js';
import { setMode } from './sozai.js';

// ---------- 履歴 ----------
export const HIST_MAX = 80;
export async function loadHistory(){
  try{
    const r = await (await fetch('/api/gallery?scope=all&limit=' + HIST_MAX)).json();
    const seen = new Set(appState.history.map(h => h.url));
    appState.history = [...appState.history, ...r.items.filter(x => !seen.has(x.url)).map(x => ({url:x.url, rel:x.rel, temp:!!x.temp, params:x.params, t:x.t}))].slice(0, HIST_MAX);
    renderHistory();
  }catch{}
}

// ---------- ギャラリー ----------
const gl = {q:'', day:'', model:'', lora:'', scope:'saved', items:[], total:0, sel:-1, counts:{saved:0, temp:0, trash:0}};
function glQuery(offset){
  const u = new URLSearchParams({offset, limit:200, scope: gl.scope});
  for(const k of ['q', 'day', 'model', 'lora']) if(gl[k]) u.set(k, gl[k]);
  return '/api/gallery?' + u;
}
export async function glLoad(keep){
  const keepRel = keep ? gl.items[gl.sel]?.rel : null;
  let r; try{ r = await (await fetch(glQuery(0))).json(); }catch{ toast(t('gallery.canTLoadList')); return; }
  gl.items = r.items; gl.total = r.total;
  if(r.counts) gl.counts = r.counts;
  gl.keepDays = r.trash_keep_days || 0;
  if(r.root){ $('glDirPath').textContent = r.root; $('glDirPath').title = r.root; }
  glFacets(r); glRenderGrid();
  const i = keepRel ? gl.items.findIndex(x => x.rel === keepRel) : -1;
  glSelect(i >= 0 ? i : (gl.items.length ? 0 : -1), i >= 0 ? 'nearest' : 'start');
}
let glTimer;
export function glSoon(){ clearTimeout(glTimer); glTimer = setTimeout(() => glLoad(true), 600); }
let glMoreBusy = false;
async function glMore(){
  if(glMoreBusy) return; glMoreBusy = true;
  try{
    const r = await (await fetch(glQuery(gl.items.length))).json();
    gl.items.push(...r.items); gl.total = r.total;
    if(r.counts) gl.counts = r.counts;
    glScopeCounts(); glRenderGrid(); glSelect(gl.sel, null);
  }finally{ glMoreBusy = false; }
}
function glScopeCounts(){
  $('glCntSaved').textContent = gl.counts.saved ?? 0;
  $('glCntTemp').textContent = gl.counts.temp ?? 0;
  $('glCntTrash').textContent = gl.counts.trash ?? 0;
}
function glCount(){
  const suf = gl.scope === 'temp' ? t('gallery.temp') : (gl.scope === 'trash' ? t('gallery.rejects') : '');
  $('glCount').textContent = t('gallery.images', {total: gl.total, suf});
  const clearBtn = $('glClearAll');
  const scopeTotal = gl.scope === 'temp' ? (gl.counts.temp ?? gl.total) : (gl.scope === 'trash' ? (gl.counts.trash ?? gl.total) : 0);
  clearBtn.hidden = !(gl.scope === 'temp' || gl.scope === 'trash') || scopeTotal <= 0;
  clearBtn.textContent = gl.scope === 'temp' ? t('gallery.deleteAllTempImages') : t('gallery.emptyRejects');
  $('glDayWrap').hidden = gl.scope === 'temp';
  const hint = $('glHint');
  if(gl.scope === 'temp'){
    hint.replaceChildren(t('gallery.select'), ' ', el('kbd', null, 'S'), ' ', t('common.save'), ' · ', el('kbd', null, 'X'), ' ', t('common.delete'), ' · ', el('kbd', null, 'Enter'), ' ', t('gallery.useSettings'), ' ', el('kbd', null, 'Space'), ' ', t('gallery.zoomIn'));
  } else if(gl.scope === 'trash'){
    hint.replaceChildren(t('gallery.select'), ' ', el('kbd', null, 'X'), ' ', t('gallery.restore'), ' · ', el('kbd', null, 'Enter'), ' ', t('gallery.useSettings'), ' ', el('kbd', null, 'Space'), ' ', t('gallery.zoomIn'));
  } else {
    hint.replaceChildren(t('gallery.select'), ' ', el('kbd', null, 'X'), ' ', t('gallery.reject'), ' ', el('kbd', null, 'Enter'), ' ', t('gallery.useSettings'), ' ', el('kbd', null, 'Space'), ' ', t('gallery.zoomIn'));
  }
}
function glFacets(r){
  const facet = (box, list, key) => {
    box.innerHTML = '';
    if(!list.length){ box.append(el('small', 'hint', t('common.none'))); return; }
    for(const [name, n] of list){
      const b = el('button', gl[key] === name ? 'on' : null); b.type = 'button'; b.title = name;
      b.append(el('span', null, name || t('gallery.noDate')), el('small', null, n));
      b.onclick = () => { gl[key] = gl[key] === name ? '' : name; glLoad(); };
      box.append(b);
    }
  };
  facet($('glDays'), r.days, 'day');
  facet($('glModels'), r.models, 'model');
  facet($('glLoras'), r.loras, 'lora');
  glScopeCounts();
  glCount();
}
// ボツ箱の自動削除までの残り（生成日基準）
function trashLeft(it){
  if(!it?.trash || !gl.keepDays) return null;
  const days = gl.keepDays - (Date.now() - it.t) / 86400000;
  if(days <= 1) return {text: t('gallery.deletingSoon'), soon: true, days};
  return {text: t('gallery.daysLeft', {days: Math.floor(days)}), soon: days <= 3, days};
}
function glRenderGrid(){
  const g = $('glGrid'); g.innerHTML = '';
  if(!gl.items.length){
    const msg = gl.scope === 'temp' ? t('gallery.noTempImages') : (gl.scope === 'trash' ? t('gallery.rejectsEmpty') : t('gallery.noImagesMatch'));
    g.append(el('div', 'hint', msg));
  }
  gl.items.forEach((it, i) => {
    const d = el('div', 'gi' + (i === gl.sel ? ' on' : '')); d.dataset.i = i;
    const im = el('img'); im.loading = 'lazy'; im.src = it.thumb; im.alt = '';
    d.append(im);
    const left = trashLeft(it);
    if(left) d.append(el('span', 'gi-left' + (left.soon ? ' soon' : ''), left.text));
    d.onclick = () => glSelect(i, 'nearest');
    d.ondblclick = () => glOpen();
    d.oncontextmenu = e => { e.preventDefault(); if(gl.sel !== i) glSelect(i, null); openGalleryCtx(e.clientX, e.clientY, gl.items[i]); };
    g.append(d);
  });
  $('glMore').hidden = gl.items.length >= gl.total;
  $('glMore').textContent = t('gallery.loadMoreLeft', {n: gl.total - gl.items.length});
}
function glSelect(i, scroll){
  gl.sel = i;
  for(const c of $('glGrid').querySelectorAll('.gi')) c.classList.toggle('on', +c.dataset.i === i);
  const c = $('glGrid').querySelector(`.gi[data-i="${i}"]`);
  if(c && scroll) c.scrollIntoView({block: scroll});
  glRenderSide();
}
function glRenderSide(){
  const box = $('glSide'), it = gl.items[gl.sel];
  box.innerHTML = '';
  if(!it){ box.append(el('div', 'glnone', t('gallery.selectImageSeeDetailsHere'))); return; }
  const p = it.params || {};
  const im = el('img'); im.src = it.url; im.alt = ''; im.onclick = glOpen;
  im.oncontextmenu = e => { e.preventDefault(); openGalleryCtx(e.clientX, e.clientY, it); };
  const label = it.temp ? t('gallery.temp2', {rel: it.rel}) : it.rel;
  const left = trashLeft(it);
  const meta = el('div', 'meta', `${new Date(it.t).toLocaleString()} · ${it.w}×${it.h}` + (p.seed != null ? ` · Seed ${p.seed}` : '') + (left ? ' · ' + (left.days <= 1 ? left.text : t('gallery.autoDeleteDays', {days: Math.floor(left.days)})) : '') + `\n${label}`);
  const row = el('div', 'btnrow');
  const btn = (label, fn, cls, title) => { const b = el('button', cls, label); b.type = 'button'; b.onclick = fn; if(title) b.title = title; row.append(b); return b; };
  if(it.temp){
    btn(t('gallery.saveOutputFolder'), glPromote, 'promote', 'S');
    btn(t('common.delete'), glDeleteTemp, 'danger', 'X');
  } else if(it.trash){
    btn(t('gallery.restoreRejects'), glTrash, null, 'X');
  } else {
    btn(t('gallery.reject2'), glTrash, null, 'X');
  }
  const has = !!(p.positive || p.steps);
  if(has){ btn(t('gallery.useTheseSettings'), () => glUse(false), 'go', 'Enter'); btn(t('gallery.promptOnly'), () => glUse(true)); }
  btn(t('gallery.toImg2img'), () => sendItemToI2I(it, true));
  btn(t('gallery.toADetailer'), () => runAdOnlyOnItem(it, true), null, t('gallery.setImageAsADetailerTarget'));
  btn(t('gallery.showFolder'), () => postJSON('/api/gallery/reveal', {rel:it.rel, temp:!!it.temp}), 'ghost');
  const pre = el('pre', null, has ? infoText(p) : t('gallery.imageHasNoGenerationParameters'));
  box.append(im, meta, row, pre);
}
export function glUse(promptOnly){ const it = gl.items[gl.sel]; if(!it?.params) return; useParamsOf(it.params, promptOnly); setMode('gen'); }
const glCtx = {list: () => gl.items, move: (h, i) => glSelect(i, 'nearest'), key: e => glKey(e, true)};
export function glOpen(){ const it = gl.items[gl.sel]; if(it) openLb(it.url, glCtx); }
function glAfterRemove(i){
  gl.items.splice(i, 1); gl.total = Math.max(0, gl.total - 1);
  glScopeCounts(); glCount();
  glRenderGrid();
  const next = Math.min(i, gl.items.length - 1);
  glSelect(next, 'nearest');
  if($('lb').open){ const n = gl.items[next]; n ? lbShow(n.url) : $('lb').close(); }
}
export async function glPromote(){
  const i = gl.sel, it = gl.items[i]; if(!it || !it.temp) return;
  const r = await (await postJSON('/api/gallery/promote', {rels:[it.rel]})).json();
  if(r.errors?.length){ toast(r.errors.join(' / '), 5000); return; }
  const newItem = r.promoted?.[it.rel];
  if(newItem) applyPromotedToHistory(it.url, newItem);
  gl.counts.temp = Math.max(0, (gl.counts.temp || 0) - 1);
  gl.counts.saved = (gl.counts.saved || 0) + 1;
  glAfterRemove(i);
  toast(t('gallery.savedOutputFolder'), 1400);
}
export async function glDeleteTemp(){
  const i = gl.sel, it = gl.items[i]; if(!it || !it.temp) return;
  const r = await (await postJSON('/api/gallery/temp/delete', {rels:[it.rel]})).json();
  if(r.errors?.length){ toast(r.errors.join(' / '), 5000); return; }
  removeFromStageHistory(it.url);
  gl.counts.temp = Math.max(0, (gl.counts.temp || 0) - 1);
  glAfterRemove(i);
  toast(t('gallery.tempImageDeleted'), 1200);
}
export async function glTrash(){
  const i = gl.sel, it = gl.items[i]; if(!it || it.temp) return;
  const r = await (await postJSON('/api/gallery/trash', {rels:[it.rel], trash:!it.trash})).json();
  if(r.errors?.length){ toast(r.errors.join(' / '), 5000); return; }
  if(it.trash){
    gl.counts.trash = Math.max(0, (gl.counts.trash || 0) - 1);
    gl.counts.saved = (gl.counts.saved || 0) + 1;
    loadHistory();
  } else {
    removeFromStageHistory(it.url);
    gl.counts.saved = Math.max(0, (gl.counts.saved || 0) - 1);
    gl.counts.trash = (gl.counts.trash || 0) + 1;
  }
  glAfterRemove(i);
  toast(it.trash ? t('gallery.restored') : t('gallery.movedRejects'), 1200);
}
function glCols(){ return getComputedStyle($('glGrid')).gridTemplateColumns.split(' ').filter(Boolean).length || 1; }
function glKey(e, inLb){
  const k = e.key;
  if((k === 's' || k === 'S') && gl.scope === 'temp'){ e.preventDefault(); glPromote(); }
  else if(k === 'x' || k === 'X' || k === 'Delete'){
    e.preventDefault();
    if(gl.scope === 'temp') glDeleteTemp();
    else glTrash();
  }
  else if(k === 'Enter' && !inLb){ e.preventDefault(); glUse(false); }
  else if(k === ' ' && !inLb){ e.preventDefault(); glOpen(); }
  else if(!inLb && k.startsWith('Arrow')){
    e.preventDefault();
    const cols = glCols(), d = {ArrowLeft:-1, ArrowRight:1, ArrowUp:-cols, ArrowDown:cols}[k];
    const i = Math.max(0, Math.min(gl.items.length - 1, gl.sel + d));
    if(i !== gl.sel) glSelect(i, 'nearest');
    if(i >= gl.items.length - cols && gl.items.length < gl.total) glMore();
  }
}
let glQTimer;

export function initGallery() {
  $('glDirOpen').onclick = () => openFolder(gl.scope === 'temp' ? 'temp' : 'outputs');
  try{ localStorage.removeItem('hub:history'); }catch{}
  $('glMore').onclick = glMore;
  $('glClearAll').onclick = async () => {
    if(gl.scope === 'temp'){
      const cnt = gl.counts.temp || gl.total;
      if(cnt <= 0) return;
      const ok = await askConfirm({
        title: t('gallery.deleteAllTempImages'),
        message: t('gallery.deleteAllImagesTempFolder', {cnt}),
        okLabel: t('gallery.deleteAll', {cnt}),
      });
      if(!ok) return;
      try{
        const r = await (await postJSON('/api/gallery/temp/clear', {})).json();
        const removedTemp = appState.history.filter(h => h.temp || isTempUrl(h.url));
        if(removedTemp.length){
          const curRemoved = appState.shown && isTempUrl(appState.shown.src);
          appState.history = appState.history.filter(h => !(h.temp || isTempUrl(h.url)));
          renderHistory();
          if(curRemoved){
            if(appState.history.length){ showImage(appState.history[0].url, appState.history[0].params); renderHistory(); }
            else {
              appState.shown = null;
              $('view').hidden = true; $('bGrid').hidden = true; $('bBar').hidden = true; $('stageEmpty').hidden = false;
              $('hudSummary').innerHTML = ''; $('infoText').textContent = ''; $('infoSheet').hidden = true;
              $('toggleInfo').classList.remove('on'); $('toggleInfo').disabled = true;
              syncStageTempUI();
            }
          }
        }
        gl.day = gl.model = gl.lora = '';
        await glLoad();
        toast(t('gallery.deletedTempImages', {cnt: r.deleted ?? cnt}), 2200);
      }catch{ toast(t('gallery.couldnTDeleteTempImages'), 3000); }
    } else if(gl.scope === 'trash'){
      const cnt = gl.counts.trash || gl.total;
      if(cnt <= 0) return;
      const ok = await askConfirm({
        title: t('gallery.emptyRejects'),
        message: t('gallery.permanentlyDeleteAllImagesRejects', {cnt}),
        okLabel: t('gallery.permanentlyDelete', {cnt}),
      });
      if(!ok) return;
      try{
        const r = await (await postJSON('/api/gallery/trash/clear', {})).json();
        gl.day = gl.model = gl.lora = '';
        await glLoad();
        toast(t('gallery.deletedRejectedImages', {cnt: r.deleted ?? cnt}), 2200);
      }catch{ toast(t('gallery.couldnTEmptyRejects'), 3000); }
    }
  };
  document.addEventListener('keydown', e => {
    if($('gallery').hidden || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]')) return;
    if(e.target.closest('input, textarea, select')){ if(e.key === 'Escape' || (e.key === 'Enter' && e.target === $('glQ'))) e.target.blur(); return; }
    if(e.target.closest('button') && (e.key === 'Enter' || e.key === ' ')) return;
    glKey(e, false);
  });
  $('glQ').addEventListener('input', () => { clearTimeout(glQTimer); glQTimer = setTimeout(() => { gl.q = $('glQ').value.trim(); glLoad(); }, 250); });
  for(const b of $('glScopeSw').querySelectorAll('button[data-scope]')){
    b.onclick = () => {
      const next = b.dataset.scope;
      if(gl.scope === next) return;
      gl.scope = next;
      gl.day = gl.model = gl.lora = '';
      for(const x of $('glScopeSw').querySelectorAll('button[data-scope]')) x.setAttribute('aria-pressed', x.dataset.scope === next);
      glLoad();
    };
  }
}
