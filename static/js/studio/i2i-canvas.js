import { t } from '../core/i18n.js';
import { $, el, isTempUrl, relFromUrl, saveMode, store, toast } from '../core/dom.js';
import { closePop } from '../core/menus.js';
import { appState } from '../core/state.js';
import { adState, loadAdModels } from './adetailer.js';
import { compareZoomActive, initCompareZoom, resetCompareZoom, syncCompareZoom } from './compare-zoom.js';
import { hiresState, registerHiresHooks, syncHiresSizePreview } from './hires.js';
import { setSubPane } from './models.js';
import { clearOutpaintEditDirty, hasUnsentOutpaintEdit, isOutpaintEditing, onOutpaintImageChange, resetOutpaintView, syncOutpaintUI } from './outpaint.js';
import { generate } from './queue.js';
import { bGridOn, clearProgressErr, openLb, openLightbox, renderHistory, showImage, syncStageTempUI } from './stage.js';
import { setMode } from '../views/sozai.js';

// ======================================================================
// I2I（img2img / Inpaint / Outpaint / ADetailer / Upscale）& 対象画像同期
// 「中央ステージに表示中の画像 ＝ 処理対象」を単一の基準にする
// ======================================================================
export let genMode = 'txt2img';
const i2iState = {
  targetKey: null,
  imageId: null,
  imageUrl: '',
  sourceUrl: '',
  rel: null,
  temp: false,
  imported: false,
  name: '',
  width: 0,
  height: 0,
  denoise: 0.55,
  sizeMode: 'match',
  scale: 1.5,
  maskEnabled: false,
  onlyMasked: true,
  padding: 32,
  resolution: 1024,
  maskBlur: 8,
  maskDilation: 4,
  maskInvert: false,
  maskId: null,
  maskDirty: true,
  hasMask: false,
  editDirty: false,  // 未送信のマスク変更があるか（前のジョブ結果で描きかけを消さないため）
};

// 履歴・ギャラリー画像の InputStore 登録キャッシュ（実行時のみ登録し、同じ画像は再利用）
const galleryInputCache = new Map();

export function isI2iFamilyMode(){
  return genMode !== 'txt2img';
}

export function hasActiveTarget(){
  return !!i2iState.targetKey;
}

// 入力画像（Outpaint の枠の表示に使う）
export function i2iImageInfo(){
  return {
    key: i2iState.targetKey,
    id: i2iState.imageId,
    url: i2iState.imageUrl,
    width: i2iState.width,
    height: i2iState.height,
  };
}

// 中央ステージの表示状態から「現在の処理対象」を判定する
export function getActiveTargetStatus(){
  if(bGridOn) return {target: null, reason: 'grid'};
  if($('xyStage') && !$('xyStage').hidden) return {target: null, reason: 'xy'};
  const s = appState.shown;
  if(!s || !s.src || s.src.startsWith('blob:')) return {target: null, reason: 'empty'};
  if(s.imported && s.inputId){
    return {
      target: {
        key: 'inp:' + s.inputId,
        url: s.src,
        rel: null,
        temp: false,
        inputId: s.inputId,
        width: s.width || 0,
        height: s.height || 0,
        imported: true,
        name: s.name || '',
      },
      reason: 'ok',
    };
  }
  const rel = s.rel || relFromUrl(s.src);
  if(!rel) return {target: null, reason: 'empty'};
  const temp = !!s.temp || isTempUrl(s.src);
  const key = `${temp ? 'temp' : 'saved'}:${rel}`;
  const cached = galleryInputCache.get(key);
  return {
    target: {
      key,
      url: s.src,
      rel,
      temp,
      inputId: cached?.id || null,
      width: s.width || cached?.width || s.params?.width || 0,
      height: s.height || cached?.height || s.params?.height || 0,
      imported: false,
      name: rel.split('/').pop() || '',
    },
    reason: 'ok',
  };
}

export function getActiveTarget(){
  return getActiveTargetStatus().target;
}

export function invalidateInputCache(key){
  if(key) galleryInputCache.delete(key);
}

// 実行直前（生成・自動マスク）に InputStore へ遅延登録し image_id を確定する
export async function ensureActiveInputId(targetSnap, {forceRefresh = false} = {}){
  const tgt = targetSnap || getActiveTarget();
  if(!tgt) return null;
  if(tgt.imported){
    if(!tgt.inputId) return null;
    return {id: tgt.inputId, url: tgt.url, width: tgt.width, height: tgt.height, cached: false};
  }
  const key = tgt.key;
  if(!forceRefresh && galleryInputCache.has(key)){
    const cached = galleryInputCache.get(key);
    if(i2iState.targetKey === key && !i2iState.imageId) i2iState.imageId = cached.id;
    return {...cached, cached: true};
  }
  const info = await registerGalleryAsInput(tgt.rel, tgt.temp);
  galleryInputCache.set(key, info);
  if(i2iState.targetKey === key){
    i2iState.imageId = info.id;
    if(info.width > 0 && info.height > 0 && (!i2iState.width || !i2iState.height)){
      syncTargetDims(info.width, info.height);
    }
  }
  return {...info, cached: false};
}

export function isInpaintActive(){
  return genMode === 'img2img' && i2iState.maskEnabled;
}
export function effectiveGenMode(){
  return isInpaintActive() ? 'inpaint' : genMode;
}

const MASK_UNDO_MAX = 20;
let maskUndoStack = [];
let inpTool = 'brush';
let inpBrushSize = 44;
let maskColor = store.get('maskColor', '#6584ff');
let maskOpacity = Math.max(0.15, Math.min(0.9, +store.get('maskOpacity', 0.55) || 0.55));
let maskHidden = false;
let maskHoldHide = false;
let maskDrawing = false;
let maskDrawErase = false;
let maskLastPt = null;

function hexToRgb(hex){
  const m = String(hex || '#6584ff').replace('#', '');
  const v = m.length === 3 ? m.split('').map(x => x + x).join('') : m.padEnd(6, '0');
  return [parseInt(v.slice(0, 2), 16) || 101, parseInt(v.slice(2, 4), 16) || 132, parseInt(v.slice(4, 6), 16) || 255];
}
function recolorMaskCanvas(){
  const c = $('maskCanvas');
  if(!c.width || !c.height) return;
  const ctx = c.getContext('2d');
  ctx.save();
  ctx.globalCompositeOperation = 'source-in';
  ctx.fillStyle = maskColor;
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.restore();
}
export function syncMaskStyleUI(){
  const isHid = maskHidden || maskHoldHide;
  $('maskCanvas').style.opacity = isHid ? '0' : String(maskOpacity);
  const pct = Math.round(maskOpacity * 100);
  $('inpMaskOp').value = pct;
  $('inpMaskOpVal').textContent = pct + '%';
  for(const b of $('maskSwatches').querySelectorAll('button')){
    b.classList.toggle('on', b.dataset.col.toLowerCase() === maskColor.toLowerCase());
  }
  const visBtn = $('inpMaskVis');
  if(visBtn){
    visBtn.classList.toggle('off', isHid);
    visBtn.setAttribute('aria-pressed', String(isHid));
    $('inpEyeOn').hidden = isHid;
    $('inpEyeOff').hidden = !isHid;
  }
  if(maskHoldHide) $('brushCursor').hidden = true;
  if(typeof syncBeforeAfterUI === 'function') syncBeforeAfterUI();
}


export function setI2iDenoise(v, fromNumInput){
  const raw = parseFloat(v);
  if(Number.isNaN(raw)) return;
  const n = Math.round(Math.max(0.01, Math.min(1, raw)) * 100) / 100;
  i2iState.denoise = n;
  $('i2iDenoise').value = n;
  if(!fromNumInput) $('i2iDenoiseNum').value = n.toFixed(2);
}

// 未送信のマスク描画または Outpaint 枠変更があるか（前のジョブの結果到着で編集を飛ばさないための保護）
export function hasUnsentStageEdit(){
  return (isInpaintActive() && appState.inpView === 'edit' && i2iState.editDirty && i2iState.hasMask)
    || hasUnsentOutpaintEdit();
}

// 送信確定した対象の未送信フラグを落とす（対象がすでに別画像へ移っていれば落とさない）
export function markStageEditSent(targetKey){
  if(!targetKey || i2iState.targetKey === targetKey){
    i2iState.editDirty = false;
    clearOutpaintEditDirty();
  }
}

