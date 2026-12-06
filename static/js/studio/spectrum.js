import { t } from '../core/i18n.js';
import { $, el, store } from '../core/dom.js';
import { appState } from '../core/state.js';

// ======================================================================
// Spectrum（モデルの出力を予測して一部のステップの計算を省く高速化）
// 設定はプロファイルごとに持つ（SDXL と Anima などで向く warmup が違うため）
// サーバー側の形と範囲は hub/spectrum.py と揃えている
// ======================================================================
const DEFAULTS = {w: 0.3, m: 3, lam: 0.1, window_size: 2, flex_window: 0.25, warmup_steps: 6, stop: 0.9};
// DiT 系（Anima など）は最初のステップが大事なので warmup を多めにする
const DIT_WARMUP = 9;
// [キー, 最小, 最大, 刻み]
const FIELDS = [
  ['w', 0, 1, 0.05],
  ['m', 1, 8, 1],
  ['lam', 0, 2, 0.05],
  ['window_size', 1, 10, 1],
  ['flex_window', 0, 2, 0.05],
  ['warmup_steps', 0, 20, 1],
  ['stop', 0, 1, 0.05],
];
const INT_KEYS = new Set(['m', 'window_size', 'warmup_steps']);
// 1ステップに何度もモデルを呼ぶサンプラー。Spectrum はその1回ずつを1ステップと数えるため、絵が崩れやすい
const MULTI_EVAL = /^(heun|heunpp2|dpm_2|dpm_2_ancestral|dpmpp_2s_ancestral.*|dpmpp_sde.*|dpm_fast|dpm_adaptive|exp_heun.*|seeds_.*|sa_solver_pece|restart)$/;

const saved = store.get('spectrum', null);
const spState = {open: false, profiles: {}, ...(saved && typeof saved === 'object' ? saved : {})};
let avail = {available: null, backend: ''};

function save(){ store.set('spectrum', spState); }

function profDefaults(pid){
  const prof = (appState.profList || []).find(x => x.id === pid);
  const dit = prof && prof.comfy_workflow && prof.comfy_workflow !== 'txt2img';
  return {enabled: false, ...DEFAULTS, ...(dit ? {warmup_steps: DIT_WARMUP} : {})};
}
function cur(){
  const pid = appState.curProfile || '_';
  const d = profDefaults(pid);
  const s = spState.profiles[pid];
  return spState.profiles[pid] = {...d, ...(s && typeof s === 'object' ? s : {})};
}
function clampVal(key, v){
  const f = FIELDS.find(x => x[0] === key);
  let n = INT_KEYS.has(key) ? parseInt(v, 10) : parseFloat(v);
  if(Number.isNaN(n)) n = DEFAULTS[key];
  n = Math.max(f[1], Math.min(f[2], n));
  return INT_KEYS.has(key) ? n : Math.round(n * 100) / 100;
}

function syncWarn(){
  const w = $('spWarn'); if(!w) return;
  const smp = $('sampler')?.value || '';
  let msg = '';
  if(MULTI_EVAL.test(smp)) msg = t('studio.spectrum.warnMultiEval', {smp});
  else if(/ancestral/.test(smp)) msg = t('studio.spectrum.warnAncestral', {smp});
  const steps = parseInt($('steps')?.value, 10) || 0;
  const s = cur();
  const minSteps = Math.max(10, s.warmup_steps + 3);
  if(steps && steps < minSteps) msg = (msg ? msg + ' ' : '') + t('studio.spectrum.warnFewSteps', {n: minSteps});
  w.textContent = msg;
  w.hidden = !msg || !s.enabled;
}

