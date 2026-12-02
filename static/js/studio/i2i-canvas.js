import { $, isTempUrl, relFromUrl, store, toast } from '../core/dom.js';
import { pick } from '../core/menus.js';
import { appState } from '../core/state.js';
import { adState } from './adetailer.js';
import { setSubPane } from './models.js';
import { generate } from './queue.js';
import { bGridOn, clearProgressErr, openLb, openLightbox } from './stage.js';
import { setMode } from '../views/sozai.js';

// ======================================================================
// I2I（img2img / Inpaint 中央キャンバス直接描画）& After Detailer
// ======================================================================
export let genMode = 'txt2img';

const i2iState = {
  imageId: null,
  imageUrl: '',
  width: 0,
  height: 0,
  denoise: 0.55,
  sizeMode: 'match',
  scale: 1.5,
  onlyMasked: true,
  padding: 32,
  resolution: 1024,
  maskBlur: 8,
  maskDilation: 4,
  maskInvert: false,
  maskId: null,
  maskDirty: true,
  hasMask: false,
};

const MASK_UNDO_MAX = 20;
let maskUndoStack = [];
let inpTool = 'brush';
let inpBrushSize = 44;
let maskColor = store.get('maskColor', '#6584ff');
let maskOpacity = Math.max(0.15, Math.min(0.9, +store.get('maskOpacity', 0.55) || 0.55));
let maskDrawing = false;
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
  $('maskCanvas').style.opacity = String(maskOpacity);
  const pct = Math.round(maskOpacity * 100);
  $('inpMaskOp').value = pct;
  $('inpMaskOpVal').textContent = pct + '%';
  for(const b of $('maskSwatches').querySelectorAll('button')){
    b.classList.toggle('on', b.dataset.col.toLowerCase() === maskColor.toLowerCase());
  }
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

