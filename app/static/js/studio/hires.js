import { t } from '../core/i18n.js';
import { $, store } from '../core/dom.js';
import { appState } from '../core/state.js';

// ======================================================================
// Hires.fix（生成時2段目）＆ 単体アップスケール（Upscale モード）管理
// ======================================================================
const DEFAULT_HIRES = {
  enabled: false,
  open: false,
  upscaler: 'Lanczos',
  sizeMode: 'scale', // 'scale' | 'custom'
  scale: 1.5,
  width: 1536,
  height: 1536,
  denoise: 0.45,
  steps: 0,
  cfg: '',
  sampler: '',
  scheduler: '',
  keepBefore: 'none', // 'none' | 'temp' | 'save'
  advOpen: false,
  // 単体 Upscale モード用
  upUpscaler: 'Lanczos',
  upSizeMode: 'scale',
  upScale: 2.0,
  upWidth: 2048,
  upHeight: 2048,
  upRefine: false,
  upDenoise: 0.35,
  upSteps: 0,
};

const saved = store.get('hires', null);
export const hiresState = { ...DEFAULT_HIRES, ...(saved && typeof saved === 'object' ? saved : {}) };
let upscalerList = ['Lanczos'];
let upscalerOnline = false;   // バックエンドにつながって一覧を取れたか（つながっていないときは「見つかりません」と出さない）
let inputDimGetter = () => ({ width: 0, height: 0 });
let modeChangeNotify = () => {};

export function registerHiresHooks({ getInputDim, onChange } = {}) {
  if (getInputDim) inputDimGetter = getInputDim;
  if (onChange) modeChangeNotify = onChange;
}

function saveHires() {
  store.set('hires', { ...hiresState });
}

function round8(v, lo = 64, hi = 8192) {
  const n = Math.round(v / 8) * 8;
  return Math.max(lo, Math.min(hi, n));
}

export function calcTargetSize(srcW, srcH, sizeMode, scale, customW, customH) {
  const w0 = Math.max(64, parseInt(srcW, 10) || 1024);
  const h0 = Math.max(64, parseInt(srcH, 10) || 1024);
  if (sizeMode === 'custom') {
    return [round8(parseInt(customW, 10) || w0), round8(parseInt(customH, 10) || h0)];
  }
  const sc = Math.max(0.25, Math.min(8, parseFloat(scale) || 1.5));
  return [round8(w0 * sc), round8(h0 * sc)];
}

function fillUpscalerSelect(sel, curVal) {
  if (!sel) return;
  const list = upscalerList.length ? upscalerList : ['Lanczos'];
  sel.innerHTML = '';
  for (const nm of list) {
    sel.add(new Option(nm === 'Lanczos' ? t('studio.hires.lanczosBuiltin') : nm, nm));
  }
  if (curVal && !list.includes(curVal)) {
    // 前に選んだもの（別のバックエンドで選んだ・画像の設定から読んだ）が今のバックエンドにない。
    // 選んだままにはするが、つながっていて一覧にないときは「見つかりません」と付けて、生成で止まる前に分かるようにする
    const opt = new Option(upscalerOnline ? t('studio.hires.upscalerMissing', {name: curVal}) : curVal, curVal);
    if (upscalerOnline) opt.className = 'missing';
    sel.add(opt);
  }
  sel.value = curVal || 'Lanczos';
  markMissing(sel);
}

// 選んでいるものが「見つかりません」なら欄を目立たせる（選び直したら戻す）
function markMissing(sel) {
  if (!sel) return;
  const miss = !!sel.selectedOptions[0]?.classList.contains('missing');
  sel.classList.toggle('missing', miss);
  sel.title = miss ? t('studio.hires.upscalerMissingTitle') : '';
}

