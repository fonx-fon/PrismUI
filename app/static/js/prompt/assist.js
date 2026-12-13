import { t } from '../core/i18n.js';
import { $, el, store, toast } from '../core/dom.js';
import { wildItems } from '../core/menus.js';
import { appState } from '../core/state.js';
import { DICT_TOKEN, DNAME, WILD_TOKEN, isCursorInComment, maskComments, replaceRange } from './highlight.js';
import { displayName, fmtCount, formatTag, hasJp, hideAlias, loadTagIndex, removeAlias, searchJp, searchTags, segments, tagIndexOff, tagIndexReady, tagKey, tagKeysIn } from './tagindex.js';
import { DICT_MAX_DEPTH, dictAncestors, dictCat, dictChildren, dictDepth, dictLeaf, dictNames, globRe, loraByStem, refsOf, sz, wildExists, wildNames } from './sozai-core.js';
import { openDetail } from '../studio/detail.js';
import { LORA_RE } from '../studio/models.js';
import { openSozai, setMode, trySelect } from '../views/sozai.js';

export async function tryExpand(){
  $('xprev').hidden = false; $('xList').innerHTML = '<div>…</div>';
  try{
    const j = await (await fetch('/api/expand', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({text: $('pos').value, n: 3})})).json();
    $('xList').innerHTML = '';
    for(const r of j.results) $('xList').append(el('div', null, r || t('common.emptyParen')));
    for(const w of j.warnings || []) $('xList').append(el('div', 'w', '⚠ ' + w));
  }catch{ $('xList').replaceChildren(el('div', 'w', t('common.expandFailed'))); }
}

// ---------- 補完（$ と __ と Danbooru タグ） ----------
export let acState = null;
let acSuppress = false;
const acOpts = new WeakMap();      // textarea -> {sepComma}
let acManual = null;               // Ctrl+Space で開いた textarea（自動表示 OFF のときに使う）

// 一般（general）はラベルなし。それ以外は色＋文字で示す
const CAT_JA = {3: t('prompt.assist.copyright'), 4: t('prompt.assist.character'), 5: t('prompt.assist.meta')};
function curProfile(){ return appState.profList.find(p => p.id === appState.curProfile) || {}; }
const tagStyle = () => curProfile().tag_style || {underscore: false, escape: true};
// 自動表示の ON/OFF はポジティブ見出しのボタンで切り替える（全欄共通・ブラウザに記憶）
const tagAutoOn = () => store.get('tagAc', true) !== false;
function syncTagAcBtn(){
  const b = $('tagAcTog'); if(!b) return;
  b.setAttribute('aria-pressed', String(tagAutoOn()));
}
const tagCats = () => appState.tagCategories || null;

