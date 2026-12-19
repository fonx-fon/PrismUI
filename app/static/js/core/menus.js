import { t } from './i18n.js';
import { $, copyImageToClipboard, copyText, el, isTempUrl, postJSON, relFromUrl, toast } from './dom.js';
import { appState } from './state.js';
import { acClose, openToken, tokExists, tokenAt, tryExpand } from '../prompt/assist.js';
import { adjustWeight, findCommentAt, findTagRangeAt, replaceRange, toggleBlockComment, toggleLineComment } from '../prompt/highlight.js';
import { llmCtxItems } from '../prompt/llm-assist.js';
import { openPrSave } from '../prompt/presets.js';
import { dictCat, insertAt, loraByStem, pm, thumbUrl } from '../prompt/prompts-core.js';
import { applyMeta, openDetail } from '../studio/detail.js';
import { editItem, isI2iFamilyMode, migrateTargetKey, syncTargetFromStage } from '../studio/i2i-canvas.js';
import { LORA_RE, browsers, stemOf } from '../studio/models.js';
import { bGridOn, batchOf, candidatesOfInput, closeBatchGrid, infoText, openLightbox, openLightboxOf, renderHistory, renderInfo, showBatchGrid, showImage, showInputView, syncStageTempUI, updBatchBar, useParamsOf } from '../studio/stage.js';
import { glDeleteTemp, glHasPicks, glOpen, glPickMenu, glPromote, glSoon, glTrash, glUse } from '../views/gallery.js';
import { setMode, trySelect } from '../views/prompts.js';
import { remapXyUrl, syncXyActiveUrl } from '../studio/xyplot.js';

