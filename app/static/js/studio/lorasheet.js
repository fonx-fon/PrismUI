// LoRA シート: LoRA / パターン / 差分パーツのシートを作り保存する。LLM が使えるときはトリガーワード・説明文（＋選んだサンプル）から下書きを作る
// 設計は docs/lora-sheet.md。モデル詳細の「LoRA シート」タブと、独立した「LoRA シート」タブ（views/sheets.js）に出す
import { t } from '../core/i18n.js';
import { $, askConfirm, el, store, toast } from '../core/dom.js';
import { closePop } from '../core/menus.js';
import { appState } from '../core/state.js';
import { DICT_NAME, syncPromptHl } from '../prompt/highlight.js';
import { loadPrompts, sheetByName, sheetByStem, sheetCat, sheetCategories, sheetLlm, sheetLoraParts, sheetNames } from '../prompt/prompts-core.js';
import { browsers, renderChips, stemOf, switchProfile } from './models.js';
import { save } from './form.js';

// 読み込みの順番（import の輪）で DICT_NAME がまだないことがあるので、使うときに作る
const segOk = s => new RegExp(`^${DICT_NAME}$`).test(s) && !s.includes('/');
const isAdult = n => typeof n === 'number' ? n >= 4 : /mature|x/i.test(String(n || ''));
const civThumb = u => (u || '').replace(/\/(width=\d+|original=true)\//, '/width=240/');

// 下書きに使える問い合わせ先（2 つ以上あれば選ぶ欄を出す）。選んだものは詳細を閉じても覚えておく
// 取得は prompts-core の 1 か所だけ（% の記法を扱うかの判定にも使う）。ないときは下書きまわりを出さず、手で書く
let picked = '';
export const sheetOn = () => sheetLlm.choices.length > 0;

// 欄の高さを中身に合わせる（長い衣装のタグも全部見えるように）
const fit = ta => { if(ta.tagName !== 'TEXTAREA') return; ta.style.height = 'auto'; ta.style.height = (ta.scrollHeight + 2) + 'px'; };

// 貼り付け欄: 空行で区切って 1 つずつのプロンプトにする
const splitPasted = v => v.split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);

// ポジティブ欄へ %名前 を入れる（別プロファイルのシートなら自動でプロファイルも切り替える）
async function insertToPrompt(text, standalone, prof){
  if(prof && prof !== appState.curProfile){
    await switchProfile(prof);
    if(appState.curProfile !== prof) return;
  }
  const ta = $('pos'); if(!ta) return;
  const v = ta.value.replace(/\s+$/, '');
  ta.value = v + (v && !/,$/.test(v) ? ', ' : (v ? ' ' : '')) + text;
  renderChips(); syncPromptHl(); save(); browsers.lora.mark();
  if(standalone) document.querySelector('#modeTabs button[data-mode="gen"]')?.click();
  else $('det')?.close();
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  toast(t('studio.detail.added') + text, 1500);
}

// 記法・使い方のコンパクトなヘルプポップ（dialog 内でも背面へ隠れないよう最寄り dialog に載せる）
function showSheetHelp(anchor, llmOn){
  if(appState.popEl?.dataset?.kind === 'sheet-help'){ closePop(); return; }
  closePop();
  const box = el('div', 'pm-help-pop');
  box.append(el('b', null, t('studio.sheet.helpTitle')));
  const rows = [
    ['tk-s', '%name', t('prompt.syntax.row.sheetBase')],
    ['tk-s', '%name/pattern', t('prompt.syntax.row.sheetOutfit')],
    ['tk-s', '%name:0.8/pattern', t('prompt.syntax.row.sheetWeight')],
    ['tk-s', '%name/pattern(opt, +on, -off)', t('prompt.syntax.row.sheetOpt')],
    ['tk-s', '%name/*', t('prompt.syntax.row.sheetPick')],
  ];
  for(const [cls, code, desc] of rows){
    const r = el('div', 'pm-help-row');
    r.append(el('code', cls, code), el('span', null, desc));
    box.append(r);
  }
  const foot = el('div', 'hint');
  foot.style.marginTop = '4px';
  foot.textContent = (llmOn ? t('studio.sheet.helpClickTag') + ' · ' : '') + t('studio.sheet.helpCtrlS');
  box.append(foot);

  const pop = el('div', 'pop');
  pop.dataset.kind = 'sheet-help';
  pop.style.width = 'min(24rem, calc(100vw - 1rem))';
  pop.append(box);
  const host = anchor.closest('dialog') || document.body;
  host.append(pop);
  appState.popEl = pop;
  const r = anchor.getBoundingClientRect();
  const pr = pop.getBoundingClientRect();
  const left = r.right - pr.width;
  const rawTop = r.bottom + 6;
  const top = rawTop + pr.height > innerHeight - 8 ? Math.max(8, r.top - pr.height - 6) : rawTop;
  pop.style.left = Math.max(8, Math.min(left, innerWidth - pr.width - 8)) + 'px';
  pop.style.top = Math.max(8, Math.min(top, innerHeight - pr.height - 8)) + 'px';
}

