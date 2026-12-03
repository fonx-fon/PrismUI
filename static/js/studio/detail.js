import { $, el, store, toast } from '../core/dom.js';
import { A1111_SAMPLER, A1111_SAMPLER_REV, A1111_SCHED, A1111_SCHED_REV, appState } from '../core/state.js';
import { syncPromptHl } from '../prompt/highlight.js';
import { dictNames, insertAt, loadSozai, makeEditor, sz } from '../prompt/sozai-core.js';
import { applyForm, save } from './form.js';
import { LORA_RE, browsers, fixLoraNames, loraTags, markCkpt, renderChips, setSubPane, stemOf, toggleLora } from './models.js';
import { cv, cvRender } from '../views/downloads.js';
import { openSozai } from '../views/sozai.js';

// ---------- モデル詳細（Civitai・学習タグ・辞書登録） ----------
const civHost = (host, nsfw) => host === 'civitai.red' ? 'civitai.red' : nsfw ? 'civitai.red' : (host === 'civitai.green' ? 'civitai.green' : 'civitai.com');
export const civModelUrl = (mid, vid, host, nsfw) => `https://${civHost(host, nsfw)}/models/${mid}` + (vid ? `?modelVersionId=${vid}` : '');
let det = null;
export function addToPrompt(text){
  const ta = $('pos'), v = ta.value.replace(/\s+$/, '');
  ta.value = v + (v && !/,$/.test(v) ? ', ' : (v ? ' ' : '')) + text; renderChips(); syncPromptHl(); save(); browsers.lora.mark(); toast('追加: ' + text, 1200);
}
function tagList(words, withCount){
  const box = el('div', 'tags');
  for(const w of words){ const [t, n] = withCount ? w : [w];
    const b = el('span', 'tag', t); if(n) b.append(el('small', null, n)); b.title = 'クリックでプロンプトに追加（辞書の登録欄を開いているときは登録欄に追加）';
    b.onclick = () => { if(reg){ insertAt(reg.ed.ta, t); markRegTags(); } else addToPrompt(t); }; box.append(b); }
  return box;
}
function section(title, body, extra){ const d = el('div'); const h = el('h3', null, title); if(extra) h.append(extra); d.append(h, body); return d; }
export async function openDetail(kind, it){
  det = {kind, it, gtab:'samples'}; reg = null; updRegBtn();
  const info0 = it.info || {};
  $('dTitle').textContent = info0.model_name || stemOf(it.name);
  $('dSub').textContent = [info0.version_name, info0.base_model, it.name].filter(Boolean).join(' · ');
  const setDLink = inf => {
    $('dLink').hidden = !inf?.model_id;
    if(inf?.model_id) $('dLink').href = civModelUrl(inf.model_id, inf.version_id, inf.host, inf.nsfw);
  };
  setDLink(info0);
  const updUse = () => { $('dUse').textContent = kind === 'lora' ? (loraTags()[stemOf(it.name).toLowerCase()] !== undefined ? 'プロンプトから外す' : 'プロンプトに追加') : 'このモデルを使う'; };
  $('dUse').onclick = () => { kind === 'lora' ? toggleLora(it.name) : browsers.ckpt.click(it); updUse(); };
  updUse();
  $('dLeft').innerHTML = '<div class="hint">読み込み中…</div>';
  $('dGal').innerHTML = '';
  $('det').showModal();
  let d;
  try{ d = await (await fetch(`/api/model-detail/${kind}/` + it.name.split('/').map(encodeURIComponent).join('/') + '?profile=' + encodeURIComponent(appState.curProfile))).json(); }
  catch{ d = {info:info0, training:{}}; }
  det.info = d.info || info0;
  setDLink(det.info);
  const L = $('dLeft'); L.innerHTML = '';
  if(it.preview){ const im = el('img', 'pv'); im.src = `/api/thumb/${kind}/` + it.preview.split('/').map(encodeURIComponent).join('/') + '?profile=' + encodeURIComponent(appState.curProfile); L.append(im); }
  const tw = det.info.trained_words || [];
  if(tw.length){ const all = el('button', 'ghost', 'まとめて追加'); all.type = 'button'; all.onclick = () => addToPrompt(tw.join(', '));
    L.append(section('トリガーワード', tagList(tw), all)); }
  const tr = d.training || {};
  if(tr.tags?.length){
    let n = 60; const body = el('div'); const draw = () => { body.innerHTML = ''; body.append(tagList(tr.tags.slice(0, n), true));
      if(tr.tags.length > n){ const m = el('button', 'ghost', `ほか ${tr.tags.length - n} 件を表示`); m.type = 'button'; m.onclick = () => { n = tr.tags.length; draw(); }; body.append(m); } };
    draw(); L.append(section('Training dataset tags（学習タグ・回数順）', body));
  }
  const kv = [['ベースモデル', det.info.base_model], ['学習時のモデル', tr.sd_model_name], ['ベース系統', tr.base_model_version], ['解像度', tr.resolution],
              ['エポック数', tr.epochs], ['学習画像数', tr.images], ['dim / alpha', tr.network_dim ? `${tr.network_dim} / ${tr.network_alpha ?? '-'}` : null]].filter(([, v]) => v);
  if(kv.length){ const dl = el('dl', 'kv'); for(const [k, v] of kv) dl.append(el('dt', null, k), el('dd', null, v)); L.append(section('学習情報', dl)); }
  if(det.info.description) L.append(section('説明', el('div', 'desc', det.info.description)));
  if(det.info.tags?.length) L.append(section('Civitaiのタグ', el('div', 'hint', det.info.tags.join(', '))));
  if(!tw.length && !tr.tags?.length && !kv.length) L.append(el('div', 'hint', 'このモデルの情報ファイル（.cm-info.json など）が見つかりませんでした'));
  updRegBtn();
  loadGallery();
}
// 成人向けの画像をぼかすか（設定画面で一律に切り替え）
export const nsfwOk = () => store.get('civNsfw', false);
export function applyNsfw(){
  for(const g of $('dGal').querySelectorAll('.gi')) g.classList.toggle('blur', !nsfwOk() && g.dataset.adult === '1');
  if(typeof cv !== 'undefined' && cv.model) cvRender();
}
export const isAdult = n => typeof n === 'number' ? n >= 4 : /mature|x/i.test(String(n || ''));
const civThumb = u => (u || '').replace(/\/(width=\d+|original=true)\//, '/width=400/');
async function loadGallery(){
  const G = $('dGal'), vid = det.info?.version_id;
  if(!vid){ G.className = 'gal'; G.innerHTML = '<div class="msg">CivitaiのバージョンIDがわからないため、サンプル画像は取得できません（.cm-info.json がないモデル）</div>'; return; }
  G.className = 'gal';
  const loading = el('div', 'msg', '読み込み中…'); G.querySelector('.more')?.remove(); G.append(loading);
  try{
    const url = det.gtab === 'samples' ? `/api/civitai/samples/${vid}` : `/api/civitai/gallery/${vid}` + (det.next ? `?cursor=${encodeURIComponent(det.next)}` : '');
    const r = await fetch(url); const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
    loading.remove();
    if(!j.images.length && !G.querySelector('.gi')){ G.append(el('div', 'msg', '画像がありません')); return; }
    for(const im of j.images){
      const g = el('div', 'gi'); g.dataset.adult = isAdult(im.nsfw) ? '1' : ''; g.classList.toggle('blur', !nsfwOk() && g.dataset.adult === '1');
      const i = el('img'); i.loading = 'lazy'; i.src = civThumb(im.url); g.append(i);
      if(!Object.keys(im.meta || {}).length) g.append(el('span', 'nm', 'パラメータなし'));
      g.onclick = () => showOne(im); G.append(g);
    }
    det.next = j.next || null;
    if(det.gtab === 'gallery' && det.next){ const m = el('button', 'more', 'さらに読み込む'); m.type = 'button'; m.onclick = loadGallery; G.append(m); }
  }catch(e){ loading.textContent = '取得できませんでした: ' + e.message; }
}
function metaText(m){
  const skip = new Set(['prompt', 'negativePrompt', 'resources', 'hashes', 'civitaiResources', 'comfy', 'workflow', 'additionalResources', 'TI hashes', 'Lora hashes']);
  const lines = [m.prompt || ''];
  if(m.negativePrompt) lines.push('Negative prompt: ' + m.negativePrompt);
  lines.push(Object.entries(m).filter(([k, v]) => !skip.has(k) && (typeof v !== 'object' || v === null)).map(([k, v]) => `${k}: ${v}`).join(', '));
  return lines.filter(Boolean).join('\n');
}
const detCtx = () => det.kind === 'lora' ? {lora: det.it.name} : {ckpt: det.it.name};
function showOne(im){
  const G = $('dGal'), m = im.meta || {};
  G.className = 'one'; G.innerHTML = '';
  const big = el('img'); big.src = im.url; if(!nsfwOk() && isAdult(im.nsfw)) big.style.filter = 'blur(18px)';
  const side = el('div', 'meta');
  const back = el('button', null, '← 一覧に戻る'); back.type = 'button';
  back.onclick = () => { det.next = null; G.innerHTML = ''; loadGallery(); };
  const btns = el('div', 'btns');
  if(Object.keys(m).length){
    const pr = el('button', 'go', 'プロンプトを使う'); pr.type = 'button'; pr.onclick = () => applyMeta(m, false, detCtx());
    const all = el('button', null, '設定もすべて合わせる'); all.type = 'button'; all.title = 'ステップ・CFG・シード・サイズ・サンプラー・モデルも合わせる'; all.onclick = () => applyMeta(m, true, detCtx());
    const cp = el('button', null, 'コピー'); cp.type = 'button'; cp.onclick = () => navigator.clipboard.writeText(metaText(m)).then(() => toast('コピーしました', 1200));
    btns.append(pr, all, cp);
  }
  side.append(back, btns, el('pre', null, Object.keys(m).length ? metaText(m) : 'この画像には生成パラメータが付いていません'));
  G.append(big, side);
}
export function applyMeta(m, all, ctx = {}){
  const fx = fixLoraNames(m.prompt || '');
  const f = {pos: fx.text, neg: m.negativePrompt || ''};
  if(ctx.lora){ const stem = stemOf(ctx.lora), has = [...f.pos.matchAll(LORA_RE)].some(x => x[1].split(/[\\/]/).pop().toLowerCase() === stem.toLowerCase());
    if(!has) f.pos = f.pos.replace(/\s+$/, '') + (f.pos.trim() ? ', ' : '') + `<lora:${stem}:1>`; }
  const notes = [];
  if(all){
    if(m.steps) f.steps = m.steps; if(m.cfgScale) f.cfg = m.cfgScale; if(m.seed != null) f.seed = m.seed;
    const szMatch = String(m.Size || '').match(/(\d+)\s*x\s*(\d+)/); if(szMatch){ f.w = szMatch[1]; f.h = szMatch[2]; }
    let smp = String(m.sampler || '').trim(), sch = String(m['Schedule type'] || '').trim();
    if(A1111_SAMPLER[smp]) smp = A1111_SAMPLER[smp];
    if(A1111_SCHED[sch]) sch = A1111_SCHED[sch];
    if(smp && !A1111_SAMPLER_REV[smp.toLowerCase()]){
      for(const suf of ['Karras', 'Exponential', 'SGM Uniform', 'Simple', 'Normal', 'Beta']) if(smp.endsWith(' ' + suf)){ sch ||= suf; smp = smp.slice(0, -suf.length - 1); break; }
    }
    if(smp){ const v = A1111_SAMPLER_REV[smp.toLowerCase()]; v ? f.sampler = v : notes.push(`サンプラー「${smp}」はそのままでは使えません`); }
    if(sch && sch.toLowerCase() !== 'automatic'){ const v = A1111_SCHED_REV[sch.toLowerCase()]; if(v) f.scheduler = v; }
    else if(smp) f.scheduler = 'normal';
    if(ctx.ckpt) f.ckpt = ctx.ckpt;
    else if(m.Model){
      const want = String(m.Model).toLowerCase();
      const hit = [...$('ckpt').options].find(o => stemOf(o.value).toLowerCase() === want) || [...$('ckpt').options].find(o => o.value && stemOf(o.value).toLowerCase().includes(want));
      if(hit){ f.ckpt = hit.value; } else notes.push(`モデル「${m.Model}」は手元にないので、今のチェックポイントのまま`);
    }
  }
  applyForm(f); save(); markCkpt(); browsers.ckpt.mark(); browsers.lora.mark();
  if($('det').open) $('det').close();
  setSubPane('gen');
  if(fx.fixed.length) notes.push('LoRAの名前を手元のファイルに合わせました: ' + fx.fixed.join(', '));
  toast((all ? '設定を反映しました' : 'プロンプトを反映しました') + (notes.length ? '（' + notes.join(' / ') + '）' : ''), notes.length ? 7000 : 2000);
}


// LoRA詳細 → 辞書に登録
const CAT_GUESS = [[/character|characters|chara|キャラ/i, 'キャラ'], [/cloth|outfit|costume|服/i, '服装'], [/style|artstyle|画風/i, '画風'],
  [/pose|ポーズ/i, 'ポーズ'], [/background|背景/i, '背景'], [/concept/i, 'コンセプト']];
function guessCategory(it){
  const hay = [it.name.split('/').slice(0, -1).join(' '), ...(it.info?.tags || [])].join(' ');
  for(const [re, c] of CAT_GUESS) if(re.test(hay)) return c;
  return '';
}
function nameCandidates(it){
  const out = [];
  const mn = (it.info?.model_name || '').split(/\s[(\-–|]|\(/)[0].trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  if(mn) out.push(mn);
  const words = mn.split('_'); if(words.length > 1) out.push(words[words.length - 1]);
  const st = stemOf(it.name).toLowerCase().replace(/[^a-z0-9_\-]+/g, '_').slice(0, 40); if(st) out.push(st);
  const taken = dictNames();
  return [...new Set(out)].filter(n => n && !taken.has(n)).slice(0, 3);
}
const loraEntries = it => sz.dict.filter(e => [...(e.content || '').matchAll(LORA_RE)].some(m => m[1].split(/[\\/]/).pop().toLowerCase() === stemOf(it.name).toLowerCase()));
let reg = null;
function updRegBtn(){
  const b = $('dReg'); if(!det || det.kind !== 'lora'){ b.hidden = true; return; } b.hidden = false;
  const ents = loraEntries(det.it);
  b.classList.toggle('open', !!reg);
  b.textContent = reg ? '辞書に登録 ▾' : (ents.length ? '辞書: ' + ents.map(e => '$' + e.name).join(' ') : '＋ 辞書に登録');
  b.title = ents.length && !reg ? '押すとプロンプト管理で開きます（Shift+クリックで新しく登録）' : '';
}
function markRegTags(){
  const have = new Set((reg?.ed.value || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
  for(const t of $('dLeft').querySelectorAll('.tag')){ const k = t.firstChild.textContent.trim().toLowerCase(); t.classList.toggle('in', !!reg && have.has(k)); }
}
function openReg(){
  const it = det.it; const L = $('dLeft');
  const p = el('div', 'regp');
  const h = el('div', 'rh'); h.append(el('b', null, '辞書に登録')); const x = el('button', 'ghost', '×'); x.type = 'button'; x.title = '登録欄を閉じる'; x.onclick = closeReg; h.append(x);
  const cands = nameCandidates(it);
  const r1 = el('div', 'row2'); const nm = el('input', 'nmin'); nm.value = '$' + (cands[0] || ''); nm.placeholder = '$名前';
  const cat = el('input'); cat.value = guessCategory(it); cat.placeholder = '分類'; cat.style.width = '120px'; cat.setAttribute('list', 'catList'); r1.append(nm, cat);
  const ed = makeEditor(true); ed.value = [`<lora:${stemOf(it.name)}:1>`, ...(det.info?.trained_words || [])].join(', ');
  ed.ta.addEventListener('input', markRegTags);
  const hint = el('div', 'hint', '下のトリガーワードやタグをクリックすると、ここに足されます');
  const r2 = el('div', 'row2'); const cn = el('span', 'hint'); cn.textContent = cands.length ? '候補名: ' + cands.map(c => '$' + c).join(' / ') : '';
  const go = el('button', 'go', '登録'); go.type = 'button'; r2.append(cn, go);
  go.onclick = async () => {
    const name = nm.value.trim().replace(/^\$/, ''); if(!name){ toast('名前を入れてください'); nm.focus(); return; }
    try{ const r = await fetch('/api/dict', {method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({name, category: cat.value, content: ed.value, memo: ''})});
      const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
      await loadSozai(); closeReg(); toast(`$${j.name} を登録しました`, 2000);
    }catch(e){ toast('登録できません: ' + e.message, 5000); }
  };
  p.append(h, r1, ed.el, hint, r2);
  L.querySelector('.pv')?.setAttribute('hidden', ''); L.prepend(p);
  reg = {ed, it, el: p}; updRegBtn(); markRegTags(); nm.focus(); nm.setSelectionRange(nm.value.length, nm.value.length);
}
function closeReg(){ reg?.el.remove(); reg = null; $('dLeft').querySelector('.pv')?.removeAttribute('hidden'); updRegBtn(); markRegTags(); }

export function initDetail() {
  for(const b of document.querySelectorAll('#det .gtabs button')) b.onclick = () => {
    for(const x of document.querySelectorAll('#det .gtabs button')) x.classList.toggle('on', x === b);
    det.gtab = b.dataset.g; det.next = null; $('dGal').innerHTML = ''; loadGallery();
  };
  $('dClose').onclick = () => $('det').close();
  $('dOpenMgr').onclick = () => {
    if(!det) return;
    const payload = { profile: appState.curProfile, kind: det.kind, name: det.it.name };
    $('det').close();
    window.dispatchEvent(new CustomEvent('hub:open-model-mgr', { detail: payload }));
  };
  $('dReg').onclick = e => {
    if(reg){ closeReg(); return; }
    const ents = loraEntries(det.it);
    if(ents.length && !e.shiftKey){ $('det').close(); openSozai('dict', ents[0].name); return; }
    openReg();
  };
  $('det').addEventListener('close', () => { reg = null; });
}