export function collectI2I(){
  // image_id / source_url は queue.js の generate() 側で、押下時点の targetSnap から遅延登録・確定した値で上書きされる
  return {
    image_id: i2iState.imageId,
    source_url: i2iState.sourceUrl || null,
    mask_id: i2iState.maskId,
    denoise: i2iState.denoise,
    size_mode: i2iState.sizeMode,
    scale: i2iState.scale,
    inpaint_only_masked: i2iState.onlyMasked,
    inpaint_padding: i2iState.padding,
    inpaint_resolution: i2iState.resolution,
    mask_blur: i2iState.maskBlur,
    mask_dilation: i2iState.maskDilation,
    mask_invert: i2iState.maskInvert,
  };
}

export function updateGenButtonLabel(){
  const glbl = $('genLbl');
  if(!glbl) return;
  const isTemp = saveMode === 'temp';
  const m = effectiveGenMode();
  if(m === 'upscale') glbl.textContent = isTemp ? t('studio.i2i.runUpscaleTemp') : t('studio.i2i.runUpscale');
  else if(m === 'adetailer') glbl.textContent = isTemp ? t('studio.i2i.runADetailerTemp') : t('studio.i2i.runADetailer');
  else if(m === 'inpaint') glbl.textContent = isTemp ? t('studio.i2i.inpaintTemp') : t('studio.i2i.inpaint');
  else if(m === 'outpaint') glbl.textContent = isTemp ? t('studio.outpaint.runTemp') : t('studio.outpaint.run');
  else if(m === 'img2img') glbl.textContent = isTemp ? t('studio.i2i.img2imgTemp') : t('studio.i2i.img2img');
  else glbl.textContent = isTemp ? t('studio.i2i.generateTemp') : t('studio.i2i.generate');
}

export function updatePipelineUI(){
  const active = adState.units.filter(u => u.enabled && u.model);
  const isAdOnly = genMode === 'adetailer';
  const isUpscale = genMode === 'upscale';
  const onCount = (adState.enabled || isAdOnly) ? active.length : 0;
  $('adBadge').textContent = String(onCount);
  $('adBadge').hidden = onCount === 0;

  const tag = $('pipeTag');
  const effMode = effectiveGenMode();
  const short = s => s.replace(/\\/g, '/').split('/').pop().replace(/\.(pt|onnx)$/i, '').replace(/_yolov\d+[a-z0-9-]*/i, '');
  const hrActive = !isAdOnly && !isUpscale && !!hiresState.enabled && (effMode === 'txt2img' || effMode === 'img2img');
  if(isUpscale){
    const upLbl = hiresState.upSizeMode === 'custom'
      ? `Upscale(${hiresState.upWidth}×${hiresState.upHeight})`
      : `Upscale(${hiresState.upScale}x)`;
    const parts = [upLbl];
    if(hiresState.upRefine) parts.push('2nd pass');
    if(onCount > 0) parts.push('AD(' + active.map(u => short(u.model) || t('studio.i2i.detect')).join(t('studio.i2i.text')) + ')');
    tag.textContent = parts.join(' → ');
    tag.title = tag.textContent;
    tag.hidden = false;
  } else if(isAdOnly){
    tag.textContent = active.length ? ('ADetailer(' + active.map(u => short(u.model) || t('studio.i2i.detect')).join(t('studio.i2i.text')) + ')') : t('studio.i2i.adetailerNoUnitSelected');
    tag.title = tag.textContent;
    tag.hidden = false;
  } else if(effMode !== 'txt2img' || hrActive || onCount > 0){
    const parts = [effMode];
    if(hrActive){
      parts.push(hiresState.sizeMode === 'custom' ? `Hires(${hiresState.width}×${hiresState.height})` : `Hires(${hiresState.scale}x)`);
    }
    if(onCount > 0) parts.push('AD(' + active.map(u => short(u.model) || t('studio.i2i.detect')).join(t('studio.i2i.text')) + ')');
    tag.textContent = parts.join(' → ');
    tag.title = tag.textContent;
    tag.hidden = false;
  } else {
    tag.hidden = true;
  }
  updateGenButtonLabel();
}

function setMaskEnabled(enabled){
  clearProgressErr();
  i2iState.maskEnabled = !!enabled;
  const chk = $('i2iMaskEnabled');
  if(chk) chk.checked = i2iState.maskEnabled;
  const isInp = isInpaintActive();
  $('i2iInpaintOpts').hidden = !isInp;
  if(isInp){
    appState.inpView = 'edit';
  }
  syncInpaintStageUI();
  updatePipelineUI();
}

function setGenMode(mode){
  clearProgressErr();
  const prevMode = genMode;
  if(mode === 'inpaint'){
    genMode = 'img2img';
    i2iState.maskEnabled = true;
  } else if(mode === 'adetailer'){
    genMode = 'adetailer';
  } else if(mode === 'upscale'){
    genMode = 'upscale';
  } else if(mode === 'outpaint'){
    genMode = 'outpaint';
  } else {
    genMode = mode === 'img2img' ? 'img2img' : 'txt2img';
  }
  for(const b of $('wfTabs').querySelectorAll('button')){
    b.classList.toggle('on', b.dataset.wf === genMode);
  }
  const isAd = genMode === 'adetailer';
  const isUp = genMode === 'upscale';
  const isI2I = genMode === 'img2img';
  const isOp = genMode === 'outpaint';
  $('deck').classList.toggle('ad-mode', isAd);
  $('deck').classList.toggle('up-mode', isUp);
  // ADetailer 単体モードの設定は pane-ad に集約されるため、i2iCard は img2img / Upscale / Outpaint のみ表示
  $('i2iCard').hidden = !(isI2I || isUp || isOp);
  $('i2iFields').hidden = !isI2I;
  if($('upFields')) $('upFields').hidden = !isUp;
  $('i2iMaskHead').hidden = !isI2I;

  const chk = $('i2iMaskEnabled');
  if(chk) chk.checked = i2iState.maskEnabled;
  const isInp = isInpaintActive();
  $('i2iInpaintOpts').hidden = !isInp;
  if(isInp){
    appState.inpView = 'edit';
  }
  if(isOp) resetOutpaintView();
  // ADetailer タブが自動で開いたサブパネルは、どのタブへ移っても閉じる
  // （Upscale / Outpaint へ移ったときに残ると、そのタブの設定が隠れてしまう）
  if(prevMode === 'adetailer' && !isAd && $('pane-ad').classList.contains('on')){
    setSubPane('gen');
  }
  if(isAd) setSubPane('ad');
  syncTargetFromStage();
  updatePipelineUI();
}

export function setInpaintStageView(v){
  appState.inpView = v === 'result' ? 'result' : 'edit';
  syncInpaintStageUI();
}

export function syncInpaintStageUI(){
  const isInp = isInpaintActive();
  $('inpBar').hidden = !isInp;
  const editing = isInp && appState.inpView === 'edit';
  $('inpViewEdit').classList.toggle('on', editing);
  $('inpViewRes').classList.toggle('on', !editing);
  for(const id of ['inpDrawSep', 'inpToolSeg', 'inpSizeWrap', 'inpStyleSep', 'maskSwatches', 'inpOpWrap', 'inpMaskVis', 'inpUndo', 'inpClear', 'inpAutoMask', 'inpZoomSep', 'inpZoomGrp']){
    $(id).hidden = !editing;
  }
  $('inpStage').hidden = !editing;
  if(!editing) $('brushCursor').hidden = true;
  if(editing){
    $('view').hidden = true;
    $('viewMaskOv').hidden = true;
    $('cmpView').hidden = true;
    $('bGrid').hidden = true;
    $('stageEmpty').hidden = true;
    $('baBar').hidden = true;
    const hasImg = hasActiveTarget();
    $('inpEmptyNote').hidden = hasImg;
    $('inpCanvasWrap').hidden = !hasImg;
    if(hasImg) requestAnimationFrame(fitInpCanvasWrap);
  } else {
    const xyOpen = $('xyStage') && !$('xyStage').hidden;
    const hasResult = !!(appState.shown?.src || ($('view').src && !$('view').src.endsWith(location.pathname)));
    $('view').hidden = !hasResult || bGridOn || xyOpen;
    $('stageEmpty').hidden = hasResult || bGridOn || xyOpen;
    syncBeforeAfterUI();
  }
  syncMaskButtons();
  syncOutpaintUI();
  // マスク編集画面の出入りを知らせる（操作ヒントの出し分けに使う）
  window.dispatchEvent(new Event('inpviewchange'));
}

export function syncMaskButtons(){
  $('inpToolBrush').classList.toggle('on', inpTool === 'brush');
  $('inpToolErase').classList.toggle('on', inpTool === 'erase');
  $('inpToolPan').classList.toggle('on', inpTool === 'pan');
  $('inpUndo').disabled = maskUndoStack.length === 0;
  $('inpAutoMask').disabled = !hasActiveTarget();
  if(typeof syncPanCursor === 'function') syncPanCursor();
}

