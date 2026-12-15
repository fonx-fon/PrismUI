import { t } from '../core/i18n.js';
import { $, saveMode, store } from '../core/dom.js';
import { FIELDS } from '../core/state.js';
import { syncPromptHl } from '../prompt/highlight.js';
import { collectAd } from './adetailer.js';
import { collectHires, syncHiresSizePreview } from './hires.js';
import { collectSpectrum } from './spectrum.js';
import { collectI2I, effectiveGenMode, genMode, syncI2iSizePreview } from './i2i-canvas.js';
import { collectOutpaint } from './outpaint.js';
import { clipSkipUsable, parseClipSkip, renderChips } from './models.js';
import { collectXy, isXyActive, syncXySummaryUI } from './xyplot.js';

// ---------- 入力の保存・復元 ----------
export function collect(modeOverride = null, {includeXy = true} = {}){
  const effMode = modeOverride || effectiveGenMode();
  const tabMode = effMode === 'inpaint' ? 'img2img' : effMode;
  const base = {
    positive:$('pos').value, negative:$('neg').value, width:+$('w').value, height:+$('h').value,
    steps:+$('steps').value, cfg:+$('cfg').value, seed:+$('seed').value, clip_skip:clipSkipUsable() ? (parseClipSkip($('clipSkip').value) || 1) : 1,
    sampler_name:$('sampler').value, scheduler:$('scheduler').value, batch_size:+$('bsize').value||1,
    checkpoint:$('ckpt').value, save_mode:saveMode, mode: effMode,
  };
  if(tabMode === 'img2img' || tabMode === 'adetailer' || tabMode === 'upscale'){
    base.i2i = collectI2I();
    if(effMode !== 'inpaint') base.i2i.mask_id = null;
  } else if(tabMode === 'outpaint'){
    base.i2i = {...collectI2I(), ...collectOutpaint()};
    base.i2i.mask_id = null;
  }
  if(tabMode === 'upscale'){
    base.batch_size = 1;
    base.hires = collectHires(true);
    const adPayload = collectAd(false);
    if(adPayload) base.adetailer = adPayload;
  } else if(tabMode === 'adetailer'){
    base.batch_size = 1;
    const adPayload = collectAd(true);
    if(adPayload) base.adetailer = adPayload;
  } else {
    if(effMode === 'txt2img' || effMode === 'img2img'){
      const hrPayload = collectHires(false);
      if(hrPayload) base.hires = hrPayload;
    }
    const spPayload = collectSpectrum();
    if(spPayload) base.spectrum = spPayload;
    const adPayload = collectAd(false);
    if(adPayload) base.adetailer = adPayload;
  }
  if(includeXy){
    const xyPayload = collectXy();
    if(xyPayload) base.xyplot = xyPayload;
  }
  return base;
}
export function save(){ store.set('form', Object.fromEntries(FIELDS.map(f=>[f, $(f).value]))); }
export function ensureOpt(sel, v){ if(v && ![...sel.options].some(o=>o.value===v)) sel.add(new Option(v, v)); }
function updRangeFill(r){
  const min = +r.min || 0, max = +r.max || 100, val = +r.value || 0;
  const pct = Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
  r.style.setProperty('--p', pct.toFixed(1) + '%');
}
function gcd(a, b){ a = Math.abs(Math.round(a)) || 1; b = Math.abs(Math.round(b)) || 1; while(b){ [a, b] = [b, a % b]; } return a; }
export function updCanvasUI(){
  const w = +$('w').value || 1024, h = +$('h').value || 1024;
  const g = gcd(w, h), rw = Math.round(w / g), rh = Math.round(h / g);
  const box = $('aspBox');
  box.style.aspectRatio = `${w} / ${h}`;
  box.classList.toggle('tall', h > w);
  $('aspFrame').title = t('studio.form.ratio', {ratio: (rw <= 21 && rh <= 21) ? `${rw}:${rh}` : (w / h).toFixed(2), w, h});
  for(const b of $('sizePresets').querySelectorAll('button[data-w]')){
    b.classList.toggle('on', +b.dataset.w === w && +b.dataset.h === h);
  }
  syncHiresSizePreview();
  syncI2iSizePreview();
  $('allPat').disabled = isXyActive();
  if(isXyActive()){
    syncXySummaryUI();
  } else if(allPatternsOn()){
    // 全パターン生成では何通りになるかは送るときに数える（バッチサイズは使わない）
    $('genMeta').textContent = t('studio.form.patterns', {bc: Math.max(1, +$('bcount').value || 1)});
  } else {
    const bc = Math.max(1, +$('bcount').value || 1), bs = Math.max(1, +$('bsize').value || 1);
    $('genMeta').textContent = bc * bs > 1 ? t('studio.form.images', {bs: bc * bs}) : '';
  }
}
// 全パターン生成が使えて、オンか（XYZ Plot が有効なときは使わない）
export function allPatternsOn(){ return !!$('allPat')?.checked && !isXyActive(); }
export function applyForm(s){
  for(const f of FIELDS) if(s[f]!==undefined && s[f]!==null){
    if($(f).tagName==='SELECT') ensureOpt($(f), s[f]);
    $(f).value = s[f];
  }
  updCanvasUI(); renderChips(); syncPromptHl();
  window.dispatchEvent(new Event('formapplied'));
}
// ステッパー（− / + ボタン & フォーカス中のみマウスホイール微調整）
function stepInput(inp, dir, step){
  const min = inp.min !== '' ? +inp.min : -Infinity;
  const max = inp.max !== '' ? +inp.max : Infinity;
  const cur = parseFloat(inp.value);
  const next = Math.max(min, Math.min(max, (isNaN(cur) ? (isFinite(min) ? min : 0) : cur) + dir * step));
  inp.value = Math.round(next * 100) / 100;
  inp.dispatchEvent(new Event('input', {bubbles: true}));
  if(FIELDS.includes(inp.id)){ updCanvasUI(); save(); }
}

export function initForm() {
  for(const st of document.querySelectorAll('.stepper')){
    const inp = st.querySelector('input');
    const baseStep = parseFloat(st.dataset.step) || parseFloat(inp.step) || 1;
    const fineStep = parseFloat(st.dataset.fine) || baseStep;
    for(const btn of st.querySelectorAll('button[data-d]')){
      btn.onclick = e => stepInput(inp, +btn.dataset.d, e.shiftKey ? fineStep : baseStep);
    }
    inp.addEventListener('input', updCanvasUI);
    inp.addEventListener('wheel', e => {
      if(document.activeElement !== inp) return;
      e.preventDefault();
      stepInput(inp, e.deltaY < 0 ? 1 : -1, e.shiftKey ? fineStep : baseStep);
    }, {passive: false});
  }
  for(const b of $('sizePresets').querySelectorAll('button[data-w]')){
    b.onclick = () => { $('w').value = b.dataset.w; $('h').value = b.dataset.h; updCanvasUI(); save(); };
  }
  window.addEventListener('xychange', updCanvasUI);
  // 全パターン生成のオン・オフは表示の好みとして localStorage だけに置く（消えても困らない）
  $('allPat').checked = !!store.get('allPatterns', false);
  $('allPat').onchange = () => { store.set('allPatterns', $('allPat').checked); updCanvasUI(); };
}
