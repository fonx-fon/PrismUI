import { t } from '../core/i18n.js';
import { $, el, store, toast } from '../core/dom.js';
import { A1111_SAMPLER, A1111_SAMPLER_REV, A1111_SCHED, A1111_SCHED_REV, appState } from '../core/state.js';
import { syncPromptHl } from '../prompt/highlight.js';
import { applyForm, save } from './form.js';
import { restoreHiresParams } from './hires.js';
import { restoreSpectrumParams } from './spectrum.js';
import { openPpSave } from './param-presets.js';
import { LORA_RE, browsers, clipSkipUsable, fixLoraNames, parseClipSkip, loraTags, markCkpt, renderChips, setSubPane, stemOf, toggleLora } from './models.js';
import { cv, cvRender } from '../views/downloads.js';
import { mountUpdateBox } from '../views/model-update.js';
import { createSheet } from './lorasheet.js';

// ---------- モデル詳細（Civitai・学習タグ） ----------
const civHost = (host, nsfw) => host === 'civitai.red' ? 'civitai.red' : nsfw ? 'civitai.red' : (host === 'civitai.green' ? 'civitai.green' : 'civitai.com');
export const civModelUrl = (mid, vid, host, nsfw) => `https://${civHost(host, nsfw)}/models/${mid}` + (vid ? `?modelVersionId=${vid}` : '');
let det = null;
let thumbBust = 0;
export function addToPrompt(text){
  const ta = $('pos'), v = ta.value.replace(/\s+$/, '');
  ta.value = v + (v && !/,$/.test(v) ? ', ' : (v ? ' ' : '')) + text; renderChips(); syncPromptHl(); save(); browsers.lora.mark(); toast(t('studio.detail.added') + text, 1200);
}
function tagList(words, withCount){
  const box = el('div', 'tags');
  for(const w of words){ const [tx, n] = withCount ? w : [w];
    const b = el('span', 'tag', tx); if(n) b.append(el('small', null, n));
    b.onclick = () => addToPrompt(tx); box.append(b); }
  return box;
}
function section(title, body, extra){ const d = el('div'); const h = el('h3', null, title); if(extra) h.append(extra); d.append(h, body); return d; }
export async function openDetail(kind, it, opts = {}){
  const curDet = {kind, it, gtab: opts.tab || 'samples'};
  det = curDet;
  const hasSheet = kind === 'lora';
  $('dSheetTab').hidden = !hasSheet;
  if(curDet.gtab === 'sheet' && !hasSheet) curDet.gtab = 'samples';
  for(const x of document.querySelectorAll('#det .gtabs button')) x.classList.toggle('on', x.dataset.g === curDet.gtab);
  const info0 = it.info || {};
  $('dTitle').textContent = info0.model_name || stemOf(it.name);
  $('dSub').textContent = [info0.version_name, info0.base_model, it.name].filter(Boolean).join(' · ');
  const setDLink = inf => {
    $('dLink').hidden = !inf?.model_id;
    if(inf?.model_id) $('dLink').href = civModelUrl(inf.model_id, inf.version_id, inf.host, inf.nsfw);
  };
  setDLink(info0);
  const updUse = () => { $('dUse').textContent = kind === 'lora' ? (loraTags()[stemOf(it.name).toLowerCase()] !== undefined ? t('studio.detail.removePrompt') : t('studio.detail.addPrompt')) : t('studio.detail.useModel'); };
  $('dUse').onclick = () => { kind === 'lora' ? toggleLora(it.name) : browsers.ckpt.click(it); updUse(); };
  updUse();
  $('dRec').hidden = kind !== 'ckpt';
  $('dRec').onclick = () => {
    const vid = (det.info || info0).version_id;
    $('det').close();
    openPpSave($('ppSave'), {model: vid ? {name: it.name, version_id: vid} : {name: it.name}});
  };
  $('dLeft').replaceChildren(el('div', 'hint', t('common.loading')));
  $('dGal').innerHTML = '';
  $('det').showModal();
  let d;
  try{ d = await (await fetch(`/api/model-detail/${kind}/` + it.name.split('/').map(encodeURIComponent).join('/') + '?profile=' + encodeURIComponent(appState.curProfile))).json(); }
  catch{ d = {info:info0, training:{}}; }
  if(det !== curDet || !$('det').open) return;
  det.info = d.info || info0;
  setDLink(det.info);
  const L = $('dLeft'); L.innerHTML = '';
  if(it.preview){
    const im = el('img', 'pv'); im.src = `/api/thumb/${kind}/` + it.preview.split('/').map(encodeURIComponent).join('/') + '?profile=' + encodeURIComponent(appState.curProfile) + (thumbBust ? '&v=' + thumbBust : '');
    if(det.info?.nsfw){ im.dataset.nsfw = '1'; im.classList.toggle('blur', !nsfwOk()); im.onclick = () => { if(im.classList.contains('blur')) im.classList.remove('blur'); }; }
    L.append(im);
  }
  if(det.info?.model_id){
    const updSlot = el('div');
    L.append(updSlot);
    const curProf = appState.curProfile;
    mountUpdateBox(updSlot, { kind, rel: it.name, profile: curProf }, {
      isCurrent: () => $('det').open && det?.kind === kind && det?.it?.name === it.name,
      compact: true,
    });
  }
  const tw = det.info.trained_words || [];
  if(tw.length){ const all = el('button', 'ghost', t('studio.detail.addAll')); all.type = 'button'; all.onclick = () => addToPrompt(tw.join(', '));
    L.append(section(t('studio.detail.triggerWords'), tagList(tw), all)); }
  const tr = d.training || {};
  if(tr.tags?.length){
    let n = 60; const body = el('div'); const draw = () => { body.innerHTML = ''; body.append(tagList(tr.tags.slice(0, n), true));
      if(tr.tags.length > n){ const m = el('button', 'ghost', t('studio.detail.showMore', {n: tr.tags.length - n})); m.type = 'button'; m.onclick = () => { n = tr.tags.length; draw(); }; body.append(m); } };
    draw(); L.append(section(t('studio.detail.trainingTags'), body));
  }
  const kv = [[t('studio.detail.baseModel'), det.info.base_model], [t('studio.detail.trainedOn'), tr.sd_model_name], [t('studio.detail.baseFamily'), tr.base_model_version], [t('studio.detail.resolution'), tr.resolution],
              [t('studio.detail.epochs'), tr.epochs], [t('studio.detail.trainingImages'), tr.images], ['dim / alpha', tr.network_dim ? `${tr.network_dim} / ${tr.network_alpha ?? '-'}` : null]].filter(([, v]) => v);
  if(kv.length){ const dl = el('dl', 'kv'); for(const [k, v] of kv) dl.append(el('dt', null, k), el('dd', null, v)); L.append(section(t('studio.detail.trainingInfo'), dl)); }
  if(det.info.description) L.append(section(t('studio.detail.description'), el('div', 'desc', det.info.description)));
  if(det.info.tags?.length) L.append(section(t('studio.detail.civitaiTags'), el('div', 'hint', det.info.tags.join(', '))));
  if(!tw.length && !tr.tags?.length && !kv.length) L.append(el('div', 'hint', t('studio.detail.noInfoFileCmInfo')));
  loadGallery();
}
// 成人向けの画像をぼかすか（設定画面で一律に切り替え）
export const nsfwOk = () => store.get('civNsfw', false);
export function applyNsfw(){
  for(const g of $('dGal').querySelectorAll('.gi')) g.classList.toggle('blur', !nsfwOk() && g.dataset.adult === '1');
  for(const e of document.querySelectorAll('[data-nsfw="1"]')) e.classList.toggle('blur', !nsfwOk());
  if(typeof cv !== 'undefined') cvRender();
}
export const isAdult = n => typeof n === 'number' ? n >= 4 : /mature|x/i.test(String(n || ''));
const civThumb = u => (u || '').replace(/\/(width=\d+|original=true)\//, '/width=400/');
async function loadGallery(){
  const G = $('dGal'), vid = det.info?.version_id;
  if(det.gtab === 'sheet'){
    // キャラシート: 一度作った下書きは、タブを切り替えても詳細を閉じるまで残す
    G.className = 'gal sheet';
    det.sheet ??= createSheet({stem: stemOf(det.it.name), profile: appState.curProfile || 'sdxl', versionId: vid || null, trainedWords: det.info?.trained_words || [],
      defaultName: nameCandidates(det.it)[0] || '', category: guessCategory(det.it)});
    G.replaceChildren(det.sheet);
    return;
  }
  if(!vid){ G.className = 'gal'; G.replaceChildren(el('div', 'msg', t('studio.detail.cannotFetchSampleImagesBecause'))); return; }
  G.className = 'gal';
  const loading = el('div', 'msg', t('common.loading')); G.querySelector('.more')?.remove(); G.append(loading);
  try{
    const url = det.gtab === 'samples' ? `/api/civitai/samples/${vid}` : `/api/civitai/gallery/${vid}` + (det.next ? `?cursor=${encodeURIComponent(det.next)}` : '');
    const r = await fetch(url); const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
    loading.remove();
    if(!j.images.length && !G.querySelector('.gi')){ G.append(el('div', 'msg', t('studio.detail.noImages'))); return; }
    for(const im of j.images){
      const g = el('div', 'gi'); g.dataset.adult = isAdult(im.nsfw) ? '1' : ''; g.classList.toggle('blur', !nsfwOk() && g.dataset.adult === '1');
      const i = el('img'); i.loading = 'lazy'; i.src = civThumb(im.url); g.append(i);
      if(!Object.keys(im.meta || {}).length) g.append(el('span', 'nm', t('studio.detail.noParameters')));
      g.onclick = () => showOne(im); G.append(g);
    }
    det.next = j.next || null;
    if(det.gtab === 'gallery' && det.next){ const m = el('button', 'more', t('studio.detail.loadMore')); m.type = 'button'; m.onclick = loadGallery; G.append(m); }
  }catch(e){ loading.textContent = t('studio.detail.couldnTFetch') + e.message; }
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
  const back = el('button', null, t('studio.detail.backList')); back.type = 'button';
  back.onclick = () => { det.next = null; G.innerHTML = ''; loadGallery(); };
  side.append(back);
  if(!Object.keys(m).length){ side.append(el('div', 'hint', t('studio.detail.imageHasNoGenerationParameters'))); G.append(big, side); return; }
  const btns = el('div', 'btns');
  const pr = el('button', 'go', t('studio.detail.usePrompt')); pr.type = 'button'; pr.onclick = () => applyMeta(m, false, detCtx());
  const all = el('button', null, t('studio.detail.useAllSettings')); all.type = 'button'; all.title = t('studio.detail.alsoApplyStepsCFGSeed'); all.onclick = () => applyMeta(m, true, detCtx());
  const cp = el('button', null, t('common.copy')); cp.type = 'button'; cp.onclick = () => navigator.clipboard.writeText(metaText(m)).then(() => toast(t('studio.detail.copied'), 1200));
  btns.append(pr, all, cp);
  side.append(btns, metaView(m, detCtx()));
  G.append(big, side);
}
// 生成情報を「ポジティブ / ネガティブ / パラメータ表 / その他」に分けて見せる
function metaView(m, ctx){
  const box = el('div', 'mv');
  const promptBlock = (label, text, emptyKey) => {
    const s = el('section', 'mv-p');
    s.append(el('h4', null, label));
    s.append(text?.trim() ? el('pre', null, text) : el('div', 'mv-none', t(emptyKey)));
    return s;
  };
  box.append(promptBlock(t('studio.detail.meta.positive'), m.prompt, 'studio.detail.meta.noPositive'),
             promptBlock(t('studio.detail.meta.negative'), m.negativePrompt, 'studio.detail.meta.noNegative'));
  const plan = planMeta(m, ctx);
  if(plan.rows.length){
    const s = el('section', 'mv-p');
    s.append(el('h4', null, t('studio.detail.meta.params')), el('div', 'hint', t('studio.detail.meta.legend')));
    const tb = el('table', 'mv-t');
    for(const r of plan.rows){
      const tr = el('tr', r.ok ? 'ok' : 'no');
      const mark = el('td', 'mk', r.ok ? '✓' : '–'); mark.title = r.ok ? t('studio.detail.meta.applied') : t('studio.detail.meta.notApplied');
      const val = el('td', 'v', String(r.v));
      if(!r.ok && r.why) val.append(el('small', null, r.why));
      if(r.note) val.append(el('small', null, r.note));
      tr.append(mark, el('th', null, r.label), val); tb.append(tr);
    }
    s.append(tb); box.append(s);
  }
  if(plan.rest.length){
    const d = el('details', 'mv-rest');
    d.append(el('summary', null, t('studio.detail.meta.others', {n: plan.rest.length})));
    const tb = el('table', 'mv-t');
    for(const [k, v] of plan.rest){ const tr = el('tr'); tr.append(el('td', 'mk'), el('th', null, k), el('td', 'v', String(v))); tb.append(tr); }
    d.append(tb); box.append(d);
  }
  return box;
}
// Civitai のサイト上で生成した画像の形（width / height / scheduler / clipSkip）を A1111 の形にそろえる
function normMeta(m0){
  const m = {...m0};
  if(m.Size == null && m.width && m.height){ m.Size = `${m.width}x${m.height}`; delete m.width; delete m.height; }
  if(m['Schedule type'] == null && m.scheduler){ m['Schedule type'] = m.scheduler; delete m.scheduler; }
  if(m['Clip skip'] == null && m.clipSkip != null){ m['Clip skip'] = m.clipSkip; delete m.clipSkip; }
  return m;
}
const META_SKIP = ['prompt', 'negativePrompt', 'resources', 'hashes', 'civitaiResources', 'comfy', 'workflow', 'additionalResources', 'TI hashes', 'Lora hashes', 'Template', 'Negative Template'];
const SPEC_KEYS = {w:'spec_w', m:'spec_m', lam:'spec_lam', window_size:'spec_window_size', flex_window:'spec_flex_window', warmup_steps:'spec_warmup_steps', stop:'spec_stop_caching_step'};
// 「設定もすべて合わせる」で何をどう反映するかを決める。表示（rows / rest）と反映（f / hr / sp / notes）の両方に使う
function planMeta(m0, ctx = {}){
  const m = normMeta(m0), f = {}, rows = [], notes = [], used = new Set(META_SKIP);
  const L = k => t('studio.detail.meta.' + k);
  const row = (key, label, ok, why) => { used.add(key); const v = m[key]; if(v == null || v === '') return; rows.push({label, v, ok, why}); };
  if(m.Size != null){ const sz = String(m.Size).match(/(\d+)\s*x\s*(\d+)/); if(sz){ f.w = sz[1]; f.h = sz[2]; } row('Size', L('size'), !!sz); }
  if(m.seed != null) f.seed = m.seed; row('seed', L('seed'), true);
  if(m.steps) f.steps = m.steps; row('steps', L('steps'), !!m.steps);
  if(m.cfgScale) f.cfg = m.cfgScale; row('cfgScale', L('cfg'), !!m.cfgScale);
  // サンプラー名に付いたスケジューラ（例: DPM++ 2M Karras）は切り離す
  let smp = String(m.sampler || '').trim(), sch = String(m['Schedule type'] || '').trim();
  if(A1111_SAMPLER[smp]) smp = A1111_SAMPLER[smp];
  if(A1111_SCHED[sch]) sch = A1111_SCHED[sch];
  let schFromSampler = false;
  if(smp && !A1111_SAMPLER_REV[smp.toLowerCase()]){
    for(const suf of ['Karras', 'Exponential', 'SGM Uniform', 'Simple', 'Normal', 'Beta']) if(smp.endsWith(' ' + suf)){ if(!sch){ sch = suf; schFromSampler = true; } smp = smp.slice(0, -suf.length - 1); break; }
  }
  const smpV = smp && A1111_SAMPLER_REV[smp.toLowerCase()];
  if(smpV) f.sampler = smpV; else if(smp) notes.push(t('studio.detail.samplerCanTUsedAs', {smp}));
  row('sampler', L('sampler'), !!smpV, L('whyCannotUse'));
  // スケジューラ: 名前があれば変換、Automatic・記載なしはサンプラーがあるときだけ normal にする
  const isAuto = sch.toLowerCase() === 'automatic';
  let schWhy = L('whyNotTarget'), schNote = null;
  if(sch && !isAuto){ const v = A1111_SCHED_REV[sch.toLowerCase()]; if(v) f.scheduler = v; else schWhy = L('whyCannotUse'); }
  else if(smp){ f.scheduler = 'normal'; schNote = sch ? L('schedAuto') : L('schedMissing'); }
  if(schFromSampler){ if(f.scheduler) rows.push({label: L('scheduler'), v: sch, ok: true}); }
  else if(sch){ used.add('Schedule type'); rows.push({label: L('scheduler'), v: sch, ok: !!f.scheduler, why: schWhy, note: schNote}); }
  else if(f.scheduler) rows.push({label: L('scheduler'), v: 'Normal', ok: true, note: schNote});
  // チェックポイントの詳細では、画像に書かれたモデルではなく開いているモデルにする（画像のモデル名は「その他」に出す）
  if(ctx.ckpt){ f.ckpt = ctx.ckpt; rows.push({label: L('model'), v: stemOf(ctx.ckpt), ok: true}); }
  else if(m.Model){
    const want = String(m.Model).toLowerCase();
    const hit = [...$('ckpt').options].find(o => stemOf(o.value).toLowerCase() === want) || [...$('ckpt').options].find(o => o.value && stemOf(o.value).toLowerCase().includes(want));
    if(hit) f.ckpt = hit.value; else notes.push(t('studio.detail.modelIsnTAvailableLocally', {Model: m.Model}));
    row('Model', L('model'), !!hit, L('whyNotLocal'));
  }
  row('VAE', L('vae'), false, L('whyNotTarget'));
  // 書かれていなければ 1（A1111 と同じ）。使えないプロファイル（Anima）では合わせない。
  // 0 は 1 として合わせる（Forge はモデルごとの下限に引き上げるので 1 と同じ絵。表には書かれた 0 のまま出す）。ほかの 1〜12 でない値は合わせない
  const csRaw = m['Clip skip'], csNone = csRaw == null || csRaw === '';
  const cs = /^\s*0+\s*$/.test(String(csRaw ?? '')) ? 1 : parseClipSkip(csRaw);
  if(clipSkipUsable() && (csNone || cs)) f.clipSkip = cs || 1;
  row('Clip skip', L('clipSkip'), clipSkipUsable() && (csNone || !!cs), clipSkipUsable() ? L('whyClipSkipRange') : L('whyNotProfile'));
  let hr = null;
  if(m['Hires upscaler'] || m['Hires upscale'] != null){
    hr = {upscaler: m['Hires upscaler'] || 'Lanczos', scale: m['Hires upscale'], steps: m['Hires steps'],
          denoise: m['Hires denoising strength'] ?? m['Denoising strength'], cfg: m['Hires CFG Scale']};
    const hs = m['Hires sampler'] && A1111_SAMPLER_REV[String(m['Hires sampler']).trim().toLowerCase()];
    if(hs) hr.sampler_name = hs;
    const hsch = m['Hires schedule type'] && A1111_SCHED_REV[String(m['Hires schedule type']).trim().toLowerCase()];
    if(hsch) hr.scheduler = hsch;
    row('Hires upscaler', L('hrUpscaler'), true); row('Hires upscale', L('hrScale'), true); row('Hires steps', L('hrSteps'), true);
    if(m['Hires denoising strength'] != null) row('Hires denoising strength', L('hrDenoise'), true);
    else row('Denoising strength', L('hrDenoise'), true);
    row('Hires CFG Scale', L('hrCfg'), true);
    row('Hires sampler', L('hrSampler'), !!hs, L('whyCannotUse')); row('Hires schedule type', L('hrSched'), !!hsch, L('whyCannotUse'));
  }
  // Spectrum（Forge の Spectrum Integrated と同じキー）。無い画像なら OFF に戻す
  const sp = Object.values(SPEC_KEYS).some(k => m[k] != null) ? Object.fromEntries(Object.entries(SPEC_KEYS).map(([k, n]) => [k, m[n]])) : null;
  if(sp){ for(const n of Object.values(SPEC_KEYS)) used.add(n); rows.push({label: 'Spectrum', v: 'ON', ok: true}); }
  const rest = Object.entries(m).filter(([k, v]) => k && !used.has(k) && v != null && v !== '' && typeof v !== 'object');
  return {f, hr, sp, notes, rows, rest};
}
export function applyMeta(m, all, ctx = {}){
  const fx = fixLoraNames(m.prompt || '');
  const f = {pos: fx.text, neg: m.negativePrompt || ''};
  if(ctx.lora){ const stem = stemOf(ctx.lora), has = [...f.pos.matchAll(LORA_RE)].some(x => x[1].split(/[\\/]/).pop().toLowerCase() === stem.toLowerCase());
    if(!has) f.pos = f.pos.replace(/\s+$/, '') + (f.pos.trim() ? ', ' : '') + `<lora:${stem}:1>`; }
  const notes = [];
  if(all){
    const p = planMeta(m, ctx);
    Object.assign(f, p.f); notes.push(...p.notes);
    if(p.hr) restoreHiresParams(p.hr);
    if(restoreSpectrumParams(p.sp)) notes.push(t('studio.stage.spectrumRestoredToo'));
  }
  applyForm(f); save(); markCkpt(); browsers.ckpt.mark(); browsers.lora.mark();
  if($('det').open) $('det').close();
  setSubPane('gen');
  if(fx.fixed.length) notes.push(t('studio.detail.matchedLoRANamesLocalFiles') + fx.fixed.join(', '));
  toast((all ? t('studio.detail.settingsApplied') : t('studio.detail.promptApplied')) + (notes.length ? t('studio.detail.text') + notes.join(' / ') + t('studio.detail.text2') : ''), notes.length ? 7000 : 2000);
}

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
  window.addEventListener('hub:models-changed', e => {
    const rr = e.detail?.replace_result;
    if(rr) thumbBust = Date.now();
    if(!rr || !$('det').open || !det) return;
    if(e.detail.kind !== det.kind || rr.old_rel !== det.it?.name) return;
    const targetKind = det.kind;
    const list = browsers[targetKind]?.items?.() || [];
    const hit = list.find(x => x.name === rr.new_rel);
    if(hit) openDetail(targetKind, hit);
    else $('det').close();
  });
}
