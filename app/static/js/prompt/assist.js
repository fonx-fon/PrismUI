import { t } from '../core/i18n.js';
import { $, el, store, toast } from '../core/dom.js';
import { wildItems } from '../core/menus.js';
import { appState } from '../core/state.js';
import { DICT_TOKEN, DNAME, SHEET_SEG, SHEET_TOKEN, SHEET_W, WILD_TOKEN, isCursorInComment, maskComments, replaceRange } from './highlight.js';
import { displayName, fmtCount, formatTag, hasJp, hideAlias, loadTagIndex, removeAlias, searchJp, searchTags, segments, tagIndexOff, tagIndexReady, tagKey, tagKeysIn } from './tagindex.js';
import { DICT_MAX_DEPTH, dictCat, dictChildren, dictLeaf, dictNames, globRe, loraByStem, refsOf, resolveSheet, sheetByName, sheetCat, sheetSyntaxOn, sheetsForProfile, pm, wildExists, wildNames } from './prompts-core.js';
import { openDetail } from '../studio/detail.js';
import { LORA_RE } from '../studio/models.js';
import { createPromptItem, openPromptItem } from '../views/prompts.js';

export async function tryExpand(){
  $('xprev').hidden = false; $('xList').innerHTML = '<div>…</div>';
  try{
    const j = await (await fetch('/api/expand', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({text: $('pos').value, n: 3, profile: appState.curProfile})})).json();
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
  if(!word || word.startsWith('$') || (word.startsWith('%') && sheetSyntaxOn()) || word.includes('__')) return null;
  if(/:\s*-?[\d.]*$/.test(word)) return null;              // (語:1.2) の数値部分
  const jp = hasJp(word);                                  // 日本語なら日本語の alias から引く
  if(word.replace(/\s/g, '').length < (jp ? 1 : 2)) return null;
  return {kind: 'tag', start, q: word, jp};
}
function acToken(ta){
  if(ta.selectionStart !== ta.selectionEnd) return null;
  if(isCursorInComment(ta.value, ta.selectionStart)) return null;
  const before = ta.value.slice(0, ta.selectionStart);
  // %名前[:重み]/衣装(パーツ... の括弧内オプション補完（LoRA シートを使っていないときは % に反応しない）
  const sheetsOn = sheetSyntaxOn();
  let ms = sheetsOn && before.match(new RegExp(`(?:^|[^%\\p{L}\\p{M}\\p{N}_])%(${SHEET_SEG})${SHEET_W}((?:\\/${SHEET_SEG})*)\\(([^()\\r\\n]*)$`, 'u'));
  if(ms){
    const inside = ms[5], lastComma = inside.lastIndexOf(',');
    const usedRaw = lastComma >= 0 ? inside.slice(0, lastComma) : '';
    const tail = lastComma >= 0 ? inside.slice(lastComma + 1) : inside;
    const trimmed = tail.replace(/^\s+/, '');
    return {kind: 'sheetOpt', path: ms[1] + (ms[4] || ''), start: before.length - trimmed.length, q: trimmed.toLowerCase(), usedRaw};
  }
  // %名前 / %名前[:重み]/衣装 / %作品[:重み]/キャラ/衣装 のパス補完
  ms = sheetsOn && before.match(new RegExp(`(?:^|[^%\\p{L}\\p{M}\\p{N}_])(%(${SHEET_SEG})${SHEET_W}((?:\\/${SHEET_SEG})*\\/)([${DNAME}]*))$`, 'u'));
  if(ms){
    const wPart = ms[3] !== undefined ? ':' + ms[3] + (ms[4] !== undefined ? ':' + ms[4] : '') : '';
    const rest = ms[5].replace(/\/$/, '');
    return {kind: 'sheet', start: before.length - ms[1].length, parent: ms[2] + rest, wPart, q: ms[6].toLowerCase()};
  }
  ms = sheetsOn && before.match(new RegExp(`(?:^|[^%\\p{L}\\p{M}\\p{N}_])(%([${DNAME}]*))$`, 'u'));
  if(ms){
    return {kind: 'sheet', start: before.length - ms[1].length, parent: '', wPart: '', q: ms[2].toLowerCase()};
  }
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
// 「入力済み」を数える範囲の文字列。いま打っている語（s〜e）とコメントは空白にする。
// ワイルドカード（1行1候補。sepComma なし）では、いまの行の外も空白にする（ほかの行は別の候補なので数えない）。
// コメントは行を切る前に消す（前の行から続く /* … */ の中身を拾わないため）。
// 文字の位置は元のままにする（jumpToUsed がこの位置で選択する）
function usedScopeText(ta, s, e){
  const v = ta.value;
  const txt = maskComments(v.slice(0, s) + ' '.repeat(e - s) + v.slice(e));
  if(acOpts.get(ta)?.sepComma !== false) return txt;
  const ls = s > 0 ? v.lastIndexOf('\n', s - 1) + 1 : 0;
  let le = v.indexOf('\n', e); if(le < 0) le = v.length;
  const blank = x => x.replace(/[^\n]/g, ' ');
  return blank(txt.slice(0, ls)) + txt.slice(ls, le) + blank(txt.slice(le));
}
// 辞書の候補。親子があるので、打っている段の名前だけを出す（$ → 一番上の親、$ミク/ → ミクの子）
function dictAcItems(ta, tok){
  const used = new Set(refsOf(usedScopeText(ta, tok.start, ta.selectionStart)).dict);
  const list = tok.parent
    ? dictChildren(tok.parent)
    : pm.dict.filter(x => !x.name.includes('/') && (!tok.cat || (dictCat(x) || '') === tok.cat));
  const items = list.filter(x => dictLeaf(x.name).toLowerCase().includes(tok.q)).map(x => {
    const n = dictChildren(x.name).length;
    const sub = [n ? t('prompt.assist.childCount', {n}) : '', used.has(x.name) ? t('prompt.assist.inPrompt') : '', x.memo || x.content || ''].filter(Boolean).join('　');
    return {kind: 'dict', label: '$' + x.name, value: '$' + x.name, sub, used: used.has(x.name)};
  });
  // $親/ まで打ったら、先頭に $親/*（すぐ下の子のどれか 1 つ）を出す（子があるときだけ）
  const pick = [];
  if(tok.parent && !tok.q && list.length){
    pick.push({kind: 'dict', label: `$${tok.parent}/*`, value: `$${tok.parent}/*`, sub: t('prompt.assist.pickChild', {n: list.length})});
  }
  // すでに書いてあるものは下に回す
  return [...pick, ...items.filter(i => !i.used), ...items.filter(i => i.used)].slice(0, 12);
}
// LoRA シートのパーツ件数サマリ（切替・ON/OFF）
function sheetPartSummary(...objs){
  let c = 0, tg = 0;
  for(const o of objs){
    if(!o) continue;
    c += (o.choices || []).filter(x => x.options?.length).length;
    tg += (o.toggles || []).filter(x => x.name).length;
  }
  if(c && tg) return t('prompt.assist.sheetParts', {c, t: tg});
  if(c) return t('prompt.assist.sheetPartsChoice', {c});
  if(tg) return t('prompt.assist.sheetPartsToggle', {t: tg});
  return '';
}
// LoRA シートの 1 候補データを作る（一覧・2 列フォルダ補完共通）
function sheetItemObj(s){
  const chars = s.chars || [], outs = chars.reduce((a, c) => a + (c.outfits?.length || 0), 0);
  const cnt = chars.length > 1 ? t('prompt.assist.sheetChars', {c: chars.length, n: outs}) : t('prompt.assist.sheetOutfits', {n: outs});
  const parentParts = sheetPartSummary(s, chars.length === 1 ? chars[0] : null);
  const cat = sheetCat(s);
  return {kind: 'sheet', label: '%' + s.name, value: '%' + s.name, cat, sub: [cnt, parentParts, s.lora_stem].filter(Boolean).join('　')};
}
// 分類が 1 つ以上使われているとき、% 直後の 2 列フォルダ補完用の分類バケットを返す
function sheetCatBuckets(){
  const all = sheetsForProfile();
  if(!all.length || !all.some(s => sheetCat(s))) return null;
  const byCat = new Map();
  for(const s of all){
    const c = sheetCat(s);
    if(!byCat.has(c)) byCat.set(c, []);
    byCat.get(c).push(s);
  }
  const keys = [...byCat.keys()].sort((a, b) => {
    if(!a) return 1;
    if(!b) return -1;
    return a.localeCompare(b, 'ja');
  });
  return keys.map(k => ({
    key: k,
    label: k || t('core.menus.uncategorized'),
    items: byCat.get(k).map(sheetItemObj),
  }));
}
// LoRA シートのパス補完（% → シート一覧、%名前/ → 衣装またはキャラ一覧）
function sheetAcItems(ta, tok){
  if(!tok.parent){
    const q = tok.q;
    return sheetsForProfile().filter(s => {
      if(!q) return true;
      return s.name.toLowerCase().includes(q)
        || sheetCat(s).toLowerCase().includes(q)
        || (s.lora_stem || '').toLowerCase().includes(q);
    }).map(sheetItemObj).slice(0, 40);
  }
  const parts = tok.parent.split('/');
  const s = sheetByName(parts[0]);
  if(!s) return [];
  const chars = s.chars || [];
  const prefix = parts[0] + (tok.wPart || '') + (parts.length > 1 ? '/' + parts.slice(1).join('/') : '');
  const outfitItems = (base, outs) => {
    const pick = !tok.q && outs.length ? [{kind: 'sheet', label: `%${base}/*`, value: `%${base}/*`, sub: t('prompt.assist.sheetPickOutfit', {n: outs.length})}] : [];
    const list = outs.filter(o => o.name && (o.name.toLowerCase().includes(tok.q) || (o.content || '').toLowerCase().includes(tok.q))).map(o => ({
      kind: 'sheet', label: `%${base}/${o.name}`, value: `%${base}/${o.name}`,
      sub: [sheetPartSummary(o), o.content || ''].filter(Boolean).join('　'),
    }));
    return [...pick, ...list].slice(0, 24);
  };
  if(parts.length === 1 && chars.length === 1) return outfitItems(prefix, chars[0].outfits || []);
  if(parts.length === 1 && chars.length > 1){
    const pick = !tok.q ? [{kind: 'sheet', label: `%${prefix}/*`, value: `%${prefix}/*`, sub: t('prompt.assist.sheetPickChara', {n: chars.length})}] : [];
    const list = chars.filter(c => c.name && c.name.toLowerCase().includes(tok.q)).map(c => ({
      kind: 'sheet', label: `%${prefix}/${c.name}`, value: `%${prefix}/${c.name}`,
      sub: [t('prompt.assist.sheetOutfits', {n: (c.outfits || []).length}), sheetPartSummary(c), c.content || ''].filter(Boolean).join('　'),
    }));
    return [...pick, ...list].slice(0, 24);
  }
  if(parts.length === 2 && chars.length > 1){
    const ch = chars.find(c => c.name === parts[1]);
    return ch ? outfitItems(prefix, ch.outfits || []) : [];
  }
  return [];
}
// LoRA シートのオプション補完（%エマ( や %エマ/忍者( で対象階層と親の切替・ON/OFF 候補を出す）
function sheetOptAcItems(ta, tok){
  const {sheet, char, outfit} = resolveSheet(tok.path);
  if(!sheet) return [];
  const multi = (sheet.chars?.length || 0) > 1;
  const layers = [];
  if(outfit) layers.push({obj: outfit, scope: ''});
  if(char) layers.push({obj: char, scope: outfit ? (multi ? char.name : t('prompt.assist.sheetCommon')) : ''});
  layers.push({obj: sheet, scope: (outfit || (char && multi)) ? t('prompt.assist.sheetCommon') : ''});

  const choices = [], toggles = [];
  const seenCh = new Set(), seenTg = new Set();
  for(const {obj, scope} of layers){
    for(const ch of (obj.choices || [])){
      if(!ch?.options?.length || seenCh.has(ch.name)) continue;
      seenCh.add(ch.name);
      choices.push({ch, scope});
    }
    for(const tg of (obj.toggles || [])){
      if(!tg?.name || seenTg.has(tg.name)) continue;
      seenTg.add(tg.name);
      toggles.push({tg, scope});
    }
  }
  if(!choices.length && !toggles.length) return [];
  const usedChoice = new Set(), usedToggle = new Set();
  for(const raw of (tok.usedRaw || '').split(',')){
    const u = raw.trim(); if(!u) continue;
    if(/^[+\-?]/.test(u)){ usedToggle.add(u.slice(1).trim()); continue; }
    const ci = u.indexOf(':');
    if(ci >= 0){ const idx = choices.findIndex(x => x.ch.name === u.slice(0, ci).trim()); if(idx >= 0) usedChoice.add(idx); continue; }
    const idx = choices.findIndex(x => x.ch.options.some(o => o.name === u));
    if(idx >= 0) usedChoice.add(idx); else usedToggle.add(u);
  }
  const optCount = new Map();
  for(const {ch} of choices) for(const op of ch.options) optCount.set(op.name, (optCount.get(op.name) || 0) + 1);
  const all = [];
  choices.forEach(({ch, scope}, ci) => {
    const used = usedChoice.has(ci);
    ch.options.forEach((op, oi) => {
      const val = (optCount.get(op.name) || 0) > 1 ? `${ch.name}:${op.name}` : op.name;
      const grp = oi === 0 ? `${ch.name} (${t('prompt.assist.sheetDefault')})` : ch.name;
      all.push({kind: 'sheetOpt', label: val, value: val, sub: [scope, grp, op.content || ''].filter(Boolean).join(' · '), used,
        hay: `${val} ${ch.name} ${op.name} ${op.content || ''} ${scope}`.toLowerCase()});
    });
    const rv = `${ch.name}:*`;
    all.push({kind: 'sheetOpt', label: rv, value: rv, sub: [scope, t('prompt.assist.sheetRandChoice', {name: ch.name})].filter(Boolean).join(' · '), used,
      hay: `${rv} ${ch.name} * ${scope}`.toLowerCase()});
  });
  const q = tok.q;
  const forceSign = /^[+\-?]/.test(q) ? q[0] : '';
  toggles.forEach(({tg, scope}) => {
    const used = usedToggle.has(tg.name);
    const sign = forceSign || (tg.default ? '-' : '+');
    const val = sign + tg.name;
    const act = sign === '?' ? t('prompt.assist.sheetRandToggle') : sign === '-' ? t('prompt.assist.sheetRemove') : t('prompt.assist.sheetAdd');
    const desc = sign === '-' && tg.off_content ? `→ ${tg.off_content}` : (tg.content || '');
    all.push({kind: 'sheetOpt', label: val, value: val, sub: [scope, act, desc].filter(Boolean).join(' · '), used,
      hay: `${val} ${tg.name} ${tg.content || ''} ${tg.off_content || ''} ${scope}`.toLowerCase()});
  });
  const hit = q ? all.filter(i => i.hay.includes(q)) : all;
  return [...hit.filter(i => !i.used), ...hit.filter(i => i.used)].slice(0, 24);
}
function usedTagKeys(ta, tok){
  // コメントと、いま打っている語は除いて数える
  return tagKeysIn(usedScopeText(ta, tok.start, ta.selectionStart));
}
function tagItems(ta, tok, how){
  // 読み込みが終わったら、出したときと同じ扱い（文字を打った・カーソルを動かした）で出し直す
  if(!tagIndexReady()){ loadTagIndex(() => { if(document.activeElement === ta) acUpdate(ta, how); }); return []; }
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
  const W = box.offsetWidth || 360, H = box.offsetHeight || 300;
  const r = ta.getBoundingClientRect();
  let {x, top, bottom} = caretXY(ta);
  top = Math.max(r.top, Math.min(top, r.bottom)); bottom = Math.max(r.top, Math.min(bottom, r.bottom));
  box.style.left = Math.max(8, Math.min(x - 8, innerWidth - W - 12)) + 'px';
  box.style.top = (bottom + 4 + H <= innerHeight ? bottom + 4 : Math.max(8, top - H - 4)) + 'px';
}
// 2 列フォルダ補完（左：分類 / 右：シート）の DOM 描画と軽量切替
function renderSheetCatBox(ta, tk, buckets){
  const sameMode = acState.mode === 'sheetCats' && acState.tok && acState.tok.kind === tk.kind && acState.tok.start === tk.start;
  if(!sameMode){ acState.pane = 'cat'; acState.catIdx = 0; acState.hl = 0; }
  acState.mode = 'sheetCats';
  acState.cats = buckets;
  acState.catIdx = Math.max(0, Math.min(acState.catIdx || 0, buckets.length - 1));
  acState.items = buckets[acState.catIdx].items;
  acState.hl = Math.max(0, Math.min(acState.hl || 0, acState.items.length - 1));
  acState.tok = tk;

  const box = acState.box;
  box.classList.add('ac-cols');
  box.style.width = 'min(30rem, calc(100vw - 1.5rem))';
  box.style.maxHeight = 'min(21rem, calc(100vh - 1.5rem))';

  const split = el('div', 'ac-split');
  const left = el('div', 'ac-cats pl');
  const right = el('div', 'ac-items pl');
  const foot = el('div', 'ac-foot', t('prompt.assist.sheetCatKeys'));
  split.append(left, right);
  box.replaceChildren(split, foot);

  const renderRight = () => {
    const items = acState.cats[acState.catIdx]?.items || [];
    acState.items = items;
    acState.hl = Math.max(0, Math.min(acState.hl, Math.max(0, items.length - 1)));
    right.innerHTML = '';
    items.forEach((it, i) => {
      const row = el('div', 'pi' + (acState.active && acState.pane === 'item' && i === acState.hl ? ' hl' : ''));
      const tx = el('div', 'tx');
      tx.append(el('b', null, it.label));
      if(it.sub) tx.append(el('small', null, it.sub));
      row.append(tx);
      row.onmousedown = e => { e.preventDefault(); acAccept(i); };
      right.append(row);
    });
    if(acState.pane === 'item') right.querySelector('.hl')?.scrollIntoView({block: 'nearest'});
  };

  const syncLeft = () => {
    [...left.children].forEach((row, ci) => {
      row.classList.toggle('sel', ci === acState.catIdx);
      row.classList.toggle('hl', acState.active && acState.pane === 'cat' && ci === acState.catIdx);
    });
    left.querySelector('.sel')?.scrollIntoView({block: 'nearest'});
  };

  buckets.forEach((b, ci) => {
    const row = el('div', 'pi ac-cat-row');
    row.append(el('span', 'ac-cname', b.label), el('span', 'cnt', String(b.items.length)), el('span', 'ac-arr', '▸'));
    row.onmouseenter = () => {
      if(acState.catIdx === ci) return;
      acState.catIdx = ci;
      acState.hl = 0;
      syncLeft();
      renderRight();
    };
    row.onmousedown = e => {
      e.preventDefault();
      acState.active = true;
      acState.catIdx = ci;
      acState.hl = 0;
      acState.pane = 'item';
      syncLeft();
      renderRight();
    };
    left.append(row);
  });

  syncLeft();
  renderRight();
  placeBox(ta, box);
}

// how: 'type' は文字を打った・Ctrl+Space で出したとき。'nav' はクリックや ←→ でカーソルを動かしただけのとき。
// 'nav' のあとの一覧は見せるだけで、↑↓・Enter・Tab は受けない（プロンプトの中をカーソルで動きたいときに止まらないように）。
// 文字を打てばまた受ける。省くと今の状態のまま
function acUpdate(ta, how){
  const tk = acToken(ta); if(!tk){ acClose(); return; }
  const buckets = (tk.kind === 'sheet' && !tk.parent && !tk.q) ? sheetCatBuckets() : null;
  if(buckets){
    if(!acState || acState.ta !== ta){
      acClose(); const box = el('div', 'pop ac-pop');
      (ta.closest('dialog[open]') || document.body).append(box);   // モーダルの中では dialog に入れないと裏に隠れる
      acState = {ta, box, hl: 0, active: how === 'type', mode: null, pane: 'cat', catIdx: 0};
    }
    if(how) acState.active = how === 'type';
    renderSheetCatBox(ta, tk, buckets);
    return;
  }
  let items;
  if(tk.kind === 'tag') items = tagItems(ta, tk, how);
  else if(tk.kind === 'dict') items = dictAcItems(ta, tk);
  else if(tk.kind === 'sheet') items = sheetAcItems(ta, tk);
  else if(tk.kind === 'sheetOpt') items = sheetOptAcItems(ta, tk);
  else items = wildItems().filter(i => i.label.toLowerCase().includes(tk.q)).slice(0, 12);
  if(!items.length){ acClose(); return; }
  if(!acState || acState.ta !== ta){
    acClose(); const box = el('div', 'pop ac-pop');
    (ta.closest('dialog[open]') || document.body).append(box);   // モーダルの中では dialog に入れないと裏に隠れる
    acState = {ta, box, hl: 0, active: how === 'type', mode: null};
  }
  acState.mode = null;
  acState.box.classList.remove('ac-cols');
  acState.box.style.width = 'min(22.5rem, calc(100vw - 1.5rem))';
  acState.box.style.maxHeight = 'min(20rem, calc(100vh - 1.5rem))';
  if(how) acState.active = how === 'type';
  if(acState.tok && (acState.tok.kind !== tk.kind || acState.tok.start !== tk.start)) acState.hl = 0;
  acState.items = items; acState.tok = tk; acState.hl = Math.min(acState.hl, items.length - 1);
  const list = el('div', 'pl'); acState.box.innerHTML = ''; acState.box.append(list);
  items.forEach((it, i) => {
    const row = el('div', 'pi' + (acState.active && i === acState.hl ? ' hl' : '') + (it.used ? ' used' : ''));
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
      if(it.kind === 'sheet' && it.cat) row.append(el('span', 'cat ac-scat', it.cat));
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
    let cur = s + text.length;
    if(it.kind === 'tag' && sepComma){
      // 次の文字（空白は飛ばす）が , : } | ) なら区切りを足さない
      const next = ta.value.slice(e).match(/^\s*(.)/)?.[1];
      if(!next || !/[,:}|)]/.test(next)) text += ', ';
      cur = s + text.length;
    }else if(it.kind === 'sheetOpt'){
      // 閉じ括弧 ) がまだ無ければ補い、カーソルを ) の直前に置く（続けて , で次のパーツを選べる）
      const rest = ta.value.slice(e);
      if(!/^[^()\r\n]*\)/.test(rest)) text += ')';
    }
    replaceRange(ta, s, e, text, cur, cur);
  }finally{ acSuppress = false; }
}
// 入力済みのタグを選んだとき：打ちかけの語（直前の , も）を消し、既存の位置を選択する
// ワイルドカード（1行1候補）では改行をまたいで前の行の , を消さない（行どうしがつながるため）
function jumpToUsed(ta, s, e, name){
  const v = ta.value;
  const perLine = acOpts.get(ta)?.sepComma === false;
  const m = v.slice(0, s).match(perLine ? /,[ \t]*$/ : /,\s*$/);
  const ds = m ? s - m[0].length : s;
  const key = tagKey(name);
  const masked = usedScopeText(ta, s, e);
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
  ta.addEventListener('compositionend', () => { acUpdate(ta, 'type'); });
  ta.addEventListener('input', e => {
    if(acSuppress || !e.isTrusted){ acClose(); return; }
    acUpdate(ta, 'type');
  });
  ta.addEventListener('blur', () => setTimeout(() => { if(acState?.ta === ta) acClose(); if(acManual === ta) acManual = null; }, 100));
  ta.addEventListener('keydown', e => {
    if(e.isComposing || e.keyCode === 229) return;
    if((e.ctrlKey || e.metaKey) && !e.altKey && (e.code === 'Space' || e.key === ' ')){
      e.preventDefault(); acManual = ta; acUpdate(ta, 'type'); return;
    }
    if(!acState || acState.ta !== ta) return;
    if(e.ctrlKey || e.metaKey || e.altKey){
      // Ctrl+↑↓（重み調整）などは補完で受けずに閉じる
      if(e.key === 'ArrowUp' || e.key === 'ArrowDown') acClose();
      return;
    }
    if(!acState.active){
      // カーソルを動かしただけで出た一覧: ↑↓・Enter・Tab はふつうのキーとして通し、一覧は閉じる
      if(['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape'].includes(e.key)){
        if(e.key === 'Escape') e.preventDefault();
        acClose(); acManual = null; return;
      }
      if(e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End'){
        setTimeout(() => acState?.ta === ta && acUpdate(ta, 'nav'));
      }
      return;
    }
    if(acState.mode === 'sheetCats'){
      if(e.key === 'ArrowDown'){
        e.preventDefault();
        if(acState.pane === 'cat'){ acState.catIdx = Math.min(acState.catIdx + 1, acState.cats.length - 1); acState.hl = 0; }
        else acState.hl = Math.min(acState.hl + 1, acState.items.length - 1);
        acUpdate(ta);
        return;
      }
      if(e.key === 'ArrowUp'){
        e.preventDefault();
        if(acState.pane === 'cat'){ acState.catIdx = Math.max(acState.catIdx - 1, 0); acState.hl = 0; }
        else acState.hl = Math.max(acState.hl - 1, 0);
        acUpdate(ta);
        return;
      }
      if(e.key === 'ArrowRight'){
        e.preventDefault();
        if(acState.pane === 'cat'){ acState.pane = 'item'; acState.hl = 0; acUpdate(ta); }
        return;
      }
      if(e.key === 'ArrowLeft' && acState.pane === 'item'){
        e.preventDefault();
        acState.pane = 'cat';
        acUpdate(ta);
        return;
      }
      if(e.key === 'Enter' || e.key === 'Tab'){
        e.preventDefault();
        if(acState.pane === 'cat'){ acState.pane = 'item'; acState.hl = 0; acUpdate(ta); }
        else acAccept(acState.hl);
        return;
      }
      if(e.key === 'Escape'){ e.preventDefault(); acClose(); acManual = null; return; }
      if(e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End'){ setTimeout(() => acState?.ta === ta && acUpdate(ta, 'nav')); }
      return;
    }
    if(e.key === 'ArrowDown'){ e.preventDefault(); acState.hl = Math.min(acState.hl + 1, acState.items.length - 1); acUpdate(ta); }
    else if(e.key === 'ArrowUp'){ e.preventDefault(); acState.hl = Math.max(acState.hl - 1, 0); acUpdate(ta); }
    else if(e.key === 'Enter' || e.key === 'Tab'){ e.preventDefault(); acAccept(acState.hl); }
    else if(e.key === 'Escape'){ e.preventDefault(); acClose(); acManual = null; }
    else if(e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End'){ setTimeout(() => acState?.ta === ta && acUpdate(ta, 'nav')); }
  });
  ta.addEventListener('click', () => { if(acState?.ta === ta) acUpdate(ta, 'nav'); });
}

// ---------- カーソル位置の $名前 / %名前 / __名前__ を開く ----------
export function tokenAt(ta){
  const pos = ta.selectionStart, v = ta.value;
  for(const [re, type] of [[DICT_TOKEN, 'dict'], [SHEET_TOKEN, 'sheet'], [WILD_TOKEN, 'wild']]){
    if(type === 'sheet' && !sheetSyntaxOn()) continue;
    for(const m of v.matchAll(re)){ const s = m.index, e = m.index + m[0].length;
      if(pos >= s && pos <= e) return {type, name: type === 'sheet' ? m[1] + (m[4] || '') : m[1]}; }
  }
  return null;
}
export const tokExists = tk => tk.type === 'dict' ? dictNames().has(tk.name) : tk.type === 'sheet' ? !!resolveSheet(tk.name).sheet : wildExists(tk.name);
export function openToken(tk){
  if(!tk) return;
  if(tk.type === 'sheet'){
    const top = (tk.name || '').split('/')[0];
    const s = sheetByName(top);
    if(s){
      window.dispatchEvent(new CustomEvent('hub:open-sheets', {detail: {name: s.name, profile: appState.curProfile || 'sdxl'}}));
      return;
    }
    toast(t('prompt.assist.sheetNoLora'), 2600);
    return;
  }
  if(/[*?]/.test(tk.name)){ toast(t('prompt.assist.openFolderWildcardsTreePrompts')); return; }
  if(tokExists(tk)){ openPromptItem(tk.type, tk.name); return; }
  createPromptItem(tk.type, tk.name, {switchMode: true, toastNew: true});
}
export const wcPeekCache = new Map();
async function peekText(tk){
  if(tk.type === 'dict'){ const e = pm.dict.find(x => x.name === tk.name); return e ? (e.content || t('common.emptyParen')) : null; }
  if(tk.type === 'sheet'){ const r = resolveSheet(tk.name); return r.outfit ? (r.outfit.content || r.sheet.lora) : r.sheet ? (r.sheet.lora || t('common.emptyParen')) : null; }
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
  const label = tk.type === 'dict' ? '$' + tk.name : tk.type === 'sheet' ? '%' + tk.name : `__${tk.name}__`, ex = tokExists(tk);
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
