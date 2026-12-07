import { t } from '../core/i18n.js';
import { $, store } from '../core/dom.js';
import { appState } from '../core/state.js';
import { cvOpen } from '../views/downloads.js';
import { setMode } from '../views/sozai.js';
import { genMode, i2iImageInfo, syncInpaintStageUI, syncTargetDims } from './i2i-canvas.js';
import { hideXyStage } from './xyplot.js';

// ======================================================================
// Outpaint（入力画像の外側に描き足す）: 中央の枠をドラッグして、上下左右に広げる幅を決める
// 実際の広げ方・マスクはサーバー（outpaint.py）が作る。ここの丸めは見た目用で、最後はサーバーが整える
// ======================================================================
const SIDES = ['left', 'top', 'right', 'bottom'];
const STEP = 8;          // Shift を押しながらのときの刻み
const SNAP = 64;         // ふだんのドラッグの刻み
const QUICK = 256;       // ボタンで足す量
const MAX_PAD = 2048;    // 1辺に足せる幅（outpaint.py の MAX_PAD）
const MAX_SIDE = 4096;   // 仕上がりの1辺（outpaint.py の MAX_SIDE）
const INPUT_ID = {left: 'opLeft', top: 'opTop', right: 'opRight', bottom: 'opBottom'};

const saved = store.get('outpaint', {}) || {};
const op = {
  pads: {left: 0, top: 0, right: 0, bottom: 0},
  denoise: clampNum(saved.denoise, 0.01, 1, 1),
  overlap: clampNum(saved.overlap, 0, 256, 32),
  gradual: !!saved.gradual,   // 段階的に広げる（参考画像方式のときだけ効く）
  view: 'edit',     // 'edit'（枠を編集）| 'result'（生成結果）
  drag: null,       // ドラッグ中の {side, startX, startY, startPad, scale, anchor}
  scale: 1,         // 最後に描いたときの倍率（画面の px / 画像の px）
  editDirty: false, // 未送信の枠変更があるか（前のジョブ結果で書き換えないため）
};

