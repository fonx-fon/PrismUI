import { t } from '../core/i18n.js';
import { $, askConfirm, el, setViewHash, store, toast } from '../core/dom.js';
import { openFolder } from '../core/folders.js';
import { closePop, dictItems, loraItems, openCtxMenu, pick, wildItems, wildSampleText } from '../core/menus.js';
import { appState } from '../core/state.js';
import { attachTokenNav, wcPeekCache } from '../prompt/assist.js';
import { escHtml, maskComments, stripCommentsKeepLines, syncPromptHl, toggleSmartComment } from '../prompt/highlight.js';
import { applyPreset, loadPresets, prExcerpt, presets, renderPresetEditor, showPanel } from '../prompt/presets.js';
import { DICT_MAX_DEPTH, dictAncestors, dictCat, dictChildren, dictDepth, dictLeaf, dictNames, dictParentOf, globRe, insertAt, loadSozai, loraByStem, makeEditor, refsOf, sz, thumbUrl, wildExists, wildNames } from '../prompt/sozai-core.js';
import { openDetail } from '../studio/detail.js';
import { save } from '../studio/form.js';
import { LORA_RE, browsers, renderChips } from '../studio/models.js';
import { glLoad } from './gallery.js';
import { openModelsView } from './models-mgr.js';

// ---------- モード切り替え ----------
export function setMode(m, opts = null){
  if(m === 'llm' && !appState.llmAdvanced) m = 'gen';   // LLM タブは詳細設定がオンのときだけ
  const eff = m === 'dl' ? 'models' : m;
  for(const b of $('modeTabs').querySelectorAll('button[data-mode]')) b.classList.toggle('on', b.dataset.mode === eff);
  document.body.classList.toggle('mode-prompts', eff === 'prompts'); $('promptsView').hidden = eff !== 'prompts';
  document.body.classList.toggle('mode-gallery', eff === 'gallery'); $('gallery').hidden = eff !== 'gallery';
  document.body.classList.toggle('mode-models', eff === 'models'); $('modelsView').hidden = eff !== 'models';
  document.body.classList.toggle('mode-sheets', eff === 'sheets'); $('sheetsView').hidden = eff !== 'sheets';
  document.body.classList.toggle('mode-llm', eff === 'llm'); $('llmView').hidden = eff !== 'llm';
  restoringLlm = false;   // 自分で画面を選んだら、読み込み直し前の LLM 画面には戻さない
  // モデル管理はサブタブまで書くので、openModelsView の中（setModelsSub）で書く
  if(eff !== 'models') setViewHash(eff === 'gen' ? '' : eff);
  window.dispatchEvent(new CustomEvent('modechange', {detail: eff}));
  if(eff === 'models') openModelsView(m === 'dl' ? 'dl' : (opts?.sub ?? null), opts?.target ?? null);
  if(eff === 'prompts'){ renderSzTree(); if(!appState.szSel) renderSzEmpty(); }
  if(eff === 'gallery') glLoad(true);
}

// 読み込み直したとき、URL の # に書いておいた画面を開く（どの画面も初期化が済んでから呼ぶ）
let restoringLlm = false;
export function restoreModeFromUrl(){
  const [m, sub] = location.hash.slice(1).split('/');
  const known = [...$('modeTabs').querySelectorAll('button[data-mode]')].some(b => b.dataset.mode === m);
  if(!known || m === 'gen'){ setViewHash(''); return; }
  // LLM タブを出すかどうかはサーバーの状態を最初に受け取るまでわからないので、受け取ってから開く（finishLlmRestore）
  if(m === 'llm'){ restoringLlm = true; return; }
  setMode(m, m === 'models' ? {sub: sub === 'dl' ? 'dl' : 'list'} : null);
}
// サーバーの状態を最初に受け取ったあとに呼ぶ。LLM タブが出せないなら、スタジオのまま # を消す
export function finishLlmRestore(){
  if(!restoringLlm) return;
  restoringLlm = false;
  if(appState.llmEnabled && appState.llmAdvanced) setMode('llm');
  else setViewHash('');
}

// ---------- 素材タブ ----------
let szFilter = 'all';
let szLeaveWarned = null, szEd = null;
const szClosed = new Set(store.get('szClosed', []));

function szCopyText(text, label){
  navigator.clipboard?.writeText(text).then(
    () => toast(t('sozai.copied', {text: label || text}), 1400),
    () => toast(t('sozai.couldnTCopy'), 2000)
  );
}
function szInsertToStudio(token){
  insertAt($('pos'), token, true);
  renderChips(); syncPromptHl(); save();
  toast(t('sozai.insertedIntoStudioPositivePrompt', {token}), 1800);
}
function szCountWildLines(text){
  return stripCommentsKeepLines(text).split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#')).length;
}
export function szPromptStatText(text){
  const body = maskComments(text).trim();
  const chars = text.length;
  const tags = body ? body.split(',').map(s => s.trim()).filter(Boolean).length : 0;
  return t('sozai.charsTags', {chars, tags});
}
function szShowHelpPop(anchor){
  const box = el('div', 'sz-help-pop');
  box.append(el('b', null, t('sozai.syntaxColorsShortcuts')));
  const rows = [
    ['tk-l', t('sozai.loraNameWeight'), t('sozai.loraTag')],
    ['tk-d', t('sozai.name'), t('sozai.expandsDictionaryEntry')],
    ['tk-d', t('sozai.nameChild'), t('sozai.expandsDictionaryChild')],
    ['tk-d', t('sozai.namePick'), t('sozai.expandsDictionaryPick')],
    ['tk-w', t('sozai.name2'), t('sozai.expandsRandomLineWildcard')],
    ['tk-v', '{a|b|c}', t('sozai.expandsRandomChoice')],
    ['tk-c', '// … / /* … */', t('sozai.disabledNotesToggleCtrl')],
  ];
  for(const [cls, code, desc] of rows){
    const r = el('div', 'sz-help-row');
    r.append(el('code', cls, code), el('span', null, desc));
    box.append(r);
  }
  const foot = el('div', 'hint');
  foot.style.marginTop = '4px';
  foot.textContent = t('sozai.ctrlWeightAutocompleteCtrlClick');
  box.append(foot);
  showPanel(anchor, box, 340);
}