let upscalerSeq = 0;   // バックエンドを続けて切り替えたとき、前に出した問い合わせの遅い返事で上書きしない
export async function loadUpscalers() {
  const seq = ++upscalerSeq;
  let list = ['Lanczos'], online = false;   // 取れなかったときは Lanczos のみで続行（前のバックエンドの一覧は残さない）
  try {
    const r = await fetch('/api/upscalers?backend=' + encodeURIComponent(appState.curBackend || ''));
    const j = await r.json();
    if (r.ok && Array.isArray(j.upscalers) && j.upscalers.length) list = j.upscalers;
    online = !!(r.ok && j.online);
  } catch { /* 接続不可 */ }
  if (seq !== upscalerSeq) return;
  upscalerList = list;
  upscalerOnline = online;
  fillUpscalerSelect($('hrUpscaler'), hiresState.upscaler);
  fillUpscalerSelect($('upUpscaler'), hiresState.upUpscaler);
}

export function syncHiresOptionLists(samplers, schedulers) {
  const fillOpt = (sel, items, curVal, sameLbl) => {
    if (!sel) return;
    sel.innerHTML = '';
    sel.add(new Option(sameLbl, ''));
    for (const v of items || []) sel.add(new Option(v, v));
    if (curVal && !(items || []).includes(curVal)) sel.add(new Option(curVal, curVal));
    sel.value = curVal || '';
  };
  fillOpt($('hrSampler'), samplers, hiresState.sampler, t('studio.hires.sameAsBase'));
  fillOpt($('hrScheduler'), schedulers, hiresState.scheduler, t('studio.hires.sameAsBase'));
}

function fmtScaleRatio(r) {
  const n = Math.round(r * 100) / 100;
  if (Math.abs(n - Math.round(n * 10) / 10) < 0.005) return n.toFixed(1);
  return n.toFixed(2);
}

export function syncHiresSizePreview() {
  // 1) パラメータパネル内 Hires.fix の解像度プレビュー
  const w0 = parseInt($('w')?.value, 10) || 1024;
  const h0 = parseInt($('h')?.value, 10) || 1024;
  const [tw, th] = calcTargetSize(w0, h0, hiresState.sizeMode, hiresState.scale, hiresState.width, hiresState.height);
  const pv = $('hrPreview');
  if (pv) {
    const scTxt = hiresState.sizeMode === 'scale' ? ` (${hiresState.scale}x)` : '';
    pv.textContent = `→ ${tw}×${th}${scTxt}`;
    pv.classList.toggle('on', !!hiresState.enabled);
  }
  // 2) 単体 Upscale カードの解像度プレビュー（最終サイズ＋実効倍率を並べて表示）
  const dim = inputDimGetter();
  const upPv = $('upPreview');
  if (upPv) {
    if (dim.width > 0 && dim.height > 0) {
      const [uw, uh] = calcTargetSize(dim.width, dim.height, hiresState.upSizeMode, hiresState.upScale, hiresState.upWidth, hiresState.upHeight);
      let scTxt = '';
      if (hiresState.upSizeMode === 'scale') {
        scTxt = ` (×${fmtScaleRatio(hiresState.upScale)})`;
      } else {
        const rx = uw / dim.width, ry = uh / dim.height;
        scTxt = Math.abs(rx - ry) < 0.02
          ? ` (×${fmtScaleRatio(rx)})`
          : ` (×${fmtScaleRatio(rx)} / ×${fmtScaleRatio(ry)})`;
      }
      upPv.textContent = `${dim.width}×${dim.height} → ${uw}×${uh}${scTxt}`;
      upPv.hidden = false;
    } else {
      upPv.hidden = true;
    }
  }
}

