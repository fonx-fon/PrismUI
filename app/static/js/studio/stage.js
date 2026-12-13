import { t } from '../core/i18n.js';
import { $, el, isTempUrl, relFromUrl, store, toast } from '../core/dom.js';
import { openStageCtx } from '../core/menus.js';
import { A1111_SAMPLER, A1111_SCHED, appState } from '../core/state.js';
import { restoreAdParams } from './adetailer.js';
import { restoreHiresParams } from './hires.js';
import { restoreSpectrumParams } from './spectrum.js';
import { applyForm, save } from './form.js';
import { currentInputKey, editItem, getItemDraftFlags, isI2iFamilyMode, isInpaintActive, itemTargetKey, recoverExpiredImport, setI2iDenoise, syncBeforeAfterUI, syncInpaintStageUI, syncInputViewUI, syncTargetDims, syncTargetFromStage } from './i2i-canvas.js';
import { browsers, clipSkipUsable, markCkpt, parseClipSkip, rememberCkpt, switchProfile } from './models.js';
import { isOutpaintActive, onOutpaintResultShown, resetOutpaintView } from './outpaint.js';
import { getXyLbContext, hideXyStage, syncXyActiveUrl } from './xyplot.js';

// ---------- ステージ表示 & HUD ----------
export function syncStageTempUI(){
  const btn = $('saveTempBtn');
  if(!btn) return;
  const src = appState.shown?.src;
  // 途中経過を見ている間は出さない。編集画面で中央の画像が隠れているときは、裏に残った途中経過は見ない
  const isTemp = !!(src && isTempUrl(src) && ($('view').hidden || !$('view').src.startsWith('blob:')));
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
// opts.view: 見るだけ（候補・バッチの別画像など）。入力は変えない
// opts.fromGeneration: 生成結果・途中経過。見せるだけで入力は変えない（I2I 系では候補、txt2img では結果）
export function showImage(src, params, opts = {}){
  const isBlob = typeof src === 'string' && src.startsWith('blob:');
  // 入力を選ぶのは「編集」やファイルを開いたときだけ。生成結果（txt2img を含む）や候補を見るだけでは入力は変わらない
  const select = !isBlob && !opts.view && !opts.fromGeneration;
  if(!select){
    // 結果・候補を見るときは、Inpaint / Outpaint の編集表示から結果の表示へ
    if(isInpaintActive() && appState.inpView === 'edit'){
      appState.inpView = 'result';
      if(isBlob) syncInpaintStageUI();
    }
    onOutpaintResultShown();
  } else {
    // ユーザーが履歴・外部画像・ギャラリーから選んだときは編集ビューで開く
    if(isInpaintActive()) appState.inpView = 'edit';
    if(isOutpaintActive()) resetOutpaintView();
  }
  $('stageEmpty').hidden = true; $('view').hidden = false; $('view').src = src;
  // XYZ 表を開いていたら閉じる。「← XYZ表」を出すかは、最後の syncXyActiveUrl が表示する画像で決める
  if($('xyStage') && !$('xyStage').hidden) hideXyStage(false);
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
  if(select && appState.shown) appState.input = {...appState.shown};
  bGridOn = false; $('bGrid').hidden = true; updBatchBar();
  syncStageTempUI();
  if(!isBlob) syncTargetFromStage();
  else {
    if(typeof syncBeforeAfterUI === 'function') syncBeforeAfterUI();
    syncInputViewUI();
  }
  if(typeof syncXyActiveUrl === 'function') syncXyActiveUrl(src);
}
// 入力から生成した結果（候補）。生成した順
export function candidatesOfInput(){
  const key = currentInputKey();
  if(!key) return [];
  return appState.history.filter(h => !h.isBefore && h.origin?.targetKey === key).reverse();
}
// Inpaint / Outpaint の編集表示に入ったとき（タブ切替・マスク ON・枠の操作など、経路を問わず）、
// 下の情報欄・保存ボタン・引き出しの選択を入力のものにそろえる。中央の表示は編集画面なので触らない
export function adoptInputAsShown(){
  const inp = appState.input;
  if(!inp?.src || appState.shown?.src === inp.src) return;
  appState.shown = {...inp};
  if(!inp.imported && inp.params) renderInfo(inp.params);
  else clearStageHud();
  syncStageTempUI();
}
// 入力そのものを見る（Inpaint / Outpaint は編集表示へ。入力は同じものを選び直すだけで変わらない）
// 表示・下の情報欄・保存ボタンも入力に合わせる。履歴から押し出された外部画像でも壊れないよう、入力の情報ごと渡す
export function showInputView(){
  const inp = appState.input;
  if(!inp?.src) return;
  showImage(inp.src, inp.params, inp);
  renderHistory();
}
// ---------- バッチ（バッチサイズ2以上）をまとめて見る ----------
export let bGridOn = false;
// 並べ表示をやめる（表示の切り替えは呼び出し側で行う）。印だけ残って画面が空になるのを防ぐため、ほかのモジュールからはこれを使う
export function closeBatchGrid(){
  if(!bGridOn && $('bGrid').hidden) return false;
  bGridOn = false; $('bGrid').hidden = true;
  return true;
}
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
// 四角に上矢印（この画像を編集）
const USE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"></path><path d="M12 14V3"></path><path d="M8 7l4-4 4 4"></path></svg>';
export function useIconButton(onUse){
  const b = el('button', 'use-btn'); b.type = 'button';
  b.innerHTML = USE_ICON;
  b.title = t('studio.i2i.editImageTip');
  b.setAttribute('aria-label', t('studio.i2i.editImage'));
  b.onclick = e => { e.stopPropagation(); onUse(); };
  return b;
}
// I2I 系: 入力のサムネと候補を下の引き出しに並べる。候補がないときは出さない
// 開いているかどうかは表示の好みなので localStorage だけに覚える
let candOpen = store.get('candDrawerOpen', false);
let candSeen = {key: null, n: 0};   // 候補が増えたことをつまみで知らせるための前回の数
function setCandOpen(v){
  candOpen = !!v; store.set('candDrawerOpen', candOpen);
  updCandidateBar();
}
function updCandidateBar(){
  const i2i = isI2iFamilyMode(), inp = appState.input, cands = i2i && inp ? candidatesOfInput() : [];
  const xyOpen = !!$('xyStage') && !$('xyStage').hidden;   // XYZ の表を出している間は表の邪魔をしない
  const D = $('candDrawer'), show = cands.length > 0 && !xyOpen;
  D.hidden = !show;
  $('candHandle').hidden = !show;
  if(!show){
    // txt2img や XYZ の表から戻っただけで「増えた」と光らないよう、I2I 系で表を出していないときだけ数え直す
    if(i2i && !xyOpen) candSeen = {key: currentInputKey(), n: cands.length};
    return;
  }
  D.classList.toggle('open', candOpen);
  const H = $('candHandle');
  // 矢印は情報のタブ（#infoTab）と同じ見た目にそろえる
  H.replaceChildren(el('span', null, t('studio.i2i.candidatesHandle', {n: cands.length})), el('span', 'dock-arrow', candOpen ? '▾' : '▴'));
  H.title = candOpen ? t('studio.i2i.candidatesClose') : t('studio.i2i.candidatesOpen');
  H.setAttribute('aria-expanded', String(candOpen));
  const key = currentInputKey();
  if(candSeen.key === key && cands.length > candSeen.n && !candOpen){
    H.classList.remove('pulse'); void H.offsetWidth; H.classList.add('pulse');
  }
  candSeen = {key, n: cands.length};
  $('candGridBtn').classList.toggle('on', bGridOn);
  $('candGridBtn').disabled = cands.length < 2;
  if(!candOpen) return;
  const T = $('candList'); T.innerHTML = '';
  const editing = (isInpaintActive() && appState.inpView === 'edit') || (isOutpaintActive() && !$('opStage').hidden);
  const src = appState.shown?.src, viewSrc = $('view').getAttribute('src') || '';
  const inputOn = !bGridOn && (editing || (!viewSrc.startsWith('blob:') && src === inp.src));
  const wi = el('div', 'cd-in');
  const iim = el('img'); iim.src = inp.src; iim.title = t('studio.i2i.showInputTip'); if(inputOn) iim.className = 'sel';
  iim.onclick = () => showInputView();
  wi.append(iim);
  T.append(el('span', 'cd-lbl', t('studio.i2i.inputLabel')), wi, el('span', 'cd-sep'), el('span', 'cd-lbl', t('studio.i2i.candidatesLabel')));
  cands.forEach((h, i) => {
    const w = el('div', 'cd-cand');
    const im = el('img'); im.src = h.url; im.title = `${i + 1} / ${cands.length}`;
    if(!bGridOn && !editing && h.url === src && !viewSrc.startsWith('blob:')) im.className = 'sel';
    im.onclick = () => { showImage(h.url, h.params, {view: true}); renderHistory(); };
    im.oncontextmenu = e => { e.preventDefault(); openStageCtx(e.clientX, e.clientY, h, () => openLightboxOf(h, 'candidates')); };
    w.append(im, el('span', 'cd-no', String(i + 1)), useIconButton(() => editItem(h)));
    T.append(w);
  });
  // 見ている候補が見えるところまで横に送る
  T.querySelector('img.sel')?.scrollIntoView({block: 'nearest', inline: 'nearest'});
}
// 生成情報の帯: 下の端のタブ「ⓘ 情報」で開け閉めする。閉じているときは画像に重ならない
// 開いているかどうかは表示の好みなので localStorage だけに覚える
let infoOpen = store.get('infoDockOpen', false);
function syncInfoDock(){
  // XYZ の表を出している間は隠す（出ているのは表に入る前の 1 枚の情報で、表とは関係ないため。候補と同じ）
  const xyOpen = !!$('xyStage') && !$('xyStage').hidden;
  const has = $('hudSummary').childElementCount > 0 && !xyOpen;
  const open = has && infoOpen;
  const tab = $('infoTab');
  tab.hidden = !has;
  $('hudBar').hidden = !open;
  if(!open){ $('infoSheet').hidden = true; $('toggleInfo').classList.remove('on'); }
  // 一時保存の画像なら、閉じていても保存し忘れに気づけるようタブに印を出す
  $('infoTabTemp').hidden = $('saveTempBtn').hidden;
  $('infoTabArrow').textContent = infoOpen ? '▾' : '▴';
  tab.title = t(infoOpen ? 'studio.dock.infoClose' : 'studio.dock.infoOpen');
  tab.setAttribute('aria-expanded', String(open));
}
function setInfoOpen(v){
  infoOpen = !!v; store.set('infoDockOpen', infoOpen);
  syncInfoDock();
}
export function updBatchBar(){
  updCandidateBar();
  if(isI2iFamilyMode()){ $('bBar').hidden = true; return; }
  const src = appState.shown?.src, grp = src && (bGridOn || !$('view').src.startsWith('blob:')) ? batchOf(src) : [];
  $('bBar').hidden = grp.length < 2; if(grp.length < 2) return;
  const T = $('bThumbs'); T.innerHTML = '';
  grp.forEach((h, i) => { const im = el('img'); im.src = h.url; im.title = `${i + 1} / ${grp.length}`; if(!bGridOn && h.url === src) im.className = 'sel';
    im.onclick = () => { showImage(h.url, h.params, {view: true}); renderHistory(); };
    im.oncontextmenu = e => { e.preventDefault(); openStageCtx(e.clientX, e.clientY, h); };
    T.append(im); });
  $('bGridBtn').classList.toggle('on', bGridOn);
}
export function showBatchGrid(src){
  const cand = isI2iFamilyMode();
  const grp = cand ? candidatesOfInput() : batchOf(src || appState.shown?.src); if(grp.length < 2) return;
  if(isInpaintActive() && appState.inpView === 'edit'){ appState.inpView = 'result'; syncInpaintStageUI(); }
  onOutpaintResultShown();   // 枠の編集中なら結果の表示に切り替える（このあと並べて表示する）
  const total = cand ? grp.length : Math.max(grp.length, grp[0].params?.batch_size || grp.length);
  const cols = Math.ceil(Math.sqrt(total)), rows = Math.ceil(total / cols);
  const G = $('bGrid'); G.innerHTML = ''; G.dataset.job = '';
  G.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`; G.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
  const ar = grp[0].params?.width && grp[0].params?.height ? grp[0].params.width / grp[0].params.height : 1;
  for(let i = 0; i < total; i++){
    const cell = el('div', 'bt'), h = grp[i];
    if(h){ const im = el('img'); im.src = h.url; im.title = t('studio.stage.clickViewOne'); im.onclick = () => { showImage(h.url, h.params, {view: true}); renderHistory(); };
      im.oncontextmenu = e => { e.preventDefault(); openStageCtx(e.clientX, e.clientY, h, cand ? () => openLightboxOf(h, 'candidates') : null); };
      cell.append(im, el('span', 'bn', `${i + 1}`));
      if(cand) cell.append(useIconButton(() => editItem(h)));
      if(h.temp) cell.append(el('span', 'bt-temp', 'TEMP')); }
    else { const ph = el('div', 'bp', t('studio.stage.generating')); ph.style.setProperty('--ar', ar); cell.append(ph); }
    G.append(cell);
  }
  $('view').hidden = true; $('viewMaskOv').hidden = true; $('cmpView').hidden = true; if($('xyStage') && !$('xyStage').hidden) hideXyStage(false); G.hidden = false; bGridOn = true;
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
  if(p.clip_skip > 1) kv.push(['Clip skip', p.clip_skip]);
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
    // Forge の Spectrum Integrated と同じキー名（spectrum.py の INFOTEXT_KEYS）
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
// 生成中・中断の表示（左上）を、ステージ上端に出るバー（XYZ 表の見出し・XYZ のセル移動・バッチの並べる）の下へずらす
const COUNTER_TOP = 14;
function placeCounter(){
  const c = $('counter');
  if(!c.classList.contains('on')) return;   // 隠れている間は測らない（出すときに setProgress から呼ぶ）
  const stageTop = $('stage').getBoundingClientRect().top;
  let bottom = 0;
  // XYZ 表が開いている間は表が全体を覆うので、裏に残ったバー（並べるなど）は測らない
  const bars = $('xyStage').hidden ? [$('xyNav'), $('bBar')] : [$('xyStage').querySelector('.xy-stage-bar')];
  for(const b of bars){
    if(!b || b.hidden) continue;
    const r = b.getBoundingClientRect();
    if(r.height) bottom = Math.max(bottom, r.bottom - stageTop);
  }
  c.style.top = bottom ? `${Math.round(bottom + 8)}px` : `${COUNTER_TOP}px`;
}
export function clearProgressErr(){
  if(progErrTimer){ clearTimeout(progErrTimer); progErrTimer = null; }
  const c = $('counter');
  if(c.classList.contains('err')){ c.textContent = ''; c.classList.remove('on', 'err'); }
}
export function setProgress(frac, text, err){
  if(progErrTimer){ clearTimeout(progErrTimer); progErrTimer = null; }
  $('bar').style.width = (frac*100).toFixed(1)+'%';
  const c = $('counter'); c.textContent = text || ''; c.classList.toggle('on', !!text); c.classList.toggle('err', !!err);
  if(text) placeCounter();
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
  hideHistPeek();   // 描き直すとサムネが入れ替わり mouseleave が来ないため
  $('histCnt').textContent = appState.history.length;
  if(!appState.history.length){ box.replaceChildren(el('span', 'none', t('common.noHistory'))); return; }
  for(const h of appState.history){
    const isInput = isI2iFamilyMode() && appState.input?.src === h.url;
    const cls = 'hi' + (h.temp ? ' temp' : '') + (h.imported ? ' imported' : '') + (h.expired ? ' expired' : '') + (isInput ? ' is-input' : '');
    const wrap = el('div', cls);
    const tkey = itemTargetKey(h);
    if(tkey) wrap.dataset.tkey = tkey;
    const im = document.createElement('img'); im.src = h.url; im.loading='lazy';
    // 履歴は対象を選ぶための補助。クリックでは何もせず、マウスを乗せたときに横へ大きめに出す（入力にするのは右クリックの「編集」）
    wrap.onmouseenter = () => showHistPeek(wrap, h);
    wrap.onmouseleave = hideHistPeek;
    wrap.addEventListener('contextmenu', hideHistPeek);   // メニューと重ならないように
    // 履歴から開いた拡大表示は、中央と同じ画像でも履歴を移る
    im.oncontextmenu = e => { e.preventDefault(); openStageCtx(e.clientX, e.clientY, h, () => openLightboxOf(h)); };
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

// ---------- 履歴のホバー表示（「この画像なんだっけ」を確かめる） ----------
function histPeekText(h){
  if(h.imported){
    if(h.expired) return t('studio.queue.externalInputExpired');
    const tag = h.importNo ? t('studio.i2i.importLabel', {n: h.importNo}) : t('studio.i2i.externalImage');
    return `[${tag}] ${h.name || t('studio.i2i.externalImage')}`;
  }
  const p = h.params || {};
  return (p.template || p.positive || '').replace(/\s+/g, ' ').trim().slice(0, 160);
}
function histPeekMeta(h){
  const p = h.params || {};
  const w = p.width || h.width, ht = p.height || h.height;
  return [
    h.temp ? t('studio.stage.temp2').trim() : '',
    (w > 0 && ht > 0) ? `${w}×${ht}` : '',
    p.seed != null ? `Seed ${p.seed}` : '',
    p.gen_time != null ? `⏱ ${fmtSec(p.gen_time)}` : '',
  ].filter(Boolean).join(' · ');
}
let peekWrap = null;
function placeHistPeek(){
  const pk = $('histPeek');
  if(!pk || pk.hidden || !peekWrap?.isConnected) return;
  const r = peekWrap.getBoundingClientRect(), side = $('hist').getBoundingClientRect();
  pk.style.left = `${Math.round(side.right + 10)}px`;
  // 縦はサムネに合わせ、画面からはみ出さないように寄せる
  const ph = pk.offsetHeight || 360;
  pk.style.top = `${Math.round(Math.max(8, Math.min(r.top + r.height / 2 - ph / 2, innerHeight - ph - 8)))}px`;
}
function showHistPeek(wrap, h){
  let pk = $('histPeek');
  if(!pk){
    pk = el('div', 'hist-peek'); pk.id = 'histPeek';
    pk.append(el('img'), el('div', 'hp-meta'), el('div', 'hp-txt'));
    pk.querySelector('img').addEventListener('load', placeHistPeek);   // 読み込みで高さが変わったら置き直す
    document.body.append(pk);
  }
  peekWrap = wrap;
  const pim = pk.querySelector('img');
  pim.hidden = !!(h.imported && h.expired);   // キャッシュ切れの読込画像は壊れた画像になるので出さない
  if(!pim.hidden) pim.src = h.url;
  pk.querySelector('.hp-meta').textContent = histPeekMeta(h);
  const txt = histPeekText(h);
  pk.querySelector('.hp-txt').textContent = txt;
  pk.querySelector('.hp-txt').hidden = !txt;
  pk.hidden = false;
  placeHistPeek();
}
function hideHistPeek(){ peekWrap = null; const pk = $('histPeek'); if(pk) pk.hidden = true; }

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
    if(clipSkipUsable()) f.clipSkip = parseClipSkip(p.clip_skip) || 1;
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
// 中央の拡大表示の ←/→ は拡大表示の中だけで移る（後ろの画面も入力も変えない）。I2I 系では入力と候補の間、txt2img では履歴を移る
// 拡大表示で移る履歴。キャッシュの切れた読込画像は壊れた画像になるので除く（右クリックの「拡大表示」と同じ）
const viewableHistory = () => appState.history.filter(h => !(h.imported && h.expired));
// I2I 系の入力と、その候補
function inputAndCandidates(){
  if(!appState.input) return [];
  const inp = appState.history.find(h => h.url === appState.input.src) || {url: appState.input.src, params: appState.input.params};
  return [inp, ...candidatesOfInput()];
}
const histCtx = {
  list: () => {
    if(!isI2iFamilyMode() || !appState.input) return viewableHistory();
    const list = inputAndCandidates();
    // 入力でも候補でもない画像（txt2img の結果など）を見ているときは履歴を移る
    return list.some(h => h.url === appState.shown?.src) ? list : viewableHistory();
  },
};
export function openLightbox(){
  if(!appState.shown && $('view').hidden) return;
  const xyCtx = typeof getXyLbContext === 'function' ? getXyLbContext() : null;
  openLb(appState.shown?.src || $('view').src, xyCtx || histCtx);
}
// 中央に出ていない画像の拡大表示。中央の画像は変えず、←/→ は開いた場所に合わせて移る
// （履歴・バッチのサムネからは履歴、I2I の候補からは入力と候補の間。XYZ のセルは xyplot.js の openXyCellLightbox）
const histListCtx = {list: viewableHistory};
const candListCtx = {list: inputAndCandidates};
export function openLightboxOf(h, from = 'history'){ openLb(h.url, from === 'candidates' ? candListCtx : histListCtx); }
function lbMove(d){
  if(lbCtx?.step){ lbCtx.step(d); return; }
  // 一覧にない画像（履歴から押し出された XYZ のセルなど）を開いているときは移らない
  if(lbIdx < 0) return;
  const list = lbCtx.list(), i = lbIdx + d; if(i < 0 || i >= list.length) return; lbShow(list[i].url); lbCtx.move?.(list[i], i);
}

export function initStage() {
  $('bGridBtn').onclick = () => bGridOn ? showImage(appState.shown.src, appState.shown.params, {view: true}) : showBatchGrid(appState.shown?.src);
  $('candGridBtn').onclick = () => bGridOn ? showImage(appState.shown.src, appState.shown.params, {view: true}) : showBatchGrid();
  $('candHandle').onclick = () => setCandOpen(!candOpen);
  $('infoTab').onclick = () => setInfoOpen(!infoOpen);
  // 生成情報の中身（renderInfo / 消去）と「通常フォルダへ保存」の出し入れに合わせて、タブと帯をそろえる
  new MutationObserver(syncInfoDock).observe($('hudSummary'), {childList: true});
  new MutationObserver(syncInfoDock).observe($('saveTempBtn'), {attributes: true, attributeFilter: ['hidden']});
  // XYZ の表の出し入れ（表を開く・閉じる・1 枚を拡大して戻る）
  new MutationObserver(syncInfoDock).observe($('xyStage'), {attributes: true, attributeFilter: ['hidden']});
  syncInfoDock();
  // 履歴をスクロールしたとき・画面を切り替えたときはホバー表示を消す（mouseleave が来ないことがある）
  document.addEventListener('scroll', hideHistPeek, {capture: true, passive: true});
  window.addEventListener('modechange', hideHistPeek);
  window.addEventListener('blur', hideHistPeek);
  document.addEventListener('visibilitychange', hideHistPeek);
  $('stageUseBtn').onclick = () => { const h = appState.history.find(x => x.url === appState.shown?.src); if(h) editItem(h); };
  $('counter').addEventListener('click', clearProgressErr);
  // 上端のバーが出る・消える・折り返して高さが変わるたびに置き直す（display:none との行き来でも大きさが変わるので通知が来る）
  const counterRo = new ResizeObserver(placeCounter), counterMo = new MutationObserver(placeCounter);
  for(const b of [$('xyStage').querySelector('.xy-stage-bar'), $('xyNav'), $('bBar')]) counterRo.observe(b);
  for(const b of [$('xyStage'), $('xyNav'), $('bBar')]) counterMo.observe(b, {attributes: true, attributeFilter: ['hidden']});
  window.addEventListener('i2idraftchange', syncHistoryDraftBadges);
  renderHistory();
  $('view').addEventListener('load', () => {
    const curSrc = $('view').getAttribute('src') || '';
    if(curSrc.startsWith('blob:') || !appState.shown || appState.shown.src !== curSrc) return;
    const nw = $('view').naturalWidth, nh = $('view').naturalHeight;
    if(nw > 0 && nh > 0){
      appState.shown.width = nw;
      appState.shown.height = nh;
      if(appState.input?.src === curSrc) syncTargetDims(nw, nh);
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