function openSzNewMenu(anchor){
  closePop();
  const menu = el('div', 'sz-newmenu');
  menu.setAttribute('role', 'menu');
  const items = [
    {type: 'preset', ico: 'P', cls: 'p', title: t('sozai.presets')},
    {type: 'dict', ico: '$', cls: 'd', title: t('sozai.dictionary')},
    {type: 'wild', ico: '__', cls: 'w', title: t('sozai.wildcards')},
  ];
  for(const it of items){
    const btn = el('button', 'sz-nm-item'); btn.type = 'button'; btn.setAttribute('role', 'menuitem');
    const ico = el('span', 'sz-nm-ico ' + it.cls, it.ico);
    const tx = el('span', 'sz-nm-txt');
    tx.append(el('b', null, it.title));
    btn.append(ico, tx);
    btn.onclick = () => { closePop(); trySelect({type: it.type, name: '', isNew: true}); };
    menu.append(btn);
  }
  document.body.append(menu);
  appState.popEl = menu;
  const r = anchor.getBoundingClientRect();
  const mr = menu.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(r.left, innerWidth - mr.width - 8)) + 'px';
  const top = r.bottom + 6;
  menu.style.top = (top + mr.height > innerHeight - 8 ? Math.max(8, r.top - mr.height - 6) : top) + 'px';
  const onEsc = e => {
    if(!appState.popEl || appState.popEl !== menu){ document.removeEventListener('keydown', onEsc); return; }
    if(e.key === 'Escape'){ closePop(); document.removeEventListener('keydown', onEsc); }
  };
  document.addEventListener('keydown', onEsc);
}

// ---------- 一覧の右クリックメニュー（開かずに挿入・コピー・複製・削除） ----------
const szTok = (type, name) => type === 'dict' ? '$' + name : `__${name}__`;
const wildUrl = name => '/api/wildcards/' + name.split('/').map(encodeURIComponent).join('/');
const dictUrl = name => '/api/dict/' + name.split('/').map(encodeURIComponent).join('/');
// 辞書の削除の確認文。親を消すと子・孫も消える
const dictDeleteMsg = name => t('sozai.deleteCanTUndone', {label: '$' + name}) + (dictChildren(name).length ? '\n' + t('sozai.childrenAlsoDeleted') : '');
// 消したものかその子孫を開いていたか
const isSelUnder = (type, name) => appState.szSel?.type === type && (appState.szSel.name === name || (type === 'dict' && appState.szSel.name?.startsWith(name + '/')));
// 新しい辞書の子を作る（親の名前を固定して、自分の段だけを入力する）
export const newDictChild = parent => trySelect({type: 'dict', name: '', isNew: true, parent});
// まだない辞書・ワイルドカードを作る画面を開く。$親/子 で親（祖先）がなければ、ない中でいちばん上の段から作る。
// 3 段を超える名前は保存できないので開かない
export function createSozai(type, name, {switchMode = false, toastNew = false} = {}){
  if(type === 'dict' && dictDepth(name) > DICT_MAX_DEPTH){ toast(t('sozai.dictTooDeepCreate', {name: '$' + name}), 3500); return false; }
  const missing = type === 'dict' ? dictAncestors(name).find(a => !dictNames().has(a)) : null;
  if(switchMode) setMode('prompts');
  if(!trySelect({type, name: '', isNew: true, newName: missing || name})) return false;
  if(missing) toast(t('prompt.assist.parentFirst', {name: '$' + missing}), 2500);
  else if(toastNew) toast((type === 'dict' ? `$${name}` : `__${name}__`) + t('prompt.assist.doesnTExistYetCreating'), 2500);
  return true;
}

async function szDeleteItem(type, name){
  const isP = type === 'preset', isD = type === 'dict';
  const ok = await askConfirm({
    title: isP ? t('prompt.presets.deletePreset') : isD ? t('sozai.deleteDictionaryEntry') : t('sozai.deleteWildcard'),
    message: isP ? t('prompt.presets.deletePresetCanTUndone', {name}) : isD ? dictDeleteMsg(name) : t('sozai.deleteCanTUndone', {label: szTok(type, name)}),
    okLabel: t('common.deleteAction'),
  });
  if(!ok) return;
  const url = isP ? '/api/presets/' + encodeURIComponent(name) : isD ? dictUrl(name) : wildUrl(name);
  const r = await fetch(url, {method: 'DELETE'}).catch(() => null);
  if(!r?.ok){ toast(t('sozai.ctx.deleteFailed'), 4000); return; }
  // 開いているもの（辞書ならその子孫も）を消したときは一覧の最初の画面に戻す。別のものを編集中ならそのまま
  const wasOpen = isSelUnder(type, name);
  if(wasOpen){ appState.szDirty = false; appState.szSel = null; }
  if(isP) await loadPresets(); else { wcPeekCache.clear(); await loadSozai(); }
  renderSzTree();
  if(!appState.szSel) renderSzEmpty();
  toast(t('sozai.deleted'), 1200);
}

async function szDuplicateItem(type, item){
  let seed;
  if(type === 'preset') seed = {name: item.name + t('prompt.presets.copy'), positive: item.positive || '', negative: item.negative || '', thumb: item.thumb || ''};
  else if(type === 'dict') seed = {name: item.name + '_copy', category: item.category || '', content: item.content || '', memo: item.memo || ''};
  else {
    let d = null;
    try{ d = await (await fetch(wildUrl(item.name))).json(); }catch{}
    if(!d){ toast(t('sozai.notFound'), 2000); return; }
    seed = {name: item.name + '_copy', raw: d.raw ?? (d.lines || []).join('\n'), editable: true};
  }
  trySelect({type, name: '', isNew: true, seed});
}

function szItemCtx(e, type, item){
  e.preventDefault();
  const open = () => trySelect({type, name: item.name});
  let items;
  if(type === 'preset'){
    items = [
      {label: t('sozai.useStudio'), action: () => { applyPreset(item); setMode('gen'); }},
      {label: t('sozai.ctx.open'), action: open},
      {label: t('common.duplicate'), action: () => szDuplicateItem(type, item)},
      {sep: true},
      {label: t('common.delete'), cls: 'danger', action: () => szDeleteItem(type, item.name)},
    ];
  } else {
    const tok = szTok(type, item.name), ro = type === 'wild' && item.editable === false;
    items = [
      {label: t('sozai.insertIntoStudio'), sub: tok, action: () => szInsertToStudio(tok)},
      {label: t('sozai.copyToken', {tok}), action: () => szCopyText(tok)},
      {label: t('sozai.ctx.open'), action: open},
      type === 'dict' && dictDepth(item.name) < DICT_MAX_DEPTH ? {label: t('sozai.addChild'), action: () => newDictChild(item.name)} : null,
      {label: t('common.duplicate'), action: () => szDuplicateItem(type, item)},
      {sep: true},
      {label: t('common.delete'), cls: 'danger', disabled: ro, sub: ro ? t('sozai.ctx.yamlReadOnly') : '', action: () => szDeleteItem(type, item.name)},
    ];
  }
  openCtxMenu(e.clientX, e.clientY, items);
}

