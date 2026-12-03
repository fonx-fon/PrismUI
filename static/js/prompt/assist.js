import { $, el, store, toast } from '../core/dom.js';
import { dictItems, wildItems } from '../core/menus.js';
import { appState } from '../core/state.js';
import { DICT_TOKEN, DNAME, WILD_TOKEN, isCursorInComment, maskComments, replaceRange } from './highlight.js';
import { displayName, fmtCount, formatTag, hasJp, hideAlias, loadTagIndex, removeAlias, searchJp, searchTags, segments, tagIndexOff, tagIndexReady, tagKey, tagKeysIn } from './tagindex.js';
import { dictNames, globRe, sz, wildExists, wildNames } from './sozai-core.js';
import { openSozai, setMode, trySelect } from '../views/sozai.js';

export async function tryExpand(){
  $('xprev').hidden = false; $('xList').innerHTML = '<div>…</div>';
  try{
    const j = await (await fetch('/api/expand', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({text: $('pos').value, n: 3})})).json();
    $('xList').innerHTML = '';
    for(const r of j.results) $('xList').append(el('div', null, r || '（空）'));
    for(const w of j.warnings || []) $('xList').append(el('div', 'w', '⚠ ' + w));
  }catch{ $('xList').innerHTML = '<div class="w">展開できませんでした</div>'; }
}

// ---------- 補完（$ と __ と Danbooru タグ） ----------
export let acState = null;
let acSuppress = false;
const acOpts = new WeakMap();      // textarea -> {sepComma}
let acManual = null;               // Ctrl+Space で開いた textarea（自動表示 OFF のときに使う）

