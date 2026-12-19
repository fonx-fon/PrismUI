// LoRA シート: LoRA / セット / 差分パーツのシートを作り保存する。LLM が使えるときはトリガーワード・説明文（＋選んだサンプル）から下書きを作る
// 設計は docs/lora-sheet.md。モデル詳細の「LoRA シート」タブと、独立した「LoRA シート」タブ（views/sheets.js）に出す
import { t } from '../core/i18n.js';
import { $, askConfirm, el, store, toast } from '../core/dom.js';
import { appState } from '../core/state.js';
import { DICT_NAME, syncPromptHl } from '../prompt/highlight.js';
import { loadSozai, sheetByStem, sheetLlm, sheetLoraParts, sheetNames } from '../prompt/sozai-core.js';
import { browsers, renderChips, stemOf, switchProfile } from './models.js';
import { save } from './form.js';

// 読み込みの順番（import の輪）で DICT_NAME がまだないことがあるので、使うときに作る
const segOk = s => new RegExp(`^${DICT_NAME}$`).test(s) && !s.includes('/');
const isAdult = n => typeof n === 'number' ? n >= 4 : /mature|x/i.test(String(n || ''));
const civThumb = u => (u || '').replace(/\/(width=\d+|original=true)\//, '/width=240/');

// 下書きに使える問い合わせ先（2 つ以上あれば選ぶ欄を出す）。選んだものは詳細を閉じても覚えておく
// 取得は sozai-core の 1 か所だけ（% の記法を扱うかの判定にも使う）。ないときは下書きまわりを出さず、手で書く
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

  // 作者のサンプル一覧（選択は既定 0 件。推奨強さ推定には全サンプルの meta を使う）
  let allSamples = [], promptSamples = [], civitaiTrained = null;
  const selectedIdx = new Set();
  let samplesReady = Promise.resolve();
  // 説明文と説明文内の Civitai リンク一覧（選択は既定 0 件）
  let descData = {description: '', versionName: '', versions: []};
  let linkItems = [];
  const selectedLinks = new Set();
  let descReady = Promise.resolve();

  const field = (cls, ph, val) => { const i = el('input', cls); i.placeholder = ph; i.value = val || ''; i.oninput = () => i.classList.remove('ng'); return i; };
  const bindTarget = elm => {
    elm.onfocus = () => {
      lastTa = elm;
      for(const x of root.querySelectorAll('.ls-ta.cur')) x.classList.remove('cur');
      elm.classList.add('cur');
    };
    return elm;
  };
  const area = val => {
    const ta = el('textarea', 'ls-ta'); ta.value = val || ''; ta.rows = 2; ta.spellcheck = false;
    ta.addEventListener('input', () => fit(ta)); requestAnimationFrame(() => fit(ta));
    return bindTarget(ta);
  };
  const tagInput = (val, ph) => {
    const i = field('ls-ta ls-tag-in', ph || t('studio.sheet.tagsPh'), val); i.spellcheck = false;
    return bindTarget(i);
  };

  // 段の名前の欄: 親の部分（固定）＋ 自分の段
  const nameRow = (prefix, input) => { const r = el('div', 'ls-name'); r.append(el('span', 'ls-pre', '%' + prefix), input); return r; };

  // ---- パーツ編集 UI（択一 / ON-OFF） ----
  function optionRow(opt, isFirst){
    const r = el('div', 'ls-part-row');
    const nm = field('ls-pnm', isFirst ? t('studio.sheet.optionDefaultPh') : t('studio.sheet.optionName'), opt.name);
    const tg = tagInput(opt.content, t('studio.sheet.tagsPh'));
    const x = el('button', 'ghost', '×'); x.type = 'button'; x.onclick = () => r.remove();
    r.append(nm, tg, x);
    r._get = () => ({name: nm.value.trim(), content: tg.value.trim(), input: nm});
    return r;
  }

  function choiceBlock(ch){
    const box = el('div', 'ls-choice');
    const head = el('div', 'ls-part-head');
    const nm = field('ls-pnm', t('studio.sheet.choiceName'), ch.name);
    const add = el('button', 'ghost', t('studio.sheet.addOption')); add.type = 'button';
    const x = el('button', 'ghost', '×'); x.type = 'button'; x.onclick = () => box.remove();
    head.append(el('span', 'ls-badge', t('studio.sheet.choiceLabel')), nm, add, x);
    const list = el('div', 'ls-opt-list');
    (ch.options || []).forEach((o, i) => list.append(optionRow(o, i === 0)));
    add.onclick = () => list.append(optionRow({name: '', content: ''}, list.children.length === 0));
    box.append(head, list);
    box._get = () => ({name: nm.value.trim(), input: nm, options: [...list.children].map(r => r._get())});
    return box;
  }

  function toggleRow(tg){
    const r = el('div', 'ls-part-row ls-toggle');
    const def = el('input'); def.type = 'checkbox'; def.checked = !!tg.default; def.title = t('studio.sheet.toggleDefaultTitle');
    const nm = field('ls-pnm', t('studio.sheet.toggleName'), tg.name);
    const tags = tagInput(tg.content, t('studio.sheet.tagsOnPh'));
    const offTags = tagInput(tg.off_content, t('studio.sheet.tagsOffPh'));
    offTags.classList.add('ls-off-in');
    const x = el('button', 'ghost', '×'); x.type = 'button'; x.onclick = () => r.remove();
    r.append(def, nm, tags, offTags, x);
    r._get = () => ({name: nm.value.trim(), content: tags.value.trim(), off_content: offTags.value.trim(), default: def.checked, input: nm});
    return r;
  }

  function outfitCard(o, chara, idx){
    const c = el('div', 'ls-card ls-outfit');
    const nm = field('nmin', t('studio.sheet.outfitName'), o.name || t('studio.sheet.outfitN', {n: idx + 1}));
    const head = el('div', 'ls-head');
    const x = el('button', 'ghost', '×'); x.type = 'button'; x.title = t('studio.sheet.removeOutfit');
    x.onclick = () => { c.remove(); chara.relabel(); };
    const pre = el('span', 'ls-pre');
    head.append(pre, nm);
    if(o.samples > 0) head.append(el('span', 'hint', t('studio.sheet.samplesN', {n: o.samples})));
    head.append(x);
    const ta = area(o.content);

    // パーツ領域（択一・ON/OFF）
    const parts = el('div', 'ls-parts');
    const chBox = el('div', 'ls-choices');
    const tgBox = el('div', 'ls-toggles');
    (o.choices || []).forEach(ch => chBox.append(choiceBlock(ch)));
    (o.toggles || []).forEach(tg => tgBox.append(toggleRow(tg)));
    const pBtns = el('div', 'ls-pbtns');
    const bCh = el('button', 'ghost', t('studio.sheet.addChoice')); bCh.type = 'button';
    bCh.onclick = () => chBox.append(choiceBlock({name: '', options: [{name: '', content: ''}, {name: '', content: ''}]}));
    const bTg = el('button', 'ghost', t('studio.sheet.addToggle')); bTg.type = 'button';
    bTg.onclick = () => tgBox.append(toggleRow({name: '', content: '', default: false}));
    pBtns.append(bCh, bTg);
    parts.append(chBox, tgBox, pBtns);

    c.append(head, ta, parts);
    c._get = () => ({
      name: nm.value.trim(),
      content: ta.value,
      input: nm,
      choices: [...chBox.children].map(x => x._get()),
      toggles: [...tgBox.children].map(x => x._get()),
    });
    c._pre = pre;
    return c;
  }

  function charaCard(ch, idx){
    const c = el('div', 'ls-card ls-chara');
    const nm = field('nmin', t('studio.sheet.charaName'), ch.name || t('studio.sheet.charaN', {n: idx + 1}));
    const head = el('div', 'ls-head');
    const pre = el('span', 'ls-pre');
    const add = el('button', 'ghost ls-addo', t('studio.sheet.addOutfit')); add.type = 'button';
    const x = el('button', 'ghost', '×'); x.type = 'button'; x.title = t('studio.sheet.removeChara');
    head.append(pre, nm, add, x);
    const ta = area(ch.content);
    const outs = el('div', 'ls-outs');
    c.append(head, ta, outs);
    c.relabel = () => {
      // 1 人だけの形では、衣装はシート名の直下（%名前/衣装）
      const base = (loraName.value.trim() || '?') + '/' + (c.classList.contains('solo') ? '' : (nm.value.trim() || '?') + '/');
      for(const o of outs.children) o._pre.textContent = '%' + base;
    };
    nm.addEventListener('input', c.relabel);
    add.onclick = () => { outs.append(outfitCard({name: '', content: '', choices: [], toggles: []}, c, outs.children.length)); c.relabel(); };
    x.onclick = () => { c.remove(); relabel(); };
    (ch.outfits || []).forEach((o, i) => outs.append(outfitCard(o, c, i)));
    c._get = () => ({name: nm.value.trim(), content: ta.value, input: nm, outfits: [...outs.children].map(o => o._get())});
    c._pre = pre;
    c._nm = nm; c._ta = ta;
    return c;
  }

  // キャラが 1 人のときは 2 段（%名前 = LoRA 特別枠＋共通特徴、%名前/衣装）にする
  const isSolo = () => charas.children.length === 1 && charas.firstElementChild.classList.contains('solo');
  const unSolo = () => {
    const c = charas.firstElementChild;
    if(!c?.classList.contains('solo')) return;
    c._ta.value = loraTa.value.trim(); requestAnimationFrame(() => fit(c._ta));
    loraTa.value = ''; fit(loraTa);
    c._nm.value = loraName.value.trim();
    c.classList.remove('solo');
  };

  // ---- 上部バー ----
  const bar = el('div', 'ls-bar');
  const stat = el('span', 'hint');
  const note = el('div', 'ls-note'); note.hidden = true;
  let made = false;
  const bRe = el('button', null, t('studio.sheet.make')); bRe.type = 'button'; bRe.title = t('studio.sheet.makeTitle');
  const bSave = el('button', 'go', t('studio.sheet.save')); bSave.type = 'button'; bSave.disabled = true;
  const bMgr = el('button', 'ghost', t('studio.sheet.openManager')); bMgr.type = 'button'; bMgr.hidden = true;
  bMgr.onclick = () => { $('det')?.close(); window.dispatchEvent(new CustomEvent('hub:open-sheets', {detail: {name: savedName, profile: sheetProf}})); };
  const bDel = el('button', 'ghost danger', t('studio.sheet.delete')); bDel.type = 'button'; bDel.hidden = true;
  stat.textContent = t('studio.sheet.ready');
  const pick = el('select', 'ls-pick'); pick.title = t('studio.sheet.llmPick'); pick.setAttribute('aria-label', t('studio.sheet.llmPick'));
  const choices = sheetLlm.choices;
  for(const c of choices) pick.append(new Option(c, c));
  pick.hidden = choices.length < 2 || !llmOn;
  bRe.hidden = !llmOn;
  if(choices.includes(picked)) pick.value = picked; else picked = pick.value;
  pick.onchange = () => { picked = pick.value; };
  bar.append(stat, pick, bRe, bSave, bMgr, bDel);

  const main = el('div', 'ls-main');
  const side = el('div', 'ls-side');
  const body = el('div', 'ls-body'); body.append(main, side);
  root.append(el('div', 'hint ls-lead', t(llmOn ? 'studio.sheet.lead' : 'studio.sheet.leadManual')), bar, note, body);

  // LoRA 特別枠（シート名・LoRA ファイル名・既定の重み・TE 重み）＋ 共通タグ
  const loraName = field('nmin', t('studio.sheet.loraName'), ctx.defaultName || '');
  const loraStemIn = field('ls-stem', t('studio.sheet.loraStem'), ctx.stem || ''); loraStemIn.spellcheck = false;
  const weightIn = field('ls-num', '1', '1'); weightIn.type = 'number'; weightIn.step = '0.05'; weightIn.min = '-2'; weightIn.max = '4';
  const clipWeightIn = field('ls-num', t('studio.sheet.clipWeightPh'), ''); clipWeightIn.type = 'number'; clipWeightIn.step = '0.05'; clipWeightIn.min = '-2'; clipWeightIn.max = '4';
  const loraTa = area(''); loraTa.placeholder = t('studio.sheet.commonTagsPh');
  const charas = el('div', 'ls-charas');
  const relabel = () => {
    const base = (loraName.value.trim() || '?') + '/';
    for(const c of charas.children){ c._pre.textContent = '%' + base; c.relabel(); }
  };
  loraName.addEventListener('input', relabel);
  const loraCard = el('div', 'ls-card ls-lora');
  const lh = el('div', 'ls-head'); lh.append(nameRow('', loraName));
  const specRow = el('div', 'ls-loraspec');
  specRow.append(
    el('span', 'ls-lbadge', 'LoRA'), loraStemIn,
    el('label', 'ls-wlbl', t('studio.sheet.weight')), weightIn,
    el('label', 'ls-wlbl', t('studio.sheet.clipWeight')), clipWeightIn,
  );
  loraCard.append(lh, specRow, loraTa);
  const addChara = el('button', 'ghost ls-addc', t('studio.sheet.addChara')); addChara.type = 'button';
  addChara.onclick = () => { unSolo(); charas.append(charaCard({name: '', content: '', outfits: [{name: '', content: '', choices: [], toggles: []}]}, charas.children.length)); relabel(); };
  main.append(loraCard, charas, addChara);

  // ---- 右サイドバー: サンプル選択（既定 0 件） ----
  const sampBox = el('details', 'ls-samples'); sampBox.open = true;
  const sampSum = el('summary');
  const sampCnt = el('span', 'n', '0 / 0');
  sampSum.append(t('studio.sheet.pickSamples'), ' ', sampCnt);
  const sampCtrl = el('div', 'ls-sctrl');
  const bSelAll = el('button', 'ghost', t('studio.sheet.selectAll')); bSelAll.type = 'button';
  const bClrAll = el('button', 'ghost', t('studio.sheet.clearAll')); bClrAll.type = 'button';
  sampCtrl.append(bSelAll, bClrAll);
  const sampGrid = el('div', 'ls-sgrid');
  sampBox.append(sampSum, el('div', 'hint', t('studio.sheet.pickSamplesHint')), sampCtrl, sampGrid);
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
  const linkBox = el('details', 'ls-links'); linkBox.open = false;
  const linkSum = el('summary');
  const linkCnt = el('span', 'n', '0 / 0');
  linkSum.append(t('studio.sheet.pickLinks'), ' ', linkCnt);
  const linkCtrl = el('div', 'ls-sctrl');
  const bLinkAll = el('button', 'ghost', t('studio.sheet.selectAll')); bLinkAll.type = 'button';
  const bLinkClr = el('button', 'ghost', t('studio.sheet.clearAll')); bLinkClr.type = 'button';
  linkCtrl.append(bLinkAll, bLinkClr);
  const linkList = el('div', 'ls-llist');
  const linkAddRow = el('div', 'ls-ladd');
  const linkIn = field('', t('studio.sheet.addLinkPh'), '');
  const bLinkAdd = el('button', 'ghost', t('studio.sheet.addLinkBtn')); bLinkAdd.type = 'button';
  linkAddRow.append(linkIn, bLinkAdd);
  linkBox.append(linkSum, el('div', 'hint', t('studio.sheet.pickLinksHint')), linkCtrl, linkList, linkAddRow);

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
  const chipBox = (title, hint, open) => {
    const d = el('details', 'ls-chips'); d.open = open;
    const s = el('summary'); const cnt = el('span', 'n', '0'); s.append(title, ' ', cnt); d.append(s);
    if(hint) d.append(el('div', 'hint', hint));
    const box = el('div', 'tags'); d.append(box);
    d.fill = tags => {
      box.innerHTML = ''; cnt.textContent = String(tags.length);
      for(const tg of tags){
        const b = el('span', 'tag', tg); b.title = t('studio.sheet.chipTitle');
        b.onclick = () => {
          if(!lastTa || !root.contains(lastTa)){ toast(t('studio.sheet.pickFieldFirst'), 2200); return; }
          const v = lastTa.value.replace(/[\s,]+$/, '');
          lastTa.value = v ? v + ', ' + tg : tg;
          fit(lastTa);
          b.remove(); cnt.textContent = String(box.children.length);
        };
        box.append(b);
      }
    };
    return d;
  };
  const pend = chipBox(t('studio.sheet.pending'), t('studio.sheet.pendingHint'), true);
  const drop = chipBox(t('studio.sheet.dropped'), t('studio.sheet.droppedHint'), false);
  const pasteBox = el('details', 'ls-paste');
  const ps = el('summary'); ps.append(t('studio.sheet.addPrompts')); pasteBox.append(ps);
  const pta = el('textarea'); pta.rows = 5; pta.placeholder = t('studio.sheet.addPromptsPh');
  pasteBox.append(el('div', 'hint', t('studio.sheet.addPromptsHint')), pta);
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
  const fillForm = (spec, charList, sheetName) => {
    loraStemIn.value = spec.stem || '';
    weightIn.value = spec.weight != null ? String(spec.weight) : '1';
    clipWeightIn.value = spec.clip_weight != null ? String(spec.clip_weight) : '';
    loraTa.value = spec.common || '';
    charas.innerHTML = '';
    (charList || []).forEach((ch, i) => charas.append(charaCard(ch, i)));
    if(charList?.length === 1){
      const ch = charList[0];
      loraTa.value = [loraTa.value, ch.content].map(s => (s || '').trim()).filter(Boolean).join(', ');
      if(sheetName) loraName.value = sheetName;
      else if(ch.name && !savedName) loraName.value = ch.name;
      charas.firstElementChild.classList.add('solo');
    }else if(sheetName){
      loraName.value = sheetName;
    }
    requestAnimationFrame(() => fit(loraTa));
    relabel();
  };

  const fillDraft = d => {
    const lp = d.lora?.weight != null
      ? {stem: d.lora.stem || ctx.stem || '', weight: d.lora.weight, clip_weight: null, common: d.lora.common || ''}
      : sheetLoraParts({lora_stem: ctx.stem || '', lora: d.lora?.content || ''});
    fillForm(lp, d.chars || [], savedName || '');
    pend.fill(d.pending || []); drop.fill(d.dropped || []);
    stat.textContent = t('studio.sheet.stat', {samples: d.stats?.samples ?? 0, bundles: d.stats?.bundles ?? 0});
    const lines = [];
    if(d.llm) lines.push(t('studio.sheet.byLlm', {model: d.model, s: (d.ms / 1000).toFixed(1)}));
    else lines.push(t('studio.sheet.noLlm') + (d.reason ? ' ' + t('studio.sheet.noLlmReason', {reason: d.reason}) : ''));
    if(d.stats?.llm_dropped) lines.push(t('studio.sheet.llmDropped', {n: d.stats.llm_dropped}));
    for(const w of d.warnings || []) lines.push('⚠ ' + w);
    note.textContent = lines.join('\n'); note.hidden = false; note.classList.toggle('warn', !d.llm);
  };

  // 保存済みシートがあれば最初から編集状態で開く
  const existing = ctx.existing || sheetByStem(ctx.stem, sheetProf);
  if(existing){
    savedName = existing.name;
    made = true;
    fillForm(sheetLoraParts(existing), existing.chars, existing.name);
    const bundles = (existing.chars || []).reduce((a, c) => a + (c.outfits?.length || 0), 0);
    stat.textContent = t('studio.sheet.statSaved', {name: existing.name, bundles});
    bRe.textContent = t('studio.sheet.remake'); bRe.title = t('studio.sheet.remakeTitle');
    bSave.disabled = false; bDel.hidden = false; bMgr.hidden = !!opts.standalone;
  }else if(opts.standalone || !llmOn){
    // 管理画面で新規作成するとき・LLM がないときは、空の 1 人シートを用意して、手で書いてすぐ保存できるようにする
    made = true;
    fillForm({stem: ctx.stem || '', weight: 1, clip_weight: null, common: ''}, [{name: ctx.defaultName || '', content: '', outfits: [{name: '', content: '', choices: [], toggles: []}]}], ctx.defaultName || '');
    if(!llmOn) stat.textContent = t('studio.sheet.readyManual');
    bSave.disabled = false;
  }

  // ---- 下書き取得 ----
  async function fetchDraft(pasted){
    await Promise.all([samplesReady, descReady]);
    const trained = civitaiTrained || ctx.trainedWords || [];
    let linked = [], linkErrors = [];
    const chosenLinks = linkItems.filter(it => selectedLinks.has(linkKey(it)));
    if(chosenLinks.length){
      stat.textContent = t('studio.sheet.fetchingLinks');
      try{
        const lr = await fetch('/api/civitai/linked-materials', {
          method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({items: chosenLinks.map(x => ({model_id: x.model_id, version_id: x.version_id, url: x.url}))}),
        });
        const lj = await lr.json();
        if(lr.ok){ linked = lj.items || []; linkErrors = lj.errors || []; }
        else linkErrors = [lj.detail || lr.statusText];
      }catch(e){ linkErrors = [e.message]; }
      stat.textContent = t('studio.sheet.making');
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
    stat.textContent = t('studio.sheet.making'); note.hidden = true; bRe.disabled = bSave.disabled = pick.disabled = bDel.disabled = true;
    try{
      fillDraft(await fetchDraft(splitPasted(pta.value)));
      if(!made){ made = true; bRe.textContent = t('studio.sheet.remake'); bRe.title = t('studio.sheet.remakeTitle'); }
    }
    catch(e){ stat.textContent = t('studio.sheet.failed') + e.message; }
    finally{ bRe.disabled = pick.disabled = bDel.disabled = false; bSave.disabled = !made; }
  };
  bRe.onclick = async () => {
    if(made && !await askConfirm({title: t('studio.sheet.remake'), message: t('studio.sheet.remakeConfirm'), okLabel: t('studio.sheet.remake')})) return;
    make();
  };

  // ---- 保存（PUT /api/lora-sheets） ----
  bSave.onclick = async () => {
    for(const x of root.querySelectorAll('.ng')) x.classList.remove('ng');
    const ng = (input, msg) => { input.classList.add('ng'); input.focus(); toast(msg, 3500); return null; };
    const top = loraName.value.trim().replace(/^[%@]/, '');
    if(!top) return ng(loraName, t('studio.sheet.nameEmpty'));
    if(!segOk(top)) return ng(loraName, t('studio.sheet.nameBad', {name: top}));
    if(top !== savedName && sheetNames(sheetProf).has(top)) return ng(loraName, t('studio.sheet.nameTaken', {name: '%' + top}));

    const checkOutfits = outfits => {
      const seenO = new Set(), out = [];
      for(const o of outfits){
        if(!o.name) return ng(o.input, t('studio.sheet.nameEmpty'));
        if(!segOk(o.name)) return ng(o.input, t('studio.sheet.nameBad', {name: o.name}));
        if(seenO.has(o.name)) return ng(o.input, t('studio.sheet.nameDup', {name: o.name}));
        seenO.add(o.name);
        const seenG = new Set(), cleanCh = [];
        for(const ch of o.choices || []){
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
        for(const tg of o.toggles || []){
          if(!tg.name) return ng(tg.input, t('studio.sheet.nameEmpty'));
          if(!segOk(tg.name)) return ng(tg.input, t('studio.sheet.nameBad', {name: tg.name}));
          if(seenT.has(tg.name)) return ng(tg.input, t('studio.sheet.nameDup', {name: tg.name}));
          seenT.add(tg.name);
          cleanTg.push({name: tg.name, content: tg.content, off_content: tg.off_content || '', default: !!tg.default});
        }
        out.push({name: o.name, content: o.content.trim(), choices: cleanCh, toggles: cleanTg});
      }
      return out;
    };

    const stemVal = loraStemIn.value.trim();
    const wParsed = parseFloat(weightIn.value);
    const weightVal = Number.isFinite(wParsed) ? wParsed : 1;
    const wcRaw = clipWeightIn.value.trim();
    const wcParsed = wcRaw !== '' ? parseFloat(wcRaw) : null;
    const clipWeightVal = (wcParsed !== null && Number.isFinite(wcParsed)) ? wcParsed : null;

    let commonVal = '';
    const charsOut = [];
    if(isSolo()){
      const outs = checkOutfits(charas.firstElementChild._get().outfits);
      if(!outs) return;
      charsOut.push({name: top, content: loraTa.value.trim(), outfits: outs});
    }else{
      commonVal = loraTa.value.trim();
      const seenC = new Set();
      for(const c of charas.children){
        const ch = c._get();
        if(!ch.name) return ng(ch.input, t('studio.sheet.nameEmpty'));
        if(!segOk(ch.name)) return ng(ch.input, t('studio.sheet.nameBad', {name: ch.name}));
        if(seenC.has(ch.name)) return ng(ch.input, t('studio.sheet.nameDup', {name: ch.name}));
        seenC.add(ch.name);
        const outs = checkOutfits(ch.outfits);
        if(!outs) return;
        charsOut.push({name: ch.name, content: ch.content.trim(), outfits: outs});
      }
    }

    try{
      const r = await fetch('/api/lora-sheets', {
        method: 'PUT', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          name: top, profile: sheetProf, lora_stem: stemVal, weight: weightVal, clip_weight: clipWeightVal,
          common: commonVal, memo: '', chars: charsOut, old_name: savedName,
        }),
      });
      const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
      savedName = top; bDel.hidden = false; bMgr.hidden = !!opts.standalone;
      await loadSozai();
      opts.onSaved?.(top);
      const totalOuts = charsOut.reduce((a, c) => a + c.outfits.length, 0);
      stat.textContent = t('studio.sheet.statSaved', {name: top, bundles: totalOuts});
      const done = el('div', 'ls-done');
      done.append(el('b', null, t('studio.sheet.saved', {name: '%' + top, n: totalOuts})));
      const ins = el('button', null, t('studio.sheet.insertPrompt')); ins.type = 'button';
      const firstOut = charsOut.length === 1 && charsOut[0].outfits.length === 1 ? `/${charsOut[0].outfits[0].name}` : '';
      ins.onclick = () => insertToPrompt('%' + top + firstOut, !!opts.standalone, sheetProf);
      done.append(ins);
      root.querySelector('.ls-done')?.remove();
      bar.after(done);
    }catch(e){ toast(t('studio.sheet.canTSave') + e.message, 5000); }
  };

  // ---- 削除（DELETE /api/lora-sheets/{name}） ----
  bDel.onclick = async () => {
    if(!savedName) return;
    if(!await askConfirm({title: t('studio.sheet.delete'), message: t('studio.sheet.deleteConfirm', {name: savedName}), okLabel: t('studio.sheet.delete'), danger: true})) return;
    try{
      const r = await fetch('/api/lora-sheets/' + encodeURIComponent(savedName) + '?profile=' + encodeURIComponent(sheetProf), {method: 'DELETE'});
      if(!r.ok) throw new Error((await r.json()).detail || r.statusText);
      const old = savedName; savedName = null; bDel.hidden = true; bMgr.hidden = true;
      stat.textContent = t(llmOn ? 'studio.sheet.ready' : 'studio.sheet.readyManual');
      root.querySelector('.ls-done')?.remove();
      await loadSozai();
      opts.onDeleted?.(old);
      toast(t('studio.sheet.deleted', {name: old}), 2200);
    }catch(e){ toast(t('studio.sheet.canTDelete') + e.message, 5000); }
  };

  return root;
}