export function renderSzEmpty(){
  $('promptsView').classList.add('is-empty');
  const M = $('szMain'); M.innerHTML = '';
  $('szRight').innerHTML = '';
  const dash = el('div', 'sz-dash');

  const head = el('div', 'sz-dash-head');
  const hLeft = el('div');
  hLeft.append(el('h2', null, t('sozai.prompts')));
  const stats = el('div', 'sz-dash-stats');
  for(const [lbl, cnt] of [[t('sozai.presets'), presets.length], [t('sozai.dictionary'), sz.dict.length], [t('sozai.wildcards'), sz.wildcards.length]]){
    const p = el('div', 'sz-stat-pill');
    p.append(el('b', 'num', String(cnt)), document.createTextNode(lbl));
    stats.append(p);
  }
  head.append(hLeft, stats);
  dash.append(head);

  const secNew = el('div', 'sz-dash-sec');
  secNew.append(el('h3', null, t('sozai.createNew')));
  const cg = el('div', 'sz-create-grid');
  const cards = [
    {type: 'preset', ico: 'P', cls: 'p', title: t('sozai.createPreset')},
    {type: 'dict', ico: '$', cls: 'd', title: t('sozai.addDictionaryEntry')},
    {type: 'wild', ico: '__', cls: 'w', title: t('sozai.addWildcard')},
  ];
  for(const c of cards){
    const btn = el('button', 'sz-ccard ' + c.cls); btn.type = 'button';
    const top = el('div', 'sz-ccard-top');
    top.append(el('span', 'sz-nm-ico ' + c.cls, c.ico), el('b', null, c.title));
    btn.append(top);
    btn.onclick = () => trySelect({type: c.type, name: '', isNew: true});
    cg.append(btn);
  }
  secNew.append(cg);
  dash.append(secNew);

  if(presets.length){
    const secPr = el('div', 'sz-dash-sec');
    secPr.append(el('h3', null, t('sozai.presets2', {n: presets.length})));
    const pg = el('div', 'sz-pr-grid');
    for(const pr of presets.slice(0, 8)){
      const card = el('div', 'sz-pr-card');
      if(pr.thumb){
        const im = el('img'); im.src = pr.thumb; im.loading = 'lazy';
        im.onerror = () => im.replaceWith(el('div', 'ph', t('common.none')));
        card.append(im);
      } else {
        card.append(el('div', 'ph', 'P'));
      }
      const meta = el('div', 'sz-pr-meta');
      meta.append(el('b', null, pr.name), el('small', null, prExcerpt(pr)));
      const acts = el('div', 'sz-pr-acts');
      const bUse = el('button', null, t('sozai.useStudio')); bUse.type = 'button';
      bUse.onclick = e => { e.stopPropagation(); applyPreset(pr); setMode('gen'); };
      acts.append(bUse);
      meta.append(acts);
      card.append(meta);
      card.onclick = () => trySelect({type: 'preset', name: pr.name});
      card.oncontextmenu = e => szItemCtx(e, 'preset', pr);
      pg.append(card);
    }
    secPr.append(pg);
    dash.append(secPr);
  }

  if(sz.dict.length || sz.wildcards.length){
    const secQ = el('div', 'sz-dash-sec');
    secQ.append(el('h3', null, t('sozai.dictionaryEntriesWildcards')));
    const chips = el('div', 'sz-quick-chips');
    for(const e of sz.dict.slice(0, 12)){
      const b = el('button', 'sz-qchip d'); b.type = 'button';
      b.append(document.createTextNode('$' + e.name));
      if(e.memo || e.category) b.append(el('small', null, e.memo || e.category));
      b.onclick = () => trySelect({type: 'dict', name: e.name});
      b.oncontextmenu = ev => szItemCtx(ev, 'dict', e);
      chips.append(b);
    }
    for(const w of sz.wildcards.slice(0, 12)){
      const b = el('button', 'sz-qchip w'); b.type = 'button';
      b.append(document.createTextNode(`__${w.name}__`));
      const smp = wildSampleText(w, 2);
      if(smp) b.append(el('small', null, smp));
      b.onclick = () => trySelect({type: 'wild', name: w.name});
      b.oncontextmenu = ev => szItemCtx(ev, 'wild', w);
      chips.append(b);
    }
    secQ.append(chips);
    dash.append(secQ);
  }

  M.append(dash);
}

export function trySelect(sel){
  if(appState.szDirty && szLeaveWarned !== JSON.stringify(sel)){
    szLeaveWarned = JSON.stringify(sel);
    toast(t('sozai.youHaveUnsavedChangesClick'), 3500);
    return false;
  }
  szLeaveWarned = null; appState.szDirty = false; appState.szSel = sel;
  renderSzTree();
  if(!sel) renderSzEmpty();
  else renderSzEditor();
  return true;
}
export function openSozai(type, name){ setMode('prompts'); trySelect({type, name}); }

