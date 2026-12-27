import { t } from '../core/i18n.js';
import { $, el, store, toast } from '../core/dom.js';
import { syncMaskButtons, updatePipelineUI } from './i2i-canvas.js';

function defaultAdUnit(idx){
  return {
    enabled: idx === 0,
    model: '',
    prompt: '',
    negative_prompt: '',
    prompt_mode: 'override',
    denoise: 0.4,
    steps: '',
    cfg: '',
    confidence: 0.3,
    max_detections: 4,
    sort_by: 'area',
    mask_dilation: 4,
    mask_blur: 8,
    padding: 32,
    resolution: 768,
    use_sam: false,
    sam_model: 'sam2.1_t.pt',
    sam_mask_threshold: 0,
  };
}
export const adState = (() => {
  const saved = store.get('adetailer', null);
  const units = [0, 1, 2, 3].map(i => ({...defaultAdUnit(i), ...(saved?.units?.[i] || {})}));
  return {
    enabled: !!saved?.enabled,
    keep_before: saved?.keep_before || 'temp',
    activeUnit: 0,
    units,
    models: [],
    samModels: [],
    runtime: {available: true, error: null},
    dirs: [],
  };
})();
function saveAdState(){
  store.set('adetailer', {enabled: adState.enabled, keep_before: adState.keep_before, units: adState.units});
  // 検出プレビューを出している間は、検出に関わる設定が変わったら検出し直す（ad-preview.js）
  document.dispatchEvent(new Event('prism:ad-changed'));
}

export function collectAd(forceEnable = false){
  const active = adState.units.filter(u => u.enabled && u.model);
  if((!adState.enabled && !forceEnable) || !active.length) return null;
  return {
    enabled: true,
    engine: 'hub',
    keep_before: forceEnable ? 'none' : adState.keep_before,
    units: adState.units.map(u => ({
      ...u,
      steps: u.steps === '' || u.steps == null ? null : +u.steps,
      cfg: u.cfg === '' || u.cfg == null ? null : +u.cfg,
    })),
  };
}

// After Detailer サブタブ UI
function renderAdModelsSelect(){
  const sel = $('adUModel');
  const u = adState.units[adState.activeUnit];
  sel.innerHTML = '';
  if(!adState.models.length){
    sel.add(new Option(t('studio.ad.noDetectionModelsFound'), ''));
  } else {
    sel.add(new Option(t('studio.ad.select'), ''));
    for(const m of adState.models){
      sel.add(new Option(`${m.name} (${m.kind}, ${m.size_mb}MB)`, m.name));
    }
  }
  if(u.model && ![...sel.options].some(o => o.value === u.model)){
    sel.add(new Option(t('studio.ad.notFound', {model: u.model}), u.model));
  }
  sel.value = u.model || '';
}

function renderAdSamSelect(){
  const sel = $('adUSamModel');
  const u = adState.units[adState.activeUnit];
  const samOpts = adState.samModels?.length
    ? adState.samModels
    : [
        {name: 'sam2.1_t.pt', label: 'SAM 2.1 Tiny', downloaded: false},
        {name: 'sam2.1_s.pt', label: 'SAM 2.1 Small', downloaded: false},
        {name: 'sam2.1_b.pt', label: 'SAM 2.1 Base', downloaded: false},
      ];
  sel.innerHTML = '';
  for(const sm of samOpts){
    sel.add(new Option(sm.downloaded ? sm.label : t('studio.i2i.downloadsFirstUse', {label: sm.label}), sm.name));
  }
  const want = u.sam_model || 'sam2.1_t.pt';
  if(want && ![...sel.options].some(o => o.value === want)){
    sel.add(new Option(want, want));
  }
  sel.value = want;
}