export function syncHiresUI() {
  // Hires.fix パネル
  if ($('hrEnabled')) $('hrEnabled').checked = !!hiresState.enabled;
  if ($('hrSec')) $('hrSec').classList.toggle('enabled', !!hiresState.enabled);
  if ($('hrBody')) $('hrBody').hidden = !hiresState.open;
  if ($('hrToggle')) {
    $('hrToggle').setAttribute('aria-expanded', String(!!hiresState.open));
    $('hrToggle').textContent = hiresState.open ? '▾' : '▸';
  }
  if ($('hrUpscaler')) { $('hrUpscaler').value = hiresState.upscaler || 'Lanczos'; markMissing($('hrUpscaler')); }
  if ($('hrSizeMode')) $('hrSizeMode').value = hiresState.sizeMode || 'scale';
  if ($('hrScaleRow')) $('hrScaleRow').hidden = hiresState.sizeMode === 'custom';
  if ($('hrCustomRow')) $('hrCustomRow').hidden = hiresState.sizeMode !== 'custom';
  if ($('hrScale')) $('hrScale').value = hiresState.scale;
  if ($('hrW')) $('hrW').value = hiresState.width;
  if ($('hrH')) $('hrH').value = hiresState.height;
  for (const b of document.querySelectorAll('#hrScalePresets button[data-s]')) {
    b.classList.toggle('on', hiresState.sizeMode === 'scale' && Math.abs(parseFloat(b.dataset.s) - hiresState.scale) < 0.005);
  }
  if ($('hrDenoise')) $('hrDenoise').value = hiresState.denoise;
  if ($('hrDenoiseNum')) $('hrDenoiseNum').value = Number(hiresState.denoise).toFixed(2);
  if ($('hrSteps')) $('hrSteps').value = hiresState.steps || 0;
  if ($('hrCfg')) $('hrCfg').value = hiresState.cfg ?? '';
  if ($('hrSampler')) $('hrSampler').value = hiresState.sampler || '';
  if ($('hrScheduler')) $('hrScheduler').value = hiresState.scheduler || '';
  if ($('hrKeepBefore')) $('hrKeepBefore').value = hiresState.keepBefore || 'none';
  if ($('hrAdvBody')) $('hrAdvBody').hidden = !hiresState.advOpen;
  if ($('hrAdvTog')) $('hrAdvTog').setAttribute('aria-expanded', String(!!hiresState.advOpen));

  // 単体 Upscale モードカード
  if ($('upUpscaler')) { $('upUpscaler').value = hiresState.upUpscaler || 'Lanczos'; markMissing($('upUpscaler')); }
  if ($('upSizeMode')) $('upSizeMode').value = hiresState.upSizeMode || 'scale';
  if ($('upScaleRow')) $('upScaleRow').hidden = hiresState.upSizeMode === 'custom';
  if ($('upCustomRow')) $('upCustomRow').hidden = hiresState.upSizeMode !== 'custom';
  if ($('upScale')) $('upScale').value = hiresState.upScale;
  if ($('upW')) $('upW').value = hiresState.upWidth;
  if ($('upH')) $('upH').value = hiresState.upHeight;
  for (const b of document.querySelectorAll('#upScalePresets button[data-s]')) {
    b.classList.toggle('on', hiresState.upSizeMode === 'scale' && Math.abs(parseFloat(b.dataset.s) - hiresState.upScale) < 0.005);
  }
  if ($('upRefine')) $('upRefine').checked = !!hiresState.upRefine;
  if ($('upRefineOpts')) $('upRefineOpts').hidden = !hiresState.upRefine;
  if ($('upDenoise')) $('upDenoise').value = hiresState.upDenoise;
  if ($('upDenoiseNum')) $('upDenoiseNum').value = Number(hiresState.upDenoise).toFixed(2);
  if ($('upSteps')) $('upSteps').value = hiresState.upSteps || 0;

  syncHiresSizePreview();
}

export function collectHires(isUpscaleMode = false) {
  if (isUpscaleMode) {
    const out = {
      enabled: true,
      upscaler: hiresState.upUpscaler || 'Lanczos',
      size_mode: hiresState.upSizeMode || 'scale',
      scale: hiresState.upScale,
      width: hiresState.upWidth,
      height: hiresState.upHeight,
      refine: !!hiresState.upRefine,
      keep_before: 'none',
    };
    if (hiresState.upRefine) {
      out.denoise = hiresState.upDenoise;
      if (hiresState.upSteps > 0) out.steps = hiresState.upSteps;
    }
    return out;
  }
  if (!hiresState.enabled) return null;
  const out = {
    enabled: true,
    upscaler: hiresState.upscaler || 'Lanczos',
    size_mode: hiresState.sizeMode || 'scale',
    scale: hiresState.scale,
    width: hiresState.width,
    height: hiresState.height,
    refine: true,
    denoise: hiresState.denoise,
    keep_before: hiresState.keepBefore || 'none',
  };
  if (hiresState.steps > 0) out.steps = hiresState.steps;
  if (hiresState.cfg !== '' && hiresState.cfg != null && !Number.isNaN(parseFloat(hiresState.cfg))) {
    out.cfg = parseFloat(hiresState.cfg);
  }
  if (hiresState.sampler) out.sampler_name = hiresState.sampler;
  if (hiresState.scheduler) out.scheduler = hiresState.scheduler;
  return out;
}

