import { t } from '../core/i18n.js';
import { $, el, store } from '../core/dom.js';
import { appState } from '../core/state.js';

// ======================================================================
// Spectrum（モデルの出力を予測して一部のステップの計算を省く高速化）
// 設定はプロファイルごとに持つ（SDXL と Anima などで向く warmup が違うため）
// サーバー側の形と範囲は spectrum.py と揃えている
// ======================================================================
const DEFAULTS = {w: 0.3, m: 3, lam: 0.1, window_size: 2, flex_window: 0.25, warmup_steps: 6, stop: 0.9};
// DiT 系（Anima など）は最初のステップが大事なので warmup を多めにする
const DIT_WARMUP = 9;
// プリセット（window_size は安全圏の 2 固定、warmup_steps / flex_window / stop で強度を変える）
const PRESET_IDS = ['quality', 'balanced', 'fast'];
const PRESET_I18N = {
  quality: 'studio.spectrum.presetQuality',
  balanced: 'studio.spectrum.presetBalanced',
  fast: 'studio.spectrum.presetFast',
};
// [キー, 最小, 最大, 刻み]。よく調整するスケジュール系を先頭に置く
const FIELDS = [
  ['warmup_steps', 0, 20, 1],
  ['window_size', 1, 10, 1],
  ['flex_window', 0, 2, 0.05],
  ['stop', 0, 1, 0.05],
  ['w', 0, 1, 0.05],
  ['m', 1, 8, 1],
  ['lam', 0, 2, 0.05],
];
// 各パラメータがステップバーのどの区間・役割に効くか（色分け・ホバー強調用）
const FIELD_ROLE = {
  warmup_steps: 'warmup',
  window_size: 'real',
  flex_window: 'real',
  stop: 'tail',
  w: 'pred',
  m: 'pred',
  lam: 'pred',
};
const INT_KEYS = new Set(['m', 'window_size', 'warmup_steps']);
// 1ステップに何度もモデルを呼ぶサンプラー。Spectrum はその1回ずつを1ステップと数えるため、絵が崩れやすい
const MULTI_EVAL = /^(heun|heunpp2|dpm_2|dpm_2_ancestral|dpmpp_2s_ancestral.*|dpmpp_sde.*|dpm_fast|dpm_adaptive|exp_heun.*|seeds_.*|sa_solver_pece|restart)$/;

const saved = store.get('spectrum', null);
const spState = {open: false, advOpen: false, profiles: {}, ...(saved && typeof saved === 'object' ? saved : {})};
// available: true＝使える / false＝入っていない / null＝確かめられなかった（バックエンドの応答なしなど）
// loaded: /api/options の結果を一度でも受け取ったか（受け取る前は使える扱いで表示する）
let avail = {available: null, backend: '', loaded: false};
let recheckFn = null; // 「再取得」ボタンで呼ぶ（models.js の loadOptions）
let rechecking = false; // 再取得の途中か（ボタンは syncSpectrumUI のたびに作り直すので、ここで持つ）
let liveProg = null; // 生成中の 1 段目進捗 {value, max}（未実行時は null）

function save(){ store.set('spectrum', spState); }

function isDitProfile(pid){
  const prof = (appState.profList || []).find(x => x.id === pid);
  return !!(prof && prof.comfy_workflow && prof.comfy_workflow !== 'txt2img');
}
function presetValues(id, pid){
  const dit = isDitProfile(pid);
  if(id === 'quality') return {...DEFAULTS, warmup_steps: dit ? 11 : 8, window_size: 2, flex_window: 0, stop: 0.85};
  if(id === 'fast'){
    // ComfyUI のノードは予測のステップでも間隔を伸ばすので、Forge と同じ値だと後半に予測が 7〜8 回続いて崩れる。
    // ComfyUI は伸びと範囲を控えめにする（28 ステップで本計算 13 回。Forge は同じく 13 回）
    if(isComfyBackend()) return {...DEFAULTS, warmup_steps: dit ? 7 : 5, window_size: 2, flex_window: 0.35, stop: 0.85};
    return {...DEFAULTS, warmup_steps: dit ? 7 : 5, window_size: 2, flex_window: 0.5, stop: 0.95};
  }
  return {...DEFAULTS, warmup_steps: dit ? DIT_WARMUP : DEFAULTS.warmup_steps};
}
function profDefaults(pid){
  return {enabled: false, preset: 'balanced', ...presetValues('balanced', pid)};
}
function cur(){
  const pid = appState.curProfile || '_';
  const raw = spState.profiles[pid];
  const base = raw && typeof raw === 'object' ? raw : profDefaults(pid);
  // プリセット選択中（ボタンで選んだ状態）だけ現在のバックエンド用の値に追従する。
  // 手動変更・PNG Info 復元・旧データ（preset 未設定）は数値を勝手に書き換えない
  // 'custom' は自分で調整中（カスタムを押した・数値を変えた・画像から戻した）。旧データの未設定は null
  const preset = PRESET_IDS.includes(base.preset) || base.preset === 'custom' ? base.preset : null;
  const s = {...profDefaults(pid), ...base, preset};
  if(PRESET_IDS.includes(preset)) Object.assign(s, presetValues(preset, pid));
  return spState.profiles[pid] = s;
}
function matchPreset(s, pid){
  for(const id of PRESET_IDS){
    const p = presetValues(id, pid);
    if(FIELDS.every(([k]) => Math.abs((s[k] ?? 0) - p[k]) < 1e-6)) return id;
  }
  return null;
}
function clampVal(key, v){
  const f = FIELDS.find(x => x[0] === key);
  let n = INT_KEYS.has(key) ? parseInt(v, 10) : parseFloat(v);
  if(Number.isNaN(n)) n = DEFAULTS[key];
  n = Math.max(f[1], Math.min(f[2], n));
  return INT_KEYS.has(key) ? n : Math.round(n * 100) / 100;
}