export function renderSzTree(){
  const T = $('szTree'), w = $('szQ').value.trim().toLowerCase();
  T.innerHTML = '';
  const hitP = presets.filter(p => !w || (p.name + ' ' + p.positive + ' ' + p.negative).toLowerCase().includes(w));
  const hitD = sz.dict.filter(e => !w || (e.name + ' ' + e.content + ' ' + (e.memo || '') + ' ' + dictCat(e)).toLowerCase().includes(w));
  const hitW = sz.wildcards.filter(x => !w || (x.name + ' ' + (x.samples || []).join(' ')).toLowerCase().includes(w));

  $('szCntPr').textContent = hitP.length;
  $('szCntDict').textContent = hitD.length;
  $('szCntWild').textContent = hitW.length;
  $('szCntAll').textContent = hitP.length + hitD.length + hitW.length;
  for(const b of $('szFilter').querySelectorAll('button[data-flt]')){
    b.setAttribute('aria-pressed', String(b.dataset.flt === szFilter));
  }

  const addSecHead = (title, dotCls, count, type) => {
    const row = el('div', 'szg-row');
    const g = el('div', 'szg');
    g.append(el('span', 'szg-dot ' + dotCls), document.createTextNode(title), el('span', 'szg-cnt', String(count)));
    const add = el('button', 'szg-add', t('sozai.text')); add.type = 'button'; add.title = t('sozai.new', {title});
    add.onclick = () => trySelect({type, name: '', isNew: true});
    row.append(g, add);
    T.append(row);
  };

  const addGroupNode = (label, count, closed, onclick, pad = 8) => {
    const n = el('div', 'szn is-grp');
    n.style.paddingLeft = pad + 'px';
    n.append(el('span', 'tw', closed ? '▸' : '▾'));
    const body = el('div', 'szn-body');
    const top = el('div', 'szn-top');
    top.append(el('span', 'k', label), el('span', 'n', String(count)));
    body.append(top);
    n.append(body);
    n.onclick = onclick;
    T.append(n);
    return n;
  };

  if(szFilter === 'all' || szFilter === 'preset'){
    addSecHead(t('sozai.presets'), 'p', hitP.length, 'preset');
    for(const pr of hitP){
      const isSel = appState.szSel?.type === 'preset' && appState.szSel.name === pr.name;
      const n = el('div', 'szn t-preset' + (isSel ? ' sel' : ''));
      if(pr.thumb){
        const im = el('img', 'sz-th'); im.src = pr.thumb; im.loading = 'lazy';
        im.onerror = () => im.replaceWith(el('div', 'sz-th ph', 'P'));
        n.append(im);
      } else {
        n.append(el('div', 'sz-th ph', 'P'));
      }
      const body = el('div', 'szn-body');
      const top = el('div', 'szn-top');
      top.append(el('span', 'k', pr.name));
      body.append(top, el('span', 'sub', prExcerpt(pr)));
      n.append(body);
      n.onclick = () => trySelect({type: 'preset', name: pr.name});
      n.oncontextmenu = e => szItemCtx(e, 'preset', pr);
      T.append(n);
    }
    if(!hitP.length) T.append(el('div', 'szn-hint', w ? t('sozai.noMatches') : t('sozai.nothingYetSaveStudioCtrl')));
  }

  if(szFilter === 'all' || szFilter === 'dict'){
    addSecHead(t('sozai.dictionary'), 'd', hitD.length, 'dict');
    // 親子: 一番上の親の分類のグループの中に、親の下へ子・孫を入れ子で並べる。
    // 絞り込み中は、当たったものの親も（つながりが分かるように）出す
    const shown = new Set(hitD.map(e => e.name));
    if(w) for(const e of hitD) for(const a of dictAncestors(e.name)) shown.add(a);
    const byName = new Map(sz.dict.map(e => [e.name, e]));
    const tops = [...shown].filter(n => !n.includes('/') && byName.has(n)).map(n => byName.get(n));
    const cats = {}; for(const e of tops) (cats[dictCat(e) || t('sozai.uncategorized')] ??= []).push(e);
    const kids = name => dictChildren(name).filter(e => shown.has(e.name)).sort((a, b) => a.name.localeCompare(b.name, 'ja'));
    const countIn = e => 1 + kids(e.name).reduce((s, c) => s + countIn(c), 0);
    const addDictNode = (e, depth) => {
      const isSel = appState.szSel?.type === 'dict' && appState.szSel.name === e.name;
      const ch = kids(e.name), key = 'dp:' + e.name, closed = ch.length && szClosed.has(key) && !w;
      const n = el('div', 'szn t-dict' + (isSel ? ' sel' : ''));
      n.style.paddingLeft = (8 + 14 * (depth - 1)) + 'px';
      const tw = el('span', 'tw', ch.length ? (closed ? '▸' : '▾') : '');
      if(ch.length) tw.onclick = ev => { ev.stopPropagation(); closed ? szClosed.delete(key) : szClosed.add(key); store.set('szClosed', [...szClosed]); renderSzTree(); };
      n.append(tw);
      const body = el('div', 'szn-body');
      const top = el('div', 'szn-top');
      const k = el('span', 'k');
      k.append(el('span', 'sym-d', depth > 1 ? '/' : '$'), document.createTextNode(dictLeaf(e.name)));
      top.append(k);
      if(!(e.content || '').trim() && dictChildren(e.name).length){ const b = el('span', 'sz-empty-badge', t('sozai.emptyParent')); b.title = t('sozai.emptyParentTip'); top.append(b); }
      if(dictDepth(e.name) < DICT_MAX_DEPTH){
        const add = el('button', 'szn-add', '＋'); add.type = 'button'; add.title = t('sozai.addChild');
        add.onclick = ev => { ev.stopPropagation(); newDictChild(e.name); };
        top.append(add);
      }
      body.append(top);
      const subTxt = (e.memo || e.content || '').replace(/\s+/g, ' ').trim();
      if(subTxt) body.append(el('span', 'sub', subTxt));
      n.append(body);
      n.title = `$${e.name}\n${e.memo ? e.memo + '\n' : ''}${e.content || ''}`;
      n.onclick = () => trySelect({type: 'dict', name: e.name});
      n.oncontextmenu = ev => szItemCtx(ev, 'dict', e);
      T.append(n);
      if(!closed) for(const c of ch) addDictNode(c, depth + 1);
    };
    for(const c of Object.keys(cats).sort((a, b) => a.localeCompare(b, 'ja'))){
      const key = 'd:' + c, closed = szClosed.has(key) && !w;
      addGroupNode(c, cats[c].reduce((s, e) => s + countIn(e), 0), closed, () => { closed ? szClosed.delete(key) : szClosed.add(key); store.set('szClosed', [...szClosed]); renderSzTree(); });
      if(!closed) for(const e of cats[c].sort((a, b) => a.name.localeCompare(b.name, 'ja'))) addDictNode(e, 1);
    }
    if(!hitD.length) T.append(el('div', 'szn-hint', w ? t('sozai.noMatches') : t('sozai.nothingYet')));
  }

  if(szFilter === 'all' || szFilter === 'wild'){
    addSecHead(t('sozai.wildcards'), 'w', hitW.length, 'wild');
    T.append(wildFolderRow());
    // フォルダは辞書の親子と同じやり方で入れ子に並べる（段の数に上限はない）。各フォルダの中は、項目が先・サブフォルダが後
    const root = {dirs: new Map(), items: []};
    for(const x of hitW){
      let node = root;
      for(const seg of x.name.split('/').slice(0, -1)){
        if(!node.dirs.has(seg)) node.dirs.set(seg, {dirs: new Map(), items: []});
        node = node.dirs.get(seg);
      }
      node.items.push(x);
    }
    const countW = node => node.items.length + [...node.dirs.values()].reduce((a, d) => a + countW(d), 0);
    const addWildNode = (x, pad) => {
      const isSel = appState.szSel?.type === 'wild' && appState.szSel.name === x.name;
      const n = el('div', 'szn t-wild' + (isSel ? ' sel' : ''));
      n.style.paddingLeft = pad + 'px';
      const body = el('div', 'szn-body');
      const top = el('div', 'szn-top');
      const k = el('span', 'k');
      k.append(el('span', 'sym-w', '__'), document.createTextNode(x.name.split('/').pop()), el('span', 'sym-w', '__'));
      top.append(k, el('span', 'n', String(x.count)));
      body.append(top);
      const smp = wildSampleText(x, 3);
      if(smp) body.append(el('span', 'sub', smp));
      n.append(body);
      n.title = t('sozai.options', {name: x.name, count: x.count}) + (smp ? '\n' + (x.samples || []).join(' / ') : '');
      n.onclick = () => trySelect({type: 'wild', name: x.name});
      n.oncontextmenu = e => szItemCtx(e, 'wild', x);
      T.append(n);
    };
    const addWildDir = (node, path, depth) => {
      for(const x of node.items) addWildNode(x, depth ? 8 + 14 * depth : 10);
      for(const seg of [...node.dirs.keys()].sort()){
        const d = node.dirs.get(seg), full = path ? path + '/' + seg : seg;
        const key = 'w:' + full, closed = szClosed.has(key) && !w;
        addGroupNode(seg + '/', countW(d), closed, () => { closed ? szClosed.delete(key) : szClosed.add(key); store.set('szClosed', [...szClosed]); renderSzTree(); }, 8 + 14 * depth);
        if(!closed) addWildDir(d, full, depth + 1);
      }
    };
    addWildDir(root, '', 0);
    if(!hitW.length) T.append(el('div', 'szn-hint', w ? t('sozai.noMatches') : (sz.dir_ok === false ? t('sozai.folderNotFoundSettings') : t('sozai.nothingYet'))));
  }
}

