import { t } from '../core/i18n.js';
import { $, askConfirm, el, isTempUrl, relFromUrl, saveMode, store, toast } from '../core/dom.js';
import { closePop, removeFromStageHistory } from '../core/menus.js';
import { appState } from '../core/state.js';
import { adState, loadAdModels } from './adetailer.js';
import { compareZoomActive, initCompareZoom, resetCompareZoom, syncCompareZoom } from './compare-zoom.js';
import { applyMeta } from './detail.js';
import { openGalleryPicker } from './gallery-picker.js';
import { hiresState, registerHiresHooks, syncHiresSizePreview } from './hires.js';
import { setSubPane } from './models.js';
import { clearOutpaintEditDirty, getOutpaintDraft, hasOutpaintPads, hasUnsentOutpaintEdit, isOutpaintEditing, resetOutpaintView, restoreOutpaintDraft, syncOutpaintUI } from './outpaint.js';
import { parseImageMeta } from './png-info.js';
import { generate, migrateJobOriginKey } from './queue.js';
import { bGridOn, clearProgressErr, openLb, openLightbox, renderHistory, showImage, useParamsOf } from './stage.js';
import { HIST_MAX } from '../views/gallery.js';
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
  importHash: null,
  importNo: null,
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
  maskRev: 0,        // マスク変更の単調増加リビジョン（送信中の塗り足しで maskDirty を誤消去しないため）
};
let maskRevSeq = 0;
function bumpMaskRev(){
  i2iState.maskRev = ++maskRevSeq;
}

// 履歴・ギャラリー画像の InputStore 登録キャッシュ（実行時のみ登録し、同じ画像は再利用）
const galleryInputCache = new Map();

// 外部画像のバイト列 LRU キャッシュ（重複判定とキャッシュ切れ時の自動再登録用）
const IMPORT_BYTES_MAX = 20;
const IMPORT_BYTES_MAX_TOTAL = 80 * 1024 * 1024; // 合計 80MB 上限
const importedBytesCache = new Map();
let importedBytesTotal = 0;
let importSeq = 0;
let uploadRequestSeq = 0;
const inflightImports = new Map();
const inflightReuploads = new Map();

// 画像ごとの下書き LRU（targetKey -> {mask, outpaint, bytes}）
const DRAFT_MAX = 20;
const DRAFT_MAX_BYTES = 128 * 1024 * 1024; // 合計 128MB 上限
const MASK_DRAFT_UNDO_MAX = 2;
const stageDrafts = new Map();
let stageDraftsBytes = 0;

// 直前に Inpaint で使用したマスク（PNG Blob で保持。「前のマスクを再利用」用）
let lastUsedMask = null;

function notifyDraftChange(){
  window.dispatchEvent(new Event('i2idraftchange'));
}

function cloneCanvas(src){
  if(!src || !src.width || !src.height) return null;
  const out = document.createElement('canvas');
  out.width = src.width;
  out.height = src.height;
  out.getContext('2d').drawImage(src, 0, 0);
  return out;
}

function rememberImportedBytes(hash, buf, type){
  if(!hash || !buf) return;
  const prev = importedBytesCache.get(hash);
  if(prev){
    importedBytesTotal -= prev.bytes;
    importedBytesCache.delete(hash);
  }
  const bytes = buf.byteLength || 0;
  importedBytesCache.set(hash, {buf, type: type || 'application/octet-stream', bytes});
  importedBytesTotal += bytes;
  while(importedBytesCache.size > 1 && (importedBytesCache.size > IMPORT_BYTES_MAX || importedBytesTotal > IMPORT_BYTES_MAX_TOTAL)){
    const oldestKey = importedBytesCache.keys().next().value;
    const oldest = importedBytesCache.get(oldestKey);
    importedBytesTotal -= oldest?.bytes || 0;
    importedBytesCache.delete(oldestKey);
  }
}

export function hasImportedBytes(hash){
  return !!(hash && importedBytesCache.has(hash));
}