function syncAdSamThresholdUI(val, fromNum){
  const n = parseFloat(val);
  const v = Number.isFinite(n) ? Math.round(Math.max(-8, Math.min(8, n)) * 100) / 100 : 0;
  $('adUSamThr').value = Math.max(-4, Math.min(4, v));
  if(!fromNum) $('adUSamThrNum').value = v.toFixed(1);
  const p = Math.round(100 / (1 + Math.exp(-v)));
  const probEl = $('adUSamProb');
  probEl.textContent = `${p}%`;
  probEl.title = t('studio.i2i.probabilityLogit', {p, logit: (v >= 0 ? '+' : '') + v.toFixed(1)});
  return v;
}

let lastPromptFoldUnit = -1;

function setAdPromptOpen(open){
  const body = $('adPromptBody');
  const tog = $('adPromptTog');
  if(body) body.hidden = !open;
  if(tog) tog.setAttribute('aria-expanded', String(!!open));
}

function syncAdPromptFold(autoToggle){
  const u = adState.units[adState.activeUnit];
  const hasCustom = !!((u.prompt || '').trim() || (u.negative_prompt || '').trim());
  const st = $('adPromptState');
  if(st){
    if(!hasCustom){
      st.textContent = t('studio.ad.unitPromptUsingMain');
    } else if((u.prompt_mode || 'override') === 'append'){
      st.textContent = t('studio.ad.unitPromptAppend');
    } else {
      st.textContent = t('studio.ad.unitPromptOverride');
    }
    st.classList.toggle('has-custom', hasCustom);
  }
  if(autoToggle) setAdPromptOpen(hasCustom);
}

export function renderAdUnit(){
  $('adEnabled').checked = adState.enabled;
  $('adKeepBefore').value = adState.keep_before;

  for(const b of $('adUnitTabs').querySelectorAll('button')){
    const i = +b.dataset.u;
    const u = adState.units[i];
    b.classList.toggle('on', i === adState.activeUnit);
    b.classList.toggle('active', !!(u.enabled && u.model));
  }

  const idx = adState.activeUnit;
  const u = adState.units[idx];
  $('adUTitle').textContent = t('common.enabled');
  $('adUEn').checked = !!u.enabled;
  renderAdModelsSelect();
  renderAdSamSelect();
  const useSam = !!u.use_sam;
  $('adUSam').checked = useSam;
  $('adUSamModel').hidden = !useSam;
  $('adUSamThrRow').hidden = !useSam;
  syncAdSamThresholdUI(u.sam_mask_threshold ?? 0, false);
  $('adUPromptMode').value = u.prompt_mode || 'override';
  $('adUPos').value = u.prompt || '';
  $('adUNeg').value = u.negative_prompt || '';
  // ユニット切替・初回描画時は入力のあるユニットだけ自動で開く（同ユニット内の他操作では開閉状態を保つ）
  const unitChanged = lastPromptFoldUnit !== idx;
  lastPromptFoldUnit = idx;
  syncAdPromptFold(unitChanged);
  $('adUDenoise').value = u.denoise ?? 0.4;
  $('adUDenoiseNum').value = Number(u.denoise ?? 0.4).toFixed(2);
  $('adUConf').value = u.confidence ?? 0.3;
  $('adUConfNum').value = Number(u.confidence ?? 0.3).toFixed(2);
  $('adURes').value = String(u.resolution ?? 768);
  $('adUMax').value = u.max_detections ?? 4;
  $('adUSort').value = u.sort_by || 'area';
  $('adUDil').value = u.mask_dilation ?? 4;
  $('adUBlur').value = u.mask_blur ?? 8;
  $('adUPad').value = u.padding ?? 32;
  $('adUSteps').value = u.steps ?? '';
  $('adUCfg').value = u.cfg ?? '';

  const warn = $('adWarn');
  const msgs = [];
  if(adState.runtime && !adState.runtime.available){
    msgs.push(adState.runtime.error || t('studio.ad.detectionLibraryUltralyticsIsnT'));
  }
  if(!adState.models.length){
    msgs.push(t('studio.ad.noDetectionModelsPtOnnx'));
  }
  warn.hidden = msgs.length === 0;
  warn.textContent = msgs.join(' / ');

  updatePipelineUI();
  syncMaskButtons();
}