// シート名の初期値（Civitai のモデル名の頭、なければファイル名から）
export function sheetDefaultName(it){
  const mn = (it?.info?.model_name || '').split(/\s[(\-–|]|\(/)[0].trim().replace(/[^A-Za-z0-9_\-\u3040-\u30ff\u3400-\u9fff\uff00-\uffef]+/g, '_').replace(/^_|_$/g, '');
  if(mn) return mn;
  return stemOf(it?.name || '').replace(/[^A-Za-z0-9_\-\u3040-\u30ff\u3400-\u9fff\uff00-\uffef]+/g, '_').slice(0, 40);
}

export function createSheet(ctx, opts = {}){
  // ctx: {stem, profile?, versionId, trainedWords, defaultName, existing?}
  // opts: {standalone?, onSaved?, onDeleted?}
  const root = el('div', 'lsheet');
  const llmOn = sheetOn();
  const sheetProf = ctx.profile || appState.curProfile || 'sdxl';
  let lastTa = null;
  let savedName = null;
  let dirty = false;
  let filling = false;

  // 作者のサンプル一覧（選択は既定 0 件。推奨強さ推定には全サンプルの meta を使う）
  let allSamples = [], promptSamples = [], civitaiTrained = null;
  const selectedIdx = new Set();
  let samplesReady = Promise.resolve();
  // 説明文と説明文内の Civitai リンク一覧（選択は既定 0 件）
  let descData = {description: '', versionName: '', versions: []};
  let linkItems = [];
  const selectedLinks = new Set();
  let descReady = Promise.resolve();

  const dirtyBadge = el('span', 'ls-dirty', t('studio.sheet.dirty'));
  dirtyBadge.hidden = true;
  const setDirty = on => {
    dirty = !!on;
    dirtyBadge.hidden = !dirty;
  };
  const markDirty = () => { if(!filling && !dirty) setDirty(true); };

  const field = (cls, ph, val) => {
    const i = el('input', cls); i.placeholder = ph; i.value = val || '';
    i.oninput = () => { i.classList.remove('ng'); markDirty(); };
    return i;
  };
  const bindTarget = elm => {
    elm.onfocus = () => {
      lastTa = elm;
      for(const x of root.querySelectorAll('.ls-ta.cur')) x.classList.remove('cur');
      elm.classList.add('cur');
    };
    return elm;
  };
  const area = (val, ph = '') => {
    const ta = el('textarea', 'ls-ta'); ta.value = val || ''; ta.rows = 2; ta.spellcheck = false;
    if(ph) ta.placeholder = ph;
    ta.addEventListener('input', () => { fit(ta); markDirty(); });
    requestAnimationFrame(() => fit(ta));
    return bindTarget(ta);
  };
  const tagInput = (val, ph) => {
    const i = field('ls-ta ls-tag-in', ph || t('studio.sheet.tagsPh'), val); i.spellcheck = false;
    return bindTarget(i);
  };

  // パス入力ボックス（固定の親プレフィックス + 自分の段を一体化）
  const segWrap = (input, preEl) => {
    const w = el('div', 'ls-segwrap');
    w.append(preEl, input);
    return w;
  };

  // ---- パーツ編集 UI（択一 / ON-OFF） ----
  function optionRow(opt, isFirst){
    const r = el('div', 'ls-part-row ls-opt-row');
    const nm = field('ls-pnm', isFirst ? t('studio.sheet.optionDefaultPh') : t('studio.sheet.optionName'), opt.name);
    const tg = tagInput(opt.content, t('studio.sheet.tagsPh'));
    const x = el('button', 'ghost ls-x', '×'); x.type = 'button';
    x.onclick = () => { r.remove(); markDirty(); };
    r.append(nm, tg, x);
    r._get = () => ({name: nm.value.trim(), content: tg.value.trim(), input: nm});
    return r;
  }

  function choiceBlock(ch){
    const box = el('div', 'ls-choice');
    const head = el('div', 'ls-part-head');
    const nm = field('ls-pnm', t('studio.sheet.choiceName'), ch.name);
    const add = el('button', 'ghost ls-mini', t('studio.sheet.addOption')); add.type = 'button';
    const x = el('button', 'ghost ls-x', '×'); x.type = 'button';
    x.onclick = () => { box.remove(); markDirty(); };
    head.append(el('span', 'ls-badge ls-badge-ch', t('studio.sheet.choiceLabel')), nm, add, x);
    const list = el('div', 'ls-opt-list');
    (ch.options || []).forEach((o, i) => list.append(optionRow(o, i === 0)));
    add.onclick = () => { list.append(optionRow({name: '', content: ''}, list.children.length === 0)); markDirty(); };
    box.append(head, list);
    box._get = () => ({name: nm.value.trim(), input: nm, options: [...list.children].map(r => r._get())});
    return box;
  }

  function toggleRow(tg){
    const r = el('div', 'ls-part-row ls-toggle');
    const def = el('input'); def.type = 'checkbox'; def.checked = !!tg.default; def.title = t('studio.sheet.toggleDefaultTitle');
    def.onchange = () => markDirty();
    const badge = el('span', 'ls-badge ls-badge-tg', t('studio.sheet.toggleLabel'));
    badge.title = t('studio.sheet.toggleDefaultTitle');
    const nm = field('ls-pnm', t('studio.sheet.toggleName'), tg.name);
    const tags = tagInput(tg.content, t('studio.sheet.tagsOnPh'));
    const offTags = tagInput(tg.off_content, t('studio.sheet.tagsOffPh'));
    offTags.classList.add('ls-off-in');
    const x = el('button', 'ghost ls-x', '×'); x.type = 'button';
    x.onclick = () => { r.remove(); markDirty(); };
    r.append(def, badge, nm, tags, offTags, x);
    r._get = () => ({name: nm.value.trim(), content: tags.value.trim(), off_content: offTags.value.trim(), default: def.checked, input: nm});
    return r;
  }

  function createPartsArea(choices = [], toggles = [], {defaultToggleOn = false} = {}){
    const parts = el('div', 'ls-parts');
    const chBox = el('div', 'ls-choices');
    const tgBox = el('div', 'ls-toggles');
    const set = (chs, tgs) => {
      chBox.innerHTML = '';
      tgBox.innerHTML = '';
      (chs || []).forEach(ch => chBox.append(choiceBlock(ch)));
      (tgs || []).forEach(tg => tgBox.append(toggleRow(tg)));
    };
    set(choices, toggles);
    const pBtns = el('div', 'ls-pbtns');
    const bCh = el('button', 'ghost ls-mini', t('studio.sheet.addChoice')); bCh.type = 'button';
    bCh.onclick = () => { chBox.append(choiceBlock({name: '', options: [{name: '', content: ''}, {name: '', content: ''}]})); markDirty(); };
    const bTg = el('button', 'ghost ls-mini', t('studio.sheet.addToggle')); bTg.type = 'button';
    bTg.onclick = () => { tgBox.append(toggleRow({name: '', content: '', default: defaultToggleOn})); markDirty(); };
    pBtns.append(bCh, bTg);
    parts.append(chBox, tgBox, pBtns);
    parts._get = () => ({
      choices: [...chBox.children].map(x => x._get()),
      toggles: [...tgBox.children].map(x => x._get()),
    });
    parts._set = set;
    return parts;
  }

  function outfitCard(o, chara, idx){
    const c = el('div', 'ls-card ls-outfit');
    const nm = field('nmin', t('studio.sheet.outfitName'), o.name || t('studio.sheet.outfitN', {n: idx + 1}));
    const head = el('div', 'ls-head');
    const x = el('button', 'ghost ls-x', '×'); x.type = 'button'; x.title = t('studio.sheet.removeOutfit');
    x.onclick = () => { c.remove(); chara.relabel(); syncTreeMeta(); markDirty(); };
    const pre = el('span', 'ls-pre');
    head.append(segWrap(nm, pre));
    if(o.samples > 0) head.append(el('span', 'ls-pill', t('studio.sheet.samplesN', {n: o.samples})));
    head.append(x);
    const ta = area(o.content, t('studio.sheet.tagsPh'));
    const parts = createPartsArea(o.choices || [], o.toggles || []);

    c.append(head, ta, parts);
    c._get = () => ({
      name: nm.value.trim(),
      content: ta.value,
      input: nm,
      ...parts._get(),
    });
    c._pre = pre;
    c._nm = nm;
    return c;
  }

  const outfitEls = outs => [...outs.querySelectorAll(':scope > .ls-outfit')];
  const charaEls = () => [...charas.querySelectorAll(':scope > .ls-chara')];

  function charaCard(ch, idx){
    const c = el('div', 'ls-card ls-chara');
    const nm = field('nmin', t('studio.sheet.charaName'), ch.name || t('studio.sheet.charaN', {n: idx + 1}));
    const head = el('div', 'ls-head');
    const pre = el('span', 'ls-pre');
    const x = el('button', 'ghost ls-x', '×'); x.type = 'button'; x.title = t('studio.sheet.removeChara');
    head.append(el('span', 'ls-badge ls-badge-grp', t('studio.sheet.groupBadge')), segWrap(nm, pre), x);
    const ta = area(ch.content, t('studio.sheet.tagsPh'));
    const parts = createPartsArea(ch.choices || [], ch.toggles || [], {defaultToggleOn: true});
    const outs = el('div', 'ls-outs ls-branch');
    const footRow = el('div', 'ls-foot-row');
    const footAdd = el('button', 'ls-add-foot', t('studio.sheet.addOutfit')); footAdd.type = 'button';
    const footSplit = el('button', 'ls-add-foot ls-add-split', t('studio.sheet.splitGroups')); footSplit.type = 'button';
    footSplit.title = t('studio.sheet.splitGroupsTitle');
    footRow.append(footAdd, footSplit);
    outs.append(footRow);
    c.append(head, ta, parts, outs);
    c.relabel = () => {
      // 1 人だけの形では、衣装はシート名の直下（%名前/衣装）
      const base = (loraName.value.trim() || '?') + '/' + (c.classList.contains('solo') ? '' : (nm.value.trim() || '?') + '/');
      for(const o of outfitEls(outs)) o._pre.textContent = '%' + base;
    };
    c.addOutfit = (focus = true) => {
      const card = outfitCard({name: '', content: '', choices: [], toggles: []}, c, outfitEls(outs).length);
      outs.insertBefore(card, footRow);
      c.relabel();
      syncTreeMeta();
      markDirty();
      if(focus){
        card.scrollIntoView({block: 'nearest', behavior: 'smooth'});
        card._nm.focus();
        card._nm.select();
      }
      return card;
    };
    nm.addEventListener('input', c.relabel);
    footAdd.onclick = () => c.addOutfit(true);
    footSplit.onclick = () => addGroup();
    x.onclick = () => { c.remove(); maybeReSolo(); relabel(); syncTreeMeta(); markDirty(); };
    (ch.outfits || []).forEach((o, i) => outs.insertBefore(outfitCard(o, c, i), footRow));
    c._get = () => ({name: nm.value.trim(), content: ta.value, input: nm, ...parts._get(), outfits: outfitEls(outs).map(o => o._get())});
    c._pre = pre;
    c._nm = nm; c._ta = ta; c._parts = parts; c._outs = outs; c._footSplit = footSplit;
    return c;
  }

  // キャラが 1 人のときは 2 段（%名前 = LoRA 特別枠＋共通特徴、%名前/衣装）にする
  const isSolo = () => { const cs = charaEls(); return cs.length === 1 && cs[0].classList.contains('solo'); };
  const unSolo = () => {
    const c = charaEls()[0];
    if(!c?.classList.contains('solo')) return;
    c._ta.value = loraTa.value.trim(); requestAnimationFrame(() => fit(c._ta));
    loraTa.value = ''; fit(loraTa);
    const lp = loraParts._get();
    c._parts._set(lp.choices, lp.toggles);
    loraParts._set([], []);
    c._nm.value = loraName.value.trim();
    c.classList.remove('solo');
  };
  // 親とグループを 1 段（solo）へ統合するとき、同名パーツは展開で優先される近い階層（グループ側）を残す
  const mergeParts = (parentList, childList) => {
    const childNames = new Set((childList || []).map(x => (x.name || '').trim()).filter(Boolean));
    return [...(parentList || []).filter(x => !childNames.has((x.name || '').trim())), ...(childList || [])];
  };
  // グループを削除して残り 1 件（または 0 件）になったら 2 段（solo）へ戻す
  const maybeReSolo = () => {
    let cs = charaEls();
    if(!cs.length){
      const c = charaCard({name: loraName.value.trim(), content: '', outfits: []}, 0);
      c.classList.add('solo');
      charas.insertBefore(c, addCharaRow);
      return;
    }
    if(cs.length === 1 && !cs[0].classList.contains('solo')){
      const c = cs[0];
      loraTa.value = [loraTa.value, c._ta.value].map(s => (s || '').trim()).filter(Boolean).join(', ');
      c._ta.value = '';
      const lp = loraParts._get(), cp = c._parts._get();
      loraParts._set(mergeParts(lp.choices, cp.choices), mergeParts(lp.toggles, cp.toggles));
      c._parts._set([], []);
      c.classList.add('solo');
      requestAnimationFrame(() => fit(loraTa));
    }
  };

  // ---- 上部統一ヘッダー（シート名 + 分類 + アクション） ----
  const headbar = el('div', 'ls-headbar');
  const loraName = field('nmin', t('studio.sheet.loraName'), ctx.defaultName || '');
  const nameWrap = el('div', 'ls-namewrap');
  nameWrap.append(el('span', 'ls-affix', '%'), loraName);

  const catIn = field('ls-cat', t('studio.sheet.categoryPh'), '');
  const catListId = 'lsCatList-' + sheetProf;
  catIn.setAttribute('list', catListId);
  const refreshCatList = () => {
    let dl = $(catListId);
    if(!dl){ dl = document.createElement('datalist'); dl.id = catListId; document.body.append(dl); }
    dl.innerHTML = '';
    for(const c of sheetCategories(sheetProf)) dl.append(new Option(c));
  };
  refreshCatList();
  const catWrap = el('div', 'ls-catwrap');
  catWrap.append(el('span', 'ls-cat-lbl', t('studio.sheet.category')), catIn);

  const acts = el('div', 'ls-acts');
  let made = false;

  const pick = el('select', 'ls-pick'); pick.title = t('studio.sheet.llmPick'); pick.setAttribute('aria-label', t('studio.sheet.llmPick'));
  const choices = sheetLlm.choices;
  for(const c of choices) pick.append(new Option(c, c));
  pick.hidden = choices.length < 2 || !llmOn;
  if(choices.includes(picked)) pick.value = picked; else picked = pick.value;
  pick.onchange = () => { picked = pick.value; };

  const bRe = el('button', null, t('studio.sheet.make')); bRe.type = 'button'; bRe.title = t('studio.sheet.makeTitle');
  bRe.hidden = !llmOn;

  const bIns = el('button', 'ghost', t('studio.sheet.insertPrompt')); bIns.type = 'button'; bIns.hidden = true;
  bIns.onclick = () => {
    if(!savedName) return;
    // 未保存のフォーム編集内容ではなく、保存済みシートの実データから挿入文字列を組み立てる
    const s = sheetByName(savedName, sheetProf);
    const chars = s?.chars || [];
    const firstOut = chars.length === 1 && (chars[0].outfits?.length || 0) === 1 && chars[0].outfits[0].name
      ? '/' + chars[0].outfits[0].name : '';
    insertToPrompt('%' + savedName + firstOut, !!opts.standalone, sheetProf);
  };

  const bMgr = el('button', 'ghost', t('studio.sheet.openManager')); bMgr.type = 'button'; bMgr.hidden = true;
  bMgr.onclick = () => { $('det')?.close(); window.dispatchEvent(new CustomEvent('hub:open-sheets', {detail: {name: savedName, profile: sheetProf}})); };

  const bDet = el('button', 'ghost', t('studio.sheet.openLoraDetail')); bDet.type = 'button'; bDet.hidden = true;
  bDet.title = t('studio.sheet.openLoraDetailTitle');

  const bSave = el('button', 'go'); bSave.type = 'button'; bSave.disabled = true;
  bSave.append(t('common.save'), el('kbd', null, 'Ctrl+S'));

  const bDel = el('button', 'ghost danger', t('studio.sheet.delete')); bDel.type = 'button'; bDel.hidden = true;

  const bHelp = el('button', 'ghost ls-help-btn', '?'); bHelp.type = 'button'; bHelp.dataset.popbtn = '1';
  bHelp.title = t('studio.sheet.helpSyntax');
  bHelp.onclick = () => showSheetHelp(bHelp, llmOn);

  const syncSavedBtns = () => {
    const has = !!savedName;
    bIns.hidden = !has;
    bDel.hidden = !has;
    bMgr.hidden = !has || !!opts.standalone;
  };

  acts.append(pick, bRe, bIns, bMgr, bDet, bSave, bDel, bHelp);
  headbar.append(nameWrap, catWrap, dirtyBadge, acts);

  // 警告・フォールバック専用バー（通常時は出さない。閉じる可能）
  const alertBar = el('div', 'ls-alert'); alertBar.hidden = true;
  const alertText = el('div', 'ls-alert-tx');
  const alertClose = el('button', 'ghost ls-x', '×'); alertClose.type = 'button';
  alertClose.onclick = () => { alertBar.hidden = true; };
  alertBar.append(alertText, alertClose);
  const showAlert = lines => {
    if(!lines.length){ alertBar.hidden = true; return; }
    alertText.textContent = lines.join('\n');
    alertBar.hidden = false;
  };

  const main = el('div', 'ls-main');
  const side = el('div', 'ls-side');
  const body = el('div', 'ls-body'); body.append(main, side);
  root.append(headbar, alertBar, body);

  // ---- 親カード（LoRA 特別枠 + 共通タグ） ----
  const loraStemIn = field('ls-stem', t('studio.sheet.loraStem'), ctx.stem || ''); loraStemIn.spellcheck = false;
  const syncDetailBtn = () => { bDet.hidden = !(opts.onOpenDetail && opts.hasLora?.(loraStemIn.value.trim())); };
  loraStemIn.addEventListener('input', syncDetailBtn);
  bDet.onclick = () => opts.onOpenDetail?.(loraStemIn.value.trim());
  root.syncDetailBtn = syncDetailBtn;
  const weightIn = field('ls-num', '1', '1'); weightIn.type = 'number'; weightIn.step = '0.05'; weightIn.min = '-2'; weightIn.max = '4';
  const clipWeightIn = field('ls-num', t('studio.sheet.clipWeightPh'), ''); clipWeightIn.type = 'number'; clipWeightIn.step = '0.05'; clipWeightIn.min = '-2'; clipWeightIn.max = '4';
  const loraTa = area('', t('studio.sheet.commonTagsPh'));

  const loraCard = el('div', 'ls-card ls-root');
  const loraParts = createPartsArea([], [], {defaultToggleOn: true});
  const specRow = el('div', 'ls-loraspec');
  const wGroup = el('div', 'ls-wgrp');
  wGroup.append(
    el('label', 'ls-wlbl', t('studio.sheet.weight')), weightIn,
    el('label', 'ls-wlbl', t('studio.sheet.clipWeight')), clipWeightIn,
  );
  specRow.append(el('span', 'ls-dot'), el('span', 'ls-lbadge', 'LoRA'), loraStemIn, wGroup);
  loraCard.append(specRow, loraTa, loraParts);

  // ---- ツリー領域（親カードから直接グループ / パターンへ接続） ----
  const treeSec = el('div', 'ls-tree');
  const charas = el('div', 'ls-charas');
  const addCharaRow = el('div', 'ls-foot-row');
  const addCharaFoot = el('button', 'ls-add-foot', t('studio.sheet.addChara')); addCharaFoot.type = 'button';
  addCharaRow.append(addCharaFoot);
  charas.append(addCharaRow);

  const syncTreeMeta = () => {
    const solo = isSolo();
    charas.classList.toggle('ls-branch', !solo);
    addCharaRow.hidden = solo;
    for(const c of charaEls()){
      if(c._footSplit) c._footSplit.hidden = !c.classList.contains('solo');
    }
  };

  const relabel = () => {
    const base = (loraName.value.trim() || '?') + '/';
    for(const c of charaEls()){ c._pre.textContent = '%' + base; c.relabel(); }
  };
  loraName.addEventListener('input', relabel);

  const addGroup = () => {
    unSolo();
    const card = charaCard({name: '', content: '', outfits: []}, charaEls().length);
    charas.insertBefore(card, addCharaRow);
    relabel();
    syncTreeMeta();
    markDirty();
    card.scrollIntoView({block: 'nearest', behavior: 'smooth'});
    card._nm.focus();
    card._nm.select();
  };
  addCharaFoot.onclick = addGroup;

  treeSec.append(loraCard, charas);
  main.append(treeSec);

  // ---- 右サイドバー: サンプル選択（既定 0 件） ----
  const sampBox = el('details', 'ls-panel ls-samples'); sampBox.open = true;
  const sampSum = el('summary'); sampSum.title = t('studio.sheet.pickSamplesHint');
  const sampCnt = el('span', 'n', '0 / 0');
  sampSum.append(el('span', 'ls-sum-lbl', t('studio.sheet.pickSamples')), sampCnt);
  const sampCtrl = el('div', 'ls-sctrl');
  const bSelAll = el('button', 'ghost ls-mini', t('studio.sheet.selectAll')); bSelAll.type = 'button';
  const bClrAll = el('button', 'ghost ls-mini', t('studio.sheet.clearAll')); bClrAll.type = 'button';
  sampCtrl.append(bSelAll, bClrAll);
  const sampGrid = el('div', 'ls-sgrid');
  const sampBody = el('div', 'ls-pbody');
  sampBody.append(sampCtrl, sampGrid);
  sampBox.append(sampSum, sampBody);
  sampBox.hidden = !ctx.versionId;

  const updSampUi = () => {
    sampCnt.textContent = `${selectedIdx.size} / ${promptSamples.length}`;
    for(const tile of sampGrid.children){
      tile.classList.toggle('sel', selectedIdx.has(Number(tile.dataset.idx)));
    }
  };
  bSelAll.onclick = () => { promptSamples.forEach((_, i) => selectedIdx.add(i)); updSampUi(); };
  bClrAll.onclick = () => { selectedIdx.clear(); updSampUi(); };

  if(ctx.versionId && llmOn){   // サンプル・説明文は下書きの材料なので、LLM がないときは取りに行かない
    sampGrid.textContent = t('common.loading');
    samplesReady = (async () => {
      try{
        const r = await fetch(`/api/civitai/samples/${ctx.versionId}`);
        const j = await r.json();
        if(!r.ok) throw 0;
        allSamples = j.images || [];
        if(j.trained_words?.length) civitaiTrained = j.trained_words;
        promptSamples = allSamples.filter(im => (im.meta?.prompt || '').trim());
        sampGrid.innerHTML = '';
        if(!promptSamples.length){
          sampCtrl.hidden = true;
          sampGrid.append(el('div', 'hint', t('studio.sheet.pickSamplesEmpty')));
        }else{
          const nsfwOk = () => store.get('civNsfw', false);
          promptSamples.forEach((im, idx) => {
            const tile = el('div', 'ls-stile'); tile.dataset.idx = String(idx);
            tile.title = (im.meta?.prompt || '').slice(0, 600);
            const img = el('img'); img.loading = 'lazy'; img.src = civThumb(im.url);
            if(isAdult(im.nsfw)){ img.dataset.nsfw = '1'; img.classList.toggle('blur', !nsfwOk()); }
            tile.append(img, el('span', 'ls-chk', '✓'));
            tile.onclick = () => {
              if(selectedIdx.has(idx)) selectedIdx.delete(idx); else selectedIdx.add(idx);
              updSampUi();
            };
            sampGrid.append(tile);
          });
        }
        updSampUi();
      }catch{
        sampCtrl.hidden = true;
        sampGrid.replaceChildren(el('div', 'hint', t('studio.sheet.pickSamplesEmpty')));
      }
    })();
  }

  // ---- 右サイドバー: 説明文のリンク先（まとめ LoRA 向け・既定 0 件） ----
  const linkBox = el('details', 'ls-panel ls-links'); linkBox.open = false;
  const linkSum = el('summary'); linkSum.title = t('studio.sheet.pickLinksHint');
  const linkCnt = el('span', 'n', '0 / 0');
  linkSum.append(el('span', 'ls-sum-lbl', t('studio.sheet.pickLinks')), linkCnt);
  const linkCtrl = el('div', 'ls-sctrl');
  const bLinkAll = el('button', 'ghost ls-mini', t('studio.sheet.selectAll')); bLinkAll.type = 'button';
  const bLinkClr = el('button', 'ghost ls-mini', t('studio.sheet.clearAll')); bLinkClr.type = 'button';
  linkCtrl.append(bLinkAll, bLinkClr);
  const linkList = el('div', 'ls-llist');
  const linkAddRow = el('div', 'ls-ladd');
  const linkIn = el('input'); linkIn.placeholder = t('studio.sheet.addLinkPh');
  const bLinkAdd = el('button', 'ghost ls-mini', t('studio.sheet.addLinkBtn')); bLinkAdd.type = 'button';
  linkAddRow.append(linkIn, bLinkAdd);
  const linkBody = el('div', 'ls-pbody');
  linkBody.append(linkCtrl, linkList, linkAddRow);
  linkBox.append(linkSum, linkBody);

  const linkKey = it => `${it.model_id}:${it.version_id || ''}`;
  const renderLinks = () => {
    linkList.innerHTML = '';
    linkCtrl.hidden = !linkItems.length;
    if(!linkItems.length){
      linkList.append(el('div', 'hint', t('studio.sheet.pickLinksEmpty')));
    }else{
      for(const it of linkItems){
        const k = linkKey(it);
        const row = el('label', 'ls-lrow'); row.title = it.url || `models/${it.model_id}`;
        const cb = el('input'); cb.type = 'checkbox'; cb.checked = selectedLinks.has(k);
        cb.onchange = () => { if(cb.checked) selectedLinks.add(k); else selectedLinks.delete(k); linkCnt.textContent = `${selectedLinks.size} / ${linkItems.length}`; };
        row.append(cb, el('span', null, it.label));
        linkList.append(row);
      }
    }
    linkCnt.textContent = `${selectedLinks.size} / ${linkItems.length}`;
  };
  bLinkAll.onclick = () => { linkItems.forEach(it => selectedLinks.add(linkKey(it))); renderLinks(); };
  bLinkClr.onclick = () => { selectedLinks.clear(); renderLinks(); };
  const addManualLink = () => {
    const raw = linkIn.value.trim(); if(!raw) return;
    let mid = null, vid = null;
    if(/^\d+$/.test(raw)) mid = Number(raw);
    else{
      const m = raw.match(/civitai\.(?:com|red|green)\/models\/(\d+)/i);
      if(m){ mid = Number(m[1]); const vm = raw.match(/[?&]modelVersionId=(\d+)/i); if(vm) vid = Number(vm[1]); }
    }
    if(!mid){ toast(t('studio.sheet.addLinkBad'), 2400); return; }
    const item = {model_id: mid, version_id: vid, label: vid ? `models/${mid} (v${vid})` : `models/${mid}`, url: raw};
    const k = linkKey(item);
    if(!linkItems.some(x => linkKey(x) === k)) linkItems.push(item);
    selectedLinks.add(k);
    linkIn.value = '';
    renderLinks();
  };
  bLinkAdd.onclick = addManualLink;
  linkIn.onkeydown = e => { if(e.key === 'Enter'){ e.preventDefault(); addManualLink(); } };
  renderLinks();

  if(ctx.versionId && llmOn){
    descReady = (async () => {
      try{
        const r = await fetch(`/api/civitai/description/${ctx.versionId}`); const j = await r.json();
        if(!r.ok) return;
        descData = {description: [j.version, j.model].filter(Boolean).join('\n\n'), versionName: j.version_name || '', versions: j.versions || []};
        for(const it of j.links || []){
          if(!linkItems.some(x => linkKey(x) === linkKey(it))) linkItems.push(it);
        }
        if(linkItems.length) linkBox.open = true;
        renderLinks();
      }catch{}
    })();
  }

  // ---- 右サイドバー: 保留・残さない・プロンプトを足す ----
  const chipBox = (title, tip, open) => {
    const d = el('details', 'ls-panel ls-chips'); d.open = open;
    const s = el('summary'); if(tip) s.title = tip;
    const cnt = el('span', 'n', '0');
    s.append(el('span', 'ls-sum-lbl', title), cnt);
    const pbody = el('div', 'ls-pbody');
    const box = el('div', 'tags'); pbody.append(box);
    d.append(s, pbody);
    d.fill = tags => {
      box.innerHTML = ''; cnt.textContent = String(tags.length);
      for(const tg of tags){
        const b = el('span', 'tag', tg); b.title = t('studio.sheet.chipTitle');
        b.onclick = () => {
          if(!lastTa || !root.contains(lastTa)){ toast(t('studio.sheet.pickFieldFirst'), 2200); return; }
          const v = lastTa.value.replace(/[\s,]+$/, '');
          lastTa.value = v ? v + ', ' + tg : tg;
          fit(lastTa);
          markDirty();
          b.remove(); cnt.textContent = String(box.children.length);
        };
        box.append(b);
      }
    };
    return d;
  };
  const pend = chipBox(t('studio.sheet.pending'), t('studio.sheet.pendingHint'), false);
  const drop = chipBox(t('studio.sheet.dropped'), t('studio.sheet.droppedHint'), false);
  const pasteBox = el('details', 'ls-panel ls-paste');
  const ps = el('summary'); ps.title = t('studio.sheet.addPromptsHint');
  ps.append(el('span', 'ls-sum-lbl', t('studio.sheet.addPrompts')));
  const pta = el('textarea'); pta.rows = 4; pta.placeholder = t('studio.sheet.addPromptsPh');
  const pBody = el('div', 'ls-pbody'); pBody.append(pta);
  pasteBox.append(ps, pBody);

  if(llmOn) side.append(sampBox, linkBox, pend, drop, pasteBox);
  else{
    // LLM がないときは下書きの材料・結果の欄は出さず、トリガーワードをクリックで足せるようにだけする
    const trig = chipBox(t('studio.sheet.triggerWords'), t('studio.sheet.triggerWordsHint'), true);
    let trigSet = false;
    const setTrig = list => {
      const words = [...new Set((list || []).map(s => String(s).trim()).filter(s => s && !/^<lora:/i.test(s)))];
      trig.fill(words);
      trigSet = words.length > 0;
      side.hidden = !trigSet;
      root.classList.toggle('ls-manual', !trigSet);
    };
    side.append(trig);
    setTrig(ctx.trainedWords);
    // 開いたときに LoRA の一覧がまだなかったら、読めたあとで呼び手が足す（views/sheets.js）。足してあれば何もしない
    root.fillTriggerWords = list => { if(!trigSet) setTrig(list); };
  }

  // ---- フォームへ流し込む（下書き / 保存済みシート共通） ----
  const fillForm = (spec, charList, sheetName, category = undefined, rootParts = null) => {
    filling = true;
    try{
      loraStemIn.value = spec.stem || '';
      if(category !== undefined) catIn.value = category;
      weightIn.value = spec.weight != null ? String(spec.weight) : '1';
      clipWeightIn.value = spec.clip_weight != null ? String(spec.clip_weight) : '';
      loraTa.value = spec.common || '';
      const rCh = rootParts?.choices || [], rTg = rootParts?.toggles || [];
      charas.replaceChildren(addCharaRow);
      (charList || []).forEach((ch, i) => charas.insertBefore(charaCard(ch, i), addCharaRow));
      if(charList?.length === 1){
        const ch = charList[0];
        loraTa.value = [loraTa.value, ch.content].map(s => (s || '').trim()).filter(Boolean).join(', ');
        loraParts._set(mergeParts(rCh, ch.choices), mergeParts(rTg, ch.toggles));
        charaEls()[0]._parts._set([], []);
        if(sheetName) loraName.value = sheetName;
        else if(ch.name && !savedName) loraName.value = ch.name;
        charaEls()[0].classList.add('solo');
      }else{
        loraParts._set(rCh, rTg);
        if(sheetName) loraName.value = sheetName;
      }
      requestAnimationFrame(() => fit(loraTa));
      relabel();
      syncTreeMeta();
      syncDetailBtn();
    }finally{
      filling = false;
    }
  };

  const fillDraft = d => {
    const lp = d.lora?.weight != null
      ? {stem: d.lora.stem || ctx.stem || '', weight: d.lora.weight, clip_weight: null, common: d.lora.common || ''}
      : sheetLoraParts({lora_stem: ctx.stem || '', lora: d.lora?.content || ''});
    fillForm(lp, d.chars || [], savedName || '', undefined, {choices: d.lora?.choices || [], toggles: d.lora?.toggles || []});
    setDirty(true);
    pend.fill(d.pending || []); drop.fill(d.dropped || []);
    if((d.pending || []).length) pend.open = true;

    const warns = [];
    if(!d.llm){
      warns.push(t('studio.sheet.noLlm') + (d.reason ? ' ' + t('studio.sheet.noLlmReason', {reason: d.reason}) : ''));
    }
    for(const w of d.warnings || []) warns.push('⚠ ' + w);
    showAlert(warns);

    if(d.llm){
      const s = (d.ms / 1000).toFixed(1);
      const droppedN = d.stats?.llm_dropped || 0;
      toast(droppedN
        ? t('studio.sheet.byLlmToastDropped', {model: d.model, s, n: droppedN})
        : t('studio.sheet.byLlmToast', {model: d.model, s}), 3200);
    }else{
      toast(t('studio.sheet.noLlm'), 3200);
    }
  };

  // 保存済みシートがあれば最初から編集状態で開く
  const existing = ctx.existing || sheetByStem(ctx.stem, sheetProf);
  if(existing){
    savedName = existing.name;
    made = true;
    fillForm(sheetLoraParts(existing), existing.chars, existing.name, sheetCat(existing), {
      choices: existing.choices || [], toggles: existing.toggles || [],
    });
    setDirty(false);
    bRe.textContent = t('studio.sheet.remake'); bRe.title = t('studio.sheet.remakeTitle');
    bSave.disabled = false;
    syncSavedBtns();
  }else{
    // 新規作成時はパターン 0 件の 2 段シートで開始（共通タグだけでもそのまま保存可。必要ならパターン追加・グループ分け）
    fillForm({stem: ctx.stem || '', weight: 1, clip_weight: null, common: ''}, [{name: ctx.defaultName || '', content: '', outfits: []}], ctx.defaultName || '', '');
    setDirty(false);
    bSave.disabled = false;
    syncSavedBtns();
  }

  // ---- 下書き取得 ----
  async function fetchDraft(pasted){
    await Promise.all([samplesReady, descReady]);
    const trained = civitaiTrained || ctx.trainedWords || [];
    let linked = [], linkErrors = [];
    const chosenLinks = linkItems.filter(it => selectedLinks.has(linkKey(it)));
    if(chosenLinks.length){
      bRe.textContent = t('studio.sheet.fetchingLinks');
      try{
        const lr = await fetch('/api/civitai/linked-materials', {
          method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({items: chosenLinks.map(x => ({model_id: x.model_id, version_id: x.version_id, url: x.url}))}),
        });
        const lj = await lr.json();
        if(lr.ok){ linked = lj.items || []; linkErrors = lj.errors || []; }
        else linkErrors = [lj.detail || lr.statusText];
      }catch(e){ linkErrors = [e.message]; }
      bRe.textContent = t('studio.sheet.making');
    }
    const selImages = [...selectedIdx].sort((a, b) => a - b).map(i => ({meta: promptSamples[i].meta || {}}));
    const strImages = allSamples.map(im => ({meta: im.meta || {}}));
    const r = await fetch('/api/lora-sheet/draft', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        images: selImages, strength_images: strImages, prompts: pasted,
        trained_words: trained, description: descData.description, linked,
        version_name: descData.versionName, versions: descData.versions,
        version_id: ctx.versionId || null, lora_stem: ctx.stem, use: picked || null,
      }),
    });
    const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
    if(linkErrors.length) j.warnings = [...linkErrors, ...(j.warnings || [])];
    return j;
  }

  const make = async () => {
    const prevLabel = made ? t('studio.sheet.remake') : t('studio.sheet.make');
    bRe.textContent = t('studio.sheet.making');
    alertBar.hidden = true;
    bRe.disabled = bSave.disabled = pick.disabled = bDel.disabled = true;
    try{
      fillDraft(await fetchDraft(splitPasted(pta.value)));
      made = true;
      bRe.textContent = t('studio.sheet.remake'); bRe.title = t('studio.sheet.remakeTitle');
    }catch(e){
      bRe.textContent = prevLabel;
      toast(t('studio.sheet.failed') + e.message, 4500);
    }finally{
      bRe.disabled = pick.disabled = bDel.disabled = false;
      bSave.disabled = false;
    }
  };
  bRe.onclick = async () => {
    if(made || dirty){
      if(!await askConfirm({title: t('studio.sheet.remake'), message: t('studio.sheet.remakeConfirm'), okLabel: t('studio.sheet.remake')})) return;
    }
    make();
  };

  // ---- 保存（PUT /api/lora-sheets） ----
  const doSave = async () => {
    if(bSave.disabled) return;
    for(const x of root.querySelectorAll('.ng')) x.classList.remove('ng');
    const ng = (input, msg) => { input.classList.add('ng'); input.focus(); toast(msg, 3500); return null; };
    const top = loraName.value.trim().replace(/^[%@]/, '');
    if(!top) return ng(loraName, t('studio.sheet.nameEmpty'));
    if(!segOk(top)) return ng(loraName, t('studio.sheet.nameBad', {name: top}));
    if(top !== savedName && sheetNames(sheetProf).has(top)) return ng(loraName, t('studio.sheet.nameTaken', {name: '%' + top}));

    const checkParts = obj => {
      const seenG = new Set(), cleanCh = [];
      for(const ch of obj.choices || []){
        if(!ch.name) return ng(ch.input, t('studio.sheet.nameEmpty'));
        if(!segOk(ch.name)) return ng(ch.input, t('studio.sheet.nameBad', {name: ch.name}));
        if(seenG.has(ch.name)) return ng(ch.input, t('studio.sheet.nameDup', {name: ch.name}));
        seenG.add(ch.name);
        const seenOp = new Set(), cleanOp = [];
        for(const op of ch.options || []){
          if(!op.name) return ng(op.input, t('studio.sheet.nameEmpty'));
          if(!segOk(op.name)) return ng(op.input, t('studio.sheet.nameBad', {name: op.name}));
          if(seenOp.has(op.name)) return ng(op.input, t('studio.sheet.nameDup', {name: op.name}));
          seenOp.add(op.name);
          cleanOp.push({name: op.name, content: op.content});
        }
        if(cleanOp.length) cleanCh.push({name: ch.name, options: cleanOp});
      }
      const seenT = new Set(), cleanTg = [];
      for(const tg of obj.toggles || []){
        if(!tg.name) return ng(tg.input, t('studio.sheet.nameEmpty'));
        if(!segOk(tg.name)) return ng(tg.input, t('studio.sheet.nameBad', {name: tg.name}));
        if(seenT.has(tg.name)) return ng(tg.input, t('studio.sheet.nameDup', {name: tg.name}));
        seenT.add(tg.name);
        cleanTg.push({name: tg.name, content: tg.content, off_content: tg.off_content || '', default: !!tg.default});
      }
      return {choices: cleanCh, toggles: cleanTg};
    };

    const checkOutfits = outfits => {
      const seenO = new Set(), out = [];
      for(const o of outfits){
        if(!o.name) return ng(o.input, t('studio.sheet.nameEmpty'));
        if(!segOk(o.name)) return ng(o.input, t('studio.sheet.nameBad', {name: o.name}));
        if(seenO.has(o.name)) return ng(o.input, t('studio.sheet.nameDup', {name: o.name}));
        seenO.add(o.name);
        const pts = checkParts(o);
        if(!pts) return null;
        out.push({name: o.name, content: o.content.trim(), choices: pts.choices, toggles: pts.toggles});
      }
      return out;
    };

    const stemVal = loraStemIn.value.trim();
    const wParsed = parseFloat(weightIn.value);
    const weightVal = Number.isFinite(wParsed) ? wParsed : 1;
    const wcRaw = clipWeightIn.value.trim();
    const wcParsed = wcRaw !== '' ? parseFloat(wcRaw) : null;
    const clipWeightVal = (wcParsed !== null && Number.isFinite(wcParsed)) ? wcParsed : null;

    let commonVal = '', rootChoices = [], rootToggles = [];
    const charsOut = [];
    const rp = checkParts(loraParts._get());
    if(!rp) return;
    if(isSolo()){
      const outs = checkOutfits(charaEls()[0]._get().outfits);
      if(!outs) return;
      charsOut.push({name: top, content: loraTa.value.trim(), choices: rp.choices, toggles: rp.toggles, outfits: outs});
    }else{
      commonVal = loraTa.value.trim();
      rootChoices = rp.choices;
      rootToggles = rp.toggles;
      const seenC = new Set();
      for(const c of charaEls()){
        const ch = c._get();
        if(!ch.name) return ng(ch.input, t('studio.sheet.nameEmpty'));
        if(!segOk(ch.name)) return ng(ch.input, t('studio.sheet.nameBad', {name: ch.name}));
        if(seenC.has(ch.name)) return ng(ch.input, t('studio.sheet.nameDup', {name: ch.name}));
        seenC.add(ch.name);
        const cp = checkParts(ch);
        if(!cp) return;
        const outs = checkOutfits(ch.outfits);
        if(!outs) return;
        charsOut.push({name: ch.name, content: ch.content.trim(), choices: cp.choices, toggles: cp.toggles, outfits: outs});
      }
    }

    try{
      const r = await fetch('/api/lora-sheets', {
        method: 'PUT', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          name: top, profile: sheetProf, category: catIn.value.trim(), lora_stem: stemVal, weight: weightVal, clip_weight: clipWeightVal,
          common: commonVal, memo: '', choices: rootChoices, toggles: rootToggles, chars: charsOut, old_name: savedName,
        }),
      });
      const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
      savedName = top;
      made = true;
      bRe.textContent = t('studio.sheet.remake'); bRe.title = t('studio.sheet.remakeTitle');
      setDirty(false);
      syncSavedBtns();
      await loadPrompts();
      refreshCatList();
      opts.onSaved?.(top);
      const totalOuts = charsOut.reduce((a, c) => a + c.outfits.length, 0);
      toast(totalOuts
        ? t('studio.sheet.saved', {name: '%' + top, n: totalOuts})
        : t('studio.sheet.savedPlain', {name: '%' + top}), 2200);
    }catch(e){ toast(t('studio.sheet.canTSave') + e.message, 5000); }
  };
  bSave.onclick = doSave;

  // ---- 削除（DELETE /api/lora-sheets/{name}） ----
  bDel.onclick = async () => {
    if(!savedName) return;
    if(!await askConfirm({title: t('studio.sheet.delete'), message: t('studio.sheet.deleteConfirm', {name: savedName}), okLabel: t('studio.sheet.delete'), danger: true})) return;
    try{
      const r = await fetch('/api/lora-sheets/' + encodeURIComponent(savedName) + '?profile=' + encodeURIComponent(sheetProf), {method: 'DELETE'});
      if(!r.ok) throw new Error((await r.json()).detail || r.statusText);
      const old = savedName; savedName = null;
      syncSavedBtns();
      setDirty(false);
      await loadPrompts();
      opts.onDeleted?.(old);
      toast(t('studio.sheet.deleted', {name: old}), 2200);
    }catch(e){ toast(t('studio.sheet.canTDelete') + e.message, 5000); }
  };

  return root;
}
