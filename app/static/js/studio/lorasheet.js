// LoRA キャラシート: サンプルのプロンプトから LoRA / キャラ / 衣装に分けた下書きを作り、直して辞書の親子として保存する
// 設計は docs/lora-sheet.md。モデル詳細の「キャラシート」タブに出す
import { t } from '../core/i18n.js';
import { askConfirm, el, toast } from '../core/dom.js';
import { DICT_NAME } from '../prompt/highlight.js';
import { dictNames, loadSozai } from '../prompt/sozai-core.js';
import { openSozai } from '../views/sozai.js';

// 読み込みの順番（import の輪）で DICT_NAME がまだないことがあるので、使うときに作る
const segOk = s => new RegExp(`^${DICT_NAME}$`).test(s) && !s.includes('/');

// 使える問い合わせ先（2 つ以上あれば選ぶ欄を出す）。選んだものは詳細を閉じても覚えておく
// 取得はここ 1 か所だけ（モデル詳細も sheetOn() で使う）
let choices = [], picked = '';
fetch('/api/lora-sheet/status').then(r => r.json()).then(j => { choices = j.choices || []; }).catch(() => {});
export const sheetOn = () => choices.length > 0;

// 下書きを作る。作者のサンプル（あれば）と、貼り付けたプロンプトから
async function fetchDraft(ctx, pasted){
  let images = [], trained = ctx.trainedWords || [], description = '', versionName = '', versions = [];
  if(ctx.versionId){
    try{
      const r = await fetch(`/api/civitai/samples/${ctx.versionId}`); const j = await r.json();
      // トリガーワードは Civitai の元の形（衣装ごとの塊）を使う。手元の情報ファイルは 1 語ずつに分けてあることがある
      if(r.ok){ images = (j.images || []).map(im => ({meta: im.meta || {}})); if(j.trained_words?.length) trained = j.trained_words; }
    }catch{}
    try{
      const r = await fetch(`/api/civitai/description/${ctx.versionId}`); const j = await r.json();
      if(r.ok){ description = [j.version, j.model].filter(Boolean).join('\n\n'); versionName = j.version_name || ''; versions = j.versions || []; }
    }catch{}
  }
  const r = await fetch('/api/lora-sheet/draft', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({images, prompts: pasted, trained_words: trained, description, version_name: versionName, versions, version_id: ctx.versionId || null, lora_stem: ctx.stem, use: picked || null})});
  const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
  return j;
}

// 欄の高さを中身に合わせる（長い衣装のタグも全部見えるように）
const fit = ta => { ta.style.height = 'auto'; ta.style.height = (ta.scrollHeight + 2) + 'px'; };

// 貼り付け欄: 空行で区切って 1 つずつのプロンプトにする
const splitPasted = v => v.split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);