function clampNum(v, lo, hi, d){
  const n = parseFloat(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d;
}
function saveOpts(){ store.set('outpaint', {denoise: op.denoise, overlap: op.overlap, gradual: op.gradual}); }

export const isOutpaintActive = () => genMode === 'outpaint';
// 枠を編集している間（生成結果の比較表示やズームを出さない）
export const isOutpaintEditing = () => isOutpaintActive() && op.view === 'edit';
export const hasOutpaintPads = () => SIDES.some(k => op.pads[k] > 0);
export const hasUnsentOutpaintEdit = () => isOutpaintEditing() && op.editDirty && hasOutpaintPads();
export function clearOutpaintEditDirty(){ op.editDirty = false; }

function notifyOutpaintDraftChange(){
  window.dispatchEvent(new Event('i2idraftchange'));
}

export function getOutpaintDraft(){
  if(!hasOutpaintPads()) return null;
  return {pads: {...op.pads}, editDirty: !!op.editDirty};
}

export function restoreOutpaintDraft(draft){
  endDrag();
  if(draft?.pads){
    for(const side of SIDES){
      const raw = +draft.pads[side] || 0;
      op.pads[side] = Math.max(0, Math.min(MAX_PAD, Math.round(raw / STEP) * STEP));
    }
    const info = i2iImageInfo();
    if(info.width > 0 && info.height > 0) fitAll();
    op.editDirty = !!draft.editDirty && hasOutpaintPads();
  } else {
    for(const side of SIDES) op.pads[side] = 0;
    op.editDirty = false;
  }
}

export function collectOutpaint(){
  return {
    denoise: op.denoise,
    outpaint: {...op.pads},
    outpaint_overlap: op.overlap,
    outpaint_gradual: op.gradual,
  };
}

// 1辺の幅を、反対側の辺と元の画像の大きさを見て収める
function clampPad(side, v){
  const info = i2iImageInfo();
  const horiz = side === 'left' || side === 'right';
  const other = op.pads[{left: 'right', right: 'left', top: 'bottom', bottom: 'top'}[side]];
  const size = (horiz ? info.width : info.height) || 0;
  const room = Math.max(0, MAX_SIDE - size - other);
  const n = Number.isFinite(+v) ? Math.round(+v / STEP) * STEP : 0;
  return Math.max(0, Math.min(Math.floor(MAX_PAD / STEP) * STEP, Math.floor(room / STEP) * STEP, n));
}
function setPad(side, v){
  op.pads[side] = clampPad(side, v);
}
// 左右（上下）を合わせて収める。足りないときは両側を比率を保って削る（片側だけ消えないように）
function fitPair(a, b, size){
  let pa = op.pads[a], pb = op.pads[b];
  const room = Math.max(0, MAX_SIDE - (size || 0));
  if(pa + pb > room){
    const na = Math.floor(room * pa / (pa + pb) / STEP) * STEP;
    pb = Math.floor((room - na) / STEP) * STEP;
    pa = na;
  }
  op.pads[a] = Math.min(pa, MAX_PAD);
  op.pads[b] = Math.min(pb, MAX_PAD);
}
function fitAll(){
  const info = i2iImageInfo();
  fitPair('left', 'right', info.width);
  fitPair('top', 'bottom', info.height);
}

// サーバー（outpaint.py の normalize_pads）が実際に使う幅。元の大きさが 8 の倍数でないとき、広げる辺に端数が足される
function serverPads(){
  const info = i2iImageInfo();
  const p = {...op.pads};
  for(const [a, b, size] of [['left', 'right', info.width || 0], ['top', 'bottom', info.height || 0]]){
    const pa = p[a], pb = p[b];
    if(!(pa || pb)) continue;
    const rem = (size + pa + pb) % STEP;
    if(!rem) continue;
    const side = pb ? b : a;
    let extra = STEP - rem;
    if(size + pa + pb + extra > MAX_SIDE || p[side] + extra > MAX_PAD) extra = -rem;
    p[side] = Math.max(0, p[side] + extra);
  }
  return p;
}

function resultSize(pads = op.pads){
  const info = i2iImageInfo();
  return [info.width + pads.left + pads.right, info.height + pads.top + pads.bottom];
}

// ---------- どの方式で描くか（Forge＋Anima なら参考画像方式） ----------
let methodKey = null;    // 案内を出している「バックエンド|プロファイル」
let methodInfo = null;   // /api/outpaint/method の結果
let methodSeq = 0;       // 最後に頼んだ問い合わせの番号（遅れて返った古い答えを捨てる）
let refreshing = 0;      // LoRA 一覧を読み直させている問い合わせの番号（その答えを待つ）

// 方式を調べ直す。refresh は LoRA を入れた・消したあと（サーバーに LoRA 一覧を読み直させる。重いのでそのときだけ）
export async function refreshOutpaintMethod({refresh = false} = {}){
  const backend = appState.curBackend, profile = appState.curProfile;
  if(!backend || !profile) return;
  const key = `${backend}|${profile}`;
  if(key !== methodKey){ methodKey = key; methodInfo = null; renderMethod(); }   // 切り替えた直後は前の案内を消す
  else if(!refresh && refreshing) return;   // 読み直しの答えを待っている間は、ふだんの問い合わせはしない
  const seq = ++methodSeq;
  if(refresh) refreshing = seq;
  let info = null;
  try{
    const q = new URLSearchParams({backend, profile});
    if(refresh) q.set('refresh', '1');
    const r = await fetch('/api/outpaint/method?' + q);
    if(r.ok) info = await r.json();
  }catch{ /* 案内が出ないだけ */ }
  if(refreshing === seq) refreshing = 0;
  if(seq !== methodSeq) return;   // あとから別の問い合わせをした
  methodInfo = info;
  renderMethod();
}

function renderMethod(){
  const box = $('opMethod'), dlBtn = $('opLoraDl');
  const m = methodInfo;
  const ref = m?.method === 'reference';
  box.hidden = !m || (!ref && !m.lora_missing);   // ふつうの方式しかないときは何も出さない
  box.classList.toggle('warn', !!m?.lora_missing);
  $('opMethodTxt').textContent = ref ? t('studio.outpaint.methodRef') : (m?.lora_missing ? t('studio.outpaint.loraMissing') : '');
  dlBtn.hidden = !m?.lora_missing;
  $('opDenoiseRow').hidden = ref;   // 参考画像方式は全部描き直すので、描き直しの強さは使わない
  $('opGradualRow').hidden = !ref;  // 段階的に広げるのは参考画像方式だけ
  renderGradualSteps();
}

// 段階的に広げるときの回数（outpaint.py の plan_gradual と同じ決め方）
const GRADUAL_RATIO = 0.25, GRADUAL_MIN = 64;
function gradualSteps(){
  const info = i2iImageInfo();
  let w = info.width || 0, h = info.height || 0;
  if(!w || !h) return 0;
  const rem = serverPads();
  let n = 0;
  while(SIDES.some(k => rem[k] > 0) && n < 100){
    const limX = Math.max(GRADUAL_MIN, Math.floor(Math.floor(w * GRADUAL_RATIO) / STEP) * STEP);
    const limY = Math.max(GRADUAL_MIN, Math.floor(Math.floor(h * GRADUAL_RATIO) / STEP) * STEP);
    const take = {};
    for(const k of SIDES){
      const lim = (k === 'left' || k === 'right') ? limX : limY;
      let v = Math.min(rem[k], lim);
      if(rem[k] - v < GRADUAL_MIN) v = rem[k];
      take[k] = v; rem[k] -= v;
    }
    w += take.left + take.right; h += take.top + take.bottom; n++;
  }
  return n;
}
function renderGradualSteps(){
  const n = gradualSteps();
  $('opGradualSteps').textContent = op.gradual && n > 1 ? t('studio.outpaint.gradualSteps', {n}) : '';
}

// ---------- 表示 ----------
export function setOutpaintView(v){
  endDrag();
  op.view = v === 'result' ? 'result' : 'edit';
  syncInpaintStageUI();   // 生成結果の表示（#view など）を戻してから、枠の表示を重ねる
}

// 生成結果が届いたら結果の表示に切り替える（stage.js の showImage から呼ぶ）
export function onOutpaintResultShown(){
  if(isOutpaintActive() && op.view === 'edit') setOutpaintView('result');
}

// Outpaint に切り替えたときは枠の編集から始める（setGenMode から呼ぶ。表示の更新は呼び出し側で行う）
export function resetOutpaintView(){
  endDrag();
  op.view = 'edit';
  refreshOutpaintMethod();
}

export function syncOutpaintUI(){
  const active = isOutpaintActive();
  $('opBar').hidden = !active;
  $('opFields').hidden = !active;
  const editing = active && op.view === 'edit';
  if(!editing) endDrag();
  $('opViewEdit').classList.toggle('on', editing);
  $('opViewRes').classList.toggle('on', active && !editing);
  for(const id of ['opHintSep', 'opHint']) $(id).hidden = !editing;
  $('opStage').hidden = !editing;
  if(editing){
    for(const id of ['view', 'viewMaskOv', 'cmpView', 'bGrid', 'stageEmpty', 'baBar']) $(id).hidden = true;
    if(!$('xyStage').hidden) hideXyStage(true);   // XYZ の表は「戻る」で開き直せるようにしておく
  }
  if(active) renderOutpaint();
}

function renderOutpaint(){
  const info = i2iImageInfo();
  const hasImg = !!info.url;
  for(const side of SIDES){
    const inp = $(INPUT_ID[side]);
    if(document.activeElement !== inp) inp.value = op.pads[side];
  }
  const hasDims = hasImg && info.width > 0 && info.height > 0;
  const [W, H] = resultSize();
  const [sw, sh] = resultSize(serverPads());   // 実際の仕上がり（端数を足したあと）
  $('opSizeTxt').textContent = hasDims ? `${info.width}×${info.height} → ${sw}×${sh}` : '—';
  renderGradualSteps();
  $('opEmptyNote').hidden = hasImg;
  $('opFrame').hidden = !hasImg;
  if(!hasImg || $('opStage').hidden) return;
  const img = $('opImg');
  if(img.getAttribute('src') !== info.url) img.src = info.url;
  if(!hasDims) return;

  const st = $('opStage'), frame = $('opFrame');
  let s, left = null, top = null;
  if(op.drag){
    // ドラッグ中は倍率と反対側の辺を止め、つまみがカーソルについてくるようにする
    s = op.drag.scale;
    const a = op.drag.anchor;
    left = op.drag.side === 'left' ? a.right - W * s : a.left;
    top = op.drag.side === 'top' ? a.bottom - H * s : a.top;
  } else {
    const cs = getComputedStyle(st);
    const availW = Math.max(64, st.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
    const availH = Math.max(64, st.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom));
    s = Math.min(availW / W, availH / H, 2);
    op.scale = s;
  }
  frame.style.width = Math.max(1, Math.round(W * s)) + 'px';
  frame.style.height = Math.max(1, Math.round(H * s)) + 'px';
  if(left == null){
    frame.style.position = '';
    frame.style.left = frame.style.top = '';
  } else {
    frame.style.position = 'absolute';
    frame.style.left = Math.round(left) + 'px';
    frame.style.top = Math.round(top) + 'px';
  }
  for(const el of [img, $('opOrig')]){
    el.style.left = Math.round(op.pads.left * s) + 'px';
    el.style.top = Math.round(op.pads.top * s) + 'px';
    el.style.width = Math.round(info.width * s) + 'px';
    el.style.height = Math.round(info.height * s) + 'px';
  }
  $('opSizeLbl').textContent = `${sw}×${sh}`;
}

// ---------- 操作 ----------
function startDrag(e, handle){
  if(e.button !== 0) return;
  e.preventDefault();
  const side = handle.dataset.side;
  const st = $('opStage').getBoundingClientRect();
  const fr = $('opFrame').getBoundingClientRect();
  op.drag = {
    side, handle,
    startX: e.clientX, startY: e.clientY,
    startPad: op.pads[side],
    scale: op.scale,   // 丸めた枠の幅から逆算すると、細長い画像で大きくずれる
    anchor: {left: fr.left - st.left, top: fr.top - st.top, right: fr.right - st.left, bottom: fr.bottom - st.top},
  };
  handle.classList.add('drag');
  handle.setPointerCapture(e.pointerId);
}
function moveDrag(e){
  const d = op.drag;
  if(!d) return;
  const dx = (e.clientX - d.startX) / d.scale, dy = (e.clientY - d.startY) / d.scale;
  const delta = {left: -dx, right: dx, top: -dy, bottom: dy}[d.side];
  const step = e.shiftKey ? STEP : SNAP;
  setPad(d.side, Math.round((d.startPad + delta) / step) * step);
  op.editDirty = hasOutpaintPads();
  renderOutpaint();
  notifyOutpaintDraftChange();
}
function endDrag(){
  if(!op.drag) return;
  op.drag.handle.classList.remove('drag');
  op.drag = null;
  if(isOutpaintActive()) renderOutpaint();
}

export function initOutpaint(){
  const gr = $('opGradual');
  gr.checked = op.gradual;
  gr.onchange = () => { op.gradual = gr.checked; saveOpts(); renderGradualSteps(); };
  $('opLoraDl').onclick = () => {
    if(!methodInfo) return;
    // 先にモデルを開き始める（ダウンロード画面を初めて開いたときの一覧の検索を走らせない）
    const opening = cvOpen(`https://civitai.com/models/${methodInfo.lora_model_id}`);
    setMode('dl');
    return opening;
  };
  // スタジオに戻ったとき・LoRA を入れたときに、方式の案内を合わせる
  window.addEventListener('modechange', e => { if(e.detail === 'gen' && isOutpaintActive()) refreshOutpaintMethod(); });
  window.addEventListener('hub:models-changed', e => {
    const tx = e.detail || {};
    if(!tx.sync && tx.kind !== 'lora') return;
    if(tx.profile && (tx.profile !== appState.curProfile || appState.curBackend !== 'forge')){
      // 今と違うプロファイル・バックエンドで入れた LoRA も、Forge に読み直させておく（切り替えたときにすぐ使えるように。
      // サーバーは参考画像方式が使えるプロファイルのときだけ読み直す）
      const q = new URLSearchParams({backend: 'forge', profile: tx.profile, refresh: '1'});
      fetch('/api/outpaint/method?' + q).catch(() => {});
      return;
    }
    refreshOutpaintMethod({refresh: true});
  });
  $('opViewEdit').onclick = () => setOutpaintView('edit');
  $('opViewRes').onclick = () => setOutpaintView('result');
  for(const h of $('opFrame').querySelectorAll('.op-h')){
    h.addEventListener('pointerdown', e => startDrag(e, h));
    h.addEventListener('pointermove', moveDrag);
    h.addEventListener('pointerup', endDrag);
    h.addEventListener('pointercancel', endDrag);
    h.addEventListener('lostpointercapture', endDrag);
  }
  for(const side of SIDES){
    const inp = $(INPUT_ID[side]);
    // 入力中も反映する（フォーカスしたまま Ctrl+Enter で生成しても、打った値で送られるように）。欄の表示を整えるのは確定したとき
    inp.addEventListener('input', () => { setPad(side, +inp.value || 0); op.editDirty = hasOutpaintPads(); renderOutpaint(); notifyOutpaintDraftChange(); });
    inp.addEventListener('change', () => { setPad(side, +inp.value || 0); inp.value = op.pads[side]; op.editDirty = hasOutpaintPads(); renderOutpaint(); notifyOutpaintDraftChange(); });
  }
  for(const b of $('opQuick').querySelectorAll('button')){
    b.onclick = () => {
      const k = b.dataset.add;
      if(k === 'reset') for(const side of SIDES) op.pads[side] = 0;
      else if(k === 'lr'){ op.pads.left += QUICK; op.pads.right += QUICK; fitAll(); }
      else setPad(k, op.pads[k] + QUICK);
      op.editDirty = hasOutpaintPads();
      if(op.view !== 'edit') setOutpaintView('edit'); else renderOutpaint();
      notifyOutpaintDraftChange();
    };
  }
  const den = $('opDenoise'), denNum = $('opDenoiseNum');
  const setDen = (v, fromNum) => {
    op.denoise = Math.round(clampNum(v, 0.01, 1, op.denoise) * 100) / 100;
    den.value = op.denoise;
    if(!fromNum) denNum.value = op.denoise.toFixed(2);
    saveOpts();
  };
  den.oninput = () => setDen(den.value);
  denNum.oninput = () => setDen(denNum.value, true);
  denNum.onchange = () => { setDen(denNum.value, true); denNum.value = op.denoise.toFixed(2); };
  setDen(op.denoise);
  const ovl = $('opOverlap');
  ovl.value = op.overlap;
  ovl.oninput = () => { op.overlap = Math.round(clampNum(ovl.value, 0, 256, op.overlap)); saveOpts(); };
  ovl.onchange = () => { op.overlap = Math.round(clampNum(ovl.value, 0, 256, 32)); ovl.value = op.overlap; saveOpts(); };
  $('opImg').addEventListener('load', () => {
    const nw = $('opImg').naturalWidth, nh = $('opImg').naturalHeight;
    if(nw > 0 && nh > 0) syncTargetDims(nw, nh);
  });
  new ResizeObserver(() => { if(isOutpaintActive() && !op.drag) renderOutpaint(); }).observe($('opStage'));
}