// ワイルドカードのフォルダ：場所を見せ、エクスプローラーで開く・設定で変える
function wildFolderRow(){
  const row = el('div', 'szw-dir' + (sz.dir_ok === false ? ' ng' : ''));
  // 長いパスは頭を省いて末尾（フォルダ名）を見せる
  const p = el('span', 'path'); p.title = sz.wildcards_dir || '';
  const b = document.createElement('bdi'); b.dir = 'ltr'; b.textContent = sz.wildcards_dir || ''; p.append(b);
  const open = el('button', 'ghost', t('folder.open')); open.type = 'button';
  open.onclick = () => openFolder('wildcards');
  const chg = el('button', 'ghost', t('folder.change')); chg.type = 'button';
  chg.onclick = () => window.dispatchEvent(new CustomEvent('hub:open-settings', {detail: {tab: 'profiles', focus: 'c_wc'}}));
  row.append(p, open, chg);
  return row;
}

export function buildSzCard({kind, title, ed, ro = false, sepComma = true, gutter = false, statFn, onCleanWild}){
  const card = el('div', 'sz-card ' + kind);
  const head = el('div', 'sz-card-head');
  const ttl = el('span', 'sz-card-title');
  ttl.append(el('span', 'sz-dot'), document.createTextNode(title));
  const stat = el('span', 'sz-card-stat');
  const updStat = () => { stat.textContent = statFn ? statFn(ed.value) : ''; };
  head.append(ttl, stat);

  const tools = el('div', 'sz-card-tools');
  if(!ro){
    const mk = (tt, f) => { const b = el('button', 'ghost', tt); b.type = 'button'; b.dataset.popbtn = '1'; b.onclick = () => f(b); tools.append(b); };
    mk(t('sozai.lora'), b => pick(b, loraItems(), it => insertAt(ed.ta, it.value, sepComma), {placeholder: t('sozai.pickLoRAInsertsTagTrigger'), empty: t('sozai.noLoRAs')}));
    mk(t('sozai.dict'), b => pick(b, dictItems(), it => insertAt(ed.ta, it.value, sepComma)));
    mk(t('sozai.wc'), b => pick(b, wildItems(), it => insertAt(ed.ta, it.value, sepComma)));
    const bCmt = el('button', 'ghost', t('sozai.disable')); bCmt.type = 'button'; bCmt.title = t('sozai.disableLinesSelectionToggleComment');
    bCmt.onmousedown = e => e.preventDefault(); bCmt.onclick = () => toggleSmartComment(ed.ta); tools.append(bCmt);
    if(onCleanWild){
      const bCln = el('button', 'ghost', t('sozai.tidy')); bCln.type = 'button'; bCln.title = t('sozai.removeEmptyLinesDuplicateOptions');
      bCln.onclick = onCleanWild; tools.append(bCln);
    }
  }
  const bHelp = el('button', 'ghost sz-help-btn', '?'); bHelp.type = 'button'; bHelp.dataset.popbtn = '1'; bHelp.title = t('sozai.syntaxColorsShortcuts2');
  bHelp.onclick = () => szShowHelpPop(bHelp);
  tools.append(bHelp);
  head.append(tools);
  card.append(head);

  const body = el('div', 'sz-card-body');
  let gut = null;
  if(gutter){
    gut = el('div', 'sz-gutter'); gut.setAttribute('aria-hidden', 'true');
    body.append(gut);
  }
  body.append(ed.el);
  card.append(body);

  const updGutter = () => {
    if(!gut) return;
    const n = Math.max(1, ed.ta.value.split('\n').length);
    const arr = [];
    for(let i = 1; i <= n; i++) arr.push(i);
    gut.textContent = arr.join('\n') + '\n';
    gut.scrollTop = ed.ta.scrollTop;
  };
  if(gut){
    ed.ta.addEventListener('scroll', () => { gut.scrollTop = ed.ta.scrollTop; });
  }
  ed.ta.addEventListener('input', () => { updStat(); updGutter(); });

  const foot = el('div', 'sz-card-foot');
  const th = el('div', 'tokhint'); th.hidden = true;
  const keys = el('div', 'sz-foot-keys');
  const kItem = (kbds, label) => {
    const sp = el('span');
    kbds.forEach((k, i) => { if(i) sp.append(' '); sp.append(el('kbd', null, k)); });
    if(kbds.length) sp.append(' ');
    sp.append(label);
    return sp;
  };
  keys.append(
    gutter ? kItem([], t('sozai.n1Line1Option')) : kItem(['Ctrl+↑↓'], t('sozai.weight')),
    kItem(['Ctrl+/'], t('sozai.disable2')),
    kItem(['$', '__'], t('sozai.autocomplete')),
    kItem(['Ctrl+S'], t('common.save')),
  );
  foot.append(th, keys);
  card.append(foot);
  attachTokenNav(ed.ta, th);

  return {card, updStat, updGutter};
}