// 使えると分かっているか。入っていない・確かめられなかったときは使えない扱いにする
function isUsable(){
  return !avail.loaded || avail.available === true;
}
function isUnknown(){
  return avail.loaded && avail.available === null;
}

function isComfyBackend(){
  return (avail.backend || appState.curBackend) === 'comfy';
}

// 現在のステップ数とパラメータから、各ステップの役割（warmup / real / pred / tail）を概算する
// flex_window を伸ばすタイミングはバックエンドで異なる:
// - Forge: 本計算したステップのたびに伸ばす
// - ComfyUI: warmup 後〜stop 未満は予測ステップでも毎回伸ばす
function simulateSteps(s, steps){
  const comfy = isComfyBackend();
  const minSteps = comfy ? Math.max(10, s.warmup_steps + 3) : s.warmup_steps + 3;
  if(steps < minSteps) return {skipped: true, list: Array(steps).fill('real'), real: steps};
  // 区切り：Forge は切り捨て、ComfyUI は四捨五入（上限 100。spectrum.py と揃える）
  const stopStep = comfy ? Math.max(1, Math.min(100, Math.round(steps * s.stop))) : Math.trunc(steps * s.stop);
  const list = [];
  let lastReal = -1;
  let curWin = Math.max(1, s.window_size);
  let real = 0;
  for(let i = 0; i < steps; i++){
    let kind;
    let isReal;
    if(i < s.warmup_steps){
      kind = 'warmup'; isReal = true;
    }else if(i >= stopStep){
      kind = 'tail'; isReal = true;
    }else{
      // ComfyUI は準備（m + 2 回の本計算）が整うまで必ず計算し、間隔で割り切れたときだけ計算する
      const ready = !comfy || real >= Math.min(100, s.m + 2);
      const stepWin = Math.max(1, Math.floor(curWin));
      isReal = !ready || lastReal < 0 || (i - lastReal) % stepWin === 0;
      kind = isReal ? 'real' : 'pred';
      if(comfy || isReal) curWin += s.flex_window;
    }
    if(isReal){ lastReal = i; real++; }
    list.push(kind);
  }
  return {skipped: false, list, real};
}

function applyLiveProg(){
  const bar = $('spVizBar');
  if(!bar) return;
  const cells = bar.children;
  const len = cells.length;
  if(!liveProg || !len || liveProg.max <= 0){
    bar.classList.remove('live');
    for(const c of cells) c.classList.remove('done', 'now');
    return;
  }
  bar.classList.add('live');
  const done = liveProg.max === len
    ? Math.max(0, Math.min(len, liveProg.value))
    : Math.max(0, Math.min(len, Math.floor((liveProg.value / liveProg.max) * len)));
  const nowIdx = done < len ? done : -1;
  for(let i = 0; i < len; i++){
    cells[i].classList.toggle('done', i < done);
    cells[i].classList.toggle('now', i === nowIdx);
  }
}

export function setSpectrumProgress(value, max){
  if(value == null || !max || max <= 0) liveProg = null;
  else liveProg = {value: Number(value) || 0, max: Number(max) || 0};
  applyLiveProg();
}