// ---------- 汎用ピッカー ----------
export function closePop(){ appState.popEl?.remove(); appState.popEl = null; }
export function pick(anchor, items, onPick, opts = {}){
  closePop();
  const pop = el('div', 'pop'), q = el('input'), list = el('div', 'pl'); q.placeholder = opts.placeholder || t('core.menus.filter');
  pop.append(q, list); document.body.append(pop); appState.popEl = pop;
  const r = typeof anchor.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : anchor;
  const place = () => {
    const pr = pop.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(r.left, innerWidth - pr.width - 8)) + 'px';
    const top = r.bottom + 6;
    pop.style.top = (top + pr.height > innerHeight - 8 ? Math.max(8, r.top - pr.height - 6) : top) + 'px';
  };
  let hl = 0, shownItems = [];
  const draw = () => {
    const w = q.value.trim().toLowerCase();
    shownItems = items.filter(i => !w || (i.label + ' ' + (i.sub || '') + ' ' + (i.group || '')).toLowerCase().includes(w)).slice(0, 300);
    hl = Math.min(hl, Math.max(0, shownItems.length - 1)); list.innerHTML = '';
    if(!shownItems.length){ list.append(el('div', 'none', opts.empty || t('core.menus.noMatches'))); return; }
    let g = null;
    shownItems.forEach((it, i) => {
      if(it.group && it.group !== g){ g = it.group; list.append(el('div', 'grp', g)); }
      const row = el('div', 'pi' + (i === hl ? ' hl' : ''));
      if(it.thumb !== undefined){ if(it.thumb){ const im = el('img'); im.src = it.thumb; im.loading = 'lazy'; row.append(im); } else row.append(el('div', 'ph2')); }
      const tx = el('div'); tx.append(el('b', null, it.label)); if(it.sub) tx.append(el('small', null, it.sub)); row.append(tx);
      row.onmousedown = e => { e.preventDefault(); closePop(); onPick(it); };
      list.append(row);
    });
    list.querySelector('.hl')?.scrollIntoView({block: 'nearest'});
  };
  q.oninput = () => { hl = 0; draw(); };
  q.onkeydown = e => {
    if(e.key === 'ArrowDown'){ e.preventDefault(); hl = Math.min(hl + 1, shownItems.length - 1); draw(); }
    else if(e.key === 'ArrowUp'){ e.preventDefault(); hl = Math.max(hl - 1, 0); draw(); }
    else if(e.key === 'Enter'){ e.preventDefault(); const it = shownItems[hl]; if(it){ closePop(); onPick(it); } }
    else if(e.key === 'Escape'){ closePop(); }
  };
  draw(); place(); q.focus();
}
// 子・孫は一番上の親の分類で、親のすぐ後ろに並ぶ（名前順で ミク → ミク/服装1 になる）
// 辞書名の並べ方: / で分けた段ごとに比べ、先に終わる方（親）を前にする（miku-alt が miku と miku/x の間に入らないように）
const dictNameCmp = (a, b) => {
  const x = a.split('/'), y = b.split('/');
  for(let i = 0; i < Math.min(x.length, y.length); i++) if(x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return x.length - y.length;
};
const dictCatLabel = e => dictCat(e) || t('core.menus.uncategorized');
export const dictItems = (filterCat) => pm.dict.filter(e => !filterCat || dictCatLabel(e) === filterCat)
  .map(e => ({e, g: dictCatLabel(e)}))
  .sort((a, b) => a.g.localeCompare(b.g, 'ja') || dictNameCmp(a.e.name, b.e.name))
  .map(({e, g}) => {
    const lm = (e.content || '').match(/<lora:([^:>]+)/); const li = lm ? loraByStem(lm[1].split(/[\\/]/).pop()) : null;
    return {label: '$' + e.name, value: '$' + e.name, sub: e.memo || e.content, group: filterCat ? null : g, thumb: lm ? thumbUrl('lora', li) : undefined};
  });
export const wildSampleText = (w, max = 3) => (w.samples || []).slice(0, max).join(' / ');
export const wildItems = () => pm.wildcards.map(w => {
  const smp = wildSampleText(w, 3);
  return {label: `__${w.name}__`, value: `__${w.name}__`, sub: smp ? t('core.menus.options', {count: w.count, smp}) : t('core.menus.options2', {count: w.count})};
});
export const loraItems = () => browsers.lora.items().map(it => ({label: it.info?.model_name || stemOf(it.name), sub: it.name, thumb: thumbUrl('lora', it), it,
  value: [`<lora:${stemOf(it.name)}:1>`, ...(it.info?.trained_words || [])].join(', ')}));

// ---------- 汎用コンテキストメニュー（右クリック） ----------
let ctxState = null;
function closeCtxMenu(){
  if(!ctxState) return;
  ctxState.subEl?.remove();
  ctxState.el.remove();
  ctxState = null;
}
function _cleanCtxItems(items){
  const out = [];
  for(const it of items){
    if(!it) continue;
    if(it.sep){
      if(!out.length || out[out.length - 1].sep) continue;
    }
    out.push(it);
  }
  while(out.length && out[out.length - 1].sep) out.pop();
  return out;
}
export function openCtxMenu(x, y, rawItems){
  closeCtxMenu(); closePop();
  if(typeof acClose === 'function') acClose();
  const items = _cleanCtxItems(rawItems);
  if(!items.length) return;
  const menu = el('div', 'ctxm');
  menu.setAttribute('role', 'menu');
  menu.onmousedown = e => e.preventDefault();
  const state = {el: menu, subEl: null, subParent: null, btns: [], hl: -1, subBtns: [], subHl: -1};
  ctxState = state;

  const closeSub = () => {
    state.subEl?.remove();
    state.subEl = null;
    state.subParent?.classList.remove('hl');
    state.subParent = null;
    state.subBtns = [];
    state.subHl = -1;
  };
  const setHl = (idx, inSub) => {
    const arr = inSub ? state.subBtns : state.btns;
    arr.forEach((b, i) => b.classList.toggle('hl', i === idx));
    if(inSub) state.subHl = idx; else state.hl = idx;
  };
  const buildBtn = (it, inSub, idx) => {
    const b = el('button', 'ctxm-item' + (it.cls ? ' ' + it.cls : ''));
    b.type = 'button'; b.setAttribute('role', 'menuitem');
    if(it.disabled) b.disabled = true;
    b.append(el('span', 'ctxm-lbl', it.label));
    if(it.sub) b.append(el('span', 'ctxm-sub', it.sub));
    if(it.key) b.append(el('span', 'ctxm-key', it.key));
    if(it.submenu) b.append(el('span', 'ctxm-arr', '▸'));
    b.onmouseenter = () => {
      if(b.disabled) return;
      if(!inSub){
        setHl(idx, false);
        if(it.submenu) openSub(b, it.submenu);
        else closeSub();
      } else {
        setHl(idx, true);
      }
    };
    b.onclick = e => {
      e.stopPropagation();
      if(b.disabled) return;
      if(it.submenu){ openSub(b, it.submenu); return; }
      closeCtxMenu();
      it.action?.();
    };
    return b;
  };
  const openSub = (parentBtn, subRaw) => {
    if(state.subParent === parentBtn && state.subEl) return;
    closeSub();
    const subItems = _cleanCtxItems(subRaw);
    if(!subItems.length) return;
    const sub = el('div', 'ctxm subm');
    sub.setAttribute('role', 'menu');
    sub.onmousedown = e => e.preventDefault();
    for(const sit of subItems){
      if(sit.sep){ sub.append(el('div', 'ctxm-sep')); continue; }
      const sb = buildBtn(sit, true, state.subBtns.length);
      state.subBtns.push(sb);
      sub.append(sb);
    }
    document.body.append(sub);
    const pr = parentBtn.getBoundingClientRect(), sr = sub.getBoundingClientRect();
    const left = pr.right + sr.width <= innerWidth - 8 ? pr.right - 2 : Math.max(8, pr.left - sr.width + 2);
    const top = Math.max(8, Math.min(pr.top - 5, innerHeight - sr.height - 8));
    sub.style.left = left + 'px';
    sub.style.top = top + 'px';
    state.subEl = sub;
    state.subParent = parentBtn;
    parentBtn.classList.add('hl');
  };
  state.openSub = openSub;
  state.closeSub = closeSub;
  state.setHl = setHl;

  for(const it of items){
    if(it.sep){ menu.append(el('div', 'ctxm-sep')); continue; }
    const b = buildBtn(it, false, state.btns.length);
    b._item = it;
    state.btns.push(b);
    menu.append(b);
  }
  document.body.append(menu);
  const mr = menu.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(x, innerWidth - mr.width - 8)) + 'px';
  menu.style.top = Math.max(8, Math.min(y, innerHeight - mr.height - 8)) + 'px';
}