export function syncSpectrumUI(){
  const s = cur();
  const usable = avail.available !== false;
  if($('spEnabled')){ $('spEnabled').checked = !!s.enabled; $('spEnabled').disabled = !usable; }
  if($('spSec')) $('spSec').classList.toggle('enabled', !!s.enabled && usable);
  if($('spBody')) $('spBody').hidden = !spState.open;
  if($('spToggle')){
    $('spToggle').setAttribute('aria-expanded', String(!!spState.open));
    $('spToggle').textContent = spState.open ? '▾' : '▸';
  }
  for(const [k] of FIELDS){ const inp = $('sp_' + k); if(inp) inp.value = s[k]; }
  const pv = $('spPreview');
  if(pv){
    pv.textContent = usable ? t('studio.spectrum.preview', {warmup: s.warmup_steps, stop: Math.round(s.stop * 100)}) : t('studio.spectrum.unavailableShort');
    pv.classList.toggle('on', !!s.enabled && usable);
  }
  const note = $('spNote');
  if(note){
    note.innerHTML = '';
    if(!usable){
      if(avail.backend === 'forge') note.textContent = t('studio.spectrum.forgeMissing');
      else {
        note.append(t('studio.spectrum.comfyMissing') + ' ');
        const a = el('a', null, avail.install_url || 'ComfyUI-Spectrum-sdxl');
        a.href = avail.install_url || '#'; a.target = '_blank'; a.rel = 'noopener';
        note.append(a);
      }
    }
    note.hidden = usable;
  }
  syncWarn();
}

// /api/options の spectrum（{available, install_url}）を受け取る
export function setSpectrumAvailability(spec, backend){
  avail = {available: spec ? !!spec.available : false, install_url: spec?.install_url || '', backend: backend || ''};
  syncSpectrumUI();
}

export function collectSpectrum(){
  const s = cur();
  if(!s.enabled || avail.available === false) return null;
  const out = {enabled: true};
  for(const [k] of FIELDS) out[k] = s[k];
  return out;
}

// 画像の設定から戻す（spectrum が無い画像なら OFF にする）
export function restoreSpectrumParams(sp){
  const s = cur();
  if(!sp || typeof sp !== 'object'){
    if(!s.enabled) return false;
    s.enabled = false; save(); syncSpectrumUI();
    return false;
  }
  s.enabled = true;
  for(const [k] of FIELDS) if(sp[k] != null) s[k] = clampVal(k, sp[k]);
  save(); syncSpectrumUI();
  return true;
}

export function initSpectrum(){
  const grid = $('spGrid');
  if(grid && !grid.childElementCount){
    for(const [k, lo, hi, step] of FIELDS){
      const f = el('div', 'f sp-f');
      // 名前は Forge・ComfyUI・説明書と同じ英語のまま出し、意味を小さく添える（見比べたときにどれがどれか分かるように）
      const lab = el('label', 'sp-lab');
      lab.append(el('span', 'sp-key', k === 'stop' ? 'stop_caching_step' : k), el('span', 'sp-sub', t('studio.spectrum.f_' + k)));
      lab.htmlFor = 'sp_' + k;
      lab.title = t('studio.spectrum.h_' + k);
      const inp = el('input');
      Object.assign(inp, {id: 'sp_' + k, type: 'number', min: lo, max: hi, step, title: t('studio.spectrum.h_' + k)});
      inp.addEventListener('change', () => {
        const s = cur(); s[k] = clampVal(k, inp.value); save(); syncSpectrumUI();
      });
      f.append(lab, inp); grid.append(f);
    }
  }
  $('spEnabled')?.addEventListener('change', e => { cur().enabled = e.target.checked; save(); syncSpectrumUI(); });
  $('spToggle')?.addEventListener('click', () => { spState.open = !spState.open; save(); syncSpectrumUI(); });
  $('spHead')?.addEventListener('click', e => {
    if(e.target.closest('label, button, input')) return;
    spState.open = !spState.open; save(); syncSpectrumUI();
  });
  $('spReset')?.addEventListener('click', () => {
    const pid = appState.curProfile || '_';
    const enabled = cur().enabled;
    spState.profiles[pid] = {...profDefaults(pid), enabled};
    save(); syncSpectrumUI();
  });
  for(const id of ['sampler', 'steps']) $(id)?.addEventListener('change', syncWarn);
  $('steps')?.addEventListener('input', syncWarn);
  window.addEventListener('formapplied', syncWarn);
  syncSpectrumUI();
}