function syncViz(){
  const box = $('spViz'), sum = $('spVizSum'), bar = $('spVizBar');
  if(!box || !sum || !bar) return;
  const steps = parseInt($('steps')?.value, 10) || 0;
  if(steps <= 0){ box.hidden = true; return; }
  box.hidden = false;
  const s = cur();
  const sim = simulateSteps(s, steps);
  if(sim.skipped){
    sum.textContent = t('studio.spectrum.vizSkipped', {steps});
  }else{
    const speed = (steps / Math.max(1, sim.real)).toFixed(1);
    sum.textContent = t('studio.spectrum.vizSummary', {steps, real: sim.real, speed});
  }
  bar.classList.toggle('dense', steps >= 50);
  bar.replaceChildren(...sim.list.map(kind => el('span', kind)));
  applyLiveProg();
}

function syncWarn(){
  const w = $('spWarn'); if(!w) return;
  const smp = $('sampler')?.value || '';
  let msg = '';
  if(MULTI_EVAL.test(smp)) msg = t('studio.spectrum.warnMultiEval', {smp});
  else if(/ancestral/.test(smp)) msg = t('studio.spectrum.warnAncestral', {smp});
  const steps = parseInt($('steps')?.value, 10) || 0;
  const s = cur();
  const minSteps = isComfyBackend() ? Math.max(10, s.warmup_steps + 3) : s.warmup_steps + 3;
  if(steps && steps < minSteps) msg = (msg ? msg + ' ' : '') + t('studio.spectrum.warnFewSteps', {n: minSteps});
  w.textContent = msg;
  w.hidden = !msg || !s.enabled;
  syncViz();
}