export async function loadAdModels(){
  try{
    const r = await fetch('/api/adetailer/models');
    const j = await r.json();
    adState.models = j.models || [];
    adState.samModels = j.sam_models || [];
    adState.runtime = j.runtime || {available: true, error: null};
    adState.dirs = j.dirs || [];
    // 初回モデル未設定なら face / hand 系を自動プリセット
    if(adState.models.length){
      if(!adState.units[0].model){
        const face = adState.models.find(m => /face/i.test(m.name)) || adState.models[0];
        if(face) adState.units[0].model = face.name;
      }
      if(!adState.units[1].model){
        const hand = adState.models.find(m => /hand/i.test(m.name));
        if(hand) adState.units[1].model = hand.name;
      }
    }
    renderAdUnit();
  }catch{}
}

export function restoreAdParams(list){
  if(!Array.isArray(list) || !list.length) return;
  adState.enabled = true;
  const bySlot = new Map();
  list.forEach((src, i) => {
    if(!src || !src.model) return;
    const slot = (src.unit != null && src.unit >= 1 && src.unit <= adState.units.length) ? (src.unit - 1) : i;
    if(slot >= 0 && slot < adState.units.length) bySlot.set(slot, src);
  });
  adState.units.forEach((u, i) => {
    const src = bySlot.get(i);
    if(src && src.model){
      u.enabled = true;
      u.model = src.model;
      if(src.prompt != null) u.prompt = src.prompt;
      if(src.negative_prompt != null) u.negative_prompt = src.negative_prompt;
      if(src.denoise != null) u.denoise = src.denoise;
      if(src.confidence != null) u.confidence = src.confidence;
      if(src.mask_dilation != null) u.mask_dilation = src.mask_dilation;
      if(src.mask_blur != null) u.mask_blur = src.mask_blur;
      if(src.padding != null) u.padding = src.padding;
      if(src.resolution != null) u.resolution = src.resolution;
      u.use_sam = !!src.use_sam;
      if(src.sam_model) u.sam_model = src.sam_model;
      if(src.sam_mask_threshold != null) u.sam_mask_threshold = src.sam_mask_threshold;
    } else {
      u.enabled = false;
    }
  });
  saveAdState();
  lastPromptFoldUnit = -1;
  renderAdUnit();
}

function bindAdUnitField(id, key, parseFn, eventName = 'input'){
  $(id).addEventListener(eventName, e => {
    const u = adState.units[adState.activeUnit];
    const val = parseFn ? parseFn(e.target) : e.target.value;
    if(val === undefined) return;
    u[key] = val;
    saveAdState();
    if(id === 'adUDenoise') $('adUDenoiseNum').value = Number(u[key]).toFixed(2);
    if(id === 'adUDenoiseNum') $('adUDenoise').value = u[key];
    if(id === 'adUConf') $('adUConfNum').value = Number(u[key]).toFixed(2);
    if(id === 'adUConfNum') $('adUConf').value = u[key];
    if(id === 'adUPromptMode' || id === 'adUPos' || id === 'adUNeg') syncAdPromptFold(false);
    if(id === 'adUEn' || id === 'adUModel') renderAdUnit();
    else updatePipelineUI();
  });
}