export async function renderSzEditor(){
  const M = $('szMain'); M.innerHTML = '';
  if(!appState.szSel){ renderSzEmpty(); return; }
  $('promptsView').classList.remove('is-empty');
  if(appState.szSel.type === 'preset') return renderPresetEditor();
  const isD = appState.szSel.type === 'dict';
  let data;
  if(isD) data = appState.szSel.isNew ? (appState.szSel.seed || {name: appState.szSel.newName || '', category: '', content: '', memo: ''}) : sz.dict.find(e => e.name === appState.szSel.name);
  else if(appState.szSel.isNew) data = appState.szSel.seed || {name: appState.szSel.newName || '', lines: [], raw: '', editable: true};
  else { try{ data = await (await fetch('/api/wildcards/' + appState.szSel.name.split('/').map(encodeURIComponent).join('/'))).json(); }catch{ data = null; } }
  if(!data){ M.append(el('div', 'szempty', t('sozai.notFound'))); return; }
  const ro = !isD && data.editable === false;
  // 辞書の子: 親の名前は固定で、自分の段（最後の / のあと）だけを入力する
  let dParent = '';
  if(isD){
    const full = appState.szSel.isNew && appState.szSel.parent ? appState.szSel.parent + '/' + (data.name || '') : (data.name || '');
    dParent = dictParentOf(full);
    data = {...data, name: dictLeaf(full)};
  }
  const fullName = leaf => dParent ? dParent + '/' + leaf : leaf;

  const head = el('div', 'szhead');
  const bBack = el('button', 'sz-back', '←'); bBack.type = 'button'; bBack.title = t('sozai.backOverview');
  bBack.onclick = () => trySelect(null);
  head.append(bBack, el('span', 'pill ' + (isD ? 'd' : 'w'), isD ? t('sozai.dictionary') : t('sozai.wildcards')));

  const nwrap = el('div', 'sz-namewrap ' + (isD ? 't-dict' : 't-wild') + (ro ? ' ro' : ''));
  nwrap.append(el('span', 'sz-affix', isD ? '$' : '__'));
  if(dParent) nwrap.append(el('span', 'sz-parent', dParent + '/'));
  const nm = el('input', 'nmin');
  nm.value = data.name || '';
  nm.placeholder = isD ? (dParent ? t('sozai.nameChildEG') : t('sozai.nameEGQuality')) : t('sozai.nameSeparateFolders');
  nm.disabled = ro;
  // 辞書の名前の欄では / を受け付けない（子は親から作る。親がない子はそれ自体が親）
  if(isD) nm.addEventListener('input', () => { if(nm.value.includes('/')){ const p = nm.selectionStart - 1; nm.value = nm.value.replace(/\//g, ''); nm.setSelectionRange(p, p); } });
  nwrap.append(nm);
  if(!isD) nwrap.append(el('span', 'sz-affix', '__'));
  head.append(nwrap);

  const dirtyPill = el('span', 'sz-dirty', t('sozai.unsaved')); dirtyPill.hidden = true;
  head.append(dirtyPill);

  const acts = el('div', 'sz-acts');
  const clean = v => v.trim().replace(isD ? /^\$/ : /^__|__$/g, '').replace(/^__|__$/g, '');
  const curToken = () => { const n = clean(nm.value); return n ? (isD ? '$' + fullName(n) : `__${n}__`) : ''; };

  const bIns = el('button', null, t('sozai.insertIntoStudio')); bIns.type = 'button'; bIns.title = t('sozai.insertsEndStudioPositivePrompt');
  const bCp = el('button', null, t('common.copy')); bCp.type = 'button'; bCp.onmouseenter = () => { const tk = curToken(); bCp.title = tk ? t('sozai.copyToken', {tok: tk}) : ''; };
  const bDup = el('button', null, t('common.duplicate')); bDup.type = 'button';
  const bDel = el('button', 'danger', t('common.delete')); bDel.type = 'button';
  const bSave = el('button', 'go'); bSave.type = 'button'; bSave.append(t('common.save'), ' ', el('kbd', null, 'Ctrl+S'));
  if(appState.szSel.isNew){ bDup.disabled = bDel.disabled = bIns.disabled = bCp.disabled = true; }
  if(ro) bSave.disabled = bDel.disabled = true;
  acts.append(bIns, bCp, bDup, bDel, bSave);
  head.append(acts);
  M.append(head);

  let cat = null, memo = null;
  if(isD){
    const mbar = el('div', 'sz-meta-bar');
    const fCat = el('div', 'sz-field');
    cat = el('input'); cat.placeholder = t('sozai.characterOutfit'); cat.setAttribute('list', 'catList');
    if(dParent){
      // 子・孫は分類を持たない。一番上の親の分類を見せるだけ
      cat.value = dictCat({name: fullName('_')}); cat.disabled = true; cat.placeholder = t('sozai.uncategorized');
      fCat.append(el('label', null, t('sozai.categorySameAsParent')), cat);
    } else {
      cat.value = data.category || '';
      fCat.append(el('label', null, t('common.category')), cat);
    }
    const fMemo = el('div', 'sz-field');
    memo = el('input'); memo.value = data.memo || ''; memo.placeholder = t('common.note');
    fMemo.append(el('label', null, t('common.note')), memo);
    mbar.append(fCat, fMemo);
    M.append(mbar);
    // 子を開いたときは、祖先から入る中身を上に小さく出す
    if(dParent){
      const box = el('div', 'sz-ancestors');
      box.append(el('b', null, t('sozai.fromParent')));
      for(const a of [...dictAncestors(dParent), dParent]){
        const row = el('div', 'row'), c = (sz.dict.find(x => x.name === a)?.content || '').replace(/\s+/g, ' ').trim();
        row.append(el('code', 'tk-d', '$' + a), document.createTextNode('  '), el('code', null, c || t('sozai.emptyParent')));
        box.append(row);
      }
      M.append(box);
    }
  } else if(ro){
    const ban = el('div', 'sz-ro-banner');
    ban.append(el('span', null, t('sozai.wildcardComesYamlSoS', {file: data.file || ''})));
    const bRoDup = el('button', null, t('sozai.duplicateAsTxtEdit')); bRoDup.type = 'button';
    bRoDup.onclick = () => bDup.click();
    ban.append(bRoDup);
    M.append(ban);
  }

  szEd = makeEditor(false, {sepComma: isD});
  const stack = el('div', 'sz-edstack');
  const cleanWild = () => {
    const rawLines = szEd.value.split('\n');
    const seen = new Set(), out = [];
    let removed = 0;
    for(const ln of rawLines){
      const tt = ln.trim();
      if(!tt){ removed++; continue; }
      if(tt.startsWith('//') || tt.startsWith('#')){ out.push(ln.trimEnd()); continue; }
      if(seen.has(tt)){ removed++; continue; }
      seen.add(tt);
      out.push(ln.trimEnd());
    }
    if(!removed){ toast(t('sozai.noEmptyLinesDuplicates'), 1400); return; }
    szEd.value = out.join('\n');
    szEd.ta.dispatchEvent(new Event('input'));
    toast(t('sozai.removedEmptyLinesDuplicates', {removed}), 1600);
  };
  const {card, updStat, updGutter} = buildSzCard({
    kind: isD ? 't-dict' : 't-wild',
    title: isD ? t('sozai.content') : t('sozai.optionsOnePerLine'),
    ed: szEd,
    ro,
    sepComma: isD,
    gutter: !isD,
    statFn: isD ? szPromptStatText : (v => t('sozai.options2', {v: szCountWildLines(v)})),
    onCleanWild: isD ? null : cleanWild,
  });
  stack.append(card);
  M.append(stack);

  szEd.value = isD ? (data.content || '') : (data.raw ?? (data.lines || []).join('\n'));
  szEd.ta.readOnly = ro;
  szEd.ta.placeholder = isD
    ? '1girl, masterpiece, <lora:name:0.8>, __hair_color__'
    : t('sozai.oneOptionPerLineLong');
  updStat(); updGutter();

  const markDirty = () => { appState.szDirty = true; dirtyPill.hidden = false; };
  for(const x of [nm, cat, memo].filter(Boolean)) x.addEventListener('input', markDirty);
  szEd.ta.addEventListener('input', () => {
    markDirty();
    renderSzRight(isD ? 'dict' : 'wild', appState.szSel.name, szEd.value, null, dParent);
  });

  bIns.onclick = () => { const tk = curToken(); if(tk) szInsertToStudio(tk); };
  bCp.onclick = () => { const tk = curToken(); if(tk) szCopyText(tk); };
  bSave.onclick = async () => {
    const name = isD ? fullName(clean(nm.value)) : clean(nm.value); if(!clean(nm.value)){ toast(t('sozai.enterName')); nm.focus(); return; }
    try{
      let r;
      if(isD) r = await fetch('/api/dict', {method: 'PUT', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({name, category: dParent ? '' : cat.value, content: szEd.value, memo: memo.value, old_name: appState.szSel.isNew ? null : appState.szSel.name})});
      else r = await fetch('/api/wildcards/' + name.split('/').map(encodeURIComponent).join('/'), {method: 'PUT', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({text: szEd.value, old_name: appState.szSel.isNew ? null : appState.szSel.name})});
      const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
      appState.szDirty = false; wcPeekCache.clear(); await loadSozai(); appState.szSel = {type: appState.szSel.type, name: isD ? j.name : name}; renderSzTree(); renderSzEditor(); toast(t('common.saved'), 1200);
    }catch(e){ toast(t('sozai.canTSave') + e.message, 5000); }
  };
  bDup.onclick = () => {
    const n = (isD ? fullName(clean(nm.value)) : clean(nm.value)) + '_copy';
    appState.szDirty = false;
    if(isD){
      appState.szSel = {type: 'dict', name: '', isNew: true, seed: {name: n, category: dParent ? '' : cat.value, content: szEd.value, memo: memo.value}};
    } else {
      appState.szSel = {type: 'wild', name: '', isNew: true, seed: {name: n, raw: szEd.value, editable: true}};
    }
    renderSzTree(); renderSzEditor();
  };
  bDel.onclick = async () => {
    const label = isD ? '$' + appState.szSel.name : `__${appState.szSel.name}__`;
    const ok = await askConfirm({
      title: isD ? t('sozai.deleteDictionaryEntry') : t('sozai.deleteWildcard'),
      message: isD ? dictDeleteMsg(appState.szSel.name) : t('sozai.deleteCanTUndone', {label}),
      okLabel: t('common.deleteAction'),
    });
    if(!ok) return;
    const url = isD ? dictUrl(appState.szSel.name) : wildUrl(appState.szSel.name);
    await fetch(url, {method: 'DELETE'});
    appState.szDirty = false; appState.szSel = null; await loadSozai(); renderSzTree(); renderSzEmpty(); toast(t('sozai.deleted'), 1200);
  };
  if(appState.szSel.seed){ markDirty(); }
  renderSzRight(isD ? 'dict' : 'wild', appState.szSel.name, szEd.value, null, dParent);
  if(appState.szSel.isNew) nm.focus();
}

let szPrevTimer = null;
export function renderSzRight(type, name, text, previewText, dParent = ''){
  const R = $('szRight'); R.innerHTML = '';

  const rf = refsOf(text);
  const dn = dictNames();
  const probs = [];
  // 辞書の子: 祖先の中身も入るので、展開プレビューと使っている LoRA は祖先から数える
  const ancs = type === 'dict' && dParent ? [...dictAncestors(dParent), dParent] : [];
  // つなぐのは改行（祖先の中身の末尾の // コメントが、後ろの中身を巻き込まないように）
  const ancText = ancs.map(a => sz.dict.find(x => x.name === a)?.content || '').join('\n');
  if(ancs.length && previewText == null) previewText = ancs.map(a => '$' + a).join(', ') + ', ' + text;
  for(const d of new Set(rf.dict)) if(!dn.has(d)) probs.push({msg: t('sozai.isnTDictionary', {d}), create: {type: 'dict', name: d}});
  // $親/* で親はあるのに子がない（親がないときは上で出している）
  for(const p of new Set(rf.pick)) if(dn.has(p) && !dictChildren(p).length) probs.push({msg: t('sozai.noChildrenToPick', {d: p})});
  for(const w of new Set(rf.wild)) if(!wildExists(w)) probs.push({msg: t('sozai.wildcardDoesnTExist', {w}), create: /[*?]/.test(w) ? null : {type: 'wild', name: w}});
  const loraStems = [...new Set([...maskComments(ancText + '\n' + text).matchAll(LORA_RE)].map(m => m[1].split(/[\\/]/).pop()))];
  for(const m of loraStems) if(browsers.lora.items().length && !loraByStem(m)) probs.push({msg: t('sozai.loraIsnTAvailableLocally', {m})});
  if(name && type !== 'preset'){
    const self = (type === 'dict' ? 'd:' : 'w:') + name;
    // $親/* は、すぐ下の子のどれにもつながるものとして数える（自分を選びうる書き方も堂々巡りとして見つける）
    // 堂々巡りのチェックは保存済みの項目だけで動く（作成中は name が空）ので、自分も dictChildren に入っている
    const pickTo = ps => (ps || []).flatMap(p => dictChildren(p).map(c => 'd:' + c.name));
    const next = id => { const [tt, n] = [id.slice(0, 1), id.slice(2)];
      if(tt === 'd'){ const e = id === self && type === 'dict' ? {content: text} : sz.dict.find(x => x.name === n); if(!e) return []; const r = refsOf(e.content); return [...r.dict.map(x => 'd:' + x), ...pickTo(r.pick), ...r.wild.map(x => 'w:' + x)]; }
      const w = id === self && type === 'wild' ? {uses_dict: refsOf(text).dict, uses_pick: refsOf(text).pick, uses_wild: refsOf(text).wild} : sz.wildcards.find(x => x.name === n); if(!w) return [];
      return [...w.uses_dict.map(x => 'd:' + x), ...pickTo(w.uses_pick), ...w.uses_wild.flatMap(x => /[*?]/.test(x) ? wildNames().filter(y => globRe(x).test(y)).map(y => 'w:' + y) : ['w:' + x])]; };
    const seen = new Set(), stack = [[self, [self]]]; let loop = null;
    while(stack.length && !loop){ const [id, path] = stack.pop(); for(const nx of next(id)){ if(nx === self){ loop = [...path, nx]; break; } if(!seen.has(nx)){ seen.add(nx); stack.push([nx, [...path, nx]]); } } }
    if(loop) probs.push({msg: t('sozai.circularReference') + loop.map(x => x[0] === 'd' ? '$' + x.slice(2) : `__${x.slice(2)}__`).join(' → ')});
  }

  // 1. 健全性ステータス（最上部）
  if(!probs.length){
    R.append(el('div', 'sz-status ok', t('sozai.referencesSyntaxOK')));
  } else {
    const st = el('div', 'sz-status ng');
    st.append(el('div', 'sz-status-hd', t('sozai.check', {n: probs.length})));
    for(const p of probs){
      const row = el('div', 'sz-prob-row');
      row.append(el('span', null, p.msg));
      if(p.create){
        const a = el('a', null, t('common.create'));
        a.onclick = () => createSozai(p.create.type, p.create.name);
        row.append(a);
      }
      st.append(row);
    }
    R.append(st);
  }

  // 2. 展開プレビューカード
  const pvCard = el('div', 'sz-icard');
  const pvHead = el('div', 'sz-icard-head');
  pvHead.append(el('span', null, type === 'preset' ? t('sozai.expansionPreviewPositive') : t('sozai.expansionPreview')));
  const re = el('button', 'ghost', t('sozai.reroll')); re.type = 'button';
  pvHead.append(re);
  const pvl = el('div');
  pvCard.append(pvHead, pvl);
  R.append(pvCard);

  const doPrev = async () => {
    let body = previewText != null ? previewText : text;
    if(type === 'wild'){
      const lines = stripCommentsKeepLines(text).split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#'));
      if(!lines.length){ pvl.replaceChildren(el('div', 'hint', t('sozai.noOptions'))); return; }
      body = '{' + lines.map(l => l.replace(/\|/g, '｜')).join('|') + '}';
    } else if(!body.trim()){
      pvl.replaceChildren(el('div', 'hint', t('sozai.empty')));
      return;
    }
    try{
      const j = await (await fetch('/api/expand', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({text: body, n: 3, profile: appState.curProfile})})).json();
      pvl.innerHTML = '';
      for(const r of j.results){
        const box = el('div', 'pv2');
        box.append(document.createTextNode(r || t('common.emptyParen')));
        if(r){
          const cp = el('button', 'pv2-cp', '⎘'); cp.type = 'button'; cp.title = t('sozai.copyResult');
          cp.onclick = () => szCopyText(r, t('sozai.expansionResult'));
          box.append(cp);
        }
        pvl.append(box);
      }
      for(const w of j.warnings || []) pvl.append(el('div', 'ngc', '⚠ ' + w));
    }catch{ pvl.replaceChildren(el('div', 'hint', t('common.expandFailed'))); }
  };
  re.onclick = doPrev; clearTimeout(szPrevTimer); szPrevTimer = setTimeout(doPrev, 220);

  // 3. 使っているLoRAカード（該当があるときのみ）
  if(loraStems.length){
    const lrCard = el('div', 'sz-icard');
    const lrHead = el('div', 'sz-icard-head');
    lrHead.append(el('span', null, t('sozai.lorasUsed', {n: loraStems.length})));
    lrCard.append(lrHead);
    const list = el('div');
    for(const st of loraStems){
      const it = loraByStem(st);
      const c = el('div', 'lrc');
      if(thumbUrl('lora', it)){ const im = el('img'); im.src = thumbUrl('lora', it); c.append(im); } else c.append(el('div', 'ph2'));
      const tx = el('div', 'lrc-tx');
      tx.append(el('b', null, it?.info?.model_name || st), el('div', 'hint', it ? [it.info?.version_name, it.info?.base_model].filter(Boolean).join(' · ') || it.name : t('sozai.notFoundLocally')));
      c.append(tx);
      if(it){ const d = el('button', 'ghost', t('common.details')); d.type = 'button'; d.onclick = () => openDetail('lora', it); c.append(d); }
      list.append(c);
    }
    lrCard.append(list);
    R.append(lrCard);
  }

  // 4. 参照カード
  // 辞書の親は、子・孫を使っているところでも使われている（子を書けば親も入る）
  const usesDict = list => list.some(x => x === name || x.startsWith(name + '/'));
  const usedBy = [
    ...sz.dict.filter(e => !(type === 'dict' && (e.name === name || e.name.startsWith(name + '/'))) && (type === 'dict' ? usesDict(refsOf(e.content).dict) : refsOf(e.content).wild.some(w => w === name || (/[*?]/.test(w) && globRe(w).test(name))))).map(e => ({type: 'dict', name: e.name})),
    ...sz.wildcards.filter(w => !(type === 'wild' && w.name === name) && (type === 'dict' ? usesDict(w.uses_dict) : w.uses_wild.some(x => x === name || (/[*?]/.test(x) && globRe(x).test(name))))).map(w => ({type: 'wild', name: w.name})),
  ];
  const refCard = el('div', 'sz-icard');
  const refHead = el('div', 'sz-icard-head');
  refHead.append(el('span', null, t('sozai.references')));
  refCard.append(refHead);

  const mkRefLink = r => {
    const exists = r.type === 'dict' ? dn.has(r.name) : wildExists(r.name);
    const a = el('a', exists ? (r.type === 'dict' ? 'd' : 'w') : 'miss', r.type === 'dict' ? '$' + r.name : `__${r.name}__`);
    a.title = exists ? t('sozai.clickOpen') : t('sozai.doesnTExistYetClick');
    a.onclick = () => {
      if(exists) trySelect({type: r.type, name: r.name});
      else if(!/[*?]/.test(r.name)) createSozai(r.type, r.name);
      else toast(t('sozai.openFolderWildcardsTree'));
    };
    return a;
  };
  // 「この中で使っている」は、祖先の中身から入るものも含める
  const rfAll = ancs.length ? refsOf(ancText + '\n' + text) : rf;
  const uses = [...new Set(rfAll.dict)].map(n => ({type: 'dict', name: n})).concat([...new Set(rfAll.wild)].map(n => ({type: 'wild', name: n})));
  const g1 = el('div', 'sz-ref-grp');
  g1.append(el('div', 'hint', t('sozai.uses')));
  const u1 = el('div', 'refl');
  uses.length ? uses.forEach(r => u1.append(mkRefLink(r))) : u1.append(el('span', 'hint', t('common.none')));
  g1.append(u1);
  refCard.append(g1);

  if(type !== 'preset'){
    const g2 = el('div', 'sz-ref-grp');
    g2.append(el('div', 'hint', t('sozai.usedBy')));
    const u2 = el('div', 'refl');
    name ? (usedBy.length ? usedBy.forEach(r => u2.append(mkRefLink(r))) : u2.append(el('span', 'hint', t('common.none')))) : u2.append(el('span', 'hint', t('sozai.shownAfterSaving')));
    g2.append(u2);
    refCard.append(g2);
  }
  R.append(refCard);
}

export function initSozaiView() {
  for(const b of $('modeTabs').querySelectorAll('button[data-mode]')) b.onclick = () => setMode(b.dataset.mode);

  $('szQ').addEventListener('input', renderSzTree);
  for(const b of $('szFilter').querySelectorAll('button[data-flt]')){
    b.onclick = () => { szFilter = b.dataset.flt; renderSzTree(); };
  }
  $('szNew').onclick = () => openSzNewMenu($('szNew'));
}
