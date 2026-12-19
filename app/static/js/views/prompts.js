import { t } from '../core/i18n.js';
import { $, askConfirm, el, setViewHash, store, toast } from '../core/dom.js';
import { openFolder } from '../core/folders.js';
import { closePop, dictItems, loraItems, openCtxMenu, pick, wildItems, wildSampleText } from '../core/menus.js';
import { appState } from '../core/state.js';
import { attachTokenNav, wcPeekCache } from '../prompt/assist.js';
import { escHtml, maskComments, stripCommentsKeepLines, syncPromptHl, toggleSmartComment } from '../prompt/highlight.js';
import { applyPreset, loadPresets, prExcerpt, presets, renderPresetEditor, showPanel } from '../prompt/presets.js';
import { DICT_MAX_DEPTH, dictAncestors, dictCat, dictChildren, dictDepth, dictLeaf, dictNames, dictParentOf, globRe, insertAt, loadPrompts, loraByStem, makeEditor, refsOf, pm, thumbUrl, wildExists, wildNames } from '../prompt/prompts-core.js';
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
  if(eff === 'prompts'){ renderPmTree(); if(!appState.pmSel) renderPmEmpty(); }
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

// ---------- プロンプト管理タブ ----------
let pmFilter = 'all';
let pmLeaveWarned = null, pmEd = null;
const pmClosed = new Set(store.get('pmClosed', []));

function pmCopyText(text, label){
  navigator.clipboard?.writeText(text).then(
    () => toast(t('prompts.copied', {text: label || text}), 1400),
    () => toast(t('prompts.couldnTCopy'), 2000)
  );
}
function pmInsertToStudio(token){
  insertAt($('pos'), token, true);
  renderChips(); syncPromptHl(); save();
  toast(t('prompts.insertedIntoStudioPositivePrompt', {token}), 1800);
}
function pmCountWildLines(text){
  return stripCommentsKeepLines(text).split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#')).length;
}
export function pmPromptStatText(text){
  const body = maskComments(text).trim();
  const chars = text.length;
  const tags = body ? body.split(',').map(s => s.trim()).filter(Boolean).length : 0;
  return t('prompts.charsTags', {chars, tags});
}
function pmShowHelpPop(anchor){
  const box = el('div', 'pm-help-pop');
  box.append(el('b', null, t('prompts.syntaxColorsShortcuts')));
  const rows = [
    ['tk-l', t('prompts.loraNameWeight'), t('prompts.loraTag')],
    ['tk-d', t('prompts.name'), t('prompts.expandsDictionaryEntry')],
    ['tk-d', t('prompts.nameChild'), t('prompts.expandsDictionaryChild')],
    ['tk-d', t('prompts.namePick'), t('prompts.expandsDictionaryPick')],
    ['tk-w', t('prompts.name2'), t('prompts.expandsRandomLineWildcard')],
    ['tk-v', '{a|b|c}', t('prompts.expandsRandomChoice')],
    ['tk-c', '// … / /* … */', t('prompts.disabledNotesToggleCtrl')],
  ];
  for(const [cls, code, desc] of rows){
    const r = el('div', 'pm-help-row');
    r.append(el('code', cls, code), el('span', null, desc));
    box.append(r);
  }
  const foot = el('div', 'hint');
  foot.style.marginTop = '4px';
  foot.textContent = t('prompts.ctrlWeightAutocompleteCtrlClick');
  box.append(foot);
  showPanel(anchor, box, 340);
}

