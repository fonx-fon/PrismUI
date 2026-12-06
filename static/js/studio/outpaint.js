import { $, store } from '../core/dom.js';
import { genMode, i2iImageInfo, syncInpaintStageUI } from './i2i-canvas.js';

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
  blur: clampNum(saved.blur, 0, 64, 16),
  view: 'edit',     // 'edit'（枠を編集）| 'result'（生成結果）
  drag: null,       // ドラッグ中の {side, startX, startY, startPad, scale, anchor}
};

function clampNum(v, lo, hi, d){
  const n = parseFloat(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d;
}
function saveOpts(){ store.set('outpaint', {denoise: op.denoise, overlap: op.overlap, blur: op.blur}); }

export const isOutpaintActive = () => genMode === 'outpaint';

export function collectOutpaint(){
  return {
    denoise: op.denoise,
    mask_blur: op.blur,
    outpaint: {...op.pads},
    outpaint_overlap: op.overlap,
  };
}

// 1辺の幅を、反対側の辺と元の画像の大きさを見て収める
function clampPad(side, v){
  const info = i2iImageInfo();
  const horiz = side === 'left' || side === 'right';
  const other = op.pads[{left: 'right', right: 'left', top: 'bottom', bottom: 'top'}[side]];
  const size = (horiz ? info.width : info.height) || 0;
  const room = Math.max(0, MAX_SIDE - size - other);
  return Math.max(0, Math.min(MAX_PAD, room, Math.round(v / STEP) * STEP));
}
function setPad(side, v){
  op.pads[side] = clampPad(side, v);
}

function resultSize(){
  const info = i2iImageInfo();
  return [info.width + op.pads.left + op.pads.right, info.height + op.pads.top + op.pads.bottom];
}

// ---------- 表示 ----------
export function setOutpaintView(v){
  op.view = v === 'result' ? 'result' : 'edit';
  syncInpaintStageUI();   // 生成結果の表示（#view など）を戻してから、枠の表示を重ねる
}

// 生成結果が届いたら結果の表示に切り替える（stage.js の showImage から呼ぶ）
export function onOutpaintResultShown(){
  if(isOutpaintActive() && op.view === 'edit') setOutpaintView('result');
}

// 入力画像が替わったら枠の編集に戻る（広げる幅はそのまま。続けて同じ向きに伸ばしやすいように）
export function onOutpaintImageChange(){
  op.view = 'edit';
  for(const side of SIDES) op.pads[side] = clampPad(side, op.pads[side]);
}

export function syncOutpaintUI(){
  const active = isOutpaintActive();
  $('opBar').hidden = !active;
  $('opFields').hidden = !active;
  const editing = active && op.view === 'edit';
  $('opViewEdit').classList.toggle('on', editing);
  $('opViewRes').classList.toggle('on', active && !editing);
  for(const id of ['opHintSep', 'opHint']) $(id).hidden = !editing;
  $('opStage').hidden = !editing;
  if(editing){
    for(const id of ['view', 'viewMaskOv', 'cmpView', 'bGrid', 'stageEmpty', 'baBar']) $(id).hidden = true;
  }
  if(active) renderOutpaint();
}

function renderOutpaint(){
  const info = i2iImageInfo();
  const hasImg = !!info.id;
  for(const side of SIDES){
    const inp = $(INPUT_ID[side]);
    if(document.activeElement !== inp) inp.value = op.pads[side];
  }
  const [W, H] = resultSize();
  $('opSizeTxt').textContent = hasImg ? `${info.width}×${info.height} → ${W}×${H}` : '—';
  $('opEmptyNote').hidden = hasImg;
  $('opFrame').hidden = !hasImg;
  if(!hasImg || $('opStage').hidden) return;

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
  const img = $('opImg');
  if(img.getAttribute('src') !== info.url) img.src = info.url;
  for(const el of [img, $('opOrig')]){
    el.style.left = Math.round(op.pads.left * s) + 'px';
    el.style.top = Math.round(op.pads.top * s) + 'px';
    el.style.width = Math.round(info.width * s) + 'px';
    el.style.height = Math.round(info.height * s) + 'px';
  }
  $('opSizeLbl').textContent = `${W}×${H}`;
}

// ---------- 操作 ----------
function startDrag(e, handle){
  if(e.button !== 0) return;
  e.preventDefault();
  const side = handle.dataset.side;
  const st = $('opStage').getBoundingClientRect();
  const fr = $('opFrame').getBoundingClientRect();
  const [W] = resultSize();
  op.drag = {
    side, handle,
    startX: e.clientX, startY: e.clientY,
    startPad: op.pads[side],
    scale: fr.width / W,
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
  renderOutpaint();
}
function endDrag(){
  if(!op.drag) return;
  op.drag.handle.classList.remove('drag');
  op.drag = null;
  renderOutpaint();
}

export function initOutpaint(){
  $('opViewEdit').onclick = () => setOutpaintView('edit');
  $('opViewRes').onclick = () => setOutpaintView('result');
  for(const h of $('opFrame').querySelectorAll('.op-h')){
    h.addEventListener('pointerdown', e => startDrag(e, h));
    h.addEventListener('pointermove', moveDrag);
    h.addEventListener('pointerup', endDrag);
    h.addEventListener('pointercancel', endDrag);
  }
  for(const side of SIDES){
    const inp = $(INPUT_ID[side]);
    inp.addEventListener('change', () => { setPad(side, +inp.value || 0); inp.value = op.pads[side]; renderOutpaint(); });
  }
  for(const b of $('opQuick').querySelectorAll('button')){
    b.onclick = () => {
      const k = b.dataset.add;
      if(k === 'reset') for(const side of SIDES) op.pads[side] = 0;
      else if(k === 'lr'){ setPad('left', op.pads.left + QUICK); setPad('right', op.pads.right + QUICK); }
      else setPad(k, op.pads[k] + QUICK);
      if(op.view !== 'edit') setOutpaintView('edit'); else renderOutpaint();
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
  denNum.onchange = () => setDen(denNum.value, true);
  setDen(op.denoise);
  $('opOverlap').value = op.overlap;
  $('opBlur').value = op.blur;
  $('opOverlap').onchange = e => { op.overlap = clampNum(e.target.value, 0, 256, 32); e.target.value = op.overlap; saveOpts(); };
  $('opBlur').onchange = e => { op.blur = clampNum(e.target.value, 0, 64, 16); e.target.value = op.blur; saveOpts(); };
  new ResizeObserver(() => { if(isOutpaintActive() && !op.drag) renderOutpaint(); }).observe($('opStage'));
}