export function restoreHiresParams(hr) {
  if (!hr || typeof hr !== 'object') return false;
  hiresState.enabled = true;
  hiresState.open = true;
  if (hr.upscaler) {
    hiresState.upscaler = String(hr.upscaler);
    fillUpscalerSelect($('hrUpscaler'), hiresState.upscaler);
  }
  if (hr.scale != null && !Number.isNaN(parseFloat(hr.scale))) {
    hiresState.sizeMode = 'scale';
    hiresState.scale = Math.max(0.25, Math.min(4, Math.round(parseFloat(hr.scale) * 100) / 100));
  }
  if (hr.denoise != null && !Number.isNaN(parseFloat(hr.denoise))) {
    hiresState.denoise = Math.max(0.01, Math.min(1, Math.round(parseFloat(hr.denoise) * 100) / 100));
  }
  if (hr.steps != null && !Number.isNaN(parseInt(hr.steps, 10))) {
    hiresState.steps = Math.max(0, Math.min(150, parseInt(hr.steps, 10)));
  }
  if (hr.cfg != null && !Number.isNaN(parseFloat(hr.cfg))) {
    hiresState.cfg = String(hr.cfg);
  }
  if (hr.sampler_name) hiresState.sampler = String(hr.sampler_name);
  if (hr.scheduler) hiresState.scheduler = String(hr.scheduler);
  saveHires();
  syncHiresUI();
  modeChangeNotify();
  return true;
}

function setHrDenoise(v, fromNum) {
  const n = parseFloat(v);
  if (Number.isNaN(n)) return;
  hiresState.denoise = Math.round(Math.max(0.01, Math.min(1, n)) * 100) / 100;
  if ($('hrDenoise')) $('hrDenoise').value = hiresState.denoise;
  if (!fromNum && $('hrDenoiseNum')) $('hrDenoiseNum').value = hiresState.denoise.toFixed(2);
  saveHires();
}

function setUpDenoise(v, fromNum) {
  const n = parseFloat(v);
  if (Number.isNaN(n)) return;
  hiresState.upDenoise = Math.round(Math.max(0.01, Math.min(1, n)) * 100) / 100;
  if ($('upDenoise')) $('upDenoise').value = hiresState.upDenoise;
  if (!fromNum && $('upDenoiseNum')) $('upDenoiseNum').value = hiresState.upDenoise.toFixed(2);
  saveHires();
}