async function cutSelection(ta){
  const s = ta.selectionStart, e = ta.selectionEnd;
  if(s === e) return;
  await copyText(ta.value.slice(s, e), t('core.menus.selectedText'));
  replaceRange(ta, s, e, '', s, s);
}
async function pasteInto(ta){
  try{
    const text = await navigator.clipboard.readText();
    if(!text) return;
    const s = ta.selectionStart, e = ta.selectionEnd;
    replaceRange(ta, s, e, text, s + text.length, s + text.length);
  }catch{
    toast(t('core.menus.useCtrlVPaste'), 2200);
  }
}


// ---------- プロンプト入力欄の右クリックメニュー ----------
function isCursorInBlockComment(v, pos){
  const c = findCommentAt(v, pos);
  if(!c || c.type !== 'block') return false;
  const closed = c.text.length >= 4 && c.text.endsWith('*/');
  return pos > c.start && (closed ? pos < c.end : pos <= c.end);
}
function isSelectionBlockCommented(v, s, e){
  if(s === e) return isCursorInBlockComment(v, s);
  const sel = v.slice(s, e);
  const mSelf = sel.match(/^(\s*)(\/\*[\s\S]*?\*\/)(\s*)$/);
  if(mSelf && mSelf[2].indexOf('*/', 2) === mSelf[2].length - 2) return true;
  if(/\/\* ?$/.test(v.slice(Math.max(0, s - 3), s)) && /^ ?\*\//.test(v.slice(e, Math.min(v.length, e + 3)))) return true;
  const c = findCommentAt(v, s);
  return !!(c && c.type === 'block' && s >= c.start && e <= c.end);
}
function isLinesCommented(v, s, e){
  const lineStart = v.lastIndexOf('\n', s - 1) + 1;
  const scanEnd = (e > s && v[e - 1] === '\n') ? e - 1 : e;
  const nextNl = v.indexOf('\n', scanEnd);
  const lineEnd = nextNl === -1 ? v.length : nextNl;
  const nonEmpty = v.slice(lineStart, lineEnd).split('\n').filter(l => l.trim() !== '');
  return nonEmpty.length > 0 && nonEmpty.every(l => /^\s*\/\//.test(l));
}
function findLoraAtPos(v, pos){
  for(const m of v.matchAll(LORA_RE)){
    if(pos >= m.index && pos <= m.index + m[0].length){
      return {match: m, stem: m[1].split(/[\\/]/).pop()};
    }
  }
  return null;
}
function wrapChoice(ta){
  if(ta.readOnly) return;
  const s = ta.selectionStart, e = ta.selectionEnd;
  if(s === e){
    replaceRange(ta, s, s, '{|}', s + 1, s + 1);
  } else {
    const sel = ta.value.slice(s, e);
    replaceRange(ta, s, e, '{' + sel + '|}', s + 2 + sel.length, s + 2 + sel.length);
  }
}
function buildPromptCtxItems(ta, x, y, opts = {}){
  const v = ta.value, s = ta.selectionStart, e = ta.selectionEnd, hasSel = s !== e;
  const ro = !!ta.readOnly;
  const sel = hasSel ? v.slice(s, e) : '';
  const anchor = {left: x, top: y, bottom: y};
  const sepComma = opts.sepComma !== false;
  const items = [];

  // 1) カーソル下トークン専用アクション
  const tok = tokenAt(ta);
  if(tok){
    const lbl = tok.type === 'dict' ? '$' + tok.name : `__${tok.name}__`;
    items.push({label: tokExists(tok) ? t('core.menus.openPrompts', {lbl}) : t('core.menus.create', {lbl}), key: 'F12', action: () => openToken(tok)});
  }
  const loraHit = findLoraAtPos(v, s);
  if(loraHit){
    const it = loraByStem(loraHit.stem);
    if(it) items.push({label: t('core.menus.openLoRADetails'), sub: loraHit.stem, action: () => openDetail('lora', it)});
  }
  if(items.length) items.push({sep: true});

  // 2) 一時無効・コメント & 重み調整
  if(!ro){
    const blockOn = isSelectionBlockCommented(v, s, e);
    if(hasSel){
      const lineStart = v.lastIndexOf('\n', s - 1) + 1;
      const nextNl = v.indexOf('\n', e);
      const lineEnd = nextNl === -1 ? v.length : nextNl;
      const isInline = !sel.includes('\n') && (v.slice(lineStart, s).trim() !== '' || v.slice(e, lineEnd).trim() !== '');
      if(isInline){
        items.push({label: blockOn ? t('core.menus.reEnableRange') : t('core.menus.disableSelection'), key: 'Ctrl+/', action: () => toggleBlockComment(ta)});
      } else {
        const lineOn = isLinesCommented(v, s, e);
        items.push({label: lineOn ? t('core.menus.reEnableSelectedLines') : t('core.menus.disableSelectedLines'), key: 'Ctrl+/', action: () => toggleLineComment(ta)});
        items.push({label: blockOn ? t('core.menus.reEnableRange') : t('core.menus.disableSelection'), key: 'Ctrl+Shift+/', action: () => toggleBlockComment(ta)});
      }
    } else if(blockOn){
      items.push({label: t('core.menus.reEnableRange'), key: 'Ctrl+/', action: () => toggleBlockComment(ta)});
    } else {
      const lineOn = isLinesCommented(v, s, s);
      items.push({label: lineOn ? t('core.menus.reEnableLine') : t('core.menus.disableLine'), key: 'Ctrl+/', action: () => toggleLineComment(ta)});
      const [ts, te] = findTagRangeAt(v, s);
      if(!lineOn && ts < te){
        const rawTag = v.slice(ts, te).trim();
        const prev = rawTag.length > 20 ? rawTag.slice(0, 19) + '…' : rawTag;
        items.push({label: t('core.menus.disableTag'), sub: prev, key: 'Ctrl+Shift+/', action: () => toggleBlockComment(ta)});
      } else if(!lineOn){
        items.push({label: t('core.menus.insertBlockComment'), key: 'Ctrl+Shift+/', action: () => toggleBlockComment(ta)});
      }
    }
    items.push({label: loraHit ? t('core.menus.loraWeight005') : t('core.menus.emphasize01'), key: 'Ctrl+↑', action: () => adjustWeight(ta, 1, false)});
    items.push({label: loraHit ? t('core.menus.loraWeight0052') : t('core.menus.deEmphasize01'), key: 'Ctrl+↓', action: () => adjustWeight(ta, -1, false)});
    items.push({sep: true});

    // 3) 挿入（右クリック座標のすぐ横にピッカーを開く）
    if(pm.dict.length){
      const counts = new Map();
      for(const d of pm.dict){ const c = dictCatLabel(d); counts.set(c, (counts.get(c) || 0) + 1); }
      const cats = [...counts.keys()].sort((a, b) => a.localeCompare(b, 'ja'));
      const sub = [
        {label: t('core.menus.searchEverything'), action: () => pick(anchor, dictItems(), it => insertAt(ta, it.value, sepComma), {placeholder: t('core.menus.pickDictionary')})},
        {sep: true},
        ...cats.map(c => ({
          label: c, sub: t('core.menus.text', {n: counts.get(c)}),
          action: () => pick(anchor, dictItems(c), it => insertAt(ta, it.value, sepComma), {placeholder: t('core.menus.pickFrom', {c})}),
        })),
      ];
      items.push({label: t('core.menus.insertDictionaryEntry'), submenu: sub});
    }
    if(pm.wildcards.length){
      items.push({label: t('core.menus.insertWildcard'), action: () => pick(anchor, wildItems(), it => insertAt(ta, it.value, sepComma), {placeholder: t('core.menus.pickWildcard')})});
    }
    items.push({label: t('core.menus.insertLoRA'), action: () => pick(anchor, loraItems(), it => insertAt(ta, it.value, sepComma), {placeholder: t('core.menus.pickLoRAInsertsTagTrigger'), empty: t('core.menus.noLoRAs')})});
    items.push({label: hasSel ? t('core.menus.wrapChoices') : t('core.menus.insertChoices'), action: () => wrapChoice(ta)});
    if(hasSel && sel.trim()){
      items.push({label: t('core.menus.addSelectionDictionary'), action: () => {
        setMode('prompts');
        trySelect({type: 'dict', name: '', isNew: true, seed: {name: '', category: '', content: sel.trim(), memo: ''}});
      }});
    }
    if(opts.canExpand || opts.canSavePreset || opts.canLlm){
      items.push({sep: true});
      if(opts.canExpand) items.push({label: t('core.menus.previewExpansion'), action: () => tryExpand()});
      if(opts.canLlm && appState.llmEnabled) items.push(llmCtxItems());
      if(opts.canSavePreset) items.push({label: t('core.menus.savePreset'), key: 'Ctrl+S', action: () => openPrSave(anchor)});
    }
    items.push({sep: true});
  }

  // 4) 基本編集
  if(!ro) items.push({label: t('core.menus.cut'), key: 'Ctrl+X', disabled: !hasSel, action: () => cutSelection(ta)});
  items.push({label: t('common.copy'), key: 'Ctrl+C', disabled: !hasSel, action: () => copyText(sel, t('core.menus.selectedText'))});
  if(!ro) items.push({label: t('core.menus.paste'), key: 'Ctrl+V', action: () => pasteInto(ta)});
  items.push({label: t('core.menus.selectAll'), key: 'Ctrl+A', disabled: !v.length, action: () => { ta.focus(); ta.setSelectionRange(0, v.length); }});
  return items;
}
export function attachPromptCtx(ta, opts = {}){
  ta.addEventListener('contextmenu', e => {
    e.preventDefault();
    if(ta === $('pos') || ta === $('neg')) appState.lastPromptTa = ta;
    openCtxMenu(e.clientX, e.clientY, buildPromptCtxItems(ta, e.clientX, e.clientY, opts));
  });
}

// ---------- ギャラリー・スタジオ画像の操作・右クリックメニュー ----------
// 表示中の画像を空にする
function clearStageView(){
  closeBatchGrid();
  appState.shown = null;
  $('view').hidden = true; $('view').removeAttribute('src'); $('bBar').hidden = true; $('stageEmpty').hidden = false;
  $('hudSummary').innerHTML = ''; $('infoText').textContent = ''; $('infoSheet').hidden = true;
  $('toggleInfo').classList.remove('on'); $('toggleInfo').disabled = true;
  syncStageTempUI();
  syncTargetFromStage();
  syncXyActiveUrl(null);   // 空の画面に前の XYZ のセルの座標を残さない
}
export function removeFromStageHistory(url){
  removeStageUrls(u => u === url);
}
// 履歴から画像を外したあと（ボツ箱・一時画像の削除・読込アイテムを外す・一時画像をまとめて削除）、表示・入力・候補・並べ表示を合わせる
export function removeStageUrls(isGone){
  const wasShown = !!appState.shown && isGone(appState.shown.src);
  // 入力の画像を消したら「入力なし」（利用者の操作の結果）。履歴に無い入力（ギャラリーから「編集」した古い画像など）も見る
  const wasInput = !!appState.input && isGone(appState.input.src);
  if(wasInput) appState.input = null;
  appState.history = appState.history.filter(x => !isGone(x.url));
  renderHistory();
  const i2i = isI2iFamilyMode();
  if(wasShown){
    if(i2i){
      // I2I 系では別の画像を勝手に入力にしない。候補を消したときは入力の表示に戻す
      if(appState.input) showInputView();
      else clearStageView();
    } else if(appState.history.length){
      showImage(appState.history[0].url, appState.history[0].params, {view: true});   // 見るだけ（入力は変えない）
      renderHistory();
    } else clearStageView();
  } else if(bGridOn){
    // 並べ表示の中身（I2I 系は候補、txt2img はバッチ）を数え直す
    const grp = i2i ? (appState.input ? candidatesOfInput() : []) : batchOf(appState.shown?.src);
    if(grp.length >= 2) showBatchGrid(appState.shown?.src);
    else if(appState.shown) showImage(appState.shown.src, appState.shown.params, {view: true});
    else clearStageView();
  } else {
    if(wasInput) syncTargetFromStage();
    updBatchBar();
  }
}
export function applyPromotedToHistory(oldUrl, newItem){
  if(!newItem || !newItem.url) return;
  const hh = appState.history.find(x => x.url === oldUrl);
  remapXyUrl(oldUrl, newItem.url);   // XYZ のセルを保存しても、XYZ の画像として扱い続ける
  const oldRel = hh?.rel || relFromUrl(oldUrl);
  if(oldRel && newItem.rel){
    migrateTargetKey(`temp:${oldRel}`, `saved:${newItem.rel}`, {oldUrl, url: newItem.url, rel: newItem.rel});
  }
  if(hh){
    hh.url = newItem.url;
    hh.rel = newItem.rel;
    hh.temp = false;
  }
  const inputHit = !!appState.input && appState.input.src === oldUrl;
  if(inputHit){
    appState.input.src = newItem.url;
    appState.input.rel = newItem.rel;
    appState.input.temp = false;
  }
  const shownHit = !!appState.shown && appState.shown.src === oldUrl;
  if(shownHit){
    appState.shown.src = newItem.url;
    appState.shown.rel = newItem.rel;
    appState.shown.temp = false;
    if(!bGridOn && !$('view').hidden) $('view').src = newItem.url;
    if(appState.shown.params) renderInfo(appState.shown.params);
    syncStageTempUI();
  }
  // 表示していない入力・候補を保存したときも、上のバー・候補の並び・並べ表示を新しい URL にそろえる
  if(bGridOn) showBatchGrid(appState.shown?.src);
  else updBatchBar();
  if(shownHit || inputHit) syncTargetFromStage();
  renderHistory();
}
async function promoteStageItem(h, rel){
  const btn = $('saveTempBtn');
  if(btn) btn.disabled = true;
  try{
    const r = await (await postJSON('/api/gallery/promote', {rels: [rel]})).json();
    if(r.errors?.length){ toast(r.errors.join(' / '), 5000); syncStageTempUI(); return; }
    const newItem = r.promoted?.[rel];
    if(newItem) applyPromotedToHistory(h.url, newItem);
    if(!$('gallery').hidden) glSoon();
    toast(t('core.menus.savedOutputFolder'), 1600);
  }catch{
    toast(t('core.menus.couldnTSaveOutputFolder'), 2500);
    syncStageTempUI();
  }
}
async function deleteStageTempItem(h, rel){
  try{
    const r = await (await postJSON('/api/gallery/temp/delete', {rels: [rel]})).json();
    if(r.errors?.length){ toast(r.errors.join(' / '), 5000); return; }
    removeFromStageHistory(h.url);
    if(!$('gallery').hidden) glSoon();
    toast(t('core.menus.tempImageDeleted'), 1300);
  }catch{
    toast(t('core.menus.couldnTDeleteTempImage'), 2500);
  }
}
async function trashStageItem(h, rel){
  try{
    const r = await (await postJSON('/api/gallery/trash', {rels: [rel], trash: true})).json();
    if(r.errors?.length){ toast(r.errors.join(' / '), 5000); return; }
    removeFromStageHistory(h.url);
    if(!$('gallery').hidden) glSoon();
    toast(t('core.menus.movedRejects'), 1300);
  }catch{
    toast(t('core.menus.couldnTMoveRejects'), 2500);
  }
}
export function openGalleryCtx(x, y, it){
  if(!it) return;
  const p = it.params || {}, has = !!(p.positive || p.steps);
  const bk = k => glHasPicks() ? undefined : k;   // 選んでいるときのキーはまとめ操作のほう
  openCtxMenu(x, y, [
    has && {label: t('core.menus.useTheseSettings'), key: 'Enter', action: () => glUse(false)},
    has && {label: t('core.menus.usePromptOnly'), action: () => glUse(true)},
    {label: t('core.menus.edit'), action: () => editItem(it, true)},
    {label: t('core.menus.viewLarger'), key: 'Space', action: () => glOpen()},
    {sep: true},
    ...glPickMenu(it),
    {sep: true},
    it.temp && {label: t('core.menus.saveOutputFolder'), key: bk('S'), cls: 'save', action: () => glPromote()},
    it.temp && {label: t('common.delete'), key: bk('X'), cls: 'danger', action: () => glDeleteTemp()},
    it.trash && {label: t('core.menus.restoreRejects'), key: bk('X'), action: () => glTrash()},
    (!it.temp && !it.trash) && {label: t('core.menus.moveRejects'), key: bk('X'), cls: 'danger', action: () => glTrash()},
    {sep: true},
    {label: t('core.menus.copyImage'), action: () => copyImageToClipboard(it.url)},
    has && {label: t('core.menus.copyParameters'), action: () => copyText(infoText(p), t('core.menus.parameters'))},
    (p.template || p.positive) && {label: t('core.menus.copyPrompt'), action: () => copyText(p.template || p.positive, t('core.menus.prompt'))},
    p.seed != null && {label: t('core.menus.copySeed'), sub: String(p.seed), action: () => copyText(String(p.seed), 'Seed')},
    it.rel && {label: t('core.menus.copyFileName'), sub: it.rel.split('/').pop(), action: () => copyText(it.rel.split('/').pop(), t('downloads.fileName'))},
    {sep: true},
    {label: t('core.menus.showExplorer'), action: () => postJSON('/api/gallery/reveal', {rel: it.rel, temp: !!it.temp})},
    {label: t('core.menus.openNewTab'), action: () => window.open(it.url, '_blank')},
  ]);
}
// 履歴・中央・XY の画像の右クリック。「編集」でその画像を I2I 系の入力にする（何をかけるかは右のタブで選ぶ）
// openLarge: 「拡大表示」で開く処理（開いた場所に合わせて ←/→ で移る先を変えるとき。なければ中央か履歴）
export function openStageCtx(x, y, h, openLarge = null){
  if(!h || !h.url) return;
  const p = h.params || {}, has = !!(p.positive || p.steps);
  const impMeta = h.imported ? h.pngMeta?.meta : null;
  const temp = !!h.temp || isTempUrl(h.url);
  const rel = h.imported ? null : (h.rel || relFromUrl(h.url));
  // 今の入力そのものを I2I 系のタブで「編集」しても何も変わらないので出さない
  const canEdit = !!(rel || h.imported) && !h.isBefore && !(isI2iFamilyMode() && appState.input?.src === h.url);
  const editTarget = h.imported ? h : {rel, temp, url: h.url, params: p};
  // 中央に出ている画像はいつもの拡大表示（I2I 系では入力と候補の間を移る）。それ以外は中央を変えずに開き、
  // 開いた場所に合わせて移る（I2I の候補・XYZ のセルは呼び出し元が openLarge で渡す。履歴などは履歴を移る）
  const onStage = !$('view').hidden && ($('view').getAttribute('src') || '') === h.url;
  openCtxMenu(x, y, [
    canEdit && {label: t('core.menus.edit'), action: () => editItem(editTarget)},
    canEdit && {sep: true},
    has && {label: t('core.menus.useTheseSettings'), action: () => useParamsOf(p, false)},
    has && {label: t('core.menus.usePromptOnly'), action: () => useParamsOf(p, true)},
    (!has && impMeta) && {label: t('core.menus.useTheseSettings'), action: () => applyMeta(impMeta, true)},
    (!has && impMeta) && {label: t('core.menus.usePromptOnly'), action: () => applyMeta(impMeta.Template ? {...impMeta, prompt: impMeta.Template, negativePrompt: impMeta['Negative Template'] ?? impMeta.negativePrompt} : impMeta, false)},
    !(h.imported && h.expired) && {label: t('core.menus.viewLarger'), action: () => openLarge ? openLarge() : onStage ? openLightbox() : openLightboxOf(h)},
    (rel || h.imported) && {sep: true},
    h.imported && {label: t('core.menus.removeFromHistory'), cls: 'danger', action: () => removeFromStageHistory(h.url)},
    (rel && temp) && {label: t('core.menus.saveOutputFolder'), cls: 'save', action: () => promoteStageItem(h, rel)},
    (rel && temp) && {label: t('core.menus.deleteTempImage'), cls: 'danger', action: () => deleteStageTempItem(h, rel)},
    (rel && !temp) && {label: t('core.menus.moveRejects'), cls: 'danger', action: () => trashStageItem(h, rel)},
    {sep: true},
    {label: t('core.menus.copyImage'), action: () => copyImageToClipboard(h.url)},
    has && {label: t('core.menus.copyParameters'), action: () => copyText(infoText(p), t('core.menus.parameters'))},
    (p.template || p.positive) && {label: t('core.menus.copyPrompt'), action: () => copyText(p.template || p.positive, t('core.menus.prompt'))},
    p.seed != null && {label: t('core.menus.copySeed'), sub: String(p.seed), action: () => copyText(String(p.seed), 'Seed')},
    rel && {sep: true},
    rel && {label: t('core.menus.showExplorer'), action: () => postJSON('/api/gallery/reveal', {rel, temp})},
    !h.url.startsWith('blob:') && {label: t('core.menus.openNewTab'), action: () => window.open(h.url, '_blank')},
  ]);
}

export function initMenus() {
  document.addEventListener('mousedown', e => { if(appState.popEl && !appState.popEl.contains(e.target) && !e.target.closest('[data-popbtn]')) closePop(); });
  document.addEventListener('mousedown', e => {
    if(!ctxState) return;
    if(ctxState.el.contains(e.target) || ctxState.subEl?.contains(e.target)) return;
    closeCtxMenu();
  });
  document.addEventListener('scroll', e => {
    if(!ctxState) return;
    if(ctxState.el.contains(e.target) || ctxState.subEl?.contains(e.target)) return;
    closeCtxMenu();
  }, true);
  window.addEventListener('resize', closeCtxMenu);
  window.addEventListener('blur', closeCtxMenu);
  document.addEventListener('keydown', e => {
    if(!ctxState) return;
    const inSub = !!(ctxState.subEl && ctxState.subHl >= 0);
    const list = inSub ? ctxState.subBtns : ctxState.btns;
    const move = dir => {
      const enabled = list.map((b, i) => [b, i]).filter(([b]) => !b.disabled);
      if(!enabled.length) return;
      const cur = inSub ? ctxState.subHl : ctxState.hl;
      let pos = enabled.findIndex(([, i]) => i === cur);
      pos = pos < 0 ? (dir > 0 ? 0 : enabled.length - 1) : (pos + dir + enabled.length) % enabled.length;
      ctxState.setHl(enabled[pos][1], inSub);
      enabled[pos][0].scrollIntoView({block: 'nearest'});
    };
    if(e.key === 'Escape'){
      e.preventDefault(); e.stopPropagation();
      if(ctxState.subEl) ctxState.closeSub();
      else closeCtxMenu();
    } else if(e.key === 'ArrowDown'){
      e.preventDefault(); e.stopPropagation(); move(1);
    } else if(e.key === 'ArrowUp'){
      e.preventDefault(); e.stopPropagation(); move(-1);
    } else if(e.key === 'ArrowRight' && !inSub && ctxState.hl >= 0){
      const b = ctxState.btns[ctxState.hl];
      if(b?._item?.submenu){
        e.preventDefault(); e.stopPropagation();
        ctxState.openSub(b, b._item.submenu);
        const first = ctxState.subBtns.findIndex(x => !x.disabled);
        if(first >= 0) ctxState.setHl(first, true);
      }
    } else if(e.key === 'ArrowLeft' && ctxState.subEl){
      e.preventDefault(); e.stopPropagation(); ctxState.closeSub();
    } else if(e.key === 'Enter'){
      const cur = inSub ? ctxState.subBtns[ctxState.subHl] : ctxState.btns[ctxState.hl];
      if(cur && !cur.disabled){ e.preventDefault(); e.stopPropagation(); cur.click(); }
    }
  }, true);
  attachPromptCtx($('pos'), {canExpand: true, canSavePreset: true, canLlm: true, sepComma: true});
  attachPromptCtx($('neg'), {canExpand: false, canSavePreset: true, sepComma: true});
  $('saveTempBtn').onclick = () => {
    if(!appState.shown?.src || !isTempUrl(appState.shown.src)) return;
    const h = appState.history.find(x => x.url === appState.shown.src) || {url: appState.shown.src, rel: relFromUrl(appState.shown.src), temp: true, params: appState.shown.params};
    const rel = h.rel || relFromUrl(h.url);
    if(rel) promoteStageItem(h, rel);
  };
}