export function syncSpectrumUI(){
  const pid = appState.curProfile || '_';
  const s = cur();
  const usable = isUsable();
  const unknown = isUnknown();
  const preset = s.preset === 'custom' ? null : (s.preset || matchPreset(s, pid));
  if($('spEnabled')){ $('spEnabled').checked = !!s.enabled; $('spEnabled').disabled = !usable; }
  if($('spSec')) $('spSec').classList.toggle('enabled', !!s.enabled && usable);
  if($('spBody')) $('spBody').hidden = !spState.open;
  if($('spToggle')){
    $('spToggle').setAttribute('aria-expanded', String(!!spState.open));
    $('spToggle').textContent = spState.open ? '▾' : '▸';
  }
  if($('spAdvBody')) $('spAdvBody').hidden = !spState.advOpen;
  if($('spAdvTog')) $('spAdvTog').setAttribute('aria-expanded', String(!!spState.advOpen));
  for(const btn of document.querySelectorAll('#spPresets button[data-p]')){
    btn.classList.toggle('on', btn.dataset.p === (preset || 'custom'));
  }
  // プリセット選択中は中身を見せるだけ（値はバックエンド・プロファイルで自動で変わるため）。変えるときはカスタムを選ぶ
  const locked = !!preset;
  for(const [k] of FIELDS){
    const inp = $('sp_' + k); if(!inp) continue;
    inp.value = s[k];
    inp.readOnly = locked;
    inp.classList.toggle('locked', locked);
    inp.title = locked ? t('studio.spectrum.lockedHint') : t('studio.spectrum.h_' + k);
  }
  if($('spReset')) $('spReset').hidden = locked;
  const pv = $('spPreview');
  if(pv){
    pv.textContent = usable ? t(preset ? PRESET_I18N[preset] : 'studio.spectrum.presetCustom')
      : t(unknown ? 'studio.spectrum.uncheckedShort' : 'studio.spectrum.unavailableShort');
    pv.classList.toggle('on', !!s.enabled && usable);
  }
  const note = $('spNote');
  if(note){
    note.innerHTML = '';
    if(unknown){
      // 入っているかどうか確かめられなかった。F5 と同じく選択肢を読み直せるようにする
      note.append(t('studio.spectrum.checkFailed') + ' ');
      const b = el('button', 'sp-recheck', t('studio.spectrum.recheck'));
      b.type = 'button';
      b.disabled = rechecking;
      b.addEventListener('click', async () => {
        if(!recheckFn || rechecking) return;
        rechecking = true; syncSpectrumUI();
        try{ await recheckFn(); }finally{ rechecking = false; syncSpectrumUI(); }
      });
      note.append(b);
    }else if(!usable){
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

// /api/options の spectrum（{available, install_url}）を受け取る。
// available が null（サーバーが確かめられなかった）や、options 自体が取れなかった（spec なし）ときは「確かめられなかった」にする
// recheck は「再取得」ボタンで呼ぶ関数
export function setSpectrumAvailability(spec, backend, recheck){
  const a = spec && typeof spec.available === 'boolean' ? spec.available : null;
  avail = {available: a, install_url: spec?.install_url || '', backend: backend || '', loaded: true};
  if(recheck) recheckFn = recheck;
  syncSpectrumUI();
}

export function collectSpectrum(){
  const s = cur();
  if(!s.enabled || !isUsable()) return null;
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
  // 画像から戻した具体的な数値なので、バックエンド切替で勝手に書き換わらないよう固定する
  s.preset = 'custom';
  for(const [k] of FIELDS) if(sp[k] != null) s[k] = clampVal(k, sp[k]);
  save(); syncSpectrumUI();
  return true;
}

export function initSpectrum(){
  const grid = $('spGrid');
  if(grid && !grid.childElementCount){
    let hoverRole = '';
    let focusRole = '';
    const applyHl = () => {
      const bar = $('spVizBar');
      if(!bar) return;
      const role = hoverRole || focusRole;
      if(role) bar.dataset.hl = role;
      else delete bar.dataset.hl;
    };
    for(const [k, lo, hi, step] of FIELDS){
      const role = FIELD_ROLE[k];
      const f = el('div', 'f sp-f');
      // 上に日本語の意味（バーと対応する色ドット付き）、下に Forge・ComfyUI と同じ英語パラメータ名を小さく添える
      const lab = el('label', 'sp-lab');
      const sub = el('span', 'sp-sub');
      if(role) sub.append(el('i', 'sp-dot ' + role));
      sub.append(el('span', 'sp-sub-txt', t('studio.spectrum.f_' + k)));
      lab.append(sub, el('span', 'sp-key', k === 'stop' ? 'stop_caching_step' : k));
      lab.htmlFor = 'sp_' + k;
      lab.title = t('studio.spectrum.h_' + k);
      const inp = el('input');
      Object.assign(inp, {id: 'sp_' + k, type: 'number', min: lo, max: hi, step, title: t('studio.spectrum.h_' + k)});
      inp.addEventListener('change', () => {
        if(inp.readOnly) return;  // プリセット選択中は変えない
        const s = cur(); s[k] = clampVal(k, inp.value); s.preset = 'custom'; save(); syncSpectrumUI();
      });
      if(role){
        f.addEventListener('mouseenter', () => { hoverRole = role; applyHl(); });
        f.addEventListener('mouseleave', () => { if(hoverRole === role){ hoverRole = ''; applyHl(); } });
        inp.addEventListener('focus', () => { focusRole = role; applyHl(); });
        inp.addEventListener('blur', () => { if(focusRole === role){ focusRole = ''; applyHl(); } });
      }
      f.append(lab, inp); grid.append(f);
    }
  }
  $('spEnabled')?.addEventListener('change', e => { cur().enabled = e.target.checked; save(); syncSpectrumUI(); });
  $('spToggle')?.addEventListener('click', () => { spState.open = !spState.open; save(); syncSpectrumUI(); });
  $('spHead')?.addEventListener('click', e => {
    if(e.target.closest('label, button, input')) return;
    spState.open = !spState.open; save(); syncSpectrumUI();
  });
  $('spAdvTog')?.addEventListener('click', () => { spState.advOpen = !spState.advOpen; save(); syncSpectrumUI(); });
  for(const btn of document.querySelectorAll('#spPresets button[data-p]')){
    btn.addEventListener('click', () => {
      const pid = appState.curProfile || '_';
      const enabled = cur().enabled;
      const preset = btn.dataset.p;
      if(preset === 'custom'){
        // 今の値を引き継いで自分で調整する。数値を触れるように詳細設定を開く
        const s = cur(); s.preset = 'custom'; spState.advOpen = true;
      }else{
        spState.profiles[pid] = {enabled, preset, ...presetValues(preset, pid)};
      }
      save(); syncSpectrumUI();
    });
  }
  $('spReset')?.addEventListener('click', () => {
    const pid = appState.curProfile || '_';
    const enabled = cur().enabled;
    // カスタムのまま、標準の値から調整し直す
    spState.profiles[pid] = {...profDefaults(pid), enabled, preset: 'custom'};
    save(); syncSpectrumUI();
  });
  for(const id of ['sampler', 'steps']) $(id)?.addEventListener('change', syncWarn);
  $('steps')?.addEventListener('input', syncWarn);
  window.addEventListener('formapplied', syncWarn);
  syncSpectrumUI();
}