export function collectI2I(){
  return {
    image_id: i2iState.imageId,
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


export function updatePipelineUI(){
  const active = adState.units.filter(u => u.enabled && u.model);
  const onCount = adState.enabled ? active.length : 0;
  $('adBadge').textContent = String(onCount);
  $('adBadge').hidden = onCount === 0;

  const tag = $('pipeTag');
  if(genMode !== 'txt2img' || onCount > 0){
    const short = s => s.replace(/\\/g, '/').split('/').pop().replace(/\.(pt|onnx)$/i, '').replace(/_yolov\d+[a-z0-9-]*/i, '');
    const parts = [genMode];
    if(onCount > 0) parts.push('AD(' + active.map(u => short(u.model) || '検出').join('・') + ')');
    tag.textContent = parts.join(' → ');
    tag.title = tag.textContent;
    tag.hidden = false;
  } else {
    tag.hidden = true;
  }
}

function setGenMode(mode){
  clearProgressErr();
  genMode = ['txt2img', 'img2img', 'inpaint'].includes(mode) ? mode : 'txt2img';
  for(const b of $('wfTabs').querySelectorAll('button')){
    b.classList.toggle('on', b.dataset.wf === genMode);
  }
  const isI2I = genMode !== 'txt2img';
  $('i2iCard').hidden = !isI2I;
  $('i2iInpaintOpts').hidden = genMode !== 'inpaint';
  $('i2iTitle').textContent = genMode === 'inpaint' ? '入力画像・マスク（inpaint）' : '入力画像（img2img）';
  if(genMode === 'inpaint'){
    appState.inpView = 'edit';
  }
  syncInpaintStageUI();
  updatePipelineUI();
}

export function setInpaintStageView(v){
  appState.inpView = v === 'result' ? 'result' : 'edit';
  syncInpaintStageUI();
}

export function syncInpaintStageUI(){
  const isInp = genMode === 'inpaint';
  $('inpBar').hidden = !isInp;
  const editing = isInp && appState.inpView === 'edit';
  $('inpViewEdit').classList.toggle('on', editing);
  $('inpViewRes').classList.toggle('on', !editing);
  for(const id of ['inpDrawSep', 'inpToolSeg', 'inpSizeWrap', 'inpStyleSep', 'maskSwatches', 'inpOpWrap', 'inpUndo', 'inpClear', 'inpAutoMask', 'inpZoomSep', 'inpZoomGrp']){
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
    const hasImg = !!i2iState.imageId;
    $('inpEmptyNote').hidden = hasImg;
    $('inpCanvasWrap').hidden = !hasImg;
  } else {
    const hasResult = !!(appState.shown?.src || ($('view').src && !$('view').src.endsWith(location.pathname)));
    $('view').hidden = !hasResult || bGridOn;
    $('stageEmpty').hidden = hasResult;
    syncBeforeAfterUI();
  }
  syncMaskButtons();
}

export function syncMaskButtons(){
  $('inpToolBrush').classList.toggle('on', inpTool === 'brush');
  $('inpToolErase').classList.toggle('on', inpTool === 'erase');
  $('inpToolPan').classList.toggle('on', inpTool === 'pan');
  $('inpUndo').disabled = maskUndoStack.length === 0;
  $('inpAutoMask').disabled = !i2iState.imageId || !adState.models.length || !adState.runtime.available;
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
  syncMaskButtons();
}

function checkMaskHasPixels(){
  const c = $('maskCanvas');
  if(!c.width || !c.height) return false;
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  for(let i = 3; i < d.length; i += 4) if(d[i] > 10) return true;
  return false;
}

function setI2IImage(info){
  clearProgressErr();
  i2iState.imageId = info.id;
  i2iState.imageUrl = info.url;
  i2iState.width = info.width;
  i2iState.height = info.height;
  $('i2iThumbImg').src = info.url;
  $('i2iThumbImg').hidden = false;
  $('i2iEmptyTxt').hidden = true;
  $('i2iDim').textContent = `${info.width}×${info.height}`;
  $('i2iDim').hidden = false;
  $('i2iClear').hidden = false;
  $('inpImg').src = info.url;
  initMaskCanvas(info.width, info.height);
  resetInpZoom();
  syncInpaintStageUI();
}

function clearI2IImage(){
  i2iState.imageId = null;
  i2iState.imageUrl = '';
  i2iState.width = 0;
  i2iState.height = 0;
  i2iState.maskId = null;
  i2iState.maskDirty = true;
  i2iState.hasMask = false;
  $('i2iThumbImg').hidden = true;
  $('i2iThumbImg').src = '';
  $('i2iEmptyTxt').hidden = false;
  $('i2iDim').hidden = true;
  $('i2iClear').hidden = true;
  $('inpImg').src = '';
  maskUndoStack = [];
  syncInpaintStageUI();
}

export async function uploadInputFile(file){
  if(!file) return;
  try{
    const buf = await file.arrayBuffer();
    const r = await fetch('/api/inputs', {method:'POST', headers:{'Content-Type': file.type || 'application/octet-stream'}, body: buf});
    const j = await r.json().catch(() => ({}));
    if(!r.ok) throw new Error(j.detail || r.statusText);
    setI2IImage(j);
    toast(`入力画像をセットしました（${j.width}×${j.height}）`, 1800);
  }catch(e){ toast('入力画像の読み込みに失敗しました: ' + e.message, 5000); }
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

export async function sendItemToI2I(item, targetMode, switchToStudio){
  if(!item) return;
  const rel = item.rel || relFromUrl(item.url);
  if(!rel){ toast('この画像は送信できません', 2500); return; }
  const temp = !!item.temp || isTempUrl(item.url);
  try{
    const info = await registerGalleryAsInput(rel, temp);
    if(switchToStudio) setMode('gen');
    setGenMode(targetMode);
    setI2IImage(info);
    if(targetMode === 'inpaint') setInpaintStageView('edit');
    toast(`${targetMode} の入力にセットしました`, 1800);
  }catch(e){ toast('送信できませんでした: ' + e.message, 5000); }
}

export async function runAdOnlyOnItem(item, switchToStudio){
  if(!item) return;
  const active = adState.units.filter(u => u.enabled && u.model);
  if(!active.length){
    if(switchToStudio) setMode('gen');
    setSubPane('ad');
    toast('ADetailer タブで検出モデルを有効にしてください', 3500);
    return;
  }
  const rel = item.rel || relFromUrl(item.url);
  if(!rel){ toast('この画像には実行できません', 2500); return; }
  const temp = !!item.temp || isTempUrl(item.url);
  try{
    const info = await registerGalleryAsInput(rel, temp);
    if(switchToStudio) setMode('gen');
    const p = item.params || {};
    await generate({
      mode: 'adetailer',
      count: 1,
      batch_size: 1,
      width: info.width,
      height: info.height,
      seed: p.seed != null ? p.seed : +$('seed').value,
      i2i: {image_id: info.id, source_url: item.url},
      adetailer: {
        enabled: true,
        engine: 'hub',
        keep_before: 'none',
        units: adState.units.map(u => ({
          ...u,
          steps: u.steps === '' || u.steps == null ? null : +u.steps,
          cfg: u.cfg === '' || u.cfg == null ? null : +u.cfg,
        })),
      },
    });
  }catch(e){ toast('ADetailer 実行エラー: ' + e.message, 5000); }
}

export async function ensureUploadedMask(){
  if(!i2iState.maskDirty && i2iState.maskId && i2iState.hasMask) return i2iState.maskId;
  const c = $('maskCanvas');
  if(!c.width || !c.height || !checkMaskHasPixels()){
    i2iState.hasMask = false;
    i2iState.maskId = null;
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
  if(!r.ok) throw new Error(j.detail || 'マスクの送信に失敗しました');
  i2iState.maskId = j.id;
  i2iState.maskDirty = false;
  i2iState.hasMask = true;
  return j.id;
}

// ズーム・パン & マスクキャンバス描画バインド
let inpZoom = 1, inpPanX = 0, inpPanY = 0;
let inpSpaceDown = false, inpCtrlDown = false, inpPanning = false, inpPanStart = null;

function isPanMode(e){
  return inpTool === 'pan' || inpSpaceDown || inpCtrlDown || !!(e && e.ctrlKey);
}
function syncPanCursor(){
  const ready = genMode === 'inpaint' && appState.inpView === 'edit' && !!i2iState.imageId && isPanMode(null);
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
function updateBrushCursor(e){
  const cur = $('brushCursor');
  if(isPanMode(e) || inpPanning || genMode !== 'inpaint' || appState.inpView !== 'edit' || !i2iState.imageId){
    cur.hidden = true;
    return;
  }
  cur.style.width = inpBrushSize + 'px';
  cur.style.height = inpBrushSize + 'px';
  cur.classList.toggle('erase', inpTool === 'erase');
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
const maskOverlayCache = new Map();

function currentHistoryItem(){
  return appState.shown?.src ? appState.history.find(h => h.url === appState.shown.src) : null;
}

async function getColoredMaskUrl(maskUrl){
  if(!maskUrl) return null;
  const cacheKey = `${maskUrl}|${maskColor}|${maskOpacity.toFixed(2)}`;
  if(maskOverlayCache.has(cacheKey)) return maskOverlayCache.get(cacheKey);
  const im = new Image();
  await new Promise((res, rej) => { im.onload = res; im.onerror = rej; im.src = maskUrl; });
  const w = im.naturalWidth || im.width, h = im.naturalHeight || im.height;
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
  const [mr, mg, mb] = hexToRgb(maskColor);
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
        d[idx] = Math.min(255, mr + 30); d[idx + 1] = Math.min(255, mg + 30); d[idx + 2] = Math.min(255, mb + 30); d[idx + 3] = 238;
      } else {
        d[idx] = mr; d[idx + 1] = mg; d[idx + 2] = mb; d[idx + 3] = fillA;
      }
    }
  }
  ctx.putImageData(idata, 0, 0);
  const dataUrl = c.toDataURL('image/png');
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

async function applyMaskOverlay(maskUrl){
  const hideAll = () => {
    $('viewMaskOv').hidden = true;
    $('cmpBeforeMask').hidden = true;
    $('cmpAfterMask').hidden = true;
  };
  if(!baShowMask || !maskUrl){ hideAll(); return; }
  try{
    const ovUrl = await getColoredMaskUrl(maskUrl);
    const cur = currentHistoryItem();
    if(!ovUrl || !baShowMask || !cur || cur.maskUrl !== maskUrl){ hideAll(); return; }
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
  }catch{ hideAll(); }
}

export function syncBeforeAfterUI(){
  const h = currentHistoryItem();
  const isBlob = $('view').src && $('view').src.startsWith('blob:');
  const blocked = isBlob || (genMode === 'inpaint' && appState.inpView === 'edit') || bGridOn;
  const hasBefore = !!(h && h.beforeUrl && !blocked);
  const hasMask = !!(h && h.maskUrl && !blocked);

  $('baBar').hidden = !(hasBefore || hasMask);
  $('baSeg').hidden = !hasBefore;
  $('baMaskToggle').hidden = !hasMask;
  $('baMaskToggle').classList.toggle('on', baShowMask && hasMask);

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
  applyMaskOverlay(hasMask ? h.maskUrl : null);
}

export function initI2iCanvas() {
  for(const b of $('wfTabs').querySelectorAll('button')){
    b.onclick = () => setGenMode(b.dataset.wf);
  }

  $('inpStage').addEventListener('wheel', e => {
    if(genMode !== 'inpaint' || appState.inpView !== 'edit' || !i2iState.imageId) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.2 : (1 / 1.2);
    zoomInpAt(inpZoom * factor, e.clientX, e.clientY);
  }, {passive: false});
  $('inpStage').addEventListener('contextmenu', e => {
    if(genMode === 'inpaint' && appState.inpView === 'edit' && i2iState.imageId) e.preventDefault();
  });

  $('inpStage').addEventListener('pointerdown', e => {
    if(genMode !== 'inpaint' || appState.inpView !== 'edit' || !i2iState.imageId) return;
    if(e.button === 1 || e.button === 2 || (e.button === 0 && isPanMode(e))){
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
      if(inpTool === 'erase'){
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
      i2iState.hasMask = true;
    };
    c.addEventListener('pointerdown', e => {
      if(e.button !== 0 || isPanMode(e) || inpPanning || !i2iState.imageId) return;
      clearProgressErr();
      e.preventDefault();
      c.setPointerCapture(e.pointerId);
      pushMaskUndo();
      maskDrawing = true;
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
    const endDraw = () => {
      if(!maskDrawing) return;
      maskDrawing = false;
      maskLastPt = null;
      if(inpTool === 'erase') i2iState.hasMask = checkMaskHasPixels();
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
    syncMaskStyleUI();
  };

  $('inpAutoMask').onclick = async () => {
    if(!i2iState.imageId) return;
    const pick = adState.units.find(u => u.enabled && u.model) || adState.units[adState.activeUnit];
    const model = pick?.model || adState.models[0]?.name;
    if(!model){ toast('検出モデルが見つかりません', 3000); return; }
    $('inpAutoMask').disabled = true;
    try{
      const r = await fetch('/api/adetailer/preview-mask', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          image_id: i2iState.imageId,
          model,
          confidence: pick?.confidence ?? 0.3,
          max_detections: pick?.max_detections ?? 4,
          sort_by: pick?.sort_by ?? 'area',
        }),
      });
      const j = await r.json().catch(() => ({}));
      if(!r.ok) throw new Error(j.detail || r.statusText);
      if(!j.count || !j.mask?.url){ toast('対象を検出できませんでした', 2500); return; }
      const im = new Image();
      await new Promise((res, rej) => { im.onload = res; im.onerror = rej; im.src = j.mask.url; });
      const c = $('maskCanvas');
      pushMaskUndo();
      const tmp = document.createElement('canvas');
      tmp.width = c.width; tmp.height = c.height;
      const tctx = tmp.getContext('2d');
      tctx.drawImage(im, 0, 0, c.width, c.height);
      const idata = tctx.getImageData(0, 0, c.width, c.height);
      const d = idata.data;
      const [mr, mg, mb] = hexToRgb(maskColor);
      for(let i = 0; i < d.length; i += 4){
        if(d[i] > 127){ d[i] = mr; d[i + 1] = mg; d[i + 2] = mb; d[i + 3] = 255; }
        else { d[i + 3] = 0; }
      }
      c.getContext('2d').putImageData(idata, 0, 0);
      i2iState.maskDirty = true;
      i2iState.hasMask = true;
      toast(`${j.count} 箇所を検出してマスクに読み込みました`, 2200);
    }catch(e){ toast('自動マスクエラー: ' + e.message, 5000); }
    finally{ syncMaskButtons(); }
  };

  // マスク編集時のショートカット（[ ] でブラシ太さ、0 でズームリセット、Ctrl / Space でパン、Ctrl+Z で Undo）
  document.addEventListener('keydown', e => {
    if(genMode !== 'inpaint' || appState.inpView !== 'edit') return;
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
    if(e.key === '['){ inpBrushSize = Math.max(4, inpBrushSize - 8); $('inpBrushSize').value = inpBrushSize; $('inpBrushVal').textContent = inpBrushSize; updateBrushCursor(null); }
    else if(e.key === ']'){ inpBrushSize = Math.min(160, inpBrushSize + 8); $('inpBrushSize').value = inpBrushSize; $('inpBrushVal').textContent = inpBrushSize; updateBrushCursor(null); }
    else if(e.key === '0'){ resetInpZoom(); }
    else if((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z'){ e.preventDefault(); undoMask(); }
  });
  document.addEventListener('keyup', e => {
    if(e.key === 'Control' && inpCtrlDown){ inpCtrlDown = false; syncPanCursor(); }
    if(e.code === 'Space' && inpSpaceDown){ inpSpaceDown = false; syncPanCursor(); }
  });
  window.addEventListener('blur', () => {
    inpSpaceDown = false;
    inpCtrlDown = false;
    $('inpStage').classList.remove('pan-ready', 'panning');
    $('brushCursor').hidden = true;
  });

  // I2I 入力カード操作
  $('i2iPick').onclick = () => $('i2iFile').click();
  $('i2iDrop').onclick = () => $('i2iFile').click();
  $('i2iFile').onchange = () => { uploadInputFile($('i2iFile').files[0]); $('i2iFile').value = ''; };
  $('i2iClear').onclick = clearI2IImage;
  $('i2iUseCur').onclick = () => {
    if(!appState.shown?.src){ toast('表示中の画像がありません', 2000); return; }
    const h = appState.history.find(x => x.url === appState.shown.src) || {url: appState.shown.src, rel: relFromUrl(appState.shown.src), temp: isTempUrl(appState.shown.src), params: appState.shown.params};
    sendItemToI2I(h, genMode === 'txt2img' ? 'img2img' : genMode, false);
  };
  $('i2iDenoise').oninput = e => setI2iDenoise(e.target.value, false);
  $('i2iDenoiseNum').oninput = e => setI2iDenoise(e.target.value, true);
  $('i2iDenoiseNum').onchange = e => setI2iDenoise(e.target.value, false);
  $('i2iSizeMode').onchange = e => {
    i2iState.sizeMode = e.target.value;
    $('i2iScale').hidden = i2iState.sizeMode !== 'scale';
  };
  $('i2iScale').oninput = e => { i2iState.scale = Math.max(0.25, Math.min(3, parseFloat(e.target.value) || 1.5)); };
  $('inpOnlyMasked').onchange = e => { i2iState.onlyMasked = e.target.checked; };
  $('inpMaskInvert').onchange = e => { i2iState.maskInvert = e.target.checked; };
  $('inpBlur').oninput = e => { i2iState.maskBlur = Math.max(0, parseInt(e.target.value) || 0); };
  $('inpPad').oninput = e => { i2iState.padding = Math.max(0, parseInt(e.target.value) || 0); };
  $('inpRes').onchange = e => { i2iState.resolution = parseInt(e.target.value) || 0; };

  // キャンバス下 HUD からの送り込み
  $('sendI2iBtn').onclick = () => {
    if(!appState.shown?.src) return;
    const h = appState.history.find(x => x.url === appState.shown.src) || {url: appState.shown.src, rel: relFromUrl(appState.shown.src), temp: isTempUrl(appState.shown.src), params: appState.shown.params};
    sendItemToI2I(h, 'img2img', false);
  };
  $('sendInpaintBtn').onclick = () => {
    if(!appState.shown?.src) return;
    const h = appState.history.find(x => x.url === appState.shown.src) || {url: appState.shown.src, rel: relFromUrl(appState.shown.src), temp: isTempUrl(appState.shown.src), params: appState.shown.params};
    sendItemToI2I(h, 'inpaint', false);
  };
  $('runAdOnlyBtn').onclick = () => {
    if(!appState.shown?.src) return;
    const h = appState.history.find(x => x.url === appState.shown.src) || {url: appState.shown.src, rel: relFromUrl(appState.shown.src), temp: isTempUrl(appState.shown.src), params: appState.shown.params};
    runAdOnlyOnItem(h, false);
  };
  $('view').addEventListener('load', syncViewMaskRect);
  if(typeof ResizeObserver !== 'undefined'){
    const ro = new ResizeObserver(syncViewMaskRect);
    ro.observe($('view'));
    ro.observe($('stage'));
  }

  $('baBefore').onclick = () => { baMode = 'before'; syncBeforeAfterUI(); };
  $('baAfter').onclick = () => { baMode = 'after'; syncBeforeAfterUI(); };
  $('baSplit').onclick = () => { baMode = 'split'; syncBeforeAfterUI(); };
  $('baMaskToggle').onclick = () => { baShowMask = !baShowMask; syncBeforeAfterUI(); };
  $('cmpBeforeImg').onclick = () => { const h = currentHistoryItem(); if(h?.beforeUrl) openLb(h.beforeUrl, {list: () => [{url: h.beforeUrl, params: h.params}], move: () => {}}); };
  $('cmpAfterImg').onclick = () => openLightbox();
}