export function createSheet(ctx){
  // ctx: {stem, versionId, trainedWords, defaultName, category}
  const root = el('div', 'lsheet');
  let lastTa = null;
  let pasted = '';

  const field = (cls, ph, val) => { const i = el('input', cls); i.placeholder = ph; i.value = val || ''; i.oninput = () => i.classList.remove('ng'); return i; };
  const area = (val) => {
    const ta = el('textarea', 'ls-ta'); ta.value = val || ''; ta.rows = 2; ta.spellcheck = false;
    ta.addEventListener('input', () => fit(ta)); requestAnimationFrame(() => fit(ta));
    ta.onfocus = () => { lastTa = ta; for(const x of root.querySelectorAll('.ls-ta.cur')) x.classList.remove('cur'); ta.classList.add('cur'); };
    return ta;
  };

  // 段の名前の欄: 親の部分（固定）＋ 自分の段
  const nameRow = (prefix, input) => { const r = el('div', 'ls-name'); r.append(el('span', 'ls-pre', '$' + prefix), input); return r; };

  function outfitCard(o, chara, idx){
    const c = el('div', 'ls-card ls-outfit');
    const nm = field('nmin', t('studio.sheet.outfitName'), o.name || t('studio.sheet.outfitN', {n: idx + 1}));
    const head = el('div', 'ls-head');
    const x = el('button', 'ghost', '×'); x.type = 'button'; x.title = t('studio.sheet.removeOutfit');
    x.onclick = () => { c.remove(); chara.relabel(); };
    const pre = el('span', 'ls-pre');
    head.append(pre, nm);
    if(o.samples != null) head.append(el('span', 'hint', t('studio.sheet.samplesN', {n: o.samples})));
    head.append(x);
    const ta = area(o.content);
    c.append(head, ta);
    c._get = () => ({name: nm.value.trim(), content: ta.value, input: nm});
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
      // 1 人だけの形では、衣装は LoRA の段の直下（$LoRA/衣装）
      const base = (loraName.value.trim() || '?') + '/' + (c.classList.contains('solo') ? '' : (nm.value.trim() || '?') + '/');
      for(const o of outs.children) o._pre.textContent = '$' + base;
    };
    nm.addEventListener('input', c.relabel);
    add.onclick = () => { outs.append(outfitCard({name: '', content: ''}, c, outs.children.length)); c.relabel(); };
    x.onclick = () => { c.remove(); relabel(); };
    (ch.outfits || []).forEach((o, i) => outs.append(outfitCard(o, c, i)));
    c._get = () => ({name: nm.value.trim(), content: ta.value, input: nm, outfits: [...outs.children].map(o => o._get())});
    c._pre = pre;
    c._nm = nm; c._ta = ta;
    return c;
  }

  // キャラが 1 人のときは 2 段（$LoRA = LoRA タグ・トリガー・特徴、$LoRA/衣装）にする。
  // キャラのカードは名前と特徴の欄を隠し、衣装を並べるだけにする
  const isSolo = () => charas.children.length === 1 && charas.firstElementChild.classList.contains('solo');
  // 1 人の形をやめて 3 段に戻す（キャラを足したとき）。LoRA の欄の LoRA タグ以外をキャラの特徴に移す
  const unSolo = () => {
    const c = charas.firstElementChild;
    if(!c?.classList.contains('solo')) return;
    const tags = loraTa.value.split(',').map(s => s.trim()).filter(Boolean);
    const isLora = s => /^<lora:/i.test(s);
    loraTa.value = tags.filter(isLora).join(', '); fit(loraTa);
    c._ta.value = tags.filter(s => !isLora(s)).join(', '); requestAnimationFrame(() => fit(c._ta));
    c._nm.value = loraName.value.trim();
    c.classList.remove('solo');
  };

  // ---- 組み立て ----
  const bar = el('div', 'ls-bar');
  const stat = el('span', 'hint');
  const note = el('div', 'ls-note'); note.hidden = true;
  // 開いただけでは問い合わせない（使う LLM を選んでから押す）。1 回作ったら「作り直す」に変わる
  let made = false;
  const bRe = el('button', null, t('studio.sheet.make')); bRe.type = 'button'; bRe.title = t('studio.sheet.makeTitle');
  const bSave = el('button', 'go', t('studio.sheet.save')); bSave.type = 'button'; bSave.disabled = true;
  stat.textContent = t('studio.sheet.ready');
  const pick = el('select', 'ls-pick'); pick.title = t('studio.sheet.llmPick'); pick.setAttribute('aria-label', t('studio.sheet.llmPick'));
  for(const c of choices) pick.append(new Option(c, c));
  pick.hidden = choices.length < 2;
  if(choices.includes(picked)) pick.value = picked; else picked = pick.value;
  pick.onchange = () => { picked = pick.value; };
  bar.append(stat, pick, bRe, bSave);

  const main = el('div', 'ls-main');
  const side = el('div', 'ls-side');
  const body = el('div', 'ls-body'); body.append(main, side);
  root.append(el('div', 'hint ls-lead', t('studio.sheet.lead')), bar, note, body);

  const loraName = field('nmin', t('studio.sheet.loraName'), ctx.defaultName || '');
  const loraCat = field('', t('common.category'), ctx.category || ''); loraCat.setAttribute('list', 'catList'); loraCat.style.width = '120px';
  const loraTa = area('');
  const charas = el('div', 'ls-charas');
  const relabel = () => {
    const base = (loraName.value.trim() || '?') + '/';
    for(const c of charas.children){ c._pre.textContent = '$' + base; c.relabel(); }
  };
  loraName.addEventListener('input', relabel);
  const loraCard = el('div', 'ls-card ls-lora');
  const lh = el('div', 'ls-head'); lh.append(nameRow('', loraName), loraCat);
  loraCard.append(lh, loraTa);
  const addChara = el('button', 'ghost ls-addc', t('studio.sheet.addChara')); addChara.type = 'button';
  addChara.onclick = () => { unSolo(); charas.append(charaCard({name: '', content: '', outfits: [{name: '', content: ''}]}, charas.children.length)); relabel(); };
  main.append(loraCard, charas, addChara);

  // 保留・残さない: タグを押すと、最後に選んだ欄の末尾に入る
  const chipBox = (title, hint, open) => {
    const d = el('details', 'ls-chips'); d.open = open;
    const s = el('summary'); const cnt = el('span', 'n'); s.append(title, ' ', cnt); d.append(s);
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
  side.append(pend, drop, pasteBox);

  const fill = d => {
    loraTa.value = d.lora?.content || '';
    charas.innerHTML = '';
    (d.chars || []).forEach((ch, i) => charas.append(charaCard(ch, i)));
    if(d.chars?.length === 1){
      // 1 人: キャラの特徴は LoRA の段へ、仮の名前はキャラ名にする
      const ch = d.chars[0];
      loraTa.value = [loraTa.value, ch.content].map(s => (s || '').trim()).filter(Boolean).join(', ');
      if(ch.name) loraName.value = ch.name;
      charas.firstElementChild.classList.add('solo');
    }
    requestAnimationFrame(() => fit(loraTa));
    relabel();
    pend.fill(d.pending || []); drop.fill(d.dropped || []);
    stat.textContent = t('studio.sheet.stat', {samples: d.stats?.samples ?? 0, bundles: d.stats?.bundles ?? 0});
    // LLM で分けたか。使えなかったときは理由と、代わりの仕組みで作ったことを出す
    const lines = [];
    if(d.llm) lines.push(t('studio.sheet.byLlm', {model: d.model, s: (d.ms / 1000).toFixed(1)}));
    else lines.push(t('studio.sheet.noLlm') + (d.reason ? ' ' + t('studio.sheet.noLlmReason', {reason: d.reason}) : ''));
    if(d.stats?.llm_dropped) lines.push(t('studio.sheet.llmDropped', {n: d.stats.llm_dropped}));
    for(const w of d.warnings || []) lines.push('⚠ ' + w);
    note.textContent = lines.join('\n'); note.hidden = false; note.classList.toggle('warn', !d.llm);
  };

  const make = async () => {
    stat.textContent = t('studio.sheet.making'); note.hidden = true; bRe.disabled = bSave.disabled = pick.disabled = true;
    try{
      fill(await fetchDraft(ctx, splitPasted(pasted = pta.value)));
      if(!made){ made = true; bRe.textContent = t('studio.sheet.remake'); bRe.title = t('studio.sheet.remakeTitle'); }
    }
    catch(e){ stat.textContent = t('studio.sheet.failed') + e.message; }
    finally{ bRe.disabled = pick.disabled = false; bSave.disabled = !made; }
  };
  bRe.onclick = async () => {
    // 直した分は消える（作り直しで上書きする）。消えると困る操作なので確かめる。まだ作っていなければ消えるものはない
    if(made && !await askConfirm({title: t('studio.sheet.remake'), message: t('studio.sheet.remakeConfirm'), okLabel: t('studio.sheet.remake')})) return;
    make();
  };

  // ---- 保存: 全部の段を確かめてから、親 → 子 → 孫の順でまとめて送る ----
  bSave.onclick = async () => {
    for(const x of root.querySelectorAll('.ng')) x.classList.remove('ng');
    const ng = (input, msg) => { input.classList.add('ng'); input.focus(); toast(msg, 3500); return null; };
    const top = loraName.value.trim().replace(/^\$/, '');
    if(!top) return ng(loraName, t('studio.sheet.nameEmpty'));
    if(!segOk(top)) return ng(loraName, t('studio.sheet.nameBad', {name: top}));
    if(dictNames().has(top)) return ng(loraName, t('studio.sheet.nameTaken', {name: '$' + top}));
    const entries = [{name: top, category: loraCat.value, content: loraTa.value}];
    const seenC = new Set();
    const pushOutfits = (outfits, base) => {
      const seenO = new Set();
      for(const o of outfits){
        if(!o.name) return ng(o.input, t('studio.sheet.nameEmpty'));
        if(!segOk(o.name)) return ng(o.input, t('studio.sheet.nameBad', {name: o.name}));
        if(seenO.has(o.name)) return ng(o.input, t('studio.sheet.nameDup', {name: o.name}));
        seenO.add(o.name);
        entries.push({name: `${base}/${o.name}`, content: o.content});
      }
      return true;
    };
    if(isSolo()){
      if(!pushOutfits(charas.firstElementChild._get().outfits, top)) return;
    }else for(const c of charas.children){
      const ch = c._get();
      if(!ch.name) return ng(ch.input, t('studio.sheet.nameEmpty'));
      if(!segOk(ch.name)) return ng(ch.input, t('studio.sheet.nameBad', {name: ch.name}));
      if(seenC.has(ch.name)) return ng(ch.input, t('studio.sheet.nameDup', {name: ch.name}));
      seenC.add(ch.name);
      entries.push({name: `${top}/${ch.name}`, content: ch.content});
      if(!pushOutfits(ch.outfits, `${top}/${ch.name}`)) return;
    }
    try{
      const r = await fetch('/api/dict/batch', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({entries})});
      const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
      await loadSozai();
      const done = el('div', 'ls-done');
      done.append(el('b', null, t('studio.sheet.saved', {name: '$' + top, n: entries.length})));
      const open = el('button', null, t('studio.sheet.openInPrompts')); open.type = 'button';
      open.onclick = () => { document.getElementById('det')?.close(); openSozai('dict', top); };
      done.append(open);
      root.querySelector('.ls-done')?.remove();
      bar.after(done);
    }catch(e){ toast(t('studio.sheet.canTSave') + e.message, 5000); }
  };

  return root;
}