export function initHires() {
  fillUpscalerSelect($('hrUpscaler'), hiresState.upscaler);
  fillUpscalerSelect($('upUpscaler'), hiresState.upUpscaler);

  // Hires.fix ヘッダー（チェック ON で自動展開、OFF で自動折りたたみ）
  $('hrEnabled').onchange = e => {
    hiresState.enabled = e.target.checked;
    hiresState.open = hiresState.enabled;
    saveHires();
    syncHiresUI();
    modeChangeNotify();
  };
  $('hrToggle').onclick = () => {
    hiresState.open = !hiresState.open;
    saveHires();
    syncHiresUI();
  };
  $('hrHead').onclick = e => {
    if (e.target.closest('label, input, button')) return;
    hiresState.open = !hiresState.open;
    saveHires();
    syncHiresUI();
  };

  $('hrUpscaler').onchange = e => { hiresState.upscaler = e.target.value; markMissing(e.target); saveHires(); modeChangeNotify(); };
  $('hrSizeMode').onchange = e => { hiresState.sizeMode = e.target.value; saveHires(); syncHiresUI(); modeChangeNotify(); };
  $('hrScale').oninput = e => {
    const v = parseFloat(e.target.value);
    if (!Number.isNaN(v)) {
      hiresState.scale = Math.max(0.25, Math.min(4, v));
      saveHires();
      syncHiresSizePreview();
      for (const b of document.querySelectorAll('#hrScalePresets button[data-s]')) {
        b.classList.toggle('on', Math.abs(parseFloat(b.dataset.s) - hiresState.scale) < 0.005);
      }
      modeChangeNotify();
    }
  };
  for (const b of document.querySelectorAll('#hrScalePresets button[data-s]')) {
    b.onclick = () => {
      hiresState.sizeMode = 'scale';
      hiresState.scale = parseFloat(b.dataset.s);
      saveHires();
      syncHiresUI();
      modeChangeNotify();
    };
  }
  $('hrW').oninput = e => { hiresState.width = Math.max(64, Math.min(8192, parseInt(e.target.value, 10) || 1536)); saveHires(); syncHiresSizePreview(); };
  $('hrH').oninput = e => { hiresState.height = Math.max(64, Math.min(8192, parseInt(e.target.value, 10) || 1536)); saveHires(); syncHiresSizePreview(); };
  $('hrDenoise').oninput = e => setHrDenoise(e.target.value, false);
  $('hrDenoiseNum').oninput = e => setHrDenoise(e.target.value, true);
  $('hrDenoiseNum').onchange = e => setHrDenoise(e.target.value, false);
  $('hrSteps').oninput = e => { hiresState.steps = Math.max(0, Math.min(150, parseInt(e.target.value, 10) || 0)); saveHires(); };
  $('hrCfg').oninput = e => { hiresState.cfg = e.target.value.trim(); saveHires(); };
  $('hrSampler').onchange = e => { hiresState.sampler = e.target.value; saveHires(); };
  $('hrScheduler').onchange = e => { hiresState.scheduler = e.target.value; saveHires(); };
  $('hrKeepBefore').onchange = e => { hiresState.keepBefore = e.target.value; saveHires(); };
  $('hrAdvTog').onclick = () => { hiresState.advOpen = !hiresState.advOpen; saveHires(); syncHiresUI(); };

  // 単体 Upscale モードカード
  $('upUpscaler').onchange = e => { hiresState.upUpscaler = e.target.value; markMissing(e.target); saveHires(); modeChangeNotify(); };
  $('upSizeMode').onchange = e => { hiresState.upSizeMode = e.target.value; saveHires(); syncHiresUI(); modeChangeNotify(); };
  $('upScale').oninput = e => {
    const v = parseFloat(e.target.value);
    if (!Number.isNaN(v)) {
      hiresState.upScale = Math.max(0.25, Math.min(8, v));
      saveHires();
      syncHiresSizePreview();
      for (const b of document.querySelectorAll('#upScalePresets button[data-s]')) {
        b.classList.toggle('on', Math.abs(parseFloat(b.dataset.s) - hiresState.upScale) < 0.005);
      }
      modeChangeNotify();
    }
  };
  for (const b of document.querySelectorAll('#upScalePresets button[data-s]')) {
    b.onclick = () => {
      hiresState.upSizeMode = 'scale';
      hiresState.upScale = parseFloat(b.dataset.s);
      saveHires();
      syncHiresUI();
      modeChangeNotify();
    };
  }
  $('upW').oninput = e => { hiresState.upWidth = Math.max(64, Math.min(8192, parseInt(e.target.value, 10) || 2048)); saveHires(); syncHiresSizePreview(); };
  $('upH').oninput = e => { hiresState.upHeight = Math.max(64, Math.min(8192, parseInt(e.target.value, 10) || 2048)); saveHires(); syncHiresSizePreview(); };
  $('upRefine').onchange = e => { hiresState.upRefine = e.target.checked; saveHires(); syncHiresUI(); modeChangeNotify(); };
  $('upDenoise').oninput = e => setUpDenoise(e.target.value, false);
  $('upDenoiseNum').oninput = e => setUpDenoise(e.target.value, true);
  $('upDenoiseNum').onchange = e => setUpDenoise(e.target.value, false);
  $('upSteps').oninput = e => { hiresState.upSteps = Math.max(0, Math.min(150, parseInt(e.target.value, 10) || 0)); saveHires(); };

  syncHiresUI();
}