// 一般（general）はラベルなし。それ以外は色＋文字で示す
const CAT_JA = {3: '作品', 4: 'キャラ', 5: 'メタ'};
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
  let m = before.match(new RegExp(`(?:^|[^$\\w])(\\$([${DNAME}]*)(?::([${DNAME}]*))?)$`));
  if(m) return {kind: 'dict', start: before.length - m[1].length, q: (m[3] !== undefined ? m[3] : m[2]).toLowerCase(), cat: m[3] !== undefined ? m[2] : null};
  const wildBefore = before.replace(WILD_TOKEN, s => ' '.repeat(s.length));
  m = wildBefore.match(/(__([\w\-\/぀-ヿ㐀-鿿]*))$/);
  if(m) return {kind: 'wild', start: before.length - m[1].length, q: m[2].toLowerCase()};
  if(!tagAutoOn() && acManual !== ta) return null;
  if(tagIndexOff()) return null;
  return tagToken(ta);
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
    jpAlias: tok.jp ? r.alias : '', userAlias: !!r.user,
  }));
}
// 日本語の候補の × ：この alias→タグ を出さない（自分で登録したものなら登録を消す）
async function hideJpItem(ta, it){
  try{
    if(it.userAlias){ await removeAlias(it.jpAlias, it.name); toast(`「${it.jpAlias} → ${it.name}」の登録を消しました`, 2200); }
    else { await hideAlias(it.jpAlias, it.name); toast(`「${it.jpAlias} → ${it.name}」は今後出しません（設定の「タグ補完」で戻せます）`, 3000); }
  }catch{ toast('保存できませんでした'); }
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
  const t = acToken(ta); if(!t){ acClose(); return; }
  let items;
  if(t.kind === 'tag') items = tagItems(ta, t);
  else {
    items = t.kind === 'dict' ? dictItems().filter(i => !t.cat || (i.group || '') === t.cat) : wildItems();
    items = items.filter(i => i.label.toLowerCase().includes(t.q)).slice(0, 12);
  }
  if(!items.length){ acClose(); return; }
  if(!acState || acState.ta !== ta){
    acClose(); const box = el('div', 'pop ac-pop'); box.style.width = '360px'; box.style.maxHeight = '320px';
    (ta.closest('dialog[open]') || document.body).append(box);   // モーダルの中では dialog に入れないと裏に隠れる
    acState = {ta, box, hl: 0};
  }
  if(acState.tok && (acState.tok.kind !== t.kind || acState.tok.start !== t.start)) acState.hl = 0;
  acState.items = items; acState.tok = t; acState.hl = Math.min(acState.hl, items.length - 1);
  const list = el('div', 'pl'); acState.box.innerHTML = ''; acState.box.append(list);
  items.forEach((it, i) => {
    const row = el('div', 'pi' + (i === acState.hl ? ' hl' : '') + (it.used ? ' used' : ''));
    const tx = el('div', 'tx');
    if(it.kind === 'tag'){
      if(it.sub) tx.append(el('small', 'via', it.sub));
      tx.append(el('b', 'tc' + it.cat, it.label));
      row.append(tx);
      if(CAT_JA[it.cat]) row.append(el('span', 'cat tc' + it.cat, CAT_JA[it.cat]));
      row.append(el('span', 'cnt', it.used ? '入力済' : fmtCount(it.count)));
      row.title = `${it.name}\n種類: ${CAT_JA[it.cat] || '一般'}\nDanbooru での投稿数: ${it.count.toLocaleString()}件`;
      if(it.userAlias) tx.querySelector('.via')?.classList.add('mine');
      if(it.jpAlias){
        const x = el('button', 'ac-x', '×'); x.type = 'button'; x.tabIndex = -1;
        x.title = it.userAlias ? '自分で登録した別名を消す' : 'この組み合わせを今後出さない';
        x.onmousedown = e => { e.preventDefault(); e.stopPropagation(); hideJpItem(ta, it); };
        row.append(x);
      }
    } else {
      tx.append(el('b', null, it.label)); if(it.sub) tx.append(el('small', null, it.sub)); row.append(tx);
    }
    row.onmousedown = e => { e.preventDefault(); acAccept(i); }; list.append(row);
  });
  if(t.kind === 'tag'){
    const foot = el('div', 'ac-foot', '数字は Danbooru での投稿数（多いほどモデルがよく知っている）');
    if(t.jp){
      foot.textContent = '日本語の別名から検索。× で今後出さない　';
      const a = el('a', null, '別名を登録・管理');
      a.onmousedown = e => { e.preventDefault(); acClose(); window.dispatchEvent(new CustomEvent('hub:open-settings', {detail: {tab: 'tags', alias: t.q.trim()}})); };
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
export const tokExists = t => t.type === 'dict' ? dictNames().has(t.name) : wildExists(t.name);
export function openToken(t){
  if(!t) return;
  if(/[*?]/.test(t.name)){ toast('フォルダ指定（* ?）のワイルドカードは、プロンプト管理のツリーから開いてください'); return; }
  if(tokExists(t)) openSozai(t.type, t.name);
  else { setMode('sozai'); trySelect({type: t.type, name: '', isNew: true, newName: t.name}); toast((t.type === 'dict' ? `$${t.name}` : `__${t.name}__`) + ' はまだないので、新しく作ります', 2500); }
}
export const wcPeekCache = new Map();
async function peekText(t){
  if(t.type === 'dict'){ const e = sz.dict.find(x => x.name === t.name); return e ? (e.content || '（空）') : null; }
  if(/[*?]/.test(t.name)) return wildNames().filter(n => globRe(t.name).test(n)).map(n => `__${n}__`).join(' / ') || null;
  if(!wildExists(t.name)) return null;
  if(!wcPeekCache.has(t.name)){
    try{ const j = await (await fetch('/api/wildcards/' + t.name.split('/').map(encodeURIComponent).join('/'))).json(); wcPeekCache.set(t.name, j.lines || []); }catch{ return null; }
  }
  const ls = wcPeekCache.get(t.name); return `${ls.length}候補: ` + ls.slice(0, 5).join(' / ') + (ls.length > 5 ? ' …' : '');
}
async function showTokHint(ta, h){
  if(!h) return;
  const t = tokenAt(ta);
  if(!t){ h.hidden = true; return; }
  const key = t.type + ':' + t.name; h.dataset.key = key;
  const label = t.type === 'dict' ? '$' + t.name : `__${t.name}__`, ex = tokExists(t);
  const peek = await peekText(t); if(h.dataset.key !== key) return;
  h.innerHTML = ''; h.append(el('code', null, label), document.createTextNode(' '));
  const a = el('a', null, ex ? '開く' : 'まだありません → 作る'); a.onmousedown = e => { e.preventDefault(); openToken(t); }; a.title = 'Ctrl+クリック / F12 でも開けます';
  h.append(a); if(peek) h.append(el('span', 'pk', '　' + peek)); h.hidden = false;
}
export function attachTokenNav(ta, h){
  ta.addEventListener('click', e => { if(e.ctrlKey || e.metaKey){ const t = tokenAt(ta); if(t){ e.preventDefault(); openToken(t); return; } } showTokHint(ta, h); });
  ta.addEventListener('keyup', e => { if(!['Control', 'Meta', 'Shift'].includes(e.key)) showTokHint(ta, h); });
  ta.addEventListener('keydown', e => { if(e.key === 'F12'){ const t = tokenAt(ta); if(t){ e.preventDefault(); openToken(t); } } });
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
    toast(on ? 'タグ補完：オン' : 'タグ補完：オフ（Ctrl+Space で出せます）', 1800);
  };
  ['pos', 'neg'].forEach(id => attachTokenNav($(id), null));
}