function initMaskCanvas(w, h){
  const c = $('maskCanvas');
  c.width = Math.max(1, w);
  c.height = Math.max(1, h);
  c.getContext('2d').clearRect(0, 0, c.width, c.height);
  maskUndoStack = [];
  i2iState.maskId = null;
  i2iState.maskDirty = true;
  i2iState.hasMask = false;
  i2iState.editDirty = false;
  syncMaskButtons();
}

function pushMaskUndo(){
  const c = $('maskCanvas');
  if(!c.width || !c.height) return;
  const ctx = c.getContext('2d');
  maskUndoStack.push(ctx.getImageData(0, 0, c.width, c.height));
  if(maskUndoStack.length > MASK_UNDO_MAX) maskUndoStack.shift();
  syncMaskButtons();
}

function undoMask(){
  if(!maskUndoStack.length) return;
  const c = $('maskCanvas');
  c.getContext('2d').putImageData(maskUndoStack.pop(), 0, 0);
  recolorMaskCanvas();
  i2iState.maskDirty = true;
  i2iState.hasMask = checkMaskHasPixels();
  i2iState.editDirty = i2iState.hasMask;
  syncMaskButtons();
}

function clearMaskCanvas(){
  const c = $('maskCanvas');
  if(!c.width || !c.height) return;
  pushMaskUndo();
  c.getContext('2d').clearRect(0, 0, c.width, c.height);
  i2iState.maskId = null;
  i2iState.maskDirty = true;
  i2iState.hasMask = false;
  i2iState.editDirty = false;
  syncMaskButtons();
}

function checkMaskHasPixels(){
  const c = $('maskCanvas');
  if(!c.width || !c.height) return false;
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  for(let i = 3; i < d.length; i += 4) if(d[i] > 10) return true;
  return false;
}

function fitInpCanvasWrap(){
  const st = $('inpStage'), wrap = $('inpCanvasWrap');
  if(!st || st.hidden || !wrap || wrap.hidden) return;
  const w = i2iState.width || $('inpImg').naturalWidth;
  const h = i2iState.height || $('inpImg').naturalHeight;
  if(!w || !h) return;
  const availW = Math.max(64, st.clientWidth - 32);
  const availH = Math.max(64, st.clientHeight - 24);
  const s = Math.min(availW / w, availH / h);
  wrap.style.width = Math.max(1, Math.floor(w * s)) + 'px';
  wrap.style.height = Math.max(1, Math.floor(h * s)) + 'px';
}

function targetDisplayName(tgt){
  if(!tgt) return '';
  if(tgt.imported) return tgt.name || t('studio.i2i.externalImage');
  return tgt.name || t('studio.i2i.historyImage');
}

function emptyReasonText(reason){
  if(reason === 'grid') return t('studio.i2i.gridSelectOne');
  if(reason === 'xy') return t('studio.i2i.xySelectOne');
  return t('studio.i2i.noTargetSelected');
}

function syncTargetUI(target, reason){
  const showI2i = isI2iFamilyMode();
  const bar = $('i2iStageBar');
  if(bar) bar.hidden = !showI2i;
  const se = $('stageEmpty');
  if(se) se.classList.toggle('i2i-pickable', showI2i);
  if($('stageEmptyTxt')) $('stageEmptyTxt').hidden = showI2i;
  if($('stageEmptyI2i')) $('stageEmptyI2i').hidden = !showI2i;
  const chip = $('i2iTargetChip');
  if(chip) chip.hidden = !showI2i;
  if(!showI2i) return;

  if($('i2iCloseImport')) $('i2iCloseImport').hidden = !(target && target.imported);
  if(target){
    const lbl = targetDisplayName(target);
    const dim = (target.width > 0 && target.height > 0) ? `${target.width}×${target.height}` : '';
    if(bar) bar.classList.remove('is-empty');
    if($('i2iStageName')){
      $('i2iStageName').textContent = lbl;
      $('i2iStageName').title = lbl;
    }
    if($('i2iStageDim')){
      $('i2iStageDim').textContent = dim;
      $('i2iStageDim').hidden = !dim;
    }
    if(chip){
      chip.classList.remove('is-empty');
      chip.title = t('studio.i2i.targetChipTip');
    }
    if($('i2iTargetThumb')){
      if($('i2iTargetThumb').getAttribute('src') !== target.url) $('i2iTargetThumb').src = target.url;
      $('i2iTargetThumb').hidden = false;
    }
    if($('i2iTargetLbl')) $('i2iTargetLbl').textContent = lbl;
    if($('i2iTargetDim')){
      $('i2iTargetDim').textContent = dim;
      $('i2iTargetDim').hidden = !dim;
    }
  } else {
    const msg = emptyReasonText(reason);
    if(bar) bar.classList.add('is-empty');
    if($('i2iStageName')){
      $('i2iStageName').textContent = msg;
      $('i2iStageName').title = msg;
    }
    if($('i2iStageDim')) $('i2iStageDim').hidden = true;
    if(chip){
      chip.classList.add('is-empty');
      chip.title = reason === 'empty' ? t('studio.i2i.clickOpenFile') : msg;
    }
    if($('i2iTargetThumb')) $('i2iTargetThumb').hidden = true;
    if($('i2iTargetLbl')) $('i2iTargetLbl').textContent = msg;
    if($('i2iTargetDim')) $('i2iTargetDim').hidden = true;
  }
}

export function syncTargetDims(w, h){
  if(!(w > 0 && h > 0) || !i2iState.targetKey) return;
  const changed = i2iState.width !== w || i2iState.height !== h;
  i2iState.width = w;
  i2iState.height = h;
  if(appState.shown && appState.shown.src === i2iState.imageUrl){
    appState.shown.width = w;
    appState.shown.height = h;
  }
  const c = $('maskCanvas');
  if(c && !i2iState.hasMask && (c.width !== w || c.height !== h)){
    initMaskCanvas(w, h);
  }
  if(changed){
    syncHiresSizePreview();
    const {target, reason} = getActiveTargetStatus();
    syncTargetUI(target, reason);
    syncOutpaintUI();
    fitInpCanvasWrap();
  }
}

export function syncTargetFromStage(){
  const {target, reason} = getActiveTargetStatus();
  const nextKey = target?.key || null;
  const changed = nextKey !== i2iState.targetKey;
  if(changed){
    clearProgressErr();
    i2iState.targetKey = nextKey;
    i2iState.imageId = target?.inputId || null;
    i2iState.imageUrl = target?.url || '';
    i2iState.sourceUrl = target?.url || '';
    i2iState.rel = target?.rel || null;
    i2iState.temp = !!target?.temp;
    i2iState.imported = !!target?.imported;
    i2iState.name = target?.name || '';
    i2iState.width = target?.width || 0;
    i2iState.height = target?.height || 0;
    if(target){
      if($('inpImg').getAttribute('src') !== target.url) $('inpImg').src = target.url;
      if(target.width > 0 && target.height > 0) initMaskCanvas(target.width, target.height);
      else {
        maskUndoStack = [];
        i2iState.maskId = null;
        i2iState.maskDirty = true;
        i2iState.hasMask = false;
        i2iState.editDirty = false;
      }
      resetInpZoom();
    } else {
      $('inpImg').removeAttribute('src');
      maskUndoStack = [];
      i2iState.maskId = null;
      i2iState.maskDirty = true;
      i2iState.hasMask = false;
      i2iState.editDirty = false;
    }
    onOutpaintImageChange();
  } else if(target){
    // 同じ画像でも遅延登録後の imageId や読込後のサイズを同期
    if(target.inputId && !i2iState.imageId) i2iState.imageId = target.inputId;
    if(target.width > 0 && target.height > 0 && (!i2iState.width || !i2iState.height)){
      i2iState.width = target.width;
      i2iState.height = target.height;
    }
  }
  syncHiresSizePreview();
  syncTargetUI(target, reason);
  syncInpaintStageUI();
}

function closeImportedImage(){
  if(!appState.shown?.imported) return;
  if(appState.history.length){
    const h = appState.history[0];
    showImage(h.url, h.params);
    renderHistory();
  } else {
    appState.shown = null;
    $('view').hidden = true;
    $('view').removeAttribute('src');
    $('stageEmpty').hidden = false;
    syncStageTempUI();
    syncTargetFromStage();
  }
}

export async function uploadInputFile(file){
  if(!file) return;
  try{
    const buf = await file.arrayBuffer();
    const r = await fetch('/api/inputs', {method:'POST', headers:{'Content-Type': file.type || 'application/octet-stream'}, body: buf});
    const j = await r.json().catch(() => ({}));
    if(!r.ok) throw new Error(j.detail || r.statusText);
    // 外部画像は読み込んだその場で登録し、中央ステージに表示してそのまま対象にする
    showImage(j.url, null, {
      imported: true,
      inputId: j.id,
      width: j.width,
      height: j.height,
      name: file.name || '',
    });
    renderHistory();
    toast(t('studio.i2i.inputImageSet', {width: j.width, height: j.height}), 1800);
  }catch(e){ toast(t('studio.i2i.couldnTLoadInputImage') + e.message, 5000); }
}

