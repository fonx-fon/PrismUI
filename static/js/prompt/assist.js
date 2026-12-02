import { $, el, toast } from '../core/dom.js';
import { dictItems, wildItems } from '../core/menus.js';
import { appState } from '../core/state.js';
import { DICT_TOKEN, DNAME, WILD_TOKEN, isCursorInComment } from './highlight.js';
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

// ---------- 補完（$ と __） ----------
export let acState = null;
function acToken(ta){
  if(isCursorInComment(ta.value, ta.selectionStart)) return null;
  const before = ta.value.slice(0, ta.selectionStart);
  let m = before.match(new RegExp(`(?:^|[^$\\w])(\\$([${DNAME}]*)(?::([${DNAME}]*))?)$`));
  if(m) return {kind: 'dict', start: before.length - m[1].length, q: (m[3] !== undefined ? m[3] : m[2]).toLowerCase(), cat: m[3] !== undefined ? m[2] : null};
  m = before.match(/(__([\w\-\/぀-ヿ㐀-鿿]*))$/);
  if(m) return {kind: 'wild', start: before.length - m[1].length, q: m[2].toLowerCase()};
  return null;
}
function acUpdate(ta){
  const t = acToken(ta); if(!t){ acClose(); return; }
  let items = t.kind === 'dict' ? dictItems().filter(i => !t.cat || (i.group || '') === t.cat) : wildItems();
  items = items.filter(i => i.label.toLowerCase().includes(t.q)).slice(0, 12);
  if(!items.length){ acClose(); return; }
  if(!acState || acState.ta !== ta){ acClose(); const box = el('div', 'pop'); box.style.width = '360px'; box.style.maxHeight = '300px'; document.body.append(box); acState = {ta, box, hl: 0}; }
  acState.items = items; acState.tok = t; acState.hl = Math.min(acState.hl, items.length - 1);
  const r = ta.getBoundingClientRect();
  acState.box.style.left = Math.max(8, Math.min(r.left + 12, innerWidth - 372)) + 'px';
  const below = r.bottom + 4;
  const top = below + 260 <= innerHeight ? below : (r.top >= 270 ? r.top - 264 : Math.max(8, innerHeight - 308));
  acState.box.style.top = top + 'px';
  const list = el('div', 'pl'); acState.box.innerHTML = ''; acState.box.append(list);
  items.forEach((it, i) => { const row = el('div', 'pi' + (i === acState.hl ? ' hl' : '')); const tx = el('div'); tx.append(el('b', null, it.label)); if(it.sub) tx.append(el('small', null, it.sub)); row.append(tx);
    row.onmousedown = e => { e.preventDefault(); acAccept(i); }; list.append(row); });
}
function acAccept(i){
  const {ta, items, tok} = acState, it = items[i]; const s = tok.start, e = ta.selectionStart;
  ta.value = ta.value.slice(0, s) + it.value + ta.value.slice(e); const p = s + it.value.length;
  ta.setSelectionRange(p, p); acClose(); ta.dispatchEvent(new Event('input'));
}
export function acClose(){ acState?.box.remove(); acState = null; }
export function attachAutocomplete(ta){
  if(!ta || ta.dataset.acBound) return;
  ta.dataset.acBound = '1';
  ta.addEventListener('input', () => acUpdate(ta));
  ta.addEventListener('blur', () => setTimeout(acClose, 100));
  ta.addEventListener('keydown', e => {
    if(!acState || acState.ta !== ta) return;
    if(e.key === 'ArrowDown'){ e.preventDefault(); acState.hl = Math.min(acState.hl + 1, acState.items.length - 1); acUpdate(ta); }
    else if(e.key === 'ArrowUp'){ e.preventDefault(); acState.hl = Math.max(acState.hl - 1, 0); acUpdate(ta); }
    else if(e.key === 'Enter' || e.key === 'Tab'){ if(e.ctrlKey || e.metaKey) return; e.preventDefault(); acAccept(acState.hl); }
    else if(e.key === 'Escape'){ acClose(); }
  });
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
  ['pos', 'neg'].forEach(id => attachAutocomplete($(id)));
  ['pos', 'neg'].forEach(id => attachTokenNav($(id), null));
}