async function hashArrayBuffer(buf){
  try{
    if(globalThis.crypto?.subtle?.digest){
      const dig = await crypto.subtle.digest('SHA-256', buf);
      return [...new Uint8Array(dig)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
    }
  }catch{}
  // 非 Secure Context 等でのフォールバック（64bit FNV-1a 風 2 系統 + 長さ）
  const u = new Uint8Array(buf);
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for(let i = 0; i < u.length; i++){
    h1 = Math.imul(h1 ^ u[i], 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ u[i], 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}${u.length.toString(16)}`;
}

// 任意の履歴アイテム・表示オブジェクトから一意の targetKey を得る（外部画像はハッシュ基準）
export function itemTargetKey(item){
  if(!item) return null;
  if(item.imported){
    if(item.importHash) return 'imp:' + item.importHash;
    if(item.inputId) return 'inp:' + item.inputId;
    return null;
  }
  const url = item.url || item.src || '';
  const rel = item.rel || relFromUrl(url);
  if(!rel) return null;
  const temp = !!item.temp || isTempUrl(url);
  return `${temp ? 'temp' : 'saved'}:${rel}`;
}

export function getItemDraftFlags(item){
  const key = itemTargetKey(item);
  if(!key) return {mask: false, outpaint: false};
  if(key === i2iState.targetKey){
    return {mask: !!i2iState.hasMask, outpaint: hasOutpaintPads()};
  }
  const d = stageDrafts.get(key);
  return {mask: !!d?.mask?.hasMask, outpaint: !!d?.outpaint};
}

// 一時保存から通常保存へ昇格したとき、キャッシュ・下書き・状態・派生元を新しいキーへ引き継ぐ
export function migrateTargetKey(oldKey, newKey, info = null){
  if(!oldKey || !newKey || oldKey === newKey) return;
  if(galleryInputCache.has(oldKey)){
    const v = galleryInputCache.get(oldKey);
    galleryInputCache.delete(oldKey);
    galleryInputCache.set(newKey, v);
  }
  if(stageDrafts.has(oldKey)){
    const d = stageDrafts.get(oldKey);
    stageDrafts.delete(oldKey);
    stageDrafts.set(newKey, d);
  }
  const newUrl = info?.url || null;
  const newRel = info?.rel || null;
  const oldUrl = info?.oldUrl || null;
  const newName = newRel ? (newRel.split('/').pop() || '') : '';
  if(i2iState.targetKey === oldKey){
    i2iState.targetKey = newKey;
    if(newRel) i2iState.rel = newRel;
    i2iState.temp = false;
    if(newUrl){
      i2iState.imageUrl = newUrl;
      i2iState.sourceUrl = newUrl;
      if($('inpImg') && $('inpImg').getAttribute('src') !== newUrl) $('inpImg').src = newUrl;
    }
    if(newName) i2iState.name = newName;
  }
  for(const h of appState.history){
    if(h.origin && h.origin.targetKey === oldKey){
      h.origin.targetKey = newKey;
      if(newRel) h.origin.rel = newRel;
      h.origin.temp = false;
      if(newUrl) h.origin.url = newUrl;
      if(newName) h.origin.name = newName;
    }
    if(oldUrl && newUrl && h.beforeUrl === oldUrl){
      h.beforeUrl = newUrl;
    }
  }
  migrateJobOriginKey(oldKey, newKey, info);
  notifyDraftChange();
}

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
        key: s.importHash ? ('imp:' + s.importHash) : ('inp:' + s.inputId),
        url: s.src,
        rel: null,
        temp: false,
        inputId: s.inputId,
        importHash: s.importHash || null,
        importNo: s.importNo || null,
        width: s.width || 0,
        height: s.height || 0,
        imported: true,
        name: s.name || '',
        pngMeta: s.pngMeta || null,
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
      importHash: null,
      importNo: null,
      width: s.width || cached?.width || s.params?.width || 0,
      height: s.height || cached?.height || s.params?.height || 0,
      imported: false,
      name: rel.split('/').pop() || '',
      pngMeta: null,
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

// 外部画像のキャッシュ切れ時にメモリ上の元バイト列から再登録を試みる（並列呼出は 1 本にまとめる）
export async function reuploadImportedByHash(hash){
  if(!hash) return null;
  if(inflightReuploads.has(hash)) return inflightReuploads.get(hash);
  const entry = importedBytesCache.get(hash);
  if(!entry) return null;
  const task = (async () => {
    const r = await fetch('/api/inputs', {method:'POST', headers:{'Content-Type': entry.type}, body: entry.buf});
    const j = await r.json().catch(() => ({}));
    if(!r.ok) throw new Error(j.detail || r.statusText);
    // 履歴と表示中の URL / inputId も新しいキャッシュへ合わせる
    const oldUrls = new Set();
    for(const h of appState.history){
      if(h.imported && h.importHash === hash){
        if(h.url) oldUrls.add(h.url);
        h.inputId = j.id;
        h.url = j.url;
        h.width = j.width;
        h.height = j.height;
        h.expired = false;
      }
      if(h.origin?.imported && h.origin.importHash === hash){
        h.origin.inputId = j.id;
        h.origin.url = j.url;
      }
    }
    if(appState.shown?.imported && appState.shown.importHash === hash){
      if(appState.shown.src) oldUrls.add(appState.shown.src);
      appState.shown.inputId = j.id;
      appState.shown.src = j.url;
      appState.shown.width = j.width;
      appState.shown.height = j.height;
      // 非表示中（Inpaint/Outpaint 編集画面など）でも、古い URL が入ったままなら差し替えて整合性を保つ
      const vSrc = $('view')?.getAttribute('src') || '';
      if($('view') && (!vSrc || oldUrls.has(vSrc))) $('view').src = j.url;
    }
    if(i2iState.targetKey === 'imp:' + hash){
      if(i2iState.imageUrl) oldUrls.add(i2iState.imageUrl);
      i2iState.imageId = j.id;
      i2iState.imageUrl = j.url;
      i2iState.sourceUrl = j.url;
      if($('inpImg') && $('inpImg').getAttribute('src') !== j.url) $('inpImg').src = j.url;
      const opSrc = $('opImg')?.getAttribute('src') || '';
      if($('opImg') && oldUrls.has(opSrc)) $('opImg').src = j.url;
    }
    renderHistory();
    return j;
  })();
  inflightReuploads.set(hash, task);
  try{
    return await task;
  }finally{
    inflightReuploads.delete(hash);
  }
}

// キャッシュ切れの外部画像を検知したときに自動再登録を試み、不可なら期限切れ通知する
export async function recoverExpiredImport(item, {silent = false} = {}){
  if(!item?.imported) return false;
  if(item.importHash && hasImportedBytes(item.importHash)){
    try{
      const re = await reuploadImportedByHash(item.importHash);
      if(re) return true;
    }catch{}
  }
  item.expired = true;
  if(!silent) toast(t('studio.queue.externalInputExpired'), 4500);
  renderHistory();
  return false;
}

// 実行直前（生成・自動マスク）に InputStore へ遅延登録し image_id を確定する
export async function ensureActiveInputId(targetSnap, {forceRefresh = false} = {}){
  const tgt = targetSnap || getActiveTarget();
  if(!tgt) return null;
  if(tgt.imported){
    if(forceRefresh && tgt.importHash){
      const re = await reuploadImportedByHash(tgt.importHash);
      if(re) return {id: re.id, url: re.url, width: re.width, height: re.height, cached: false};
      return null;
    }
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

// 送信確定した対象の未送信フラグを落とす（退避済み下書き側の editDirty も合わせて落とす）
export function markStageEditSent(targetKey){
  if(!targetKey || i2iState.targetKey === targetKey){
    i2iState.editDirty = false;
    clearOutpaintEditDirty();
  }
  if(targetKey && stageDrafts.has(targetKey)){
    const d = stageDrafts.get(targetKey);
    if(d?.mask) d.mask.editDirty = false;
    if(d?.outpaint) d.outpaint.editDirty = false;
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
  $('inpClear').disabled = !i2iState.hasMask;
  $('inpAutoMask').disabled = !hasActiveTarget();
  const reuseBtn = $('inpReuseMask');
  if(reuseBtn){
    const editing = isInpaintActive() && appState.inpView === 'edit';
    reuseBtn.hidden = !(editing && !!lastUsedMask);
    reuseBtn.disabled = !hasActiveTarget();
  }
  if(typeof syncPanCursor === 'function') syncPanCursor();
}

function resetMaskState(){
  maskUndoStack = [];
  i2iState.maskId = null;
  i2iState.maskDirty = true;
  i2iState.hasMask = false;
  i2iState.editDirty = false;
  bumpMaskRev();
}

function initMaskCanvas(w, h){
  const c = $('maskCanvas');
  c.width = Math.max(1, w);
  c.height = Math.max(1, h);
  c.getContext('2d').clearRect(0, 0, c.width, c.height);
  resetMaskState();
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
  bumpMaskRev();
  syncMaskButtons();
  notifyDraftChange();
}

async function clearMaskCanvas(){
  const c = $('maskCanvas');
  if(!c.width || !c.height) return;
  if(!i2iState.hasMask && !checkMaskHasPixels()) return;
  const ok = await askConfirm({
    title: t('studio.i2i.clearMaskTitle'),
    message: t('studio.i2i.clearMaskMsg'),
    okLabel: t('studio.clear'),
  });
  if(!ok) return;
  pushMaskUndo();
  c.getContext('2d').clearRect(0, 0, c.width, c.height);
  i2iState.maskId = null;
  i2iState.maskDirty = true;
  i2iState.hasMask = false;
  i2iState.editDirty = false;
  bumpMaskRev();
  syncMaskButtons();
  notifyDraftChange();
}

function checkMaskHasPixels(){
  const c = $('maskCanvas');
  if(!c.width || !c.height) return false;
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  for(let i = 3; i < d.length; i += 4) if(d[i] > 10) return true;
  return false;
}

// 現在の対象の下書き（マスク・Outpaint 枠）を LRU Map へ退避（件数・バイト数上限つき）
function removeStageDraft(key){
  const prev = stageDrafts.get(key);
  if(!prev) return;
  stageDraftsBytes -= prev.bytes || 0;
  stageDrafts.delete(key);
}

function saveCurrentDraft(key){
  if(!key) return;
  const c = $('maskCanvas');
  let maskDraft = null;
  let bytes = 0;
  if(i2iState.hasMask && c && c.width > 0 && c.height > 0){
    const snap = cloneCanvas(c);
    if(snap){
      const undoSlice = maskUndoStack.slice(-MASK_DRAFT_UNDO_MAX);
      bytes = c.width * c.height * 4 * (1 + undoSlice.length);
      maskDraft = {
        canvas: snap,
        width: c.width,
        height: c.height,
        maskId: i2iState.maskId,
        maskDirty: i2iState.maskDirty,
        hasMask: true,
        editDirty: i2iState.editDirty,
        maskRev: i2iState.maskRev,
        undoStack: undoSlice,
      };
    }
  }
  const opDraft = getOutpaintDraft();
  removeStageDraft(key);
  if(!maskDraft && !opDraft) return;
  stageDrafts.set(key, {mask: maskDraft, outpaint: opDraft, bytes});
  stageDraftsBytes += bytes;
  while(stageDrafts.size > 1 && (stageDrafts.size > DRAFT_MAX || stageDraftsBytes > DRAFT_MAX_BYTES)){
    const oldest = stageDrafts.keys().next().value;
    removeStageDraft(oldest);
  }
}

// 新しい対象の下書きがあれば復元、なければ初期化
function restoreDraftForTarget(key, target){
  const draft = key ? stageDrafts.get(key) : null;
  if(draft){
    // LRU 更新（末尾へ移動）
    stageDrafts.delete(key);
    stageDrafts.set(key, draft);
  }
  if(target && draft?.mask?.canvas){
    const c = $('maskCanvas');
    c.width = Math.max(1, draft.mask.width);
    c.height = Math.max(1, draft.mask.height);
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.drawImage(draft.mask.canvas, 0, 0);
    recolorMaskCanvas();
    maskUndoStack = (draft.mask.undoStack || []).slice();
    i2iState.maskId = draft.mask.maskId || null;
    i2iState.maskDirty = !!draft.mask.maskDirty;
    i2iState.hasMask = !!draft.mask.hasMask;
    i2iState.editDirty = !!draft.mask.editDirty;
    i2iState.maskRev = draft.mask.maskRev ?? ++maskRevSeq;
    syncMaskButtons();
  } else if(target && target.width > 0 && target.height > 0){
    initMaskCanvas(target.width, target.height);
  } else {
    resetMaskState();
    syncMaskButtons();
  }
  restoreOutpaintDraft(target ? (draft?.outpaint || null) : null);
}

// マスク用キャンバスから二値化 PNG Blob を生成（軽量保持・送信共通）
async function canvasToMaskBlob(canvas){
  if(!canvas || !canvas.width || !canvas.height) return null;
  const out = document.createElement('canvas');
  out.width = canvas.width; out.height = canvas.height;
  const octx = out.getContext('2d');
  const src = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  const dst = octx.createImageData(canvas.width, canvas.height);
  const sd = src.data, dd = dst.data;
  let any = false;
  for(let i = 0; i < sd.length; i += 4){
    const v = sd[i + 3] > 10 ? 255 : 0;
    if(v) any = true;
    dd[i] = v; dd[i + 1] = v; dd[i + 2] = v; dd[i + 3] = 255;
  }
  if(!any) return null;
  octx.putImageData(dst, 0, 0);
  const blob = await new Promise(res => out.toBlob(res, 'image/png'));
  if(!blob) return null;
  return {blob, width: canvas.width, height: canvas.height};
}

// 現在のマスクを圧縮済み PNG Blob としてスナップショット取得（toBlob 待ち前の対象キーとリビジョンを記録）
export async function snapshotCurrentMaskBlob(){
  const c = $('maskCanvas');
  if(!c || !c.width || !c.height || !checkMaskHasPixels()) return null;
  const targetKey = i2iState.targetKey;
  const maskRev = i2iState.maskRev;
  const res = await canvasToMaskBlob(c);
  if(!res) return null;
  return {...res, targetKey, maskRev};
}

// Inpaint 送信成功時に直前マスク（PNG Blob）を記録（自動持ち越しはせず、ボタンで明示復元する）
export function recordLastUsedMask(maskBlobObj, targetKey){
  if(!maskBlobObj?.blob || !maskBlobObj.width || !maskBlobObj.height) return;
  lastUsedMask = {blob: maskBlobObj.blob, width: maskBlobObj.width, height: maskBlobObj.height, targetKey: targetKey || null};
  syncMaskButtons();
}

async function reuseLastMask(){
  if(!lastUsedMask?.blob || !hasActiveTarget()) return;
  const snapKey = i2iState.targetKey;
  const srcMask = lastUsedMask;
  const url = URL.createObjectURL(srcMask.blob);
  try{
    const im = await loadImg(url);
    // 画像の読み込み待ちの間に別画像へ切り替わっていたら描画しない
    if(i2iState.targetKey !== snapKey) return;
    const c = $('maskCanvas');
    const targetW = i2iState.width || $('inpImg').naturalWidth || srcMask.width;
    const targetH = i2iState.height || $('inpImg').naturalHeight || srcMask.height;
    if(!c.width || !c.height || (targetW > 0 && targetH > 0 && !i2iState.hasMask && (c.width !== targetW || c.height !== targetH))){
      c.width = Math.max(1, targetW);
      c.height = Math.max(1, targetH);
    }
    pushMaskUndo();
    const tmp = document.createElement('canvas');
    tmp.width = c.width; tmp.height = c.height;
    const tctx = tmp.getContext('2d');
    tctx.drawImage(im, 0, 0, c.width, c.height);
    const sd = tctx.getImageData(0, 0, c.width, c.height).data;
    const ctx = c.getContext('2d');
    const dst = ctx.createImageData(c.width, c.height);
    const dd = dst.data;
    const [mr, mg, mb] = hexToRgb(maskColor);
    for(let i = 0; i < sd.length; i += 4){
      if(sd[i] > 127){
        dd[i] = mr; dd[i + 1] = mg; dd[i + 2] = mb; dd[i + 3] = 255;
      } else {
        dd[i + 3] = 0;
      }
    }
    ctx.putImageData(dst, 0, 0);
    i2iState.maskId = null;
    i2iState.maskDirty = true;
    i2iState.hasMask = checkMaskHasPixels();
    i2iState.editDirty = i2iState.hasMask;
    bumpMaskRev();
    if(maskHidden){
      maskHidden = false;
      syncMaskStyleUI();
    }
    syncMaskButtons();
    notifyDraftChange();
    const resized = srcMask.width !== c.width || srcMask.height !== c.height;
    toast(resized ? t('studio.i2i.prevMaskRestoredResized') : t('studio.i2i.prevMaskRestored'), 1800);
  }finally{
    URL.revokeObjectURL(url);
  }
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
  if(tgt.imported){
    const tag = tgt.importNo ? t('studio.i2i.importLabel', {n: tgt.importNo}) : t('studio.i2i.externalImage');
    return tgt.name ? `${tag} · ${tgt.name}` : tag;
  }
  return tgt.name || t('studio.i2i.historyImage');
}

function originDisplayName(origin){
  if(!origin) return '';
  if(origin.imported){
    return origin.importNo ? t('studio.i2i.importLabel', {n: origin.importNo}) : (origin.name || t('studio.i2i.externalImage'));
  }
  return origin.name || origin.rel?.split('/').pop() || t('studio.i2i.historyImage');
}

function targetHasLoadablePrompt(target){
  if(!target) return false;
  if(target.imported) return !!target.pngMeta?.meta;
  const p = appState.shown?.params;
  return !!(p && (p.template || p.positive || p.negative_template || p.negative));
}

function loadPromptFromActiveTarget(){
  const s = appState.shown;
  if(!s) return;
  if(s.imported && s.pngMeta?.meta){
    const m = s.pngMeta.meta;
    applyMeta(m.Template ? {...m, prompt: m.Template, negativePrompt: m['Negative Template'] ?? m.negativePrompt} : m, false);
    return;
  }
  if(s.params && (s.params.template || s.params.positive || s.params.negative_template || s.params.negative)){
    useParamsOf(s.params, true);
  }
}

async function goBackToOriginal(histItem){
  const h = histItem || currentHistoryItem();
  if(!h) return;
  const orig = h.origin || null;
  if(orig){
    const hit = appState.history.find(x => (orig.targetKey && itemTargetKey(x) === orig.targetKey) || (orig.url && x.url === orig.url));
    if(hit){
      showImage(hit.url, hit.params);
      renderHistory();
      return;
    }
    if(orig.imported){
      // 履歴から流れた外部画像でもキャッシュが生きていれば（または再登録できれば）復元する
      let url = orig.url, inputId = orig.inputId, w = orig.width || 0, hi = orig.height || 0;
      let alive = false;
      if(inputId){
        try{ alive = (await fetch('/api/inputs/' + encodeURIComponent(inputId), {method: 'HEAD'})).ok; }catch{}
      }
      if(!alive && orig.importHash){
        try{
          const re = await reuploadImportedByHash(orig.importHash);
          if(re){ url = re.url; inputId = re.id; w = re.width; hi = re.height; alive = true; }
        }catch{}
      }
      if(!alive){
        toast(t('studio.queue.externalInputExpired'), 4500);
        return;
      }
      const restored = {
        url, rel: null, temp: false, imported: true, inputId,
        importHash: orig.importHash || null, importNo: orig.importNo || (++importSeq),
        name: orig.name || '', width: w, height: hi, pngMeta: orig.pngMeta || null,
        params: null, t: Date.now(),
      };
      appState.history.unshift(restored);
      appState.history = appState.history.slice(0, HIST_MAX);
      showImage(url, null, restored);
      renderHistory();
      return;
    }
    if(orig.rel){
      showImage(orig.url, null, {rel: orig.rel, temp: !!orig.temp});
      renderHistory();
      return;
    }
  }
  if(h.beforeUrl){
    const hit = appState.history.find(x => x.url === h.beforeUrl);
    if(hit){
      showImage(hit.url, hit.params);
      renderHistory();
      return;
    }
    const rel = relFromUrl(h.beforeUrl);
    if(rel){
      showImage(h.beforeUrl, null, {rel, temp: isTempUrl(h.beforeUrl)});
      renderHistory();
      return;
    }
  }
  toast(t('studio.i2i.originNotFound'), 2500);
}

function retryFromOrigin(origin){
  if(!origin || !origin.mode) return;
  const m = origin.mode;
  // モード固有のフォーム項目は queue.js 側で collect(origin.mode, {includeXy: false}) により組み立てる
  const i2iOverride = {
    image_id: origin.inputId || null,
    source_url: origin.url || null,
    mask_id: m === 'inpaint' ? (origin.maskId || null) : null,
  };
  if(m === 'outpaint'){
    i2iOverride.outpaint = {...(origin.outpaint || {})};
  }
  generate({
    mode: m,
    i2i: i2iOverride,
    _retryOrigin: origin,
  });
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

  const curHist = target ? currentHistoryItem() : null;
  const origin = curHist?.origin || null;
  if($('i2iCloseImport')) $('i2iCloseImport').hidden = !(target && target.imported);
  if($('i2iOriginBtn')){
    if(origin){
      const oname = originDisplayName(origin);
      $('i2iOriginBtn').textContent = t('studio.i2i.originFrom', {name: oname});
      $('i2iOriginBtn').title = t('studio.i2i.originJumpTip', {name: oname});
      $('i2iOriginBtn').hidden = false;
    } else {
      $('i2iOriginBtn').hidden = true;
    }
  }
  if($('i2iLoadPromptBtn')) $('i2iLoadPromptBtn').hidden = !targetHasLoadablePrompt(target);
  if($('i2iRetryBtn')) $('i2iRetryBtn').hidden = !origin;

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

function round8Floor(v, min = 64, max = 4096){
  const n = Math.max(min, Math.min(max, Math.round(v)));
  return Math.max(min, Math.floor(n / 8) * 8);
}

function fmtSizeScale(r){
  const n = Math.round(r * 100) / 100;
  if(Math.abs(n - Math.round(n * 10) / 10) < 0.005) return n.toFixed(1);
  return n.toFixed(2);
}

// img2img / Inpaint の出力サイズをサーバー（cropstitch.compute_target_size）と同じ計算で事前表示する
export function syncI2iSizePreview(){
  const pv = $('i2iSizePreview');
  if(!pv) return;
  const sw = i2iState.width, sh = i2iState.height;
  if(genMode !== 'img2img' || !(sw > 0 && sh > 0)){
    pv.hidden = true;
    return;
  }
  let tw, th;
  if(i2iState.sizeMode === 'scale'){
    const sc = Math.max(0.25, Math.min(4.0, parseFloat(i2iState.scale) || 1.0));
    tw = round8Floor(sw * sc);
    th = round8Floor(sh * sc);
  } else if(i2iState.sizeMode === 'custom'){
    tw = round8Floor(parseInt($('w')?.value, 10) || sw);
    th = round8Floor(parseInt($('h')?.value, 10) || sh);
  } else {
    tw = round8Floor(sw);
    th = round8Floor(sh);
  }
  const same = tw === sw && th === sh;
  const rx = tw / sw, ry = th / sh;
  const ratio = Math.abs(rx - ry) < 0.02 ? `×${fmtSizeScale(rx)}` : `×${fmtSizeScale(rx)} / ×${fmtSizeScale(ry)}`;
  pv.textContent = same
    ? t('studio.i2i.outputSizeSame', {w: tw, h: th})
    : t('studio.i2i.outputSizeDiff', {w: tw, h: th, ratio});
  pv.classList.toggle('changed', !same);
  pv.hidden = false;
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
    syncI2iSizePreview();
    const {target, reason} = getActiveTargetStatus();
    syncTargetUI(target, reason);
    syncOutpaintUI();
    fitInpCanvasWrap();
  }
}

export function syncTargetFromStage(){
  const {target, reason} = getActiveTargetStatus();
  const nextKey = target?.key || null;
  const prevKey = i2iState.targetKey;
  const changed = nextKey !== prevKey;
  if(changed){
    // 切り替わる直前の編集（マスク・Outpaint 枠）を LRU 下書きへ退避
    if(prevKey) saveCurrentDraft(prevKey);
    clearProgressErr();
    i2iState.targetKey = nextKey;
    i2iState.imageId = target?.inputId || null;
    i2iState.imageUrl = target?.url || '';
    i2iState.sourceUrl = target?.url || '';
    i2iState.rel = target?.rel || null;
    i2iState.temp = !!target?.temp;
    i2iState.imported = !!target?.imported;
    i2iState.importHash = target?.importHash || null;
    i2iState.importNo = target?.importNo || null;
    i2iState.name = target?.name || '';
    i2iState.width = target?.width || 0;
    i2iState.height = target?.height || 0;
    if(target){
      if($('inpImg').getAttribute('src') !== target.url) $('inpImg').src = target.url;
      restoreDraftForTarget(nextKey, target);
      resetInpZoom();
    } else {
      $('inpImg').removeAttribute('src');
      restoreDraftForTarget(null, null);
    }
    notifyDraftChange();
  } else if(target){
    // 同じ画像でも遅延登録後の imageId や読込後のサイズを同期
    if(target.inputId && !i2iState.imageId) i2iState.imageId = target.inputId;
    if(target.width > 0 && target.height > 0 && (!i2iState.width || !i2iState.height)){
      i2iState.width = target.width;
      i2iState.height = target.height;
    }
  }
  syncHiresSizePreview();
  syncI2iSizePreview();
  syncTargetUI(target, reason);
  syncInpaintStageUI();
}

function closeImportedImage(){
  if(!appState.shown?.imported) return;
  removeFromStageHistory(appState.shown.src);
}

export async function uploadInputFile(file){
  if(!file) return;
  const reqSeq = ++uploadRequestSeq;
  try{
    const buf = await file.arrayBuffer();
    const hash = await hashArrayBuffer(buf);
    const mime = file.type || 'application/octet-stream';
    rememberImportedBytes(hash, buf, mime);

    // 同一ハッシュの登録が進行中なら 1 本にまとめる（連打・連続貼付の二重登録防止）
    if(inflightImports.has(hash)){
      const res = await inflightImports.get(hash);
      if(res?.item && reqSeq === uploadRequestSeq){
        showImage(res.item.url, null, res.item);
        renderHistory();
        toast(t('studio.i2i.importDuplicateSelected'), 1800);
      }
      return;
    }

    const task = (async () => {
      // 同一ハッシュの外部画像がすでに履歴にあれば重複追加せず既存アイテムを使う
      const dupIdx = appState.history.findIndex(h => h.imported && h.importHash === hash);
      if(dupIdx >= 0){
        const existing = appState.history[dupIdx];
        let alive = false;
        if(existing.inputId){
          try{ alive = (await fetch('/api/inputs/' + encodeURIComponent(existing.inputId), {method: 'HEAD'})).ok; }catch{}
        }
        if(!alive){
          const r = await fetch('/api/inputs', {method:'POST', headers:{'Content-Type': mime}, body: buf});
          const j = await r.json().catch(() => ({}));
          if(!r.ok) throw new Error(j.detail || r.statusText);
          existing.inputId = j.id;
          existing.url = j.url;
          existing.width = j.width;
          existing.height = j.height;
        }
        existing.expired = false;
        if(!existing.pngMeta) existing.pngMeta = await parseImageMeta(buf);
        const curIdx = appState.history.indexOf(existing);
        if(curIdx > 0){
          appState.history.splice(curIdx, 1);
          appState.history.unshift(existing);
        }
        return {item: existing, duplicated: true};
      }

      const r = await fetch('/api/inputs', {method:'POST', headers:{'Content-Type': mime}, body: buf});
      const j = await r.json().catch(() => ({}));
      if(!r.ok) throw new Error(j.detail || r.statusText);
      const pngMeta = await parseImageMeta(buf);
      const importNo = ++importSeq;
      const item = {
        url: j.url,
        rel: null,
        temp: false,
        imported: true,
        inputId: j.id,
        importHash: hash,
        importNo,
        width: j.width,
        height: j.height,
        name: file.name || '',
        pngMeta,
        params: null,
        t: Date.now(),
        expired: false,
      };
      // 外部画像を履歴の先頭へ「読込」アイテムとして追加
      appState.history.unshift(item);
      appState.history = appState.history.slice(0, HIST_MAX);
      return {item, duplicated: false};
    })();

    inflightImports.set(hash, task);
    let res;
    try{
      res = await task;
    }finally{
      inflightImports.delete(hash);
    }

    // 別の画像が後から貼られていた場合、履歴には追加しつつステージ表示は最新リクエストを優先する
    if(reqSeq === uploadRequestSeq){
      showImage(res.item.url, null, res.item);
      renderHistory();
      toast(
        res.duplicated
          ? t('studio.i2i.importDuplicateSelected')
          : t('studio.i2i.inputImageSet', {width: res.item.width, height: res.item.height}),
        1800,
      );
    } else {
      renderHistory();
    }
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
  if(item.imported){
    if(switchToStudio) setMode('gen');
    showImage(item.url, null, item);
    setGenMode(targetMode);
    renderHistory();
    toast(t(toastKey), 1800);
    return;
  }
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

// 圧縮済みマスク PNG Blob を InputStore へ送信し mask_id を返す
export async function uploadMaskBlob(maskBlobObj){
  const blob = maskBlobObj?.blob || maskBlobObj;
  if(!blob) return null;
  const r = await fetch('/api/inputs?as_mask=true', {method:'POST', headers:{'Content-Type':'image/png'}, body: blob});
  const j = await r.json().catch(() => ({}));
  if(!r.ok) throw new Error(j.detail || t('studio.i2i.couldnTSendMask'));
  return j.id;
}

// 送信完了・404 再送完了時に、対象とリビジョンが一致するときだけ maskId 状態を同期する
export function syncUploadedMaskId(targetKey, maskId, expectedRev = null){
  if(!targetKey || !maskId) return;
  if(i2iState.targetKey === targetKey){
    if(expectedRev == null || i2iState.maskRev === expectedRev){
      i2iState.maskId = maskId;
      i2iState.maskDirty = false;
      i2iState.hasMask = true;
    }
    return;
  }
  const d = stageDrafts.get(targetKey);
  if(d?.mask && (expectedRev == null || d.mask.maskRev === expectedRev)){
    d.mask.maskId = maskId;
    d.mask.maskDirty = false;
  }
}

export async function ensureUploadedMask(forceUpload = false, prebuiltBlob = null, expectedKey = null){
  const snapKey = expectedKey ?? prebuiltBlob?.targetKey ?? i2iState.targetKey;
  const snapRev = prebuiltBlob?.maskRev ?? i2iState.maskRev;
  if(!forceUpload && i2iState.targetKey === snapKey && i2iState.maskRev === snapRev && !i2iState.maskDirty && i2iState.maskId && i2iState.hasMask){
    return i2iState.maskId;
  }
  const c = $('maskCanvas');
  if(!prebuiltBlob && (!c.width || !c.height || !checkMaskHasPixels())){
    if(i2iState.targetKey === snapKey && i2iState.maskRev === snapRev){
      i2iState.hasMask = false;
      i2iState.maskId = null;
    }
    return null;
  }
  const maskBlob = prebuiltBlob || await canvasToMaskBlob(c);
  if(!maskBlob) return null;
  const maskId = await uploadMaskBlob(maskBlob);
  if(!maskId) return null;
  // 送信待ちの間に別画像へ切り替わった・塗り足された場合は上書きしない
  syncUploadedMaskId(snapKey, maskId, snapRev);
  return maskId;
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
  const hasBackSource = !!(h && !blocked && (h.origin || (h.beforeUrl && (appState.history.some(x => x.url === h.beforeUrl) || relFromUrl(h.beforeUrl)))));
  // I2I モード中で origin がある場合は #i2iStageBar の派生元チップで戻れるため、比較バーとの二重表示を避ける
  const canBackOrig = !!(hasBackSource && (!isI2iFamilyMode() || !h?.origin));
  const canRetryInBa = !!(h && h.origin && !blocked && !isI2iFamilyMode());

  $('baBar').hidden = !(hasBefore || hasMask || hasMissLayer || canBackOrig || canRetryInBa);
  $('baSeg').hidden = !hasBefore;
  $('baMaskToggle').hidden = !hasMask;
  $('baMaskToggle').classList.toggle('on', baShowMask && hasMask);
  renderBaLegend(effLayers, baShowMask && hasMask);
  if($('baActSep')) $('baActSep').hidden = !((hasBefore || hasMask || hasMissLayer) && (canBackOrig || canRetryInBa));
  if($('baBackOrig')) $('baBackOrig').hidden = !canBackOrig;
  if($('baRetryOrig')) $('baRetryOrig').hidden = !canRetryInBa;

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
      bumpMaskRev();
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
      notifyDraftChange();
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
  $('inpReuseMask').onclick = reuseLastMask;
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
        if(!info?.id) throw new Error(targetSnap.imported ? t('studio.queue.externalInputExpired') : t('studio.queue.chooseInputImage'));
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
        if(r.status === 404 && !forceRefresh && (info.cached || (targetSnap.imported && targetSnap.importHash))){
          if(!targetSnap.imported) invalidateInputCache(targetSnap.key);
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
      bumpMaskRev();
      if(maskHidden){ maskHidden = false; syncMaskStyleUI(); }
      notifyDraftChange();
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
  $('i2iOpenGallery').onclick = openGalleryPicker;
  $('i2iOpenFile').onclick = openFilePicker;
  $('i2iCloseImport').onclick = closeImportedImage;
  $('i2iOriginBtn').onclick = () => goBackToOriginal();
  $('i2iLoadPromptBtn').onclick = loadPromptFromActiveTarget;
  $('i2iRetryBtn').onclick = () => { const h = currentHistoryItem(); if(h?.origin) retryFromOrigin(h.origin); };
  $('baBackOrig').onclick = () => goBackToOriginal();
  $('baRetryOrig').onclick = () => { const h = currentHistoryItem(); if(h?.origin) retryFromOrigin(h.origin); };
  $('inpEmptyNote').onclick = openFilePicker;
  $('opEmptyNote').onclick = openFilePicker;
  $('stageEmptyGalBtn').onclick = e => { e.stopPropagation(); openGalleryPicker(); };
  $('stageEmpty').onclick = e => { if(isI2iFamilyMode() && !e.target.closest('button')) openFilePicker(); };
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
    syncI2iSizePreview();
  };
  $('i2iScale').oninput = e => {
    i2iState.scale = Math.max(0.25, Math.min(3, parseFloat(e.target.value) || 1.5));
    syncI2iSizePreview();
  };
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
  $('inpImg').addEventListener('error', () => {
    const curSrc = $('inpImg').getAttribute('src') || '';
    if(!curSrc || !appState.shown?.imported || appState.shown.src !== curSrc) return;
    const h = appState.history.find(x => x.url === curSrc) || appState.shown;
    if(h._inpRecoverTried) return;
    h._inpRecoverTried = true;
    recoverExpiredImport(h).then(ok => { if(ok) h._inpRecoverTried = false; });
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