async function registerGalleryAsInput(rel, temp){
  const r = await fetch('/api/inputs/from-gallery', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({rel, temp: !!temp}),
  });
  const j = await r.json().catch(() => ({}));
  if(!r.ok) throw new Error(j.detail || r.statusText);
  return j;
}

function openItemInMode(item, targetMode, switchToStudio, toastKey){
  if(!item) return;
  const rel = item.rel || relFromUrl(item.url);
  if(!rel){ toast(t('studio.i2i.imageCanTSent'), 2500); return; }
  const temp = !!item.temp || isTempUrl(item.url);
  if(switchToStudio) setMode('gen');
  showImage(item.url, item.params || null, {rel, temp});
  setGenMode(targetMode);
  renderHistory();
  toast(t(toastKey), 1800);
}

export function sendItemToI2I(item, switchToStudio){
  openItemInMode(item, 'img2img', switchToStudio, 'studio.i2i.setAsImg2imgInput');
}

export function runAdOnlyOnItem(item, switchToStudio){
  openItemInMode(item, 'adetailer', switchToStudio, 'studio.i2i.setAsADetailerTarget');
}

export function sendItemToOutpaint(item, switchToStudio){
  openItemInMode(item, 'outpaint', switchToStudio, 'studio.outpaint.setAsInput');
}

export function sendItemToUpscale(item, switchToStudio){
  openItemInMode(item, 'upscale', switchToStudio, 'studio.i2i.setAsUpscaleTarget');
}

export async function ensureUploadedMask(forceUpload = false){
  const snapKey = i2iState.targetKey;
  if(!forceUpload && !i2iState.maskDirty && i2iState.maskId && i2iState.hasMask) return i2iState.maskId;
  const c = $('maskCanvas');
  if(!c.width || !c.height || !checkMaskHasPixels()){
    if(i2iState.targetKey === snapKey){
      i2iState.hasMask = false;
      i2iState.maskId = null;
    }
    return null;
  }
  const out = document.createElement('canvas');
  out.width = c.width; out.height = c.height;
  const octx = out.getContext('2d');
  const src = c.getContext('2d').getImageData(0, 0, c.width, c.height);
  const dst = octx.createImageData(c.width, c.height);
  const sd = src.data, dd = dst.data;
  for(let i = 0; i < sd.length; i += 4){
    const v = sd[i + 3] > 10 ? 255 : 0;
    dd[i] = v; dd[i + 1] = v; dd[i + 2] = v; dd[i + 3] = 255;
  }
  octx.putImageData(dst, 0, 0);
  const blob = await new Promise(res => out.toBlob(res, 'image/png'));
  const r = await fetch('/api/inputs?as_mask=true', {method:'POST', headers:{'Content-Type':'image/png'}, body: blob});
  const j = await r.json().catch(() => ({}));
  if(!r.ok) throw new Error(j.detail || t('studio.i2i.couldnTSendMask'));
  // 送信待ちの間に別画像へ切り替わっていたら、新しい対象のマスク状態を上書きしない
  if(i2iState.targetKey === snapKey){
    i2iState.maskId = j.id;
    i2iState.maskDirty = false;
    i2iState.hasMask = true;
  }
  return j.id;
}

// ズーム・パン & マスクキャンバス描画バインド
let inpZoom = 1, inpPanX = 0, inpPanY = 0;
let inpSpaceDown = false, inpCtrlDown = false, inpPanning = false, inpPanStart = null;

function isPanMode(e){
  return inpTool === 'pan' || inpSpaceDown || inpCtrlDown || !!(e && e.ctrlKey);
}
function syncPanCursor(){
  const ready = isInpaintActive() && appState.inpView === 'edit' && hasActiveTarget() && isPanMode(null);
  $('inpStage').classList.toggle('pan-ready', ready);
  if(ready) $('brushCursor').hidden = true;
}

function applyInpTransform(){
  $('inpCanvasWrap').style.transform = `translate(${inpPanX.toFixed(1)}px, ${inpPanY.toFixed(1)}px) scale(${inpZoom.toFixed(3)})`;
  $('inpZoomReset').textContent = Math.round(inpZoom * 100) + '%';
}
function resetInpZoom(){
  inpZoom = 1; inpPanX = 0; inpPanY = 0;
  applyInpTransform();
}
function zoomInpAt(nextZoom, clientX, clientY){
  const clamped = Math.max(1, Math.min(8, nextZoom));
  if(Math.abs(clamped - inpZoom) < 1e-4) return;
  if(clamped <= 1.001){
    resetInpZoom();
    return;
  }
  const st = $('inpStage').getBoundingClientRect();
  const cx = st.left + st.width / 2, cy = st.top + st.height / 2;
  const mx = (clientX ?? cx) - cx, my = (clientY ?? cy) - cy;
  const ratio = clamped / inpZoom;
  inpPanX = mx - (mx - inpPanX) * ratio;
  inpPanY = my - (my - inpPanY) * ratio;
  inpZoom = clamped;
  applyInpTransform();
}
function updateBrushCursor(e, forceShow = false){
  const cur = $('brushCursor');
  const hideByPan = !forceShow && !(maskDrawing && maskDrawErase) && (isPanMode(e) || inpPanning);
  if(hideByPan || maskHoldHide || !isInpaintActive() || appState.inpView !== 'edit' || !hasActiveTarget()){
    cur.hidden = true;
    return;
  }
  cur.style.width = inpBrushSize + 'px';
  cur.style.height = inpBrushSize + 'px';
  cur.classList.toggle('erase', inpTool === 'erase' || (maskDrawing && maskDrawErase));
  if(e){
    cur.style.left = e.clientX + 'px';
    cur.style.top = e.clientY + 'px';
    cur.hidden = false;
  }
}
const endPan = () => {
  if(!inpPanning) return;
  inpPanning = false;
  inpPanStart = null;
  $('inpStage').classList.remove('panning');
};

// 元画像 ⇄ 生成後 ⇄ 並べて比較 & マスク重ね表示
let baMode = 'after';        // 'after' | 'before' | 'split'
let baShowMask = false;
const baHiddenUnits = new Set();
const maskOverlayCache = new Map();
let ovReqId = 0;

const UNIT_MASK_COLORS = {
  1: '#5b8cff', // Unit 1: 青
  2: '#34d399', // Unit 2: 緑
  3: '#fbbf24', // Unit 3: 黄
  4: '#f472b6', // Unit 4: 桃
};
function layerColor(layer){
  return UNIT_MASK_COLORS[layer?.unit] || maskColor;
}

function currentHistoryItem(){
  return appState.shown?.src ? appState.history.find(h => h.url === appState.shown.src) : null;
}

function loadImg(url){
  const im = new Image();
  return new Promise((res, rej) => { im.onload = () => res(im); im.onerror = rej; im.src = url; });
}

function renderColoredMaskCanvas(im, hexColor, w, h){
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.drawImage(im, 0, 0, w, h);
  const idata = ctx.getImageData(0, 0, w, h);
  const d = idata.data;
  const on = new Uint8Array(w * h);
  for(let i = 0, p = 0; i < d.length; i += 4, p++){
    on[p] = d[i] > 24 ? 1 : 0;
  }
  const [mr, mg, mb] = hexToRgb(hexColor);
  const fillA = Math.round(255 * Math.max(0.12, Math.min(0.85, maskOpacity * 0.72)));
  const edgeR = Math.max(1, Math.round(Math.min(w, h) / 360));
  for(let y = 0; y < h; y++){
    const row = y * w;
    for(let x = 0; x < w; x++){
      const p = row + x;
      const idx = p * 4;
      if(!on[p]){ d[idx + 3] = 0; continue; }
      let isEdge = (x < edgeR || y < edgeR || x >= w - edgeR || y >= h - edgeR);
      if(!isEdge){
        isEdge = !on[p - edgeR] || !on[p + edgeR] || !on[p - edgeR * w] || !on[p + edgeR * w];
      }
      if(isEdge){
        d[idx] = Math.min(255, mr + 30); d[idx + 1] = Math.min(255, mg + 30); d[idx + 2] = Math.min(255, mb + 30); d[idx + 3] = 242;
      } else {
        d[idx] = mr; d[idx + 1] = mg; d[idx + 2] = mb; d[idx + 3] = fillA;
      }
    }
  }
  ctx.putImageData(idata, 0, 0);
  return c;
}

