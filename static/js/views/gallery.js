import { t } from '../core/i18n.js';
import { $, askConfirm, copyText, el, isTempUrl, postJSON, toast } from '../core/dom.js';
import { openFolder } from '../core/folders.js';
import { applyPromotedToHistory, openGalleryCtx, removeFromStageHistory } from '../core/menus.js';
import { appState } from '../core/state.js';
import { infoGroups, infoText, lbShow, openLb, renderHistory, showImage, syncStageTempUI, useParamsOf } from '../studio/stage.js';
import { CMP_MAX, initGalleryCompare, openCompare } from './gallery-compare.js';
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
const gl = {q:'', day:'', model:'', lora:'', scope:'saved', items:[], total:0, sel:-1, counts:{saved:0, temp:0, trash:0}, picks:[], anchor:-1};

// ---------- まとめて選ぶ（Ctrl+クリック / Shift+クリックで範囲 / C / Ctrl+A） ----------
// 選んだ画像は絞り込みを変えても残る。保存済み・一時保存・ボツ箱を切り替えたら解除する（操作の中身が場所で変わるため）
// 選んだものには、ボツ・保存・削除・戻すをまとめてかけられ、2〜CMP_MAX 枚なら並べて比較もできる
const pickKey = it => (it.temp ? 'temp:' : it.trash ? 'trash:' : '') + it.rel;
const pickIndex = it => gl.picks.findIndex(x => pickKey(x) === pickKey(it));
export const glIsPicked = it => !!it && pickIndex(it) >= 0;
export const glHasPicks = () => gl.picks.length > 0;
export function glTogglePick(it){
  if(!it) return;
  const j = pickIndex(it);
  if(j >= 0) gl.picks.splice(j, 1); else gl.picks.push(it);
  glPickUI();
}
function glPickRange(i){
  const a = gl.anchor >= 0 && gl.anchor < gl.items.length ? gl.anchor : (gl.sel >= 0 ? gl.sel : i);
  const [lo, hi] = a <= i ? [a, i] : [i, a];
  for(let k = lo; k <= hi; k++){ const it = gl.items[k]; if(it && pickIndex(it) < 0) gl.picks.push(it); }
  glPickUI();
}
function glPickAll(){
  for(const it of gl.items) if(pickIndex(it) < 0) gl.picks.push(it);
  glPickUI();
}
function glPickClear(){ if(!gl.picks.length) return; gl.picks = []; glPickUI(); }
function glPickDrop(it){ const j = pickIndex(it); if(j >= 0){ gl.picks.splice(j, 1); glPickUI(); } }
function glPickUI(){
  const n = gl.picks.length;
  $('glPickBar').hidden = n === 0;
  $('glPickCount').textContent = t('gallery.pick.count', {n});
  const act = $('glPickAct'), act2 = $('glPickAct2');
  act2.hidden = gl.scope !== 'temp';
  if(gl.scope === 'temp'){
    act.textContent = t('gallery.pick.save', {n}); act.className = 'save-sm'; act.title = 'S';
    act2.textContent = t('gallery.pick.delete', {n}); act2.title = 'X';
  } else if(gl.scope === 'trash'){
    act.textContent = t('gallery.pick.restore', {n}); act.className = 'plain-sm'; act.title = 'X';
  } else {
    act.textContent = t('gallery.pick.reject', {n}); act.className = 'danger-sm'; act.title = 'X';
  }
  const go = $('glCmpGo');
  go.textContent = t('gallery.cmp.go', {n});
  go.disabled = n < 2 || n > CMP_MAX;
  go.title = n < 2 ? t('gallery.cmp.needTwo') : (n > CMP_MAX ? t('gallery.cmp.max', {n: CMP_MAX}) : '');
  for(const c of $('glGrid').querySelectorAll('.gi')){
    const it = gl.items[+c.dataset.i];
    const j = it ? pickIndex(it) : -1;
    c.classList.toggle('cmp', j >= 0);
    let b = c.querySelector('.gi-cmp');
    if(j >= 0){ if(!b){ b = el('span', 'gi-cmp'); c.append(b); } b.textContent = j + 1; }
    else b?.remove();
  }
}
// 右クリックメニューに足す、選んだものへの操作
export function glPickMenu(it){
  const n = gl.picks.length;
  const out = [{label: glIsPicked(it) ? t('gallery.pick.ctxRemove') : t('gallery.pick.ctxAdd'), key: 'C', action: () => { glTogglePick(it); gl.anchor = gl.items.indexOf(it); }}];
  if(!n) return out;
  if(gl.scope === 'temp'){
    out.push({label: t('gallery.pick.save', {n}), key: 'S', cls: 'save', action: () => glBulk('promote')});
    out.push({label: t('gallery.pick.delete', {n}), key: 'X', cls: 'danger', action: () => glBulk('delete')});
  } else if(gl.scope === 'trash') out.push({label: t('gallery.pick.restore', {n}), key: 'X', action: () => glBulk('restore')});
  else out.push({label: t('gallery.pick.reject', {n}), key: 'X', cls: 'danger', action: () => glBulk('reject')});
  if(n >= 2 && n <= CMP_MAX) out.push({label: t('gallery.cmp.go', {n}), action: glCompare});
  out.push({label: t('gallery.pick.clear'), key: 'Esc', action: glPickClear});
  return out;
}
export function glCompare(){
  const n = gl.picks.length;
  if(n < 2){ toast(t('gallery.cmp.needTwo'), 2000); return; }
  if(n > CMP_MAX){ toast(t('gallery.cmp.max', {n: CMP_MAX}), 2400); return; }
  openCompare(gl.picks, glPickDrop);
}
// 選んだ画像をまとめて動かす。kind: reject（ボツへ）/ restore（ボツ箱から戻す）/ promote（一時保存を保存）/ delete（一時保存を削除）
let glBulkBusy = false;
export async function glBulk(kind){
  const list = gl.picks.slice();
  if(!list.length || glBulkBusy) return;
  const n = list.length, rels = list.map(x => x.rel);
  if(kind === 'delete'){
    const ok = await askConfirm({title: t('gallery.pick.deleteTitle'), message: t('gallery.pick.deleteMsg', {n}), okLabel: t('gallery.pick.delete', {n})});
    if(!ok) return;
  }
  glBulkBusy = true;
  let r;
  try{
    if(kind === 'reject' || kind === 'restore') r = await (await postJSON('/api/gallery/trash', {rels, trash: kind === 'reject'})).json();
    else if(kind === 'promote') r = await (await postJSON('/api/gallery/promote', {rels})).json();
    else r = await (await postJSON('/api/gallery/temp/delete', {rels})).json();
  }catch{ toast(t('gallery.pick.failed'), 3000); return; }
  finally{ glBulkBusy = false; }
  const doneRels = new Set(kind === 'delete' ? (r.deleted || []) : Object.keys((kind === 'promote' ? r.promoted : r.moved) || {}));
  const done = list.filter(x => doneRels.has(x.rel));
  for(const it of done){
    if(kind === 'reject' || kind === 'delete') removeFromStageHistory(it.url);
    else if(kind === 'promote') applyPromotedToHistory(it.url, r.promoted[it.rel]);
  }
  const c = gl.counts, k = done.length;
  if(kind === 'reject'){ c.saved = Math.max(0, (c.saved || 0) - k); c.trash = (c.trash || 0) + k; }
  else if(kind === 'restore'){ c.trash = Math.max(0, (c.trash || 0) - k); c.saved = (c.saved || 0) + k; if(k) loadHistory(); }
  else if(kind === 'promote'){ c.temp = Math.max(0, (c.temp || 0) - k); c.saved = (c.saved || 0) + k; }
  else { c.temp = Math.max(0, (c.temp || 0) - k); }
  glRemoveMany(done);
  if(r.errors?.length) toast(t('gallery.pick.partial', {ok: k, ng: r.errors.length}) + '\n' + r.errors.slice(0, 3).join(' / '), 6000);
  else toast(t('gallery.pick.done.' + kind, {n: k}), 1600);
}
// 一覧から消して、消えたものの次の画像を選ぶ
function glRemoveMany(done){
  if(!done.length) return;
  const keys = new Set(done.map(pickKey));
  const cur = gl.sel;
  let next = -1;
  for(let k = cur; k < gl.items.length; k++) if(!keys.has(pickKey(gl.items[k]))){ next = k; break; }
  if(next < 0) for(let k = Math.min(cur, gl.items.length - 1); k >= 0; k--) if(!keys.has(pickKey(gl.items[k]))){ next = k; break; }
  const nextIt = next >= 0 ? gl.items[next] : null;
  gl.items = gl.items.filter(x => !keys.has(pickKey(x)));
  gl.total = Math.max(0, gl.total - done.length);
  gl.picks = gl.picks.filter(x => !keys.has(pickKey(x)));
  gl.anchor = -1;
  glScopeCounts(); glCount(); glRenderGrid();
  glSelect(nextIt ? gl.items.indexOf(nextIt) : -1, 'nearest');
}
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
  const cmpTail = [' · ', el('kbd', null, 'C'), ' ', t('gallery.pick.hint')];
  if(gl.scope === 'temp'){
    hint.replaceChildren(t('gallery.select'), ' ', el('kbd', null, 'S'), ' ', t('common.save'), ' · ', el('kbd', null, 'X'), ' ', t('common.delete'), ' · ', el('kbd', null, 'Enter'), ' ', t('gallery.useSettings'), ' ', el('kbd', null, 'Space'), ' ', t('gallery.zoomIn'), ...cmpTail);
  } else if(gl.scope === 'trash'){
    hint.replaceChildren(t('gallery.select'), ' ', el('kbd', null, 'X'), ' ', t('gallery.restore'), ' · ', el('kbd', null, 'Enter'), ' ', t('gallery.useSettings'), ' ', el('kbd', null, 'Space'), ' ', t('gallery.zoomIn'), ...cmpTail);
  } else {
    hint.replaceChildren(t('gallery.select'), ' ', el('kbd', null, 'X'), ' ', t('gallery.reject'), ' ', el('kbd', null, 'Enter'), ' ', t('gallery.useSettings'), ' ', el('kbd', null, 'Space'), ' ', t('gallery.zoomIn'), ...cmpTail);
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
    d.onclick = e => {
      if(e.shiftKey){ e.preventDefault(); glPickRange(i); gl.anchor = i; return; }
      if(e.ctrlKey || e.metaKey){ glTogglePick(gl.items[i]); gl.anchor = i; return; }
      gl.anchor = i; glSelect(i, 'nearest');
    };
    d.ondblclick = () => glOpen();
    d.oncontextmenu = e => { e.preventDefault(); if(gl.sel !== i) glSelect(i, null); openGalleryCtx(e.clientX, e.clientY, gl.items[i]); };
    g.append(d);
  });
  glPickUI();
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
  const left = trashLeft(it);
  const meta = el('div', 'meta', `${new Date(it.t).toLocaleString()} · ${it.w}×${it.h}` + (left ? ' · ' + (left.days <= 1 ? left.text : t('gallery.autoDeleteDays', {days: Math.floor(left.days)})) : ''));
  meta.title = it.rel;   // ファイル名はマウスを載せたときだけ
  // 操作は右クリックメニューとキー（X / S / Enter / Space）で行う。ここは見るだけ
  const has = !!(p.positive || p.steps);
  box.append(im, meta);
  if(!has){ box.append(el('div', 'gli-none', t('gallery.imageHasNoGenerationParameters'))); return; }
  box.append(...glInfoParts(p));
}
// 生成パラメータをまとまりごとに見せる。値はクリックでコピー
const GL_GROUP_TITLE = {hires: 'Hires. fix', spectrum: 'Spectrum', adetailer: 'ADetailer'};
const GL_LONG_KEYS = /prompt|Template|XYZ Plot/i;
function glInfoParts(p){
  const parts = [];
  const head = (title, copy, copyLabel, tag = 'div') => {
    const h = el(tag, 'gli-head'); h.append(el('span', null, title));
    if(copy){ const b = el('button', 'gli-copy', t('common.copy')); b.type = 'button'; b.onclick = () => copyText(copy, copyLabel || title); h.append(b); }
    return h;
  };
  const pos = (p.positive || '').trim(), neg = (p.negative || '').trim();
  if(pos){
    const sec = el('div', 'gli-sec');
    sec.append(head(t('gallery.info.prompt'), pos), el('div', 'gli-text', pos));
    parts.push(sec);
  }
  if(neg){
    const sec = el('div', 'gli-sec neg');
    const body = el('div', 'gli-text clamp', neg);
    body.title = t('gallery.info.clickToExpand');
    body.onclick = () => { if(!getSelection().toString()) body.classList.toggle('clamp'); };
    sec.append(head(t('gallery.info.negative'), neg), body);
    parts.push(sec);
  }
  const kvList = kv => {
    const dl = el('dl', 'gli-kv');
    for(const [k, v] of kv){
      const dd = el('dd', GL_LONG_KEYS.test(k) ? 'long' : null, String(v));
      dd.title = t('gallery.info.clickToCopy');
      dd.onclick = () => copyText(v, k);
      dl.append(el('dt', GL_LONG_KEYS.test(k) ? 'long' : null, k), dd);
    }
    return dl;
  };
  for(const g of infoGroups(p)){
    if(g.id === 'main'){
      const sec = el('div', 'gli-sec');
      sec.append(head(t('gallery.info.settings')), kvList(g.kv));
      parts.push(sec);
    } else {
      const d = el('details', 'gli-sec gli-more');
      d.append(head(GL_GROUP_TITLE[g.id] || t('gallery.info.other'), null, null, 'summary'), kvList(g.kv));
      parts.push(d);
    }
  }
  const raw = el('details', 'gli-sec gli-more');
  const rawText = infoText(p);
  const rawHead = head(t('gallery.info.rawText'), null, null, 'summary');
  const cp = el('button', 'gli-copy', t('common.copy')); cp.type = 'button';
  cp.onclick = e => { e.preventDefault(); copyText(rawText, t('gallery.info.rawText')); };
  rawHead.append(cp);
  raw.append(rawHead, el('pre', null, rawText));
  parts.push(raw);
  return parts;
}
export function glUse(promptOnly){ const it = gl.items[gl.sel]; if(!it?.params) return; useParamsOf(it.params, promptOnly); setMode('gen'); }
const glCtx = {list: () => gl.items, move: (h, i) => glSelect(i, 'nearest'), key: e => glKey(e, true)};
export function glOpen(){ const it = gl.items[gl.sel]; if(it) openLb(it.url, glCtx); }
function glAfterRemove(i){
  glPickDrop(gl.items[i]);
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
  const bulk = !inLb && gl.picks.length > 0;
  if((k === 's' || k === 'S') && gl.scope === 'temp'){ e.preventDefault(); bulk ? glBulk('promote') : glPromote(); }
  else if(k === 'x' || k === 'X' || k === 'Delete'){
    e.preventDefault();
    if(bulk) glBulk(gl.scope === 'temp' ? 'delete' : (gl.scope === 'trash' ? 'restore' : 'reject'));
    else if(gl.scope === 'temp') glDeleteTemp();
    else glTrash();
  }
  else if(k === 'Escape' && bulk){ e.preventDefault(); glPickClear(); }
  else if(k === 'Enter' && !inLb){ e.preventDefault(); glUse(false); }
  else if(k === ' ' && !inLb){ e.preventDefault(); glOpen(); }
  else if((k === 'c' || k === 'C') && !inLb){ e.preventDefault(); glTogglePick(gl.items[gl.sel]); gl.anchor = gl.sel; }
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
  initGalleryCompare();
  $('glDirOpen').onclick = () => openFolder(gl.scope === 'temp' ? 'temp' : 'outputs');
  try{ localStorage.removeItem('hub:history'); }catch{}
  $('glMore').onclick = glMore;
  $('glCmpGo').onclick = glCompare;
  $('glPickClear').onclick = glPickClear;
  $('glPickAct').onclick = () => glBulk(gl.scope === 'temp' ? 'promote' : (gl.scope === 'trash' ? 'restore' : 'reject'));
  $('glPickAct2').onclick = () => glBulk('delete');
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
        gl.picks = [];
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
        gl.picks = [];
        await glLoad();
        toast(t('gallery.deletedRejectedImages', {cnt: r.deleted ?? cnt}), 2200);
      }catch{ toast(t('gallery.couldnTEmptyRejects'), 3000); }
    }
  };
  document.addEventListener('keydown', e => {
    if($('gallery').hidden || document.querySelector('dialog[open]')) return;
    if((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'a' || e.key === 'A') && !e.target.closest('input, textarea, select, [contenteditable]')){ e.preventDefault(); glPickAll(); return; }
    if(e.ctrlKey || e.metaKey || e.altKey) return;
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
      gl.picks = []; gl.anchor = -1;
      for(const x of $('glScopeSw').querySelectorAll('button[data-scope]')) x.setAttribute('aria-pressed', x.dataset.scope === next);
      glLoad();
    };
  }
}