export function initAdetailer() {

  for(const b of $('adUnitTabs').querySelectorAll('button')){
    b.onclick = () => { adState.activeUnit = +b.dataset.u; renderAdUnit(); };
  }
  $('adEnabled').onchange = e => { adState.enabled = e.target.checked; saveAdState(); renderAdUnit(); };
  $('adKeepBefore').onchange = e => { adState.keep_before = e.target.value; saveAdState(); };
  $('adRescan').onclick = () => loadAdModels().then(() => toast(t('studio.ad.detectionModelsReloaded'), 1500));
  bindAdUnitField('adUEn', 'enabled', el => el.checked, 'change');
  bindAdUnitField('adUModel', 'model', el => el.value, 'change');
  $('adUSam').addEventListener('change', e => {
    const u = adState.units[adState.activeUnit];
    u.use_sam = e.target.checked;
    saveAdState();
    $('adUSamModel').hidden = !u.use_sam;
    $('adUSamThrRow').hidden = !u.use_sam;
  });
  bindAdUnitField('adUSamModel', 'sam_model', el => el.value, 'change');
  $('adUSamThr').addEventListener('input', e => {
    const u = adState.units[adState.activeUnit];
    u.sam_mask_threshold = syncAdSamThresholdUI(e.target.value, false);
    saveAdState();
  });
  $('adUSamThrNum').addEventListener('input', e => {
    const n = parseFloat(e.target.value);
    if(Number.isNaN(n)) return;
    const u = adState.units[adState.activeUnit];
    u.sam_mask_threshold = syncAdSamThresholdUI(n, true);
    saveAdState();
  });
  $('adUSamThrNum').addEventListener('change', () => {
    const u = adState.units[adState.activeUnit];
    u.sam_mask_threshold = syncAdSamThresholdUI(u.sam_mask_threshold ?? 0, false);
    saveAdState();
  });
  $('adUSamThrLbl').addEventListener('dblclick', () => {
    const u = adState.units[adState.activeUnit];
    u.sam_mask_threshold = syncAdSamThresholdUI(0, false);
    saveAdState();
  });
  $('adPromptTog').onclick = () => setAdPromptOpen($('adPromptBody').hidden);
  bindAdUnitField('adUPromptMode', 'prompt_mode', el => el.value, 'change');
  bindAdUnitField('adUPos', 'prompt');
  bindAdUnitField('adUNeg', 'negative_prompt');
  bindAdUnitField('adUDenoise', 'denoise', el => parseFloat(el.value) || 0.4);
  bindAdUnitField('adUDenoiseNum', 'denoise', el => { const v = parseFloat(el.value); return Number.isNaN(v) ? undefined : Math.round(Math.max(0.01, Math.min(1, v)) * 100) / 100; });
  $('adUDenoiseNum').addEventListener('change', () => { $('adUDenoiseNum').value = Number(adState.units[adState.activeUnit].denoise ?? 0.4).toFixed(2); });
  bindAdUnitField('adUConf', 'confidence', el => parseFloat(el.value) || 0.3);
  bindAdUnitField('adUConfNum', 'confidence', el => { const v = parseFloat(el.value); return Number.isNaN(v) ? undefined : Math.round(Math.max(0.01, Math.min(0.99, v)) * 100) / 100; });
  $('adUConfNum').addEventListener('change', () => { $('adUConfNum').value = Number(adState.units[adState.activeUnit].confidence ?? 0.3).toFixed(2); });
  bindAdUnitField('adURes', 'resolution', el => parseInt(el.value) || 768, 'change');
  bindAdUnitField('adUMax', 'max_detections', el => Math.max(1, parseInt(el.value) || 4));
  bindAdUnitField('adUSort', 'sort_by', el => el.value, 'change');
  bindAdUnitField('adUDil', 'mask_dilation', el => parseInt(el.value) || 0);
  bindAdUnitField('adUBlur', 'mask_blur', el => Math.max(0, parseInt(el.value) || 0));
  bindAdUnitField('adUPad', 'padding', el => Math.max(0, parseInt(el.value) || 0));
  bindAdUnitField('adUSteps', 'steps', el => el.value === '' ? '' : Math.max(1, parseInt(el.value) || 1));
  bindAdUnitField('adUCfg', 'cfg', el => el.value === '' ? '' : parseFloat(el.value));
}