async function getColoredLayersUrl(layers){
  if(!layers || !layers.length) return null;
  const cacheKey = layers.map(l => `${l.unit}:${l.url}:${layerColor(l)}`).join('|') + '|' + maskOpacity.toFixed(2);
  if(maskOverlayCache.has(cacheKey)) return maskOverlayCache.get(cacheKey);
  const imgs = await Promise.all(layers.map(l => loadImg(l.url)));
  const w = imgs[0].naturalWidth || imgs[0].width;
  const h = imgs[0].naturalHeight || imgs[0].height;
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const ctx = out.getContext('2d');
  for(let i = 0; i < layers.length; i++){
    const lc = renderColoredMaskCanvas(imgs[i], layerColor(layers[i]), w, h);
    ctx.drawImage(lc, 0, 0);
  }
  const dataUrl = out.toDataURL('image/png');
  if(maskOverlayCache.size > 30) maskOverlayCache.clear();
  maskOverlayCache.set(cacheKey, dataUrl);
  return dataUrl;
}

function syncViewMaskRect(){
  const ov = $('viewMaskOv'), v = $('view');
  if(ov.hidden || v.hidden) return;
  ov.style.left = v.offsetLeft + 'px';
  ov.style.top = v.offsetTop + 'px';
  ov.style.width = v.offsetWidth + 'px';
  ov.style.height = v.offsetHeight + 'px';
}

function buildEffectiveLayers(h){
  if(!h) return [];
  if(h.maskLayers && h.maskLayers.length) return h.maskLayers;
  const ad = Array.isArray(h.params?.adetailer) ? h.params.adetailer : [];
  const miss = ad
    .filter(u => u?.model && u.detected === 0)
    .map((u, i) => ({
      unit: u.unit || (i + 1),
      label: `Unit ${u.unit || (i + 1)}`,
      model: String(u.model).replace(/\\/g, '/').split('/').pop().replace(/\.(pt|onnx)$/i, ''),
      url: null,
      detected: 0,
    }));
  return miss;
}