// カーソル直前の「いま打っているタグ」。区切りは , 、 ， 改行 ( ) { } | [ ] < >（\( \) はタグの一部）
// ただし語のあとの ( は重みの括弧ではなくタグの一部とみなす（yuuki (s → yuuki_(sao)）
function tagWordAt(v, pos){
  let i = pos;
  while(i > 0){
    const ch = v[i - 1];
    if(/[,、，\n{}|\[\]<>]/.test(ch)) break;
    if(ch === '(' || ch === ')'){
      if(v[i - 2] === '\\'){ i -= 2; continue; }
      if(ch === '('){
        let k = i - 2;
        while(k >= 0 && v[k] === ' ') k--;
        if(k >= 0 && !/[,\n{}|\[\]<>()]/.test(v[k])){ i--; continue; }
      }
      break;
    }
    i--;
  }
  while(i < pos && /\s/.test(v[i])) i++;
  return {start: i, word: v.slice(i, pos)};
}
function tagToken(ta){
  const v = ta.value, pos = ta.selectionStart;
  if(/[\w\\]/.test(v[pos] || '')) return null;            // 語の途中では出さない
  const before = v.slice(0, pos);
  const lt = before.lastIndexOf('<');
  if(lt >= 0 && before.indexOf('>', lt) < 0) return null;  // <lora:…> の中
  const {start, word} = tagWordAt(v, pos);
  if(!word || word.startsWith('$') || word.includes('__')) return null;
  if(/:\s*-?[\d.]*$/.test(word)) return null;              // (語:1.2) の数値部分
  const jp = hasJp(word);                                  // 日本語なら日本語の alias から引く
  if(word.replace(/\s/g, '').length < (jp ? 1 : 2)) return null;
  return {kind: 'tag', start, q: word, jp};
}
function acToken(ta){
  if(ta.selectionStart !== ta.selectionEnd) return null;
  if(isCursorInComment(ta.value, ta.selectionStart)) return null;
  const before = ta.value.slice(0, ta.selectionStart);
  // $名前 / $分類:名前 / $親/子（$ミク/ まで打ったら、その親の子だけを出す）
  let m = before.match(new RegExp(`(?:^|[^$\\w])(\\$((?:[${DNAME}]+\\/){0,${DICT_MAX_DEPTH - 1}})([${DNAME}]*)(?::([${DNAME}]*))?)$`));
  if(m){
    const parent = m[2].replace(/\/$/, ''), colon = m[4] !== undefined;
    if(parent && colon) return null;
    return {kind: 'dict', start: before.length - m[1].length, q: (colon ? m[4] : m[3]).toLowerCase(), cat: colon ? m[3] : null, parent};
  }
  const wildBefore = before.replace(WILD_TOKEN, s => ' '.repeat(s.length));
  m = wildBefore.match(/(__([\w\-\/぀-ヿ㐀-鿿]*))$/);
  if(m) return {kind: 'wild', start: before.length - m[1].length, q: m[2].toLowerCase()};
  if(!tagAutoOn() && acManual !== ta) return null;
  if(tagIndexOff()) return null;
  return tagToken(ta);
}
// 辞書の候補。親子があるので、打っている段の名前だけを出す（$ → 一番上の親、$ミク/ → ミクの子）
function dictAcItems(ta, tok){
  const v = ta.value, e = ta.selectionStart;
  const used = new Set(refsOf(v.slice(0, tok.start) + ' '.repeat(e - tok.start) + v.slice(e)).dict);
  const list = tok.parent
    ? dictChildren(tok.parent)
    : sz.dict.filter(x => !x.name.includes('/') && (!tok.cat || (dictCat(x) || '') === tok.cat));
  const items = list.filter(x => dictLeaf(x.name).toLowerCase().includes(tok.q)).map(x => {
    const n = dictChildren(x.name).length;
    const sub = [n ? t('prompt.assist.childCount', {n}) : '', used.has(x.name) ? t('prompt.assist.inPrompt') : '', x.memo || x.content || ''].filter(Boolean).join('　');
    return {kind: 'dict', label: '$' + x.name, value: '$' + x.name, sub, used: used.has(x.name)};
  });
  // すでに書いてあるものは下に回す
  return [...items.filter(i => !i.used), ...items.filter(i => i.used)].slice(0, 12);
}
function usedTagKeys(ta, tok){
  // コメントと、いま打っている語は除いて数える
  const v = ta.value, e = ta.selectionStart;
  const masked = maskComments(v.slice(0, tok.start) + ' '.repeat(e - tok.start) + v.slice(e));
  return tagKeysIn(masked);
}
function tagItems(ta, tok){
  if(!tagIndexReady()){ loadTagIndex(() => { if(document.activeElement === ta) acUpdate(ta); }); return []; }
  const style = tagStyle();
  const opt = {categories: tagCats(), used: usedTagKeys(ta, tok)};
  return (tok.jp ? searchJp(tok.q, opt) : searchTags(tok.q, opt)).map(r => ({
    kind: 'tag', name: r.t.name, cat: r.t.cat, count: r.t.count, used: !!r.used,
    label: displayName(r.t.name), sub: r.alias ? `${r.alias} →` : '', value: formatTag(r.t.name, style),
    jpAlias: tok.jp || r.user ? r.alias : '', userAlias: !!r.user,   // × を出す別名（日本語の別名・自分で登録した別名）
  }));
}
// 日本語の候補の × ：この alias→タグ を出さない（自分で登録したものなら登録を消す）
async function hideJpItem(ta, it){
  try{
    if(it.userAlias){ await removeAlias(it.jpAlias, it.name); toast(t('prompt.assist.removed', {jpAlias: it.jpAlias, name: it.name}), 2200); }
    else { await hideAlias(it.jpAlias, it.name); toast(t('prompt.assist.wonTSuggestedAgainRestore', {jpAlias: it.jpAlias, name: it.name}), 3000); }
  }catch{ toast(t('common.saveFailed')); }
  if(document.activeElement === ta) acUpdate(ta);
}
// textarea 内のキャレットの画面座標（同じ書式のダミー要素で測る）
function caretXY(ta){
  const cs = getComputedStyle(ta), d = document.createElement('div');
  for(const p of ['boxSizing', 'width', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'tabSize',
    'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth']) d.style[p] = cs[p];
  Object.assign(d.style, {position: 'absolute', visibility: 'hidden', whiteSpace: 'pre-wrap', overflowWrap: 'break-word', top: '0', left: '-9999px'});
  d.textContent = ta.value.slice(0, ta.selectionStart);
  const mark = document.createElement('span'); mark.textContent = '​'; d.append(mark);
  document.body.append(d);
  const r = ta.getBoundingClientRect();
  const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4;
  const x = r.left + mark.offsetLeft - ta.scrollLeft, y = r.top + mark.offsetTop - ta.scrollTop;
  d.remove();
  return {x, top: y, bottom: y + lh};
}
function placeBox(ta, box){
  const W = 360, H = Math.min(box.offsetHeight || 300, 320);
  const r = ta.getBoundingClientRect();
  let {x, top, bottom} = caretXY(ta);
  top = Math.max(r.top, Math.min(top, r.bottom)); bottom = Math.max(r.top, Math.min(bottom, r.bottom));
  box.style.left = Math.max(8, Math.min(x - 8, innerWidth - W - 12)) + 'px';
  box.style.top = (bottom + 4 + H <= innerHeight ? bottom + 4 : Math.max(8, top - H - 4)) + 'px';
}
function acUpdate(ta){
  const tk = acToken(ta); if(!tk){ acClose(); return; }
  let items;
  if(tk.kind === 'tag') items = tagItems(ta, tk);
  else if(tk.kind === 'dict') items = dictAcItems(ta, tk);
  else items = wildItems().filter(i => i.label.toLowerCase().includes(tk.q)).slice(0, 12);
  if(!items.length){ acClose(); return; }
  if(!acState || acState.ta !== ta){
    acClose(); const box = el('div', 'pop ac-pop'); box.style.width = '360px'; box.style.maxHeight = '320px';
    (ta.closest('dialog[open]') || document.body).append(box);   // モーダルの中では dialog に入れないと裏に隠れる
    acState = {ta, box, hl: 0};
  }
  if(acState.tok && (acState.tok.kind !== tk.kind || acState.tok.start !== tk.start)) acState.hl = 0;
  acState.items = items; acState.tok = tk; acState.hl = Math.min(acState.hl, items.length - 1);
  const list = el('div', 'pl'); acState.box.innerHTML = ''; acState.box.append(list);
  items.forEach((it, i) => {
    const row = el('div', 'pi' + (i === acState.hl ? ' hl' : '') + (it.used ? ' used' : ''));
    const tx = el('div', 'tx');
    if(it.kind === 'tag'){
      if(it.sub) tx.append(el('small', 'via', it.sub));
      tx.append(el('b', 'tc' + it.cat, it.label));
      row.append(tx);
      if(CAT_JA[it.cat]) row.append(el('span', 'cat tc' + it.cat, CAT_JA[it.cat]));
      row.append(el('span', 'cnt', it.used ? t('prompt.assist.inPrompt') : fmtCount(it.count)));
      row.title = t('prompt.assist.categoryDanbooruPosts', {name: it.name, cat: CAT_JA[it.cat] || t('prompt.assist.general'), count: it.count.toLocaleString()});
      if(it.userAlias) tx.querySelector('.via')?.classList.add('mine');
      if(it.jpAlias){
        const x = el('button', 'ac-x', '×'); x.type = 'button'; x.tabIndex = -1;
        x.title = it.userAlias ? t('prompt.assist.removeMyAlias') : t('prompt.assist.donTSuggestAgain');
        x.onmousedown = e => { e.preventDefault(); e.stopPropagation(); hideJpItem(ta, it); };
        row.append(x);
      }
    } else {
      tx.append(el('b', null, it.label)); if(it.sub) tx.append(el('small', null, it.sub)); row.append(tx);
    }
    row.onmousedown = e => { e.preventDefault(); acAccept(i); }; list.append(row);
  });
  if(tk.kind === 'tag'){
    const foot = el('div', 'ac-foot');
    if(tk.jp || items.some(i => i.userAlias)){
      const a = el('a', null, t('prompt.assist.manageAliases'));
      a.onmousedown = e => { e.preventDefault(); acClose(); window.dispatchEvent(new CustomEvent('hub:open-settings', {detail: {tab: 'tags', alias: tk.q.trim()}})); };
      foot.append(a);
    }
    acState.box.append(foot);
  }
  placeBox(ta, acState.box);
  list.querySelector('.hl')?.scrollIntoView({block: 'nearest'});
}
function acAccept(i){
  const {ta, items, tok} = acState, it = items[i]; const s = tok.start, e = ta.selectionStart;
  const sepComma = acOpts.get(ta)?.sepComma !== false;
  acClose(); acManual = null;
  acSuppress = true;
  try{
    if(it.kind === 'tag' && it.used){ jumpToUsed(ta, s, e, it.name); return; }
    let text = it.value;
    if(it.kind === 'tag' && sepComma){
      // 次の文字（空白は飛ばす）が , : } | ) なら区切りを足さない
      const next = ta.value.slice(e).match(/^\s*(.)/)?.[1];
      if(!next || !/[,:}|)]/.test(next)) text += ', ';
    }
    const p = s + text.length;
    replaceRange(ta, s, e, text, p, p);
  }finally{ acSuppress = false; }
}
// 入力済みのタグを選んだとき：打ちかけの語（直前の , も）を消し、既存の位置を選択する
function jumpToUsed(ta, s, e, name){
  const v = ta.value;
  const m = v.slice(0, s).match(/,\s*$/);
  const ds = m ? s - m[0].length : s;
  const key = tagKey(name);
  const masked = maskComments(v.slice(0, s) + ' '.repeat(e - s) + v.slice(e));
  const hit = segments(masked).find(g => g.key === key);
  replaceRange(ta, ds, e, '', ds, ds);
  if(!hit) return;
  const shift = hit.s >= e ? e - ds : 0;
  ta.setSelectionRange(hit.s - shift, hit.e - shift);
}
export function acClose(){ acState?.box.remove(); acState = null; }
export function attachAutocomplete(ta, opts = {}){
  if(!ta || ta.dataset.acBound) return;
  ta.dataset.acBound = '1';
  acOpts.set(ta, {sepComma: opts.sepComma !== false});
  // IME 変換中も候補の表示は更新する（見るだけ）。変換中のキー操作は IME に任せ、
  // 確定の Enter で候補を選んでしまわないよう keydown では isComposing / 229 を無視する
  ta.addEventListener('focus', () => { if(tagAutoOn()) loadTagIndex(); }, {once: true});
  ta.addEventListener('compositionend', () => { acUpdate(ta); });
  ta.addEventListener('input', e => {
    if(acSuppress || !e.isTrusted){ acClose(); return; }
    acUpdate(ta);
  });
  ta.addEventListener('blur', () => setTimeout(() => { if(acState?.ta === ta) acClose(); if(acManual === ta) acManual = null; }, 100));
  ta.addEventListener('keydown', e => {
    if(e.isComposing || e.keyCode === 229) return;
    if((e.ctrlKey || e.metaKey) && !e.altKey && (e.code === 'Space' || e.key === ' ')){
      e.preventDefault(); acManual = ta; acUpdate(ta); return;
    }
    if(!acState || acState.ta !== ta) return;
    if(e.ctrlKey || e.metaKey || e.altKey){
      // Ctrl+↑↓（重み調整）などは補完で受けずに閉じる
      if(e.key === 'ArrowUp' || e.key === 'ArrowDown') acClose();
      return;
    }
    if(e.key === 'ArrowDown'){ e.preventDefault(); acState.hl = Math.min(acState.hl + 1, acState.items.length - 1); acUpdate(ta); }
    else if(e.key === 'ArrowUp'){ e.preventDefault(); acState.hl = Math.max(acState.hl - 1, 0); acUpdate(ta); }
    else if(e.key === 'Enter' || e.key === 'Tab'){ e.preventDefault(); acAccept(acState.hl); }
    else if(e.key === 'Escape'){ e.preventDefault(); acClose(); acManual = null; }
    else if(e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End'){ setTimeout(() => acState?.ta === ta && acUpdate(ta)); }
  });
  ta.addEventListener('click', () => { if(acState?.ta === ta) acUpdate(ta); });
}

// ---------- カーソル位置の $名前 / __名前__ を素材タブで開く ----------
export function tokenAt(ta){
  const pos = ta.selectionStart, v = ta.value;
  for(const [re, type] of [[DICT_TOKEN, 'dict'], [WILD_TOKEN, 'wild']]){
    for(const m of v.matchAll(re)){ const s = m.index + (type === 'dict' ? m[0].indexOf('$') : 0), e = m.index + m[0].length;
      if(pos >= s && pos <= e) return {type, name: m[1]}; }
  }
  return null;
}
export const tokExists = tk => tk.type === 'dict' ? dictNames().has(tk.name) : wildExists(tk.name);
export function openToken(tk){
  if(!tk) return;
  if(/[*?]/.test(tk.name)){ toast(t('prompt.assist.openFolderWildcardsTreePrompts')); return; }
  if(tokExists(tk)){ openSozai(tk.type, tk.name); return; }
  // 子は親から作る。親（祖先）がまだなければ、ない中でいちばん上の段から作る
  const missing = tk.type === 'dict' ? dictAncestors(tk.name).find(a => !dictNames().has(a)) : null;
  if(missing && dictDepth(tk.name) <= DICT_MAX_DEPTH){
    setMode('sozai'); trySelect({type: 'dict', name: '', isNew: true, newName: missing});
    toast(t('prompt.assist.parentFirst', {name: '$' + missing}), 2500); return;
  }
  setMode('sozai'); trySelect({type: tk.type, name: '', isNew: true, newName: tk.name}); toast((tk.type === 'dict' ? `$${tk.name}` : `__${tk.name}__`) + t('prompt.assist.doesnTExistYetCreating'), 2500);
}
export const wcPeekCache = new Map();
async function peekText(tk){
  if(tk.type === 'dict'){ const e = sz.dict.find(x => x.name === tk.name); return e ? (e.content || t('common.emptyParen')) : null; }
  if(/[*?]/.test(tk.name)) return wildNames().filter(n => globRe(tk.name).test(n)).map(n => `__${n}__`).join(' / ') || null;
  if(!wildExists(tk.name)) return null;
  if(!wcPeekCache.has(tk.name)){
    try{ const j = await (await fetch('/api/wildcards/' + tk.name.split('/').map(encodeURIComponent).join('/'))).json(); wcPeekCache.set(tk.name, j.lines || []); }catch{ return null; }
  }
  const ls = wcPeekCache.get(tk.name); return t('prompt.assist.options', {n: ls.length}) + ls.slice(0, 5).join(' / ') + (ls.length > 5 ? ' …' : '');
}
async function showTokHint(ta, h){
  if(!h) return;
  const tk = tokenAt(ta);
  if(!tk){ h.hidden = true; return; }
  const key = tk.type + ':' + tk.name; h.dataset.key = key;
  const label = tk.type === 'dict' ? '$' + tk.name : `__${tk.name}__`, ex = tokExists(tk);
  const peek = await peekText(tk); if(h.dataset.key !== key) return;
  h.innerHTML = ''; h.append(el('code', null, label), document.createTextNode(' '));
  const a = el('a', null, ex ? t('prompt.assist.open') : t('prompt.assist.doesnTExistCreate')); a.onmousedown = e => { e.preventDefault(); openToken(tk); }; a.title = t('prompt.assist.ctrlClickF12AlsoOpens');
  h.append(a); if(peek) h.append(el('span', 'pk', '　' + peek)); h.hidden = false;
}
// カーソル位置の <lora:…> の LoRA（一覧にあるもの）
function loraAt(ta){
  const pos = ta.selectionStart;
  for(const m of ta.value.matchAll(LORA_RE)){
    if(pos >= m.index && pos <= m.index + m[0].length) return loraByStem(m[1].split(/[\\/]/).pop());
  }
  return null;
}
// $辞書・__ワイルドカード__ はプロンプト管理で、LoRA は詳細を開く。開けたら true
function openAtCursor(ta){
  const tk = tokenAt(ta);
  if(tk){ openToken(tk); return true; }
  const lo = loraAt(ta);
  if(lo){ openDetail('lora', lo); return true; }
  return false;
}
export function attachTokenNav(ta, h){
  ta.addEventListener('click', e => { if((e.ctrlKey || e.metaKey) && openAtCursor(ta)){ e.preventDefault(); return; } showTokHint(ta, h); });
  ta.addEventListener('keyup', e => { if(!['Control', 'Meta', 'Shift'].includes(e.key)) showTokHint(ta, h); });
  // 開けるものがない場所の F12 はブラウザに任せる（開発者ツール）
  ta.addEventListener('keydown', e => { if(e.key === 'F12' && openAtCursor(ta)) e.preventDefault(); });
  ta.addEventListener('blur', () => setTimeout(() => { if(h && document.activeElement !== ta) h.hidden = true; }, 200));
}

export function initAssist() {
  // ---------- 生成画面: 展開の例 ----------
  ['pos', 'neg'].forEach(id => $(id).addEventListener('focus', () => { appState.lastPromptTa = $(id); }));
  $('xRe').onclick = tryExpand; $('xClose').onclick = () => { $('xprev').hidden = true; };
  ['pos', 'neg', 'adUPos', 'adUNeg'].forEach(id => attachAutocomplete($(id)));
  syncTagAcBtn();
  $('tagAcTog').onclick = () => {
    const on = !tagAutoOn();
    store.set('tagAc', on); syncTagAcBtn();
    if(on) loadTagIndex(); else if(acState?.tok?.kind === 'tag') acClose();
    toast(on ? t('prompt.assist.tagAutocomplete') : t('prompt.assist.tagAutocompleteOff'), 1800);
  };
  ['pos', 'neg'].forEach(id => attachTokenNav($(id), null));
}