function openPmNewMenu(anchor){
  closePop();
  const menu = el('div', 'pm-newmenu');
  menu.setAttribute('role', 'menu');
  const items = [
    {type: 'preset', ico: 'P', cls: 'p', title: t('prompts.presets')},
    {type: 'dict', ico: '$', cls: 'd', title: t('prompts.dictionary')},
    {type: 'wild', ico: '__', cls: 'w', title: t('prompts.wildcards')},
  ];
  for(const it of items){
    const btn = el('button', 'pm-nm-item'); btn.type = 'button'; btn.setAttribute('role', 'menuitem');
    const ico = el('span', 'pm-nm-ico ' + it.cls, it.ico);
    const tx = el('span', 'pm-nm-txt');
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
const pmTok = (type, name) => type === 'dict' ? '$' + name : `__${name}__`;
const wildUrl = name => '/api/wildcards/' + name.split('/').map(encodeURIComponent).join('/');
const dictUrl = name => '/api/dict/' + name.split('/').map(encodeURIComponent).join('/');
// 辞書の削除の確認文。親を消すと子・孫も消える
const dictDeleteMsg = name => t('prompts.deleteCanTUndone', {label: '$' + name}) + (dictChildren(name).length ? '\n' + t('prompts.childrenAlsoDeleted') : '');
// 消したものかその子孫を開いていたか
const isSelUnder = (type, name) => appState.pmSel?.type === type && (appState.pmSel.name === name || (type === 'dict' && appState.pmSel.name?.startsWith(name + '/')));
// 新しい辞書の子を作る（親の名前を固定して、自分の段だけを入力する）
export const newDictChild = parent => trySelect({type: 'dict', name: '', isNew: true, parent});
// まだない辞書・ワイルドカードを作る画面を開く。$親/子 で親（祖先）がなければ、ない中でいちばん上の段から作る。
// 3 段を超える名前は保存できないので開かない
export function createPromptItem(type, name, {switchMode = false, toastNew = false} = {}){
  if(type === 'dict' && dictDepth(name) > DICT_MAX_DEPTH){ toast(t('prompts.dictTooDeepCreate', {name: '$' + name}), 3500); return false; }
  const missing = type === 'dict' ? dictAncestors(name).find(a => !dictNames().has(a)) : null;
  if(switchMode) setMode('prompts');
  if(!trySelect({type, name: '', isNew: true, newName: missing || name})) return false;
  if(missing) toast(t('prompt.assist.parentFirst', {name: '$' + missing}), 2500);
  else if(toastNew) toast((type === 'dict' ? `$${name}` : `__${name}__`) + t('prompt.assist.doesnTExistYetCreating'), 2500);
  return true;
}

async function pmDeleteItem(type, name){
  const isP = type === 'preset', isD = type === 'dict';
  const ok = await askConfirm({
    title: isP ? t('prompt.presets.deletePreset') : isD ? t('prompts.deleteDictionaryEntry') : t('prompts.deleteWildcard'),
    message: isP ? t('prompt.presets.deletePresetCanTUndone', {name}) : isD ? dictDeleteMsg(name) : t('prompts.deleteCanTUndone', {label: pmTok(type, name)}),
    okLabel: t('common.deleteAction'),
  });
  if(!ok) return;
  const url = isP ? '/api/presets/' + encodeURIComponent(name) : isD ? dictUrl(name) : wildUrl(name);
  const r = await fetch(url, {method: 'DELETE'}).catch(() => null);
  if(!r?.ok){ toast(t('prompts.ctx.deleteFailed'), 4000); return; }
  // 開いているもの（辞書ならその子孫も）を消したときは一覧の最初の画面に戻す。別のものを編集中ならそのまま
  const wasOpen = isSelUnder(type, name);
  if(wasOpen){ appState.pmDirty = false; appState.pmSel = null; }
  if(isP) await loadPresets(); else { wcPeekCache.clear(); await loadPrompts(); }
  renderPmTree();
  if(!appState.pmSel) renderPmEmpty();
  toast(t('prompts.deleted'), 1200);
}

async function pmDuplicateItem(type, item){
  let seed;
  if(type === 'preset') seed = {name: item.name + t('prompt.presets.copy'), positive: item.positive || '', negative: item.negative || '', thumb: item.thumb || ''};
  else if(type === 'dict') seed = {name: item.name + '_copy', category: item.category || '', content: item.content || '', memo: item.memo || ''};
  else {
    let d = null;
    try{ d = await (await fetch(wildUrl(item.name))).json(); }catch{}
    if(!d){ toast(t('prompts.notFound'), 2000); return; }
    seed = {name: item.name + '_copy', raw: d.raw ?? (d.lines || []).join('\n'), editable: true};
  }
  trySelect({type, name: '', isNew: true, seed});
}

function pmItemCtx(e, type, item){
  e.preventDefault();
  const open = () => trySelect({type, name: item.name});
  let items;
  if(type === 'preset'){
    items = [
      {label: t('prompts.useStudio'), action: () => { applyPreset(item); setMode('gen'); }},
      {label: t('prompts.ctx.open'), action: open},
      {label: t('common.duplicate'), action: () => pmDuplicateItem(type, item)},
      {sep: true},
      {label: t('common.delete'), cls: 'danger', action: () => pmDeleteItem(type, item.name)},
    ];
  } else {
    const tok = pmTok(type, item.name), ro = type === 'wild' && item.editable === false;
    items = [
      {label: t('prompts.insertIntoStudio'), sub: tok, action: () => pmInsertToStudio(tok)},
      {label: t('prompts.copyToken', {tok}), action: () => pmCopyText(tok)},
      {label: t('prompts.ctx.open'), action: open},
      type === 'dict' && dictDepth(item.name) < DICT_MAX_DEPTH ? {label: t('prompts.addChild'), action: () => newDictChild(item.name)} : null,
      {label: t('common.duplicate'), action: () => pmDuplicateItem(type, item)},
      {sep: true},
      {label: t('common.delete'), cls: 'danger', disabled: ro, sub: ro ? t('prompts.ctx.yamlReadOnly') : '', action: () => pmDeleteItem(type, item.name)},
    ];
  }
  openCtxMenu(e.clientX, e.clientY, items);
}

export function renderPmEmpty(){
  $('promptsView').classList.add('is-empty');
  const M = $('pmMain'); M.innerHTML = '';
  $('pmRight').innerHTML = '';
  const dash = el('div', 'pm-dash');

  const head = el('div', 'pm-dash-head');
  const hLeft = el('div');
  hLeft.append(el('h2', null, t('prompts.prompts')));
  const stats = el('div', 'pm-dash-stats');
  for(const [lbl, cnt] of [[t('prompts.presets'), presets.length], [t('prompts.dictionary'), pm.dict.length], [t('prompts.wildcards'), pm.wildcards.length]]){
    const p = el('div', 'pm-stat-pill');
    p.append(el('b', 'num', String(cnt)), document.createTextNode(lbl));
    stats.append(p);
  }
  head.append(hLeft, stats);
  dash.append(head);

  const secNew = el('div', 'pm-dash-sec');
  secNew.append(el('h3', null, t('prompts.createNew')));
  const cg = el('div', 'pm-create-grid');
  const cards = [
    {type: 'preset', ico: 'P', cls: 'p', title: t('prompts.createPreset')},
    {type: 'dict', ico: '$', cls: 'd', title: t('prompts.addDictionaryEntry')},
    {type: 'wild', ico: '__', cls: 'w', title: t('prompts.addWildcard')},
  ];
  for(const c of cards){
    const btn = el('button', 'pm-ccard ' + c.cls); btn.type = 'button';
    const top = el('div', 'pm-ccard-top');
    top.append(el('span', 'pm-nm-ico ' + c.cls, c.ico), el('b', null, c.title));
    btn.append(top);
    btn.onclick = () => trySelect({type: c.type, name: '', isNew: true});
    cg.append(btn);
  }
  secNew.append(cg);
  dash.append(secNew);

  if(presets.length){
    const secPr = el('div', 'pm-dash-sec');
    secPr.append(el('h3', null, t('prompts.presets2', {n: presets.length})));
    const pg = el('div', 'pm-pr-grid');
    for(const pr of presets.slice(0, 8)){
      const card = el('div', 'pm-pr-card');
      if(pr.thumb){
        const im = el('img'); im.src = pr.thumb; im.loading = 'lazy';
        im.onerror = () => im.replaceWith(el('div', 'ph', t('common.none')));
        card.append(im);
      } else {
        card.append(el('div', 'ph', 'P'));
      }
      const meta = el('div', 'pm-pr-meta');
      meta.append(el('b', null, pr.name), el('small', null, prExcerpt(pr)));
      const acts = el('div', 'pm-pr-acts');
      const bUse = el('button', null, t('prompts.useStudio')); bUse.type = 'button';
      bUse.onclick = e => { e.stopPropagation(); applyPreset(pr); setMode('gen'); };
      acts.append(bUse);
      meta.append(acts);
      card.append(meta);
      card.onclick = () => trySelect({type: 'preset', name: pr.name});
      card.oncontextmenu = e => pmItemCtx(e, 'preset', pr);
      pg.append(card);
    }
    secPr.append(pg);
    dash.append(secPr);
  }

  if(pm.dict.length || pm.wildcards.length){
    const secQ = el('div', 'pm-dash-sec');
    secQ.append(el('h3', null, t('prompts.dictionaryEntriesWildcards')));
    const chips = el('div', 'pm-quick-chips');
    for(const e of pm.dict.slice(0, 12)){
      const b = el('button', 'pm-qchip d'); b.type = 'button';
      b.append(document.createTextNode('$' + e.name));
      if(e.memo || e.category) b.append(el('small', null, e.memo || e.category));
      b.onclick = () => trySelect({type: 'dict', name: e.name});
      b.oncontextmenu = ev => pmItemCtx(ev, 'dict', e);
      chips.append(b);
    }
    for(const w of pm.wildcards.slice(0, 12)){
      const b = el('button', 'pm-qchip w'); b.type = 'button';
      b.append(document.createTextNode(`__${w.name}__`));
      const smp = wildSampleText(w, 2);
      if(smp) b.append(el('small', null, smp));
      b.onclick = () => trySelect({type: 'wild', name: w.name});
      b.oncontextmenu = ev => pmItemCtx(ev, 'wild', w);
      chips.append(b);
    }
    secQ.append(chips);
    dash.append(secQ);
  }

  M.append(dash);
}

export function trySelect(sel){
  if(appState.pmDirty && pmLeaveWarned !== JSON.stringify(sel)){
    pmLeaveWarned = JSON.stringify(sel);
    toast(t('prompts.youHaveUnsavedChangesClick'), 3500);
    return false;
  }
  pmLeaveWarned = null; appState.pmDirty = false; appState.pmSel = sel;
  renderPmTree();
  if(!sel) renderPmEmpty();
  else renderPmEditor();
  return true;
}
export function openPromptItem(type, name){ setMode('prompts'); trySelect({type, name}); }

export function renderPmTree(){
  const T = $('pmTree'), w = $('pmQ').value.trim().toLowerCase();
  T.innerHTML = '';
  const hitP = presets.filter(p => !w || (p.name + ' ' + p.positive + ' ' + p.negative).toLowerCase().includes(w));
  const hitD = pm.dict.filter(e => !w || (e.name + ' ' + e.content + ' ' + (e.memo || '') + ' ' + dictCat(e)).toLowerCase().includes(w));
  const hitW = pm.wildcards.filter(x => !w || (x.name + ' ' + (x.samples || []).join(' ')).toLowerCase().includes(w));

  $('pmCntPr').textContent = hitP.length;
  $('pmCntDict').textContent = hitD.length;
  $('pmCntWild').textContent = hitW.length;
  $('pmCntAll').textContent = hitP.length + hitD.length + hitW.length;
  for(const b of $('pmFilter').querySelectorAll('button[data-flt]')){
    b.setAttribute('aria-pressed', String(b.dataset.flt === pmFilter));
  }

  const addSecHead = (title, dotCls, count, type) => {
    const row = el('div', 'pmg-row');
    const g = el('div', 'pmg');
    g.append(el('span', 'pmg-dot ' + dotCls), document.createTextNode(title), el('span', 'pmg-cnt', String(count)));
    const add = el('button', 'pmg-add', t('prompts.text')); add.type = 'button'; add.title = t('prompts.new', {title});
    add.onclick = () => trySelect({type, name: '', isNew: true});
    row.append(g, add);
    T.append(row);
  };

  const addGroupNode = (label, count, closed, onclick, pad = 8) => {
    const n = el('div', 'pmn is-grp');
    n.style.paddingLeft = pad + 'px';
    n.append(el('span', 'tw', closed ? '▸' : '▾'));
    const body = el('div', 'pmn-body');
    const top = el('div', 'pmn-top');
    top.append(el('span', 'k', label), el('span', 'n', String(count)));
    body.append(top);
    n.append(body);
    n.onclick = onclick;
    T.append(n);
    return n;
  };

  if(pmFilter === 'all' || pmFilter === 'preset'){
    addSecHead(t('prompts.presets'), 'p', hitP.length, 'preset');
    for(const pr of hitP){
      const isSel = appState.pmSel?.type === 'preset' && appState.pmSel.name === pr.name;
      const n = el('div', 'pmn t-preset' + (isSel ? ' sel' : ''));
      if(pr.thumb){
        const im = el('img', 'pm-th'); im.src = pr.thumb; im.loading = 'lazy';
        im.onerror = () => im.replaceWith(el('div', 'pm-th ph', 'P'));
        n.append(im);
      } else {
        n.append(el('div', 'pm-th ph', 'P'));
      }
      const body = el('div', 'pmn-body');
      const top = el('div', 'pmn-top');
      top.append(el('span', 'k', pr.name));
      body.append(top, el('span', 'sub', prExcerpt(pr)));
      n.append(body);
      n.onclick = () => trySelect({type: 'preset', name: pr.name});
      n.oncontextmenu = e => pmItemCtx(e, 'preset', pr);
      T.append(n);
    }
    if(!hitP.length) T.append(el('div', 'pmn-hint', w ? t('prompts.noMatches') : t('prompts.nothingYetSaveStudioCtrl')));
  }

  if(pmFilter === 'all' || pmFilter === 'dict'){
    addSecHead(t('prompts.dictionary'), 'd', hitD.length, 'dict');
    // 親子: 一番上の親の分類のグループの中に、親の下へ子・孫を入れ子で並べる。
    // 絞り込み中は、当たったものの親も（つながりが分かるように）出す
    const shown = new Set(hitD.map(e => e.name));
    if(w) for(const e of hitD) for(const a of dictAncestors(e.name)) shown.add(a);
    const byName = new Map(pm.dict.map(e => [e.name, e]));
    const tops = [...shown].filter(n => !n.includes('/') && byName.has(n)).map(n => byName.get(n));
    const cats = {}; for(const e of tops) (cats[dictCat(e) || t('prompts.uncategorized')] ??= []).push(e);
    const kids = name => dictChildren(name).filter(e => shown.has(e.name)).sort((a, b) => a.name.localeCompare(b.name, 'ja'));
    const countIn = e => 1 + kids(e.name).reduce((s, c) => s + countIn(c), 0);
    const addDictNode = (e, depth) => {
      const isSel = appState.pmSel?.type === 'dict' && appState.pmSel.name === e.name;
      const ch = kids(e.name), key = 'dp:' + e.name, closed = ch.length && pmClosed.has(key) && !w;
      const n = el('div', 'pmn t-dict' + (isSel ? ' sel' : ''));
      n.style.paddingLeft = (8 + 14 * (depth - 1)) + 'px';
      const tw = el('span', 'tw', ch.length ? (closed ? '▸' : '▾') : '');
      if(ch.length) tw.onclick = ev => { ev.stopPropagation(); closed ? pmClosed.delete(key) : pmClosed.add(key); store.set('pmClosed', [...pmClosed]); renderPmTree(); };
      n.append(tw);
      const body = el('div', 'pmn-body');
      const top = el('div', 'pmn-top');
      const k = el('span', 'k');
      k.append(el('span', 'sym-d', depth > 1 ? '/' : '$'), document.createTextNode(dictLeaf(e.name)));
      top.append(k);
      if(!(e.content || '').trim() && dictChildren(e.name).length){ const b = el('span', 'pm-empty-badge', t('prompts.emptyParent')); b.title = t('prompts.emptyParentTip'); top.append(b); }
      if(dictDepth(e.name) < DICT_MAX_DEPTH){
        const add = el('button', 'pmn-add', '＋'); add.type = 'button'; add.title = t('prompts.addChild');
        add.onclick = ev => { ev.stopPropagation(); newDictChild(e.name); };
        top.append(add);
      }
      body.append(top);
      const subTxt = (e.memo || e.content || '').replace(/\s+/g, ' ').trim();
      if(subTxt) body.append(el('span', 'sub', subTxt));
      n.append(body);
      n.title = `$${e.name}\n${e.memo ? e.memo + '\n' : ''}${e.content || ''}`;
      n.onclick = () => trySelect({type: 'dict', name: e.name});
      n.oncontextmenu = ev => pmItemCtx(ev, 'dict', e);
      T.append(n);
      if(!closed) for(const c of ch) addDictNode(c, depth + 1);
    };
    for(const c of Object.keys(cats).sort((a, b) => a.localeCompare(b, 'ja'))){
      const key = 'd:' + c, closed = pmClosed.has(key) && !w;
      addGroupNode(c, cats[c].reduce((s, e) => s + countIn(e), 0), closed, () => { closed ? pmClosed.delete(key) : pmClosed.add(key); store.set('pmClosed', [...pmClosed]); renderPmTree(); });
      if(!closed) for(const e of cats[c].sort((a, b) => a.name.localeCompare(b.name, 'ja'))) addDictNode(e, 1);
    }
    if(!hitD.length) T.append(el('div', 'pmn-hint', w ? t('prompts.noMatches') : t('prompts.nothingYet')));
  }

  if(pmFilter === 'all' || pmFilter === 'wild'){
    addSecHead(t('prompts.wildcards'), 'w', hitW.length, 'wild');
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
      const isSel = appState.pmSel?.type === 'wild' && appState.pmSel.name === x.name;
      const n = el('div', 'pmn t-wild' + (isSel ? ' sel' : ''));
      n.style.paddingLeft = pad + 'px';
      const body = el('div', 'pmn-body');
      const top = el('div', 'pmn-top');
      const k = el('span', 'k');
      k.append(el('span', 'sym-w', '__'), document.createTextNode(x.name.split('/').pop()), el('span', 'sym-w', '__'));
      top.append(k, el('span', 'n', String(x.count)));
      body.append(top);
      const smp = wildSampleText(x, 3);
      if(smp) body.append(el('span', 'sub', smp));
      n.append(body);
      n.title = t('prompts.options', {name: x.name, count: x.count}) + (smp ? '\n' + (x.samples || []).join(' / ') : '');
      n.onclick = () => trySelect({type: 'wild', name: x.name});
      n.oncontextmenu = e => pmItemCtx(e, 'wild', x);
      T.append(n);
    };
    const addWildDir = (node, path, depth) => {
      for(const x of node.items) addWildNode(x, depth ? 8 + 14 * depth : 10);
      for(const seg of [...node.dirs.keys()].sort()){
        const d = node.dirs.get(seg), full = path ? path + '/' + seg : seg;
        const key = 'w:' + full, closed = pmClosed.has(key) && !w;
        addGroupNode(seg + '/', countW(d), closed, () => { closed ? pmClosed.delete(key) : pmClosed.add(key); store.set('pmClosed', [...pmClosed]); renderPmTree(); }, 8 + 14 * depth);
        if(!closed) addWildDir(d, full, depth + 1);
      }
    };
    addWildDir(root, '', 0);
    if(!hitW.length) T.append(el('div', 'pmn-hint', w ? t('prompts.noMatches') : (pm.dir_ok === false ? t('prompts.folderNotFoundSettings') : t('prompts.nothingYet'))));
  }
}

// ワイルドカードのフォルダ：場所を見せ、エクスプローラーで開く・設定で変える
function wildFolderRow(){
  const row = el('div', 'pmw-dir' + (pm.dir_ok === false ? ' ng' : ''));
  // 長いパスは頭を省いて末尾（フォルダ名）を見せる
  const p = el('span', 'path'); p.title = pm.wildcards_dir || '';
  const b = document.createElement('bdi'); b.dir = 'ltr'; b.textContent = pm.wildcards_dir || ''; p.append(b);
  const open = el('button', 'ghost', t('folder.open')); open.type = 'button';
  open.onclick = () => openFolder('wildcards');
  const chg = el('button', 'ghost', t('folder.change')); chg.type = 'button';
  chg.onclick = () => window.dispatchEvent(new CustomEvent('hub:open-settings', {detail: {tab: 'profiles', focus: 'c_wc'}}));
  row.append(p, open, chg);
  return row;
}

export function buildPmCard({kind, title, ed, ro = false, sepComma = true, gutter = false, statFn, onCleanWild}){
  const card = el('div', 'pm-card ' + kind);
  const head = el('div', 'pm-card-head');
  const ttl = el('span', 'pm-card-title');
  ttl.append(el('span', 'pm-dot'), document.createTextNode(title));
  const stat = el('span', 'pm-card-stat');
  const updStat = () => { stat.textContent = statFn ? statFn(ed.value) : ''; };
  head.append(ttl, stat);

  const tools = el('div', 'pm-card-tools');
  if(!ro){
    const mk = (tt, f) => { const b = el('button', 'ghost', tt); b.type = 'button'; b.dataset.popbtn = '1'; b.onclick = () => f(b); tools.append(b); };
    mk(t('prompts.lora'), b => pick(b, loraItems(), it => insertAt(ed.ta, it.value, sepComma), {placeholder: t('prompts.pickLoRAInsertsTagTrigger'), empty: t('prompts.noLoRAs')}));
    mk(t('prompts.dict'), b => pick(b, dictItems(), it => insertAt(ed.ta, it.value, sepComma)));
    mk(t('prompts.wc'), b => pick(b, wildItems(), it => insertAt(ed.ta, it.value, sepComma)));
    const bCmt = el('button', 'ghost', t('prompts.disable')); bCmt.type = 'button'; bCmt.title = t('prompts.disableLinesSelectionToggleComment');
    bCmt.onmousedown = e => e.preventDefault(); bCmt.onclick = () => toggleSmartComment(ed.ta); tools.append(bCmt);
    if(onCleanWild){
      const bCln = el('button', 'ghost', t('prompts.tidy')); bCln.type = 'button'; bCln.title = t('prompts.removeEmptyLinesDuplicateOptions');
      bCln.onclick = onCleanWild; tools.append(bCln);
    }
  }
  const bHelp = el('button', 'ghost pm-help-btn', '?'); bHelp.type = 'button'; bHelp.dataset.popbtn = '1'; bHelp.title = t('prompts.syntaxColorsShortcuts2');
  bHelp.onclick = () => pmShowHelpPop(bHelp);
  tools.append(bHelp);
  head.append(tools);
  card.append(head);

  const body = el('div', 'pm-card-body');
  let gut = null;
  if(gutter){
    gut = el('div', 'pm-gutter'); gut.setAttribute('aria-hidden', 'true');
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

  const foot = el('div', 'pm-card-foot');
  const th = el('div', 'tokhint'); th.hidden = true;
  const keys = el('div', 'pm-foot-keys');
  const kItem = (kbds, label) => {
    const sp = el('span');
    kbds.forEach((k, i) => { if(i) sp.append(' '); sp.append(el('kbd', null, k)); });
    if(kbds.length) sp.append(' ');
    sp.append(label);
    return sp;
  };
  keys.append(
    gutter ? kItem([], t('prompts.n1Line1Option')) : kItem(['Ctrl+↑↓'], t('prompts.weight')),
    kItem(['Ctrl+/'], t('prompts.disable2')),
    kItem(['$', '__'], t('prompts.autocomplete')),
    kItem(['Ctrl+S'], t('common.save')),
  );
  foot.append(th, keys);
  card.append(foot);
  attachTokenNav(ed.ta, th);

  return {card, updStat, updGutter};
}

export async function renderPmEditor(){
  const M = $('pmMain'); M.innerHTML = '';
  if(!appState.pmSel){ renderPmEmpty(); return; }
  $('promptsView').classList.remove('is-empty');
  if(appState.pmSel.type === 'preset') return renderPresetEditor();
  const isD = appState.pmSel.type === 'dict';
  let data;
  if(isD) data = appState.pmSel.isNew ? (appState.pmSel.seed || {name: appState.pmSel.newName || '', category: '', content: '', memo: ''}) : pm.dict.find(e => e.name === appState.pmSel.name);
  else if(appState.pmSel.isNew) data = appState.pmSel.seed || {name: appState.pmSel.newName || '', lines: [], raw: '', editable: true};
  else { try{ data = await (await fetch('/api/wildcards/' + appState.pmSel.name.split('/').map(encodeURIComponent).join('/'))).json(); }catch{ data = null; } }
  if(!data){ M.append(el('div', 'pmempty', t('prompts.notFound'))); return; }
  const ro = !isD && data.editable === false;
  // 辞書の子: 親の名前は固定で、自分の段（最後の / のあと）だけを入力する
  let dParent = '';
  if(isD){
    const full = appState.pmSel.isNew && appState.pmSel.parent ? appState.pmSel.parent + '/' + (data.name || '') : (data.name || '');
    dParent = dictParentOf(full);
    data = {...data, name: dictLeaf(full)};
  }
  const fullName = leaf => dParent ? dParent + '/' + leaf : leaf;

  const head = el('div', 'pmhead');
  const bBack = el('button', 'pm-back', '←'); bBack.type = 'button'; bBack.title = t('prompts.backOverview');
  bBack.onclick = () => trySelect(null);
  head.append(bBack, el('span', 'pill ' + (isD ? 'd' : 'w'), isD ? t('prompts.dictionary') : t('prompts.wildcards')));

  const nwrap = el('div', 'pm-namewrap ' + (isD ? 't-dict' : 't-wild') + (ro ? ' ro' : ''));
  nwrap.append(el('span', 'pm-affix', isD ? '$' : '__'));
  if(dParent) nwrap.append(el('span', 'pm-parent', dParent + '/'));
  const nm = el('input', 'nmin');
  nm.value = data.name || '';
  nm.placeholder = isD ? (dParent ? t('prompts.nameChildEG') : t('prompts.nameEGQuality')) : t('prompts.nameSeparateFolders');
  nm.disabled = ro;
  // 辞書の名前の欄では / を受け付けない（子は親から作る。親がない子はそれ自体が親）
  if(isD) nm.addEventListener('input', () => { if(nm.value.includes('/')){ const p = nm.selectionStart - 1; nm.value = nm.value.replace(/\//g, ''); nm.setSelectionRange(p, p); } });
  nwrap.append(nm);
  if(!isD) nwrap.append(el('span', 'pm-affix', '__'));
  head.append(nwrap);

  const dirtyPill = el('span', 'pm-dirty', t('prompts.unsaved')); dirtyPill.hidden = true;
  head.append(dirtyPill);

  const acts = el('div', 'pm-acts');
  const clean = v => v.trim().replace(isD ? /^\$/ : /^__|__$/g, '').replace(/^__|__$/g, '');
  const curToken = () => { const n = clean(nm.value); return n ? (isD ? '$' + fullName(n) : `__${n}__`) : ''; };

  const bIns = el('button', null, t('prompts.insertIntoStudio')); bIns.type = 'button'; bIns.title = t('prompts.insertsEndStudioPositivePrompt');
  const bCp = el('button', null, t('common.copy')); bCp.type = 'button'; bCp.onmouseenter = () => { const tk = curToken(); bCp.title = tk ? t('prompts.copyToken', {tok: tk}) : ''; };
  const bDup = el('button', null, t('common.duplicate')); bDup.type = 'button';
  const bDel = el('button', 'danger', t('common.delete')); bDel.type = 'button';
  const bSave = el('button', 'go'); bSave.type = 'button'; bSave.append(t('common.save'), ' ', el('kbd', null, 'Ctrl+S'));
  if(appState.pmSel.isNew){ bDup.disabled = bDel.disabled = bIns.disabled = bCp.disabled = true; }
  if(ro) bSave.disabled = bDel.disabled = true;
  acts.append(bIns, bCp, bDup, bDel, bSave);
  head.append(acts);
  M.append(head);

  let cat = null, memo = null;
  if(isD){
    const mbar = el('div', 'pm-meta-bar');
    const fCat = el('div', 'pm-field');
    cat = el('input'); cat.placeholder = t('prompts.characterOutfit'); cat.setAttribute('list', 'catList');
    if(dParent){
      // 子・孫は分類を持たない。一番上の親の分類を見せるだけ
      cat.value = dictCat({name: fullName('_')}); cat.disabled = true; cat.placeholder = t('prompts.uncategorized');
      fCat.append(el('label', null, t('prompts.categorySameAsParent')), cat);
    } else {
      cat.value = data.category || '';
      fCat.append(el('label', null, t('common.category')), cat);
    }
    const fMemo = el('div', 'pm-field');
    memo = el('input'); memo.value = data.memo || ''; memo.placeholder = t('common.note');
    fMemo.append(el('label', null, t('common.note')), memo);
    mbar.append(fCat, fMemo);
    M.append(mbar);
    // 子を開いたときは、祖先から入る中身を上に小さく出す
    if(dParent){
      const box = el('div', 'pm-ancestors');
      box.append(el('b', null, t('prompts.fromParent')));
      for(const a of [...dictAncestors(dParent), dParent]){
        const row = el('div', 'row'), c = (pm.dict.find(x => x.name === a)?.content || '').replace(/\s+/g, ' ').trim();
        row.append(el('code', 'tk-d', '$' + a), document.createTextNode('  '), el('code', null, c || t('prompts.emptyParent')));
        box.append(row);
      }
      M.append(box);
    }
  } else if(ro){
    const ban = el('div', 'pm-ro-banner');
    ban.append(el('span', null, t('prompts.wildcardComesYamlSoS', {file: data.file || ''})));
    const bRoDup = el('button', null, t('prompts.duplicateAsTxtEdit')); bRoDup.type = 'button';
    bRoDup.onclick = () => bDup.click();
    ban.append(bRoDup);
    M.append(ban);
  }

  pmEd = makeEditor(false, {sepComma: isD});
  const stack = el('div', 'pm-edstack');
  const cleanWild = () => {
    const rawLines = pmEd.value.split('\n');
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
    if(!removed){ toast(t('prompts.noEmptyLinesDuplicates'), 1400); return; }
    pmEd.value = out.join('\n');
    pmEd.ta.dispatchEvent(new Event('input'));
    toast(t('prompts.removedEmptyLinesDuplicates', {removed}), 1600);
  };
  const {card, updStat, updGutter} = buildPmCard({
    kind: isD ? 't-dict' : 't-wild',
    title: isD ? t('prompts.content') : t('prompts.optionsOnePerLine'),
    ed: pmEd,
    ro,
    sepComma: isD,
    gutter: !isD,
    statFn: isD ? pmPromptStatText : (v => t('prompts.options2', {v: pmCountWildLines(v)})),
    onCleanWild: isD ? null : cleanWild,
  });
  stack.append(card);
  M.append(stack);

  pmEd.value = isD ? (data.content || '') : (data.raw ?? (data.lines || []).join('\n'));
  pmEd.ta.readOnly = ro;
  pmEd.ta.placeholder = isD
    ? '1girl, masterpiece, <lora:name:0.8>, __hair_color__'
    : t('prompts.oneOptionPerLineLong');
  updStat(); updGutter();

  const markDirty = () => { appState.pmDirty = true; dirtyPill.hidden = false; };
  for(const x of [nm, cat, memo].filter(Boolean)) x.addEventListener('input', markDirty);
  pmEd.ta.addEventListener('input', () => {
    markDirty();
    renderPmRight(isD ? 'dict' : 'wild', appState.pmSel.name, pmEd.value, null, dParent);
  });

  bIns.onclick = () => { const tk = curToken(); if(tk) pmInsertToStudio(tk); };
  bCp.onclick = () => { const tk = curToken(); if(tk) pmCopyText(tk); };
  bSave.onclick = async () => {
    const name = isD ? fullName(clean(nm.value)) : clean(nm.value); if(!clean(nm.value)){ toast(t('prompts.enterName')); nm.focus(); return; }
    try{
      let r;
      if(isD) r = await fetch('/api/dict', {method: 'PUT', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({name, category: dParent ? '' : cat.value, content: pmEd.value, memo: memo.value, old_name: appState.pmSel.isNew ? null : appState.pmSel.name})});
      else r = await fetch('/api/wildcards/' + name.split('/').map(encodeURIComponent).join('/'), {method: 'PUT', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({text: pmEd.value, old_name: appState.pmSel.isNew ? null : appState.pmSel.name})});
      const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
      appState.pmDirty = false; wcPeekCache.clear(); await loadPrompts(); appState.pmSel = {type: appState.pmSel.type, name: isD ? j.name : name}; renderPmTree(); renderPmEditor(); toast(t('common.saved'), 1200);
    }catch(e){ toast(t('prompts.canTSave') + e.message, 5000); }
  };
  bDup.onclick = () => {
    const n = (isD ? fullName(clean(nm.value)) : clean(nm.value)) + '_copy';
    appState.pmDirty = false;
    if(isD){
      appState.pmSel = {type: 'dict', name: '', isNew: true, seed: {name: n, category: dParent ? '' : cat.value, content: pmEd.value, memo: memo.value}};
    } else {
      appState.pmSel = {type: 'wild', name: '', isNew: true, seed: {name: n, raw: pmEd.value, editable: true}};
    }
    renderPmTree(); renderPmEditor();
  };
  bDel.onclick = async () => {
    const label = isD ? '$' + appState.pmSel.name : `__${appState.pmSel.name}__`;
    const ok = await askConfirm({
      title: isD ? t('prompts.deleteDictionaryEntry') : t('prompts.deleteWildcard'),
      message: isD ? dictDeleteMsg(appState.pmSel.name) : t('prompts.deleteCanTUndone', {label}),
      okLabel: t('common.deleteAction'),
    });
    if(!ok) return;
    const url = isD ? dictUrl(appState.pmSel.name) : wildUrl(appState.pmSel.name);
    await fetch(url, {method: 'DELETE'});
    appState.pmDirty = false; appState.pmSel = null; await loadPrompts(); renderPmTree(); renderPmEmpty(); toast(t('prompts.deleted'), 1200);
  };
  if(appState.pmSel.seed){ markDirty(); }
  renderPmRight(isD ? 'dict' : 'wild', appState.pmSel.name, pmEd.value, null, dParent);
  if(appState.pmSel.isNew) nm.focus();
}

let pmPrevTimer = null;
export function renderPmRight(type, name, text, previewText, dParent = ''){
  const R = $('pmRight'); R.innerHTML = '';

  const rf = refsOf(text);
  const dn = dictNames();
  const probs = [];
  // 辞書の子: 祖先の中身も入るので、展開プレビューと使っている LoRA は祖先から数える
  const ancs = type === 'dict' && dParent ? [...dictAncestors(dParent), dParent] : [];
  // つなぐのは改行（祖先の中身の末尾の // コメントが、後ろの中身を巻き込まないように）
  const ancText = ancs.map(a => pm.dict.find(x => x.name === a)?.content || '').join('\n');
  if(ancs.length && previewText == null) previewText = ancs.map(a => '$' + a).join(', ') + ', ' + text;
  for(const d of new Set(rf.dict)) if(!dn.has(d)) probs.push({msg: t('prompts.isnTDictionary', {d}), create: {type: 'dict', name: d}});
  // $親/* で親はあるのに子がない（親がないときは上で出している）
  for(const p of new Set(rf.pick)) if(dn.has(p) && !dictChildren(p).length) probs.push({msg: t('prompts.noChildrenToPick', {d: p})});
  for(const w of new Set(rf.wild)) if(!wildExists(w)) probs.push({msg: t('prompts.wildcardDoesnTExist', {w}), create: /[*?]/.test(w) ? null : {type: 'wild', name: w}});
  const loraStems = [...new Set([...maskComments(ancText + '\n' + text).matchAll(LORA_RE)].map(m => m[1].split(/[\\/]/).pop()))];
  for(const m of loraStems) if(browsers.lora.items().length && !loraByStem(m)) probs.push({msg: t('prompts.loraIsnTAvailableLocally', {m})});
  if(name && type !== 'preset'){
    const self = (type === 'dict' ? 'd:' : 'w:') + name;
    // $親/* は、すぐ下の子のどれにもつながるものとして数える（自分を選びうる書き方も堂々巡りとして見つける）
    // 堂々巡りのチェックは保存済みの項目だけで動く（作成中は name が空）ので、自分も dictChildren に入っている
    const pickTo = ps => (ps || []).flatMap(p => dictChildren(p).map(c => 'd:' + c.name));
    const next = id => { const [tt, n] = [id.slice(0, 1), id.slice(2)];
      if(tt === 'd'){ const e = id === self && type === 'dict' ? {content: text} : pm.dict.find(x => x.name === n); if(!e) return []; const r = refsOf(e.content); return [...r.dict.map(x => 'd:' + x), ...pickTo(r.pick), ...r.wild.map(x => 'w:' + x)]; }
      const w = id === self && type === 'wild' ? {uses_dict: refsOf(text).dict, uses_pick: refsOf(text).pick, uses_wild: refsOf(text).wild} : pm.wildcards.find(x => x.name === n); if(!w) return [];
      return [...w.uses_dict.map(x => 'd:' + x), ...pickTo(w.uses_pick), ...w.uses_wild.flatMap(x => /[*?]/.test(x) ? wildNames().filter(y => globRe(x).test(y)).map(y => 'w:' + y) : ['w:' + x])]; };
    const seen = new Set(), stack = [[self, [self]]]; let loop = null;
    while(stack.length && !loop){ const [id, path] = stack.pop(); for(const nx of next(id)){ if(nx === self){ loop = [...path, nx]; break; } if(!seen.has(nx)){ seen.add(nx); stack.push([nx, [...path, nx]]); } } }
    if(loop) probs.push({msg: t('prompts.circularReference') + loop.map(x => x[0] === 'd' ? '$' + x.slice(2) : `__${x.slice(2)}__`).join(' → ')});
  }

  // 1. 健全性ステータス（最上部）
  if(!probs.length){
    R.append(el('div', 'pm-status ok', t('prompts.referencesSyntaxOK')));
  } else {
    const st = el('div', 'pm-status ng');
    st.append(el('div', 'pm-status-hd', t('prompts.check', {n: probs.length})));
    for(const p of probs){
      const row = el('div', 'pm-prob-row');
      row.append(el('span', null, p.msg));
      if(p.create){
        const a = el('a', null, t('common.create'));
        a.onclick = () => createPromptItem(p.create.type, p.create.name);
        row.append(a);
      }
      st.append(row);
    }
    R.append(st);
  }

  // 2. 展開プレビューカード
  const pvCard = el('div', 'pm-icard');
  const pvHead = el('div', 'pm-icard-head');
  pvHead.append(el('span', null, type === 'preset' ? t('prompts.expansionPreviewPositive') : t('prompts.expansionPreview')));
  const re = el('button', 'ghost', t('prompts.reroll')); re.type = 'button';
  pvHead.append(re);
  const pvl = el('div');
  pvCard.append(pvHead, pvl);
  R.append(pvCard);

  const doPrev = async () => {
    let body = previewText != null ? previewText : text;
    if(type === 'wild'){
      const lines = stripCommentsKeepLines(text).split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#'));
      if(!lines.length){ pvl.replaceChildren(el('div', 'hint', t('prompts.noOptions'))); return; }
      body = '{' + lines.map(l => l.replace(/\|/g, '｜')).join('|') + '}';
    } else if(!body.trim()){
      pvl.replaceChildren(el('div', 'hint', t('prompts.empty')));
      return;
    }
    try{
      const j = await (await fetch('/api/expand', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({text: body, n: 3, profile: appState.curProfile})})).json();
      pvl.innerHTML = '';
      for(const r of j.results){
        const box = el('div', 'pv2');
        box.append(document.createTextNode(r || t('common.emptyParen')));
        if(r){
          const cp = el('button', 'pv2-cp', '⎘'); cp.type = 'button'; cp.title = t('prompts.copyResult');
          cp.onclick = () => pmCopyText(r, t('prompts.expansionResult'));
          box.append(cp);
        }
        pvl.append(box);
      }
      for(const w of j.warnings || []) pvl.append(el('div', 'ngc', '⚠ ' + w));
    }catch{ pvl.replaceChildren(el('div', 'hint', t('common.expandFailed'))); }
  };
  re.onclick = doPrev; clearTimeout(pmPrevTimer); pmPrevTimer = setTimeout(doPrev, 220);

  // 3. 使っているLoRAカード（該当があるときのみ）
  if(loraStems.length){
    const lrCard = el('div', 'pm-icard');
    const lrHead = el('div', 'pm-icard-head');
    lrHead.append(el('span', null, t('prompts.lorasUsed', {n: loraStems.length})));
    lrCard.append(lrHead);
    const list = el('div');
    for(const st of loraStems){
      const it = loraByStem(st);
      const c = el('div', 'lrc');
      if(thumbUrl('lora', it)){ const im = el('img'); im.src = thumbUrl('lora', it); c.append(im); } else c.append(el('div', 'ph2'));
      const tx = el('div', 'lrc-tx');
      tx.append(el('b', null, it?.info?.model_name || st), el('div', 'hint', it ? [it.info?.version_name, it.info?.base_model].filter(Boolean).join(' · ') || it.name : t('prompts.notFoundLocally')));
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
    ...pm.dict.filter(e => !(type === 'dict' && (e.name === name || e.name.startsWith(name + '/'))) && (type === 'dict' ? usesDict(refsOf(e.content).dict) : refsOf(e.content).wild.some(w => w === name || (/[*?]/.test(w) && globRe(w).test(name))))).map(e => ({type: 'dict', name: e.name})),
    ...pm.wildcards.filter(w => !(type === 'wild' && w.name === name) && (type === 'dict' ? usesDict(w.uses_dict) : w.uses_wild.some(x => x === name || (/[*?]/.test(x) && globRe(x).test(name))))).map(w => ({type: 'wild', name: w.name})),
  ];
  const refCard = el('div', 'pm-icard');
  const refHead = el('div', 'pm-icard-head');
  refHead.append(el('span', null, t('prompts.references')));
  refCard.append(refHead);

  const mkRefLink = r => {
    const exists = r.type === 'dict' ? dn.has(r.name) : wildExists(r.name);
    const a = el('a', exists ? (r.type === 'dict' ? 'd' : 'w') : 'miss', r.type === 'dict' ? '$' + r.name : `__${r.name}__`);
    a.title = exists ? t('prompts.clickOpen') : t('prompts.doesnTExistYetClick');
    a.onclick = () => {
      if(exists) trySelect({type: r.type, name: r.name});
      else if(!/[*?]/.test(r.name)) createPromptItem(r.type, r.name);
      else toast(t('prompts.openFolderWildcardsTree'));
    };
    return a;
  };
  // 「この中で使っている」は、祖先の中身から入るものも含める
  const rfAll = ancs.length ? refsOf(ancText + '\n' + text) : rf;
  const uses = [...new Set(rfAll.dict)].map(n => ({type: 'dict', name: n})).concat([...new Set(rfAll.wild)].map(n => ({type: 'wild', name: n})));
  const g1 = el('div', 'pm-ref-grp');
  g1.append(el('div', 'hint', t('prompts.uses')));
  const u1 = el('div', 'refl');
  uses.length ? uses.forEach(r => u1.append(mkRefLink(r))) : u1.append(el('span', 'hint', t('common.none')));
  g1.append(u1);
  refCard.append(g1);

  if(type !== 'preset'){
    const g2 = el('div', 'pm-ref-grp');
    g2.append(el('div', 'hint', t('prompts.usedBy')));
    const u2 = el('div', 'refl');
    name ? (usedBy.length ? usedBy.forEach(r => u2.append(mkRefLink(r))) : u2.append(el('span', 'hint', t('common.none')))) : u2.append(el('span', 'hint', t('prompts.shownAfterSaving')));
    g2.append(u2);
    refCard.append(g2);
  }
  R.append(refCard);
}

export function initPromptsView() {
  for(const b of $('modeTabs').querySelectorAll('button[data-mode]')) b.onclick = () => setMode(b.dataset.mode);

  $('pmQ').addEventListener('input', renderPmTree);
  for(const b of $('pmFilter').querySelectorAll('button[data-flt]')){
    b.onclick = () => { pmFilter = b.dataset.flt; renderPmTree(); };
  }
  $('pmNew').onclick = () => openPmNewMenu($('pmNew'));
}