function renderBaLegend(layers, showAll){
  const box = $('baLegend');
  if(!box) return;
  const items = showAll ? (layers || []) : (layers || []).filter(l => !l.url && l.detected === 0);
  if(!items.length){
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.innerHTML = '';
  for(const l of items){
    const isMiss = !l.url && l.detected === 0;
    const off = !isMiss && baHiddenUnits.has(l.unit);
    const b = el('button', 'ba-leg-btn' + (isMiss ? ' miss' : (off ? ' off' : '')));
    b.type = 'button';
    const dot = el('span', 'ba-leg-dot' + (isMiss ? ' miss' : ''));
    if(isMiss) dot.style.borderColor = layerColor(l);
    else dot.style.background = layerColor(l);
    const lbl = l.label || `Unit ${l.unit}`;
    b.append(dot, isMiss ? t('studio.i2i.notDetected', {lbl}) : lbl);
    if(isMiss){
      b.disabled = true;
      b.title = `${lbl}${l.model ? ` (${l.model})` : ''} · ` + t('studio.i2i.enabledButNothingDetected');
    } else {
      b.title = `${lbl}${l.model ? ` (${l.model})` : ''}${l.detected ? t('studio.i2i.found', {detected: l.detected}) : ''} · ` + t('studio.i2i.clickToggle');
      b.onclick = () => {
        if(baHiddenUnits.has(l.unit)) baHiddenUnits.delete(l.unit);
        else baHiddenUnits.add(l.unit);
        syncBeforeAfterUI();
      };
    }
    box.append(b);
  }
  box.hidden = false;
}

async function applyMaskOverlay(h){
  const req = ++ovReqId;
  const hideAll = () => {
    $('viewMaskOv').hidden = true;
    $('cmpBeforeMask').hidden = true;
    $('cmpAfterMask').hidden = true;
  };
  if(!baShowMask || !h){ hideAll(); return; }
  const rawLayers = (h.maskLayers && h.maskLayers.length)
    ? h.maskLayers.filter(l => l.url && !baHiddenUnits.has(l.unit))
    : (h.maskUrl ? [{unit: 0, label: 'mask', url: h.maskUrl}] : []);
  if(!rawLayers.length){ hideAll(); return; }
  try{
    const ovUrl = await getColoredLayersUrl(rawLayers);
    if(req !== ovReqId) return;
    const cur = currentHistoryItem();
    if(!ovUrl || !baShowMask || !cur || cur.url !== h.url){ hideAll(); return; }
    if(baMode === 'split' && !$('cmpView').hidden){
      $('viewMaskOv').hidden = true;
      $('cmpBeforeMask').src = ovUrl; $('cmpBeforeMask').hidden = false;
      $('cmpAfterMask').src = ovUrl; $('cmpAfterMask').hidden = false;
    } else if(!$('view').hidden){
      $('cmpBeforeMask').hidden = true;
      $('cmpAfterMask').hidden = true;
      $('viewMaskOv').src = ovUrl;
      $('viewMaskOv').hidden = false;
      requestAnimationFrame(syncViewMaskRect);
    } else {
      hideAll();
    }
  }catch{ if(req === ovReqId) hideAll(); }
}

export function syncBeforeAfterUI(){
  const h = currentHistoryItem();
  const isBlob = $('view').src && $('view').src.startsWith('blob:');
  const blocked = isBlob || (isInpaintActive() && appState.inpView === 'edit') || isOutpaintEditing() || bGridOn;
  const hasBefore = !!(h && h.beforeUrl && !blocked);
  const effLayers = (!blocked && h) ? buildEffectiveLayers(h) : [];
  const hasDrawableLayer = effLayers.some(l => !!l.url);
  const hasMissLayer = effLayers.some(l => !l.url && l.detected === 0);
  const hasMask = !!(h && (h.maskUrl || hasDrawableLayer) && !blocked);

  $('baBar').hidden = !(hasBefore || hasMask || hasMissLayer);
  $('baSeg').hidden = !hasBefore;
  $('baMaskToggle').hidden = !hasMask;
  $('baMaskToggle').classList.toggle('on', baShowMask && hasMask);
  renderBaLegend(effLayers, baShowMask && hasMask);

  if(!hasBefore){
    if(baMode !== 'after') baMode = 'after';
    $('cmpView').hidden = true;
    if(!blocked && appState.shown?.src){
      $('view').hidden = false;
      if($('view').getAttribute('src') !== appState.shown.src) $('view').src = appState.shown.src;
    }
  } else {
    $('baBefore').classList.toggle('on', baMode === 'before');
    $('baAfter').classList.toggle('on', baMode === 'after');
    $('baSplit').classList.toggle('on', baMode === 'split');

    if(baMode === 'split'){
      $('view').hidden = true;
      $('viewMaskOv').hidden = true;
      $('cmpBeforeImg').src = h.beforeUrl;
      $('cmpAfterImg').src = h.url;
      $('cmpView').hidden = false;
    } else {
      $('cmpView').hidden = true;
      $('view').hidden = false;
      const targetSrc = baMode === 'before' ? h.beforeUrl : h.url;
      if($('view').getAttribute('src') !== targetSrc) $('view').src = targetSrc;
    }
  }
  applyMaskOverlay(hasMask ? h : null);
  syncCompareZoom(hasBefore, h?.url);
}

// B を押している間だけ元画像を見せる（ズームしたまま同じ場所で見比べる）
let baHoldPrev = null;
function setBaHold(on){
  if(on && baHoldPrev == null && baMode !== 'before'){ baHoldPrev = baMode; baMode = 'before'; syncBeforeAfterUI(); }
  else if(!on && baHoldPrev != null){ baMode = baHoldPrev; baHoldPrev = null; syncBeforeAfterUI(); }
}

export function initI2iCanvas() {
  initCompareZoom();
  document.addEventListener('keydown', e => {
    if(!compareZoomActive() || e.ctrlKey || e.metaKey || e.altKey) return;
    if(e.target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName) || e.target.isContentEditable)) return;
    if(document.querySelector('dialog[open]') || !$('stage').offsetParent) return;   // スタジオ以外の画面・ダイアログでは使わない
    if(e.code === 'KeyB'){ e.preventDefault(); if(!e.repeat) setBaHold(true); }
    else if(e.key === '0'){ resetCompareZoom(); }
  });
  document.addEventListener('keyup', e => { if(e.code === 'KeyB') setBaHold(false); });
  window.addEventListener('blur', () => setBaHold(false));

  for(const b of $('wfTabs').querySelectorAll('button')){
    b.onclick = () => setGenMode(b.dataset.wf);
  }

  $('inpStage').addEventListener('wheel', e => {
    if(!isInpaintActive() || appState.inpView !== 'edit' || !hasActiveTarget()) return;
    e.preventDefault();
    if(e.ctrlKey){
      const step = inpBrushSize < 20 ? 2 : (inpBrushSize < 60 ? 6 : 10);
      inpBrushSize = Math.max(4, Math.min(160, inpBrushSize + (e.deltaY < 0 ? step : -step)));
      $('inpBrushSize').value = inpBrushSize;
      $('inpBrushVal').textContent = inpBrushSize;
      updateBrushCursor(e, true);
      return;
    }
    const factor = e.deltaY < 0 ? 1.2 : (1 / 1.2);
    zoomInpAt(inpZoom * factor, e.clientX, e.clientY);
  }, {passive: false});
  $('inpStage').addEventListener('contextmenu', e => {
    if(isInpaintActive() && appState.inpView === 'edit' && hasActiveTarget()) e.preventDefault();
  });

  $('inpStage').addEventListener('pointerdown', e => {
    if(!isInpaintActive() || appState.inpView !== 'edit' || !hasActiveTarget()) return;
    if(e.button === 1 || (e.button === 0 && isPanMode(e))){
      e.preventDefault();
      inpPanning = true;
      inpPanStart = {x: e.clientX, y: e.clientY, px: inpPanX, py: inpPanY};
      $('inpStage').classList.add('panning');
      $('brushCursor').hidden = true;
      $('inpStage').setPointerCapture(e.pointerId);
    }
  });
  $('inpStage').addEventListener('pointermove', e => {
    if(!inpPanning || !inpPanStart) return;
    inpPanX = inpPanStart.px + (e.clientX - inpPanStart.x);
    inpPanY = inpPanStart.py + (e.clientY - inpPanStart.y);
    applyInpTransform();
  });
  $('inpStage').addEventListener('pointerup', endPan);
  $('inpStage').addEventListener('pointercancel', endPan);

  $('inpZoomIn').onclick = () => zoomInpAt(inpZoom * 1.35);
  $('inpZoomOut').onclick = () => zoomInpAt(inpZoom / 1.35);
  $('inpZoomReset').onclick = resetInpZoom;

  {
    const c = $('maskCanvas');
    const ctx = c.getContext('2d');
    const getPt = e => {
      const r = c.getBoundingClientRect();
      return [(e.clientX - r.left) * (c.width / r.width), (e.clientY - r.top) * (c.height / r.height)];
    };
    const stroke = (p0, p1) => {
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      // 元画像サイズに対して現在の表示倍率（ズーム含む）に一致する太さへ変換
      const rect = c.getBoundingClientRect();
      const scale = rect.width ? (c.width / rect.width) : 1;
      ctx.lineWidth = Math.max(1.5, inpBrushSize * scale);
      if(maskDrawErase){
        ctx.globalCompositeOperation = 'destination-out';
        ctx.strokeStyle = '#000';
        ctx.fillStyle = '#000';
      } else {
        ctx.globalCompositeOperation = 'source-over';
        ctx.strokeStyle = maskColor;
        ctx.fillStyle = maskColor;
      }
      ctx.beginPath();
      ctx.moveTo(p0[0], p0[1]);
      ctx.lineTo(p1[0], p1[1]);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(p1[0], p1[1], ctx.lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      i2iState.maskDirty = true;
      if(!maskDrawErase){
        i2iState.hasMask = true;
        i2iState.editDirty = true;
      }
    };
    c.addEventListener('pointerdown', e => {
      if(inpPanning || maskHoldHide || !hasActiveTarget()) return;
      const isRightErase = e.button === 2;
      const isLeftDraw = e.button === 0 && !isPanMode(e);
      if(!isRightErase && !isLeftDraw) return;
      if(maskHidden){
        maskHidden = false;
        syncMaskStyleUI();
      }
      clearProgressErr();
      e.preventDefault();
      c.setPointerCapture(e.pointerId);
      pushMaskUndo();
      maskDrawing = true;
      maskDrawErase = isRightErase || inpTool === 'erase';
      updateBrushCursor(e);
      const pt = getPt(e);
      maskLastPt = pt;
      stroke(pt, pt);
    });
    c.addEventListener('pointermove', e => {
      updateBrushCursor(e);
      if(!maskDrawing) return;
      const pt = getPt(e);
      stroke(maskLastPt || pt, pt);
      maskLastPt = pt;
    });
    c.addEventListener('pointerenter', e => updateBrushCursor(e));
    c.addEventListener('pointerleave', () => { $('brushCursor').hidden = true; });
    const endDraw = e => {
      if(!maskDrawing) return;
      const wasErase = maskDrawErase;
      maskDrawing = false;
      maskDrawErase = false;
      maskLastPt = null;
      if(wasErase){
        i2iState.hasMask = checkMaskHasPixels();
        i2iState.editDirty = i2iState.hasMask;
      }
      updateBrushCursor(e);
      syncMaskButtons();
    };
    c.addEventListener('pointerup', endDraw);
    c.addEventListener('pointercancel', endDraw);
  }

  $('inpViewEdit').onclick = () => setInpaintStageView('edit');
  $('inpViewRes').onclick = () => setInpaintStageView('result');
  $('inpToolBrush').onclick = () => { inpTool = 'brush'; syncMaskButtons(); };
  $('inpToolErase').onclick = () => { inpTool = 'erase'; syncMaskButtons(); };
  $('inpToolPan').onclick = () => { inpTool = 'pan'; syncMaskButtons(); };
  $('inpBrushSize').oninput = e => { inpBrushSize = +e.target.value || 44; $('inpBrushVal').textContent = inpBrushSize; updateBrushCursor(null); };
  $('inpUndo').onclick = undoMask;
  $('inpClear').onclick = clearMaskCanvas;
  for(const b of $('maskSwatches').querySelectorAll('button')){
    b.onclick = () => {
      maskColor = b.dataset.col;
      store.set('maskColor', maskColor);
      recolorMaskCanvas();
      syncMaskStyleUI();
    };
  }
  $('inpMaskOp').oninput = e => {
    maskOpacity = Math.max(0.15, Math.min(0.9, (+e.target.value || 55) / 100));
    store.set('maskOpacity', maskOpacity);
    if(maskHidden) maskHidden = false;
    syncMaskStyleUI();
  };
  $('inpMaskVis').onclick = () => {
    maskHidden = !maskHidden;
    syncMaskStyleUI();
  };

  // 自動マスク（ADetailer とは独立して検出モデルを選択・実行）
  const _savedSamThr = parseFloat(store.get('autoMaskSamThr', 0));
  const autoMaskOpt = {
    mode: store.get('autoMaskMode', 'replace'), // 'replace' | 'add' | 'sub'
    conf: Math.max(0.05, Math.min(0.95, +store.get('autoMaskConf', 0.3) || 0.3)),
    lastModel: store.get('autoMaskModel', ''),
    useSam: !!store.get('autoMaskSam', false),
    samModel: store.get('autoMaskSamModel', 'sam2.1_t.pt'),
    samThreshold: Number.isFinite(_savedSamThr) ? Math.max(-8, Math.min(8, _savedSamThr)) : 0,
  };
  const guessPartLabel = name => {
    const s = (name || '').toLowerCase();
    if(/eye/.test(s)) return t('studio.i2i.eyes');
    if(/hair/.test(s)) return t('studio.i2i.hair');
    if(/face/.test(s)) return t('studio.i2i.face');
    if(/hand/.test(s)) return t('studio.i2i.hands');
    if(/person|body/.test(s)) return t('studio.i2i.person');
    if(/breast/.test(s)) return t('studio.i2i.breasts');
    return null;
  };

  async function runAutoMaskWithModel(modelName){
    const targetSnap = getActiveTarget();
    if(!targetSnap || !modelName) return;
    autoMaskOpt.lastModel = modelName;
    store.set('autoMaskModel', modelName);
    const btn = $('inpAutoMask');
    btn.disabled = true;
    const origText = btn.textContent;
    btn.textContent = autoMaskOpt.useSam ? t('studio.i2i.refiningSAM') : t('studio.i2i.detecting');
    try{
      const callPreview = async forceRefresh => {
        const info = await ensureActiveInputId(targetSnap, {forceRefresh});
        if(!info?.id) throw new Error(t('studio.queue.chooseInputImage'));
        const r = await fetch('/api/adetailer/preview-mask', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            image_id: info.id,
            model: modelName,
            confidence: autoMaskOpt.conf,
            max_detections: 6,
            sort_by: 'area',
            use_sam: autoMaskOpt.useSam,
            sam_model: autoMaskOpt.samModel,
            sam_mask_threshold: autoMaskOpt.samThreshold,
          }),
        });
        if(r.status === 404 && info.cached && !forceRefresh){
          invalidateInputCache(targetSnap.key);
          return callPreview(true);
        }
        const j = await r.json().catch(() => ({}));
        if(!r.ok) throw new Error(j.detail || r.statusText);
        return j;
      };
      const j = await callPreview(false);
      // 検出中に別の画像へ切り替わっていたら描画しない
      if(i2iState.targetKey !== targetSnap.key) return;
      if(!j.count || !j.mask?.url){ toast(t('studio.i2i.detectedNothing', {modelName}), 2600); return; }
      const im = new Image();
      await new Promise((res, rej) => { im.onload = res; im.onerror = rej; im.src = j.mask.url; });
      const c = $('maskCanvas');
      const ctx = c.getContext('2d');
      pushMaskUndo();
      const tmp = document.createElement('canvas');
      tmp.width = c.width; tmp.height = c.height;
      const tctx = tmp.getContext('2d');
      tctx.drawImage(im, 0, 0, c.width, c.height);
      const srcData = tctx.getImageData(0, 0, c.width, c.height).data;
      const keepExisting = autoMaskOpt.mode === 'add' || autoMaskOpt.mode === 'sub';
      const dstImg = keepExisting
        ? ctx.getImageData(0, 0, c.width, c.height)
        : ctx.createImageData(c.width, c.height);
      const dd = dstImg.data;
      const [mr, mg, mb] = hexToRgb(maskColor);
      for(let i = 0; i < srcData.length; i += 4){
        if(autoMaskOpt.mode === 'sub'){
          if(srcData[i] > 127) dd[i + 3] = 0;
        } else if(srcData[i] > 127){
          dd[i] = mr; dd[i + 1] = mg; dd[i + 2] = mb; dd[i + 3] = 255;
        } else if(autoMaskOpt.mode !== 'add'){
          dd[i + 3] = 0;
        }
      }
      ctx.putImageData(dstImg, 0, 0);
      i2iState.maskDirty = true;
      i2iState.hasMask = checkMaskHasPixels();
      i2iState.editDirty = i2iState.hasMask;
      if(maskHidden){ maskHidden = false; syncMaskStyleUI(); }
      const samNote = j.sam_used ? t('studio.i2i.samRefined') : '';
      const msg = autoMaskOpt.mode === 'add'
        ? t('studio.i2i.detectedAddedMask', {count: j.count, samNote})
        : autoMaskOpt.mode === 'sub'
          ? t('studio.i2i.detectedSubtractedMask', {count: j.count, samNote})
          : t('studio.i2i.detectedAppliedAsMask', {count: j.count, samNote});
      toast(msg, 2400);
    }catch(e){ toast(t('studio.i2i.autoMaskError', {msg: e.message}), 5000); }
    finally{
      btn.textContent = origText;
      syncMaskButtons();
    }
  }

  function openAutoMaskPop(){
    if(!hasActiveTarget()) return;
    if(appState.popEl?.dataset?.kind === 'automask'){ closePop(); return; }
    closePop();
    const pop = el('div', 'am-pop');
    pop.dataset.kind = 'automask';

    // 上部：置換/追加/除外切替 + 検出信頼度
    const hasMask = i2iState.hasMask = checkMaskHasPixels();
    if(!hasMask && autoMaskOpt.mode === 'sub'){
      autoMaskOpt.mode = 'replace';
      store.set('autoMaskMode', 'replace');
    }
    const head = el('div', 'am-pop-head');
    const seg = el('div', 'am-seg');
    const bRep = el('button', autoMaskOpt.mode === 'replace' ? 'on' : '', t('studio.i2i.replace')); bRep.type = 'button'; bRep.title = t('studio.i2i.replaceCurrentMask');
    const bAdd = el('button', autoMaskOpt.mode === 'add' ? 'on' : '', t('common.add')); bAdd.type = 'button'; bAdd.title = t('studio.i2i.addTopCurrentMask');
    const bSub = el('button', autoMaskOpt.mode === 'sub' ? 'on' : '', t('studio.i2i.subtract')); bSub.type = 'button';
    bSub.disabled = !hasMask;
    bSub.title = hasMask
      ? t('studio.i2i.subtractDetectedAreasCurrentMask')
      : t('studio.i2i.subtractNeedsPaintedMask');
    const setAmMode = m => {
      if(m === 'sub' && !hasMask) return;
      autoMaskOpt.mode = m;
      store.set('autoMaskMode', m);
      bRep.classList.toggle('on', m === 'replace');
      bAdd.classList.toggle('on', m === 'add');
      bSub.classList.toggle('on', m === 'sub');
    };
    bRep.onclick = () => setAmMode('replace');
    bAdd.onclick = () => setAmMode('add');
    bSub.onclick = () => setAmMode('sub');
    seg.append(bRep, bAdd, bSub);

    const confWrap = el('label', 'am-conf');
    confWrap.append(t('studio.i2i.confidence'));
    const confIn = el('input');
    confIn.type = 'number'; confIn.min = '0.05'; confIn.max = '0.95'; confIn.step = '0.05';
    confIn.value = autoMaskOpt.conf.toFixed(2);
    confIn.oninput = () => {
      const v = parseFloat(confIn.value);
      if(!Number.isNaN(v)){
        autoMaskOpt.conf = Math.max(0.05, Math.min(0.95, v));
        store.set('autoMaskConf', autoMaskOpt.conf);
      }
    };
    confWrap.append(confIn);
    head.append(seg, confWrap);
    pop.append(head);

    // SAM 2.1 輪郭仕上げオプション
    const samBox = el('div', 'am-sam-box');
    const samRow = el('div', 'am-sam-row');
    const samLbl = el('label');
    const samChk = el('input');
    samChk.type = 'checkbox';
    samChk.checked = autoMaskOpt.useSam;
    samLbl.append(samChk, t('studio.i2i.refineEdgesSAM'));

    const samSel = el('select');
    const samOpts = adState.samModels?.length
      ? adState.samModels
      : [
          {name: 'sam2.1_t.pt', label: 'SAM 2.1 Tiny', downloaded: false},
          {name: 'sam2.1_s.pt', label: 'SAM 2.1 Small', downloaded: false},
          {name: 'sam2.1_b.pt', label: 'SAM 2.1 Base', downloaded: false},
        ];
    for(const sm of samOpts){
      samSel.add(new Option(sm.downloaded ? sm.label : t('studio.i2i.downloadsFirstUse', {label: sm.label}), sm.name));
    }
    if(autoMaskOpt.samModel && ![...samSel.options].some(o => o.value === autoMaskOpt.samModel)){
      samSel.add(new Option(autoMaskOpt.samModel, autoMaskOpt.samModel));
    }
    samSel.value = autoMaskOpt.samModel || 'sam2.1_t.pt';
    samSel.hidden = !autoMaskOpt.useSam;
    samRow.append(samLbl, samSel);

    // SAM mask_threshold（logit 二値化閾値: 0.0 = 確率50%）
    const samThrRow = el('div', 'am-sam-thr');
    samThrRow.hidden = !autoMaskOpt.useSam;
    const thrLbl = el('span', 'am-sam-thr-lbl', 'mask_threshold');
    thrLbl.title = t('studio.i2i.highLessNoiseLowMore');
    const thrRng = el('input');
    thrRng.type = 'range'; thrRng.min = '-4'; thrRng.max = '4'; thrRng.step = '0.1';
    thrRng.value = Math.max(-4, Math.min(4, autoMaskOpt.samThreshold));
    const thrProb = el('span', 'am-sam-prob');
    const thrNum = el('input', 'am-sam-thr-num');
    thrNum.type = 'number'; thrNum.min = '-8'; thrNum.max = '8'; thrNum.step = '0.1';
    thrNum.value = autoMaskOpt.samThreshold.toFixed(1);
    const logitToProb = tx => Math.round(100 / (1 + Math.exp(-tx)));
    const syncSamThr = (val, fromNum) => {
      const n = parseFloat(val);
      if(Number.isNaN(n)) return;
      const v = Math.round(Math.max(-8, Math.min(8, n)) * 100) / 100;
      autoMaskOpt.samThreshold = v;
      store.set('autoMaskSamThr', v);
      thrRng.value = Math.max(-4, Math.min(4, v));
      if(!fromNum) thrNum.value = v.toFixed(1);
      const p = logitToProb(v);
      thrProb.textContent = `${p}%`;
      thrProb.title = t('studio.i2i.probabilityLogit', {p, logit: (v >= 0 ? '+' : '') + v.toFixed(1)});
    };
    syncSamThr(autoMaskOpt.samThreshold, false);
    thrRng.oninput = () => syncSamThr(thrRng.value, false);
    thrNum.oninput = () => syncSamThr(thrNum.value, true);
    thrNum.onchange = () => syncSamThr(thrNum.value, false);
    thrLbl.ondblclick = () => syncSamThr(0, false);
    samThrRow.append(thrLbl, thrRng, thrProb, thrNum);

    samChk.onchange = () => {
      autoMaskOpt.useSam = samChk.checked;
      store.set('autoMaskSam', autoMaskOpt.useSam);
      samSel.hidden = !autoMaskOpt.useSam;
      samThrRow.hidden = !autoMaskOpt.useSam;
    };
    samSel.onchange = () => {
      autoMaskOpt.samModel = samSel.value;
      store.set('autoMaskSamModel', autoMaskOpt.samModel);
    };
    samBox.append(samRow, samThrRow);
    pop.append(samBox);

    // モデル一覧
    const list = el('div', 'am-list');
    if(!adState.runtime.available){
      const em = el('div', 'am-empty', adState.runtime.error || t('studio.i2i.detectionLibraryUltralyticsIsnT'));
      list.append(em);
    } else if(!adState.models.length){
      const em = el('div', 'am-empty');
      em.append(el('div', null, t('studio.i2i.noDetectionModelsPtOnnx')));
      const rbtn = el('button', 'ib-btn', t('studio.i2i.reload')); rbtn.type = 'button';
      rbtn.onclick = async () => { await loadAdModels(); closePop(); openAutoMaskPop(); };
      em.append(rbtn);
      list.append(em);
    } else {
      for(const m of adState.models){
        const row = el('button', 'am-item' + (m.name === autoMaskOpt.lastModel ? ' last' : ''));
        row.type = 'button';
        const part = guessPartLabel(m.name);
        if(part) row.append(el('span', 'am-tag', part));
        row.append(el('span', 'am-tag' + (m.kind === 'seg' ? ' seg' : ''), m.kind));
        row.append(el('span', 'am-name', m.name));
        row.append(el('span', 'am-meta', `${m.size_mb}MB`));
        row.title = t('studio.i2i.autoMask', {name: m.name});
        row.onclick = () => { closePop(); runAutoMaskWithModel(m.name); };
        list.append(row);
      }
    }
    pop.append(list);

    document.body.append(pop);
    appState.popEl = pop;
    const r = $('inpAutoMask').getBoundingClientRect();
    const popW = pop.offsetWidth || 340;
    pop.style.left = Math.max(8, Math.min(r.left, innerWidth - popW - 8)) + 'px';
    pop.style.top = (r.bottom + 6) + 'px';
  }

  $('inpAutoMask').onclick = openAutoMaskPop;

  // マスク編集時のショートカット（[ ] でブラシ太さ、0 でズームリセット、Ctrl / Space でパン、Ctrl+Z で Undo）
  document.addEventListener('keydown', e => {
    if(!isInpaintActive() || appState.inpView !== 'edit') return;
    if(e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
    if(e.key === 'Control'){
      if(!inpCtrlDown){ inpCtrlDown = true; syncPanCursor(); }
      return;
    }
    if(e.code === 'Space'){
      e.preventDefault();
      if(!inpSpaceDown){ inpSpaceDown = true; syncPanCursor(); }
      return;
    }
    if(!e.ctrlKey && !e.metaKey && !e.altKey){
      if(e.code === 'KeyH'){
        if(!maskHoldHide){ maskHoldHide = true; syncMaskStyleUI(); }
        return;
      }
      if(e.code === 'KeyB'){ inpTool = 'brush'; syncMaskButtons(); updateBrushCursor(null); return; }
      if(e.code === 'KeyE'){ inpTool = 'erase'; syncMaskButtons(); updateBrushCursor(null); return; }
    }
    if(e.key === '['){ inpBrushSize = Math.max(4, inpBrushSize - 8); $('inpBrushSize').value = inpBrushSize; $('inpBrushVal').textContent = inpBrushSize; updateBrushCursor(null); }
    else if(e.key === ']'){ inpBrushSize = Math.min(160, inpBrushSize + 8); $('inpBrushSize').value = inpBrushSize; $('inpBrushVal').textContent = inpBrushSize; updateBrushCursor(null); }
    else if(e.key === '0'){ resetInpZoom(); }
    else if((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z'){ e.preventDefault(); undoMask(); }
  });
  document.addEventListener('keyup', e => {
    if(e.key === 'Control' && inpCtrlDown){ inpCtrlDown = false; syncPanCursor(); }
    if(e.code === 'Space' && inpSpaceDown){ inpSpaceDown = false; syncPanCursor(); }
    if(e.code === 'KeyH' && maskHoldHide){ maskHoldHide = false; syncMaskStyleUI(); }
  });
  window.addEventListener('blur', () => {
    inpSpaceDown = false;
    inpCtrlDown = false;
    if(maskHoldHide){ maskHoldHide = false; syncMaskStyleUI(); }
    $('inpStage').classList.remove('pan-ready', 'panning');
    $('brushCursor').hidden = true;
  });

  // 中央ステージ・対象チップのファイル操作
  const openFilePicker = () => $('i2iFile').click();
  $('i2iOpenFile').onclick = openFilePicker;
  $('i2iCloseImport').onclick = closeImportedImage;
  $('inpEmptyNote').onclick = openFilePicker;
  $('opEmptyNote').onclick = openFilePicker;
  $('stageEmpty').onclick = () => { if(isI2iFamilyMode()) openFilePicker(); };
  $('i2iFile').onchange = () => { uploadInputFile($('i2iFile').files[0]); $('i2iFile').value = ''; };
  $('i2iTargetChip').onclick = () => {
    const {target, reason} = getActiveTargetStatus();
    if(!target){
      if(reason === 'empty') openFilePicker();
      else toast(emptyReasonText(reason), 2200);
      return;
    }
    const st = $('stage');
    st.classList.remove('target-flash');
    void st.offsetWidth;
    st.classList.add('target-flash');
    setTimeout(() => st.classList.remove('target-flash'), 650);
  };
  $('i2iDenoise').oninput = e => setI2iDenoise(e.target.value, false);
  $('i2iDenoiseNum').oninput = e => setI2iDenoise(e.target.value, true);
  $('i2iDenoiseNum').onchange = e => setI2iDenoise(e.target.value, false);
  $('i2iSizeMode').onchange = e => {
    i2iState.sizeMode = e.target.value;
    $('i2iScale').hidden = i2iState.sizeMode !== 'scale';
  };
  $('i2iScale').oninput = e => { i2iState.scale = Math.max(0.25, Math.min(3, parseFloat(e.target.value) || 1.5)); };
  $('i2iMaskEnabled').onchange = e => setMaskEnabled(e.target.checked);
  $('inpOnlyMasked').onchange = e => { i2iState.onlyMasked = e.target.checked; };
  $('inpMaskInvert').onchange = e => { i2iState.maskInvert = e.target.checked; };
  $('inpBlur').oninput = e => { i2iState.maskBlur = Math.max(0, parseInt(e.target.value) || 0); };
  $('inpPad').oninput = e => { i2iState.padding = Math.max(0, parseInt(e.target.value) || 0); };
  $('inpRes').onchange = e => { i2iState.resolution = parseInt(e.target.value) || 0; };

  $('view').addEventListener('load', syncViewMaskRect);
  $('inpImg').addEventListener('load', () => {
    const nw = $('inpImg').naturalWidth, nh = $('inpImg').naturalHeight;
    if(nw > 0 && nh > 0) syncTargetDims(nw, nh);
    fitInpCanvasWrap();
  });
  if(typeof ResizeObserver !== 'undefined'){
    const ro = new ResizeObserver(() => { syncViewMaskRect(); fitInpCanvasWrap(); });
    ro.observe($('view'));
    ro.observe($('stage'));
    ro.observe($('inpStage'));
  }

  $('baBefore').onclick = () => { baMode = 'before'; syncBeforeAfterUI(); };
  $('baAfter').onclick = () => { baMode = 'after'; syncBeforeAfterUI(); };
  $('baSplit').onclick = () => { baMode = 'split'; syncBeforeAfterUI(); };
  $('baMaskToggle').onclick = () => { baShowMask = !baShowMask; syncBeforeAfterUI(); };
  $('cmpBeforeImg').onclick = () => { const h = currentHistoryItem(); if(h?.beforeUrl) openLb(h.beforeUrl, {list: () => [{url: h.beforeUrl, params: h.params}], move: () => {}}); };
  $('cmpAfterImg').onclick = () => openLightbox();
  registerHiresHooks({
    getInputDim: () => ({ width: i2iState.width, height: i2iState.height }),
    onChange: updatePipelineUI,
  });
  window.addEventListener('savemodechange', updateGenButtonLabel);
  syncTargetFromStage();
  updateGenButtonLabel();
}
