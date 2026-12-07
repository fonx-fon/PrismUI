import { t } from '../core/i18n.js';
import { $, el, isTempUrl, relFromUrl, toast } from '../core/dom.js';
import { openStageCtx } from '../core/menus.js';
import { A1111_SAMPLER, A1111_SCHED, appState } from '../core/state.js';
import { restoreAdParams } from './adetailer.js';
import { restoreHiresParams } from './hires.js';
import { restoreSpectrumParams } from './spectrum.js';
import { applyForm, save } from './form.js';
import { getItemDraftFlags, isInpaintActive, itemTargetKey, recoverExpiredImport, setI2iDenoise, syncBeforeAfterUI, syncInpaintStageUI, syncTargetDims, syncTargetFromStage } from './i2i-canvas.js';
import { browsers, markCkpt, rememberCkpt, switchProfile } from './models.js';
import { isOutpaintActive, onOutpaintResultShown, resetOutpaintView } from './outpaint.js';
import { getXyLbContext, syncXyActiveUrl } from './xyplot.js';

// ---------- ステージ表示 & HUD ----------
export function syncStageTempUI(){
  const btn = $('saveTempBtn');
  if(!btn) return;
  const src = appState.shown?.src;
  const isTemp = !!(src && isTempUrl(src) && !$('view').src.startsWith('blob:'));
  btn.hidden = !isTemp;
  btn.disabled = !isTemp;
}
function clearStageHud(){
  $('hudSummary').innerHTML = '';
  $('infoText').textContent = '';
  $('infoSheet').hidden = true;
  $('toggleInfo').classList.remove('on');
  $('toggleInfo').disabled = true;
}
export function showImage(src, params, opts = {}){
  const isBlob = typeof src === 'string' && src.startsWith('blob:');
  if(opts.fromGeneration){
    if(isInpaintActive() && appState.inpView === 'edit'){
      appState.inpView = 'result';
      if(isBlob) syncInpaintStageUI();
    }
    onOutpaintResultShown();
  } else if(!isBlob){
    // ユーザーが履歴・外部画像・ギャラリーから選んだときは編集ビューで開く
    if(isInpaintActive()) appState.inpView = 'edit';
    if(isOutpaintActive()) resetOutpaintView();
  }
  $('stageEmpty').hidden = true; $('view').hidden = false; $('view').src = src;
  if($('xyStage')) $('xyStage').hidden = true;
  if(!isBlob){
    const histItem = appState.history.find(h => h.url === src);
    const isImported = !!(opts.imported || histItem?.imported);
    if(isImported){
      appState.shown = {
        src,
        params: null,
        rel: null,
        temp: false,
        imported: true,
        inputId: opts.inputId ?? histItem?.inputId ?? null,
        importHash: opts.importHash ?? histItem?.importHash ?? null,
        importNo: opts.importNo ?? histItem?.importNo ?? null,
        width: opts.width || histItem?.width || 0,
        height: opts.height || histItem?.height || 0,
        name: opts.name ?? histItem?.name ?? '',
        pngMeta: opts.pngMeta ?? histItem?.pngMeta ?? null,
      };
      clearStageHud();
    } else {
      const p = params ?? histItem?.params ?? null;
      const rel = opts.rel ?? histItem?.rel ?? relFromUrl(src);
      const temp = opts.temp !== undefined ? !!opts.temp : (histItem ? !!histItem.temp : isTempUrl(src));
      appState.shown = {
        src,
        params: p,
        rel,
        temp,
        imported: false,
        inputId: null,
        importHash: null,
        importNo: null,
        width: opts.width || p?.width || 0,
        height: opts.height || p?.height || 0,
        name: '',
        pngMeta: null,
      };
      if(p) renderInfo(p);
      else clearStageHud();
    }
  }
  bGridOn = false; $('bGrid').hidden = true; updBatchBar();
  syncStageTempUI();
  if(!isBlob) syncTargetFromStage();
  else if(typeof syncBeforeAfterUI === 'function') syncBeforeAfterUI();
  if(typeof syncXyActiveUrl === 'function') syncXyActiveUrl(src);
}
// ---------- バッチ（バッチサイズ2以上）をまとめて見る ----------
export let bGridOn = false;
// 同じ1回の生成から出た画像。生成中に届いたものは job の id、読み込んだ履歴は「同じ設定・続けて保存」で判定
const bKey = p => p ? [p.positive, p.negative, p.checkpoint || p.model, p.width, p.height, p.steps, p.cfg, p.sampler_name, p.batch_size, p.template].join('\u0001') : '';
export function batchOf(src){
  const i = appState.history.findIndex(h => h.url === src); if(i < 0) return [];
  const h = appState.history[i]; if(!(h.params?.batch_size > 1)) return [];
  let grp;
  if(h.g) grp = appState.history.filter(x => x.g === h.g);
  else {
    const k = bKey(h.params), n = h.params.batch_size, near = x => !x.g && bKey(x.params) === k && Math.abs((x.t || 0) - (h.t || 0)) < 10 * 60 * 1000;
    let a = i, b = i; while(a > 0 && near(appState.history[a - 1]) && b - a + 1 < n) a--; while(b < appState.history.length - 1 && near(appState.history[b + 1]) && b - a + 1 < n) b++;
    grp = appState.history.slice(a, b + 1);
  }
  return grp.slice().reverse();   // 履歴は新しい順なので、生成した順に並べ直す
}
export function updBatchBar(){
  const src = appState.shown?.src, grp = src && (bGridOn || !$('view').src.startsWith('blob:')) ? batchOf(src) : [];
  $('bBar').hidden = grp.length < 2; if(grp.length < 2) return;
  const T = $('bThumbs'); T.innerHTML = '';
  grp.forEach((h, i) => { const im = el('img'); im.src = h.url; im.title = `${i + 1} / ${grp.length}`; if(!bGridOn && h.url === src) im.className = 'sel';
    im.onclick = () => { showImage(h.url, h.params); renderHistory(); };
    im.oncontextmenu = e => { e.preventDefault(); openStageCtx(e.clientX, e.clientY, h); };
    T.append(im); });
  $('bGridBtn').classList.toggle('on', bGridOn);
}
export function showBatchGrid(src){
  const grp = batchOf(src || appState.shown?.src); if(grp.length < 2) return;
  onOutpaintResultShown();   // 枠の編集中なら結果の表示に切り替える（このあと並べて表示する）
  const total = Math.max(grp.length, grp[0].params?.batch_size || grp.length);
  const cols = Math.ceil(Math.sqrt(total)), rows = Math.ceil(total / cols);
  const G = $('bGrid'); G.innerHTML = ''; G.dataset.job = '';
  G.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`; G.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
  const ar = grp[0].params?.width && grp[0].params?.height ? grp[0].params.width / grp[0].params.height : 1;
  for(let i = 0; i < total; i++){
    const cell = el('div', 'bt'), h = grp[i];
    if(h){ const im = el('img'); im.src = h.url; im.title = t('studio.stage.clickViewOne'); im.onclick = () => { showImage(h.url, h.params); renderHistory(); };
      im.oncontextmenu = e => { e.preventDefault(); openStageCtx(e.clientX, e.clientY, h); };
      cell.append(im, el('span', 'bn', `${i + 1}`));
      if(h.temp) cell.append(el('span', 'bt-temp', 'TEMP')); }
    else { const ph = el('div', 'bp', t('studio.stage.generating')); ph.style.setProperty('--ar', ar); cell.append(ph); }
    G.append(cell);
  }
  $('view').hidden = true; $('viewMaskOv').hidden = true; $('cmpView').hidden = true; if($('xyStage')) $('xyStage').hidden = true; G.hidden = false; bGridOn = true;
  if(grp[0].params){
    const last = grp[grp.length - 1];
    appState.shown = {
      src: last.url,
      params: last.params,
      rel: last.rel || relFromUrl(last.url),
      temp: !!last.temp || isTempUrl(last.url),
      imported: false,
      inputId: null,
      width: last.params?.width || 0,
      height: last.params?.height || 0,
      name: '',
    };
    renderInfo(appState.shown.params);
  }
  updBatchBar();
  syncStageTempUI();
  syncTargetFromStage();
  if(typeof syncXyActiveUrl === 'function') syncXyActiveUrl(null);
}
// 生成パラメータを A1111 のキー名でまとまりごとに返す（infoText とギャラリーの詳細表示で共用）
// 各項目は [キー, 値, infotext で JSON 文字列にするか]。値が空の項目は除いてある
export function infoGroups(p){
  const name = s => (s||'').replace(/\\/g,'/').split('/').pop().replace(/\.(safetensors|ckpt|pt)$/i,'');
  const kv = [['Steps',p.steps],['Sampler',A1111_SAMPLER[p.sampler_name]||p.sampler_name],['Schedule type',A1111_SCHED[p.scheduler]||p.scheduler],['CFG scale',p.cfg],['Seed',p.seed],
              ['Size',`${p.width}x${p.height}`],['Model',name(p.checkpoint || p.model)]];
  const groups = [{id:'main', kv}];
  const group = id => { const g = {id, kv:[]}; groups.push(g); return g.kv; };
  if(p.denoise != null) kv.push(['Denoising strength', p.denoise]);
  if(p.mask_blur != null) kv.push(['Mask blur', p.mask_blur]);
  if(p.inpaint_only_masked) kv.push(['Inpaint area', 'Only masked']);
  if(p.inpaint_padding != null) kv.push(['Masked area padding', p.inpaint_padding]);
  if(p.batch_size > 1) kv.push(['Batch size', p.batch_size]);
  if(p.hires && p.hires.upscaler){
    const hr = group('hires');
    if(p.hires.scale) hr.push(['Hires upscale', p.hires.scale]);
    if(p.hires.steps) hr.push(['Hires steps', p.hires.steps]);
    hr.push(['Hires upscaler', p.hires.upscaler]);
    if(p.hires.refine && p.hires.denoise != null){
      hr.push([p.denoise == null ? 'Denoising strength' : 'Hires denoising strength', p.hires.denoise]);
    }
    if(p.hires.cfg != null) hr.push(['Hires CFG Scale', p.hires.cfg]);
    if(p.hires.sampler_name) hr.push(['Hires sampler', A1111_SAMPLER[p.hires.sampler_name] || p.hires.sampler_name]);
    if(p.hires.scheduler) hr.push(['Hires schedule type', A1111_SCHED[p.hires.scheduler] || p.hires.scheduler]);
  }
  if(p.spectrum && typeof p.spectrum === 'object'){
    const sp = group('spectrum');
    // Forge の Spectrum Integrated と同じキー名（hub/spectrum.py の INFOTEXT_KEYS）
    for(const [k, name] of [['w','spec_w'],['m','spec_m'],['lam','spec_lam'],['window_size','spec_window_size'],['flex_window','spec_flex_window'],['warmup_steps','spec_warmup_steps'],['stop','spec_stop_caching_step']]){
      if(p.spectrum[k] != null) sp.push([name, p.spectrum[k]]);
    }
  }
  if(Array.isArray(p.adetailer)){
    const ad = group('adetailer');
    p.adetailer.forEach((u, i) => {
      if(!u?.model) return;
      const slotIdx = (u.unit != null && u.unit >= 1) ? (u.unit - 1) : i;
      const suf = slotIdx === 0 ? '' : (slotIdx === 1 ? ' 2nd' : (slotIdx === 2 ? ' 3rd' : ` ${slotIdx + 1}th`));
      ad.push([`ADetailer model${suf}`, u.model]);
      if(u.detected === 0) ad.push([`ADetailer status${suf}`, t('studio.stage.notDetected')]);
      else if(u.detected != null) ad.push([`ADetailer detected${suf}`, u.detected]);
      if(u.prompt) ad.push([`ADetailer prompt${suf}`, u.prompt, true]);
      if(u.negative_prompt) ad.push([`ADetailer negative prompt${suf}`, u.negative_prompt, true]);
      if(u.denoise != null) ad.push([`ADetailer denoising strength${suf}`, u.denoise]);
      if(u.confidence != null) ad.push([`ADetailer confidence${suf}`, u.confidence]);
    });
  }
  const other = group('other');
  if(p.template) other.push(['Template', p.template, true]);
  if(p.negative_template) other.push(['Negative Template', p.negative_template, true]);
  if(p.xy_plot) other.push(['XYZ Plot', p.xy_plot]);
  for(const g of groups) g.kv = g.kv.filter(([,v]) => v!==undefined && v!=='' && v!==null);
  return groups.filter(g => g.kv.length);
}
export function infoText(p){
  const lines = [(p.positive || '').trim()];
  if(p.negative?.trim()) lines.push('Negative prompt: ' + p.negative.trim());
  lines.push(infoGroups(p).flatMap(g => g.kv).map(([k,v,q]) => `${k}: ${q ? JSON.stringify(v) : v}`).join(', '));
  return lines.join('\n');
}
// 生成時間（秒）の表示：18.4s / 2m05s
export function fmtSec(s){
  if(s == null || !isFinite(s)) return '';
  if(s < 60) return `${(+s).toFixed(1)}s`;
  const n = Math.round(s);
  return `${Math.floor(n / 60)}m${String(n % 60).padStart(2, '0')}s`;
}
export function renderInfo(p){
  $('infoText').textContent = infoText(p);
  const sum = $('hudSummary'); sum.innerHTML = '';
  if(appState.shown?.src && isTempUrl(appState.shown.src)) sum.append(el('span', 'hud-pill temp', t('studio.stage.temp')));
  const mname = (p.checkpoint || p.model || '').replace(/\\/g,'/').split('/').pop().replace(/\.(safetensors|ckpt|pt)$/i,'');
  if(mname) sum.append(el('span', 'hud-pill model', mname));
  if(p.width && p.height) sum.append(el('span', 'hud-pill', `${p.width}×${p.height}`));
  if(p.steps != null) sum.append(el('span', 'hud-pill', `${p.steps} st`));
  if(p.cfg != null) sum.append(el('span', 'hud-pill', `CFG ${p.cfg}`));
  if(p.denoise != null) sum.append(el('span', 'hud-pill', `Den ${p.denoise}`));
  if(p.hires?.upscaler){
    const hrPill = el('span', 'hud-pill', p.hires.scale ? `HR ${p.hires.scale}x` : 'HR');
    hrPill.title = `${p.hires.upscaler}` + (p.hires.refine && p.hires.denoise != null ? ` / Den ${p.hires.denoise}` : '');
    sum.append(hrPill);
  }
  if(p.spectrum && typeof p.spectrum === 'object'){
    const spPill = el('span', 'hud-pill', 'Spectrum');
    spPill.title = `warmup ${p.spectrum.warmup_steps} / w ${p.spectrum.w} / window ${p.spectrum.window_size}`;
    sum.append(spPill);
  }
  if(Array.isArray(p.adetailer) && p.adetailer.length){
    const miss = p.adetailer.filter(u => u?.detected === 0).length;
    const pill = el('span', 'hud-pill', miss > 0 ? t('studio.stage.adNotDetected', {n: p.adetailer.length, miss}) : `AD×${p.adetailer.length}`);
    pill.title = p.adetailer.map((u, i) => {
      const n = u.unit || (i + 1);
      const st = u.detected === 0 ? t('studio.stage.notDetected') : (u.detected != null ? t('studio.stage.text', {detected: u.detected}) : t('studio.stage.applied'));
      return `Unit ${n} (${u.model}): ${st}`;
    }).join('\n');
    sum.append(pill);
  }
  if(p.seed != null) sum.append(el('span', 'hud-pill', `Seed ${p.seed}`));
  if(p.gen_time != null){
    const gt = el('span', 'hud-pill', `⏱ ${fmtSec(p.gen_time)}`);
    gt.title = p.batch_size > 1 ? t('studio.stage.genTimeBatch', {n: p.batch_size}) : t('studio.stage.genTime');
    sum.append(gt);
  }
  $('toggleInfo').disabled = false;
  syncStageTempUI();
}
let progErrTimer = null;
export function clearProgressErr(){
  if(progErrTimer){ clearTimeout(progErrTimer); progErrTimer = null; }
  const c = $('counter');
  if(c.classList.contains('err')){ c.textContent = ''; c.classList.remove('on', 'err'); }
}
export function setProgress(frac, text, err){
  if(progErrTimer){ clearTimeout(progErrTimer); progErrTimer = null; }
  $('bar').style.width = (frac*100).toFixed(1)+'%';
  const c = $('counter'); c.textContent = text || ''; c.classList.toggle('on', !!text); c.classList.toggle('err', !!err);
  if(err && text){ progErrTimer = setTimeout(clearProgressErr, 6000); }
}
function applyDraftBadges(wrap, h){
  let box = wrap.querySelector('.hi-drafts');
  const flags = getItemDraftFlags(h);
  if(!flags.mask && !flags.outpaint){
    if(box) box.remove();
    return;
  }
  if(!box){
    box = el('div', 'hi-drafts');
    wrap.append(box);
  }
  box.innerHTML = '';
  if(flags.mask){
    const b = el('span', 'hi-draft mask', t('studio.i2i.draftMaskShort'));
    b.title = t('studio.i2i.draftMaskTip');
    box.append(b);
  }
  if(flags.outpaint){
    const b = el('span', 'hi-draft op', t('studio.i2i.draftOutpaintShort'));
    b.title = t('studio.i2i.draftOutpaintTip');
    box.append(b);
  }
}
export function syncHistoryDraftBadges(){
  const box = $('hist');
  if(!box) return;
  const byKey = new Map();
  for(const h of appState.history){
    const k = itemTargetKey(h);
    if(k) byKey.set(k, h);
  }
  for(const wrap of box.querySelectorAll('.hi[data-tkey]')){
    const h = byKey.get(wrap.dataset.tkey);
    if(h) applyDraftBadges(wrap, h);
  }
}
export function renderHistory(){
  const box = $('hist'); box.innerHTML = '';
  $('histCnt').textContent = appState.history.length;
  if(!appState.history.length){ box.replaceChildren(el('span', 'none', t('common.noHistory'))); return; }
  for(const h of appState.history){
    const cls = 'hi' + (h.temp ? ' temp' : '') + (h.imported ? ' imported' : '') + (h.expired ? ' expired' : '');
    const wrap = el('div', cls);
    const tkey = itemTargetKey(h);
    if(tkey) wrap.dataset.tkey = tkey;
    const im = document.createElement('img'); im.src = h.url; im.loading='lazy';
    if(h.imported){
      const tag = h.importNo ? t('studio.i2i.importLabel', {n: h.importNo}) : t('studio.i2i.externalImage');
      const dim = (h.width > 0 && h.height > 0) ? ` (${h.width}×${h.height})` : '';
      im.title = h.expired
        ? t('studio.queue.externalInputExpired')
        : `[${tag}] ${h.name || t('studio.i2i.externalImage')}${dim}`;
    } else {
      im.title = (h.temp ? t('studio.stage.temp2') : '') + (h.params?.gen_time != null ? `⏱ ${fmtSec(h.params.gen_time)}\n` : '') + (h.params?.positive || '').slice(0,200);
    }
    if(appState.shown && appState.shown.src===h.url) im.className='sel';
    im.onclick = () => {
      if(h.imported && h.expired){
        recoverExpiredImport(h).then(ok => { if(ok){ showImage(h.url, h.params); renderHistory(); } });
        return;
      }
      showImage(h.url, h.params);
      renderHistory();
    };
    im.oncontextmenu = e => { e.preventDefault(); openStageCtx(e.clientX, e.clientY, h); };
    im.onerror = () => {
      if(!h.imported){ wrap.remove(); return; }
      if(h._recoverTried) return;
      h._recoverTried = true;
      recoverExpiredImport(h, {silent: true}).then(ok => {
        if(ok) h._recoverTried = false;
      });
    };
    wrap.append(im);
    if(h.imported){
      const ib = el('span', 'hi-badge import', h.expired ? '!' : '📥');
      ib.title = h.expired ? t('studio.queue.externalInputExpired') : t('studio.i2i.importBadgeTitle');
      wrap.append(ib);
    } else if(h.isBefore) wrap.append(el('span', 'hi-badge before', t('studio.stage.orig')));
    else if(h.adApplied || h.params?.adetailer?.length) wrap.append(el('span', 'hi-badge', 'AD'));
    else if(h.hiresApplied || h.params?.hires?.upscaler) wrap.append(el('span', 'hi-badge', 'HR'));
    applyDraftBadges(wrap, h);
    box.append(wrap);
  }
}

export async function useParamsOf(p, promptOnly){
  const f = {pos:p.template || p.positive, neg:p.negative_template || p.negative};
  const notes = [];
  if(!promptOnly){
    if(p.profile && p.profile !== appState.curProfile && appState.profList.some(x => x.id === p.profile)){
      await switchProfile(p.profile, true);
      const lbl = appState.profList.find(x => x.id === p.profile)?.label || p.profile;
      notes.push(t('studio.stage.switchedProfile', {lbl}));
    }
    Object.assign(f, {w:p.width, h:p.height, steps:p.steps, cfg:p.cfg, seed:p.seed, sampler:p.sampler_name, scheduler:p.scheduler, bsize:p.batch_size});
    if(p.checkpoint) f.ckpt = p.checkpoint; else if(p.model) notes.push(t('studio.stage.modelIsnTAvailableLocally', {model: p.model}));
    if(p.denoise != null && typeof setI2iDenoise === 'function') setI2iDenoise(p.denoise);
    if(p.hires?.upscaler && typeof restoreHiresParams === 'function'){
      restoreHiresParams(p.hires);
      notes.push(t('studio.stage.hiresSettingsRestoredToo'));
    }
    if(restoreSpectrumParams(p.spectrum)) notes.push(t('studio.stage.spectrumRestoredToo'));
    if(Array.isArray(p.adetailer) && p.adetailer.length && typeof restoreAdParams === 'function'){
      restoreAdParams(p.adetailer);
      notes.push(t('studio.stage.adetailerSettingsRestoredToo'));
    }
  }
  applyForm(f); rememberCkpt(); save(); markCkpt(); browsers.ckpt.mark(); browsers.lora.mark();
  if(p.template) notes.unshift(t('studio.stage.usingOriginalPromptCommentsDictionary'));
  toast((promptOnly ? t('studio.stage.promptRestored') : t('studio.stage.settingsRestored')) + (notes.length ? t('studio.stage.text2') + notes.join(' / ') + t('studio.stage.text3') : ''), notes.length > 1 ? 5000 : 2000);
}

// ---------- 拡大表示（ライトボックス） ----------
let lbIdx = -1, lbCtx = null;
export function lbShow(src){
  const list = lbCtx.list();
  lbIdx = list.findIndex(h => h.url === src);
  $('lbImg').src = src; $('lb').classList.remove('full');
  const h = list[lbIdx];
  const lbMeta = h?.imported
    ? `${h.name || t('studio.i2i.externalImage')}` + (h.width && h.height ? ` · ${h.width}x${h.height}` : '')
    : (h?.params ? `${h.params.width}x${h.params.height} · Seed ${h.params.seed}` : '') + (h?.temp ? t('studio.stage.temp3') : '');
  $('lbInfo').textContent = lbIdx >= 0 ? `${lbIdx + 1} / ${list.length}　` + lbMeta : '';
  $('lbPrev').hidden = !(lbIdx > 0); $('lbNext').hidden = !(lbIdx >= 0 && lbIdx < list.length - 1);
}
export function openLb(src, ctx){ lbCtx = ctx; lbShow(src); lbCtx?.onOpen?.(); if(!$('lb').open) $('lb').showModal(); }
const histCtx = {list: () => appState.history, move: h => { showImage(h.url, h.params); renderHistory(); }};
export function openLightbox(){
  if(!appState.shown && $('view').hidden) return;
  const xyCtx = typeof getXyLbContext === 'function' ? getXyLbContext() : null;
  openLb(appState.shown?.src || $('view').src, xyCtx || histCtx);
}
function lbMove(d){
  if(lbCtx?.step){ lbCtx.step(d); return; }
  const list = lbCtx.list(), i = lbIdx + d; if(i < 0 || i >= list.length) return; lbShow(list[i].url); lbCtx.move(list[i], i);
}

export function initStage() {
  $('bGridBtn').onclick = () => bGridOn ? showImage(appState.shown.src, appState.shown.params) : showBatchGrid(appState.shown?.src);
  $('counter').addEventListener('click', clearProgressErr);
  window.addEventListener('i2idraftchange', syncHistoryDraftBadges);
  renderHistory();
  $('view').addEventListener('load', () => {
    const curSrc = $('view').getAttribute('src') || '';
    if(curSrc.startsWith('blob:') || !appState.shown || appState.shown.src !== curSrc) return;
    const nw = $('view').naturalWidth, nh = $('view').naturalHeight;
    if(nw > 0 && nh > 0){
      appState.shown.width = nw;
      appState.shown.height = nh;
      syncTargetDims(nw, nh);
    }
  });
  $('view').addEventListener('error', () => {
    const curSrc = $('view').getAttribute('src') || '';
    if(!curSrc || curSrc.startsWith('blob:') || !appState.shown?.imported || appState.shown.src !== curSrc) return;
    const h = appState.history.find(x => x.url === curSrc) || appState.shown;
    if(h._stageRecoverTried) return;
    h._stageRecoverTried = true;
    recoverExpiredImport(h).then(ok => {
      if(ok) h._stageRecoverTried = false;
    });
  });
  $('view').addEventListener('click', openLightbox);
  $('view').addEventListener('contextmenu', e => {
    if($('view').hidden) return;
    e.preventDefault();
    const src = appState.shown?.src || $('view').src;
    const h = appState.history.find(x => x.url === src) || {url: src, params: appState.shown?.params || null};
    openStageCtx(e.clientX, e.clientY, h);
  });
  $('lbImg').onclick = e => { e.stopPropagation(); $('lb').classList.toggle('full'); };
  $('lbFull').onclick = () => $('lb').classList.toggle('full');
  $('lbW').onclick = e => { if(e.target === $('lbW')) $('lb').close(); };
  $('lbClose').onclick = () => $('lb').close();
  $('lbTab').onclick = () => window.open($('lbImg').src, '_blank');
  $('lbPrev').onclick = () => lbMove(-1); $('lbNext').onclick = () => lbMove(1);
  $('lb').addEventListener('keydown', e => {
    if(lbCtx?.key?.(e)) return;
    if(e.key === 'ArrowLeft'){ e.preventDefault(); lbMove(-1); }
    else if(e.key === 'ArrowRight'){ e.preventDefault(); lbMove(1); }
  });
}
