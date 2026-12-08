// 元画像と生成後の比較（img2img / ADetailer / Upscale）で、同じ場所をズームして見る
// - ホイールでカーソル位置を中心にズーム、ドラッグで移動。並べて比較の左右は同じ位置・同じ倍率で動く
// - 元画像 ⇄ 生成後を切り替えてもズームはそのまま（同じ場所でパッと見比べられる）
// - 位置は画像の大きさに対する割合で持つので、元画像と生成後で大きさが違っても画像の中の同じ場所が合う
// - ズーム中のクリックは拡大表示を開かない（ドラッグの終わりと区別がつかないため）。ダブルクリック・0 で元に戻す
import { $ } from '../core/dom.js';
import { t } from '../core/i18n.js';

const IDS = ['view', 'viewMaskOv', 'adPrevOv', 'cmpBeforeImg', 'cmpBeforeMask', 'cmpAfterImg', 'cmpAfterMask'];
const PICS = new Set(['view', 'cmpBeforeImg', 'cmpAfterImg']);   // 掴める画像（マスクは重ねているだけ）
const MAX = 16;
const STEP = 1.2;

const Z = {s: 1, x: 0, y: 0};   // 倍率と、画像の箱の大きさに対するずれ（中心から）
let active = false;              // 比較できる画像を表示しているか
let itemKey = '';
let drag = null;                 // {img, sx, sy, x0, y0}
let badge = null;

const zoomed = () => Z.s > 1.001;

function clampPos(){
  const m = (Z.s - 1) / 2;   // 画像が箱からはみ出さないところまで（箱の外に余白を作らない）
  Z.x = Math.max(-m, Math.min(m, Z.x));
  Z.y = Math.max(-m, Math.min(m, Z.y));
}

function apply(){
  const tf = zoomed() ? `translate(${(Z.x * 100).toFixed(3)}%, ${(Z.y * 100).toFixed(3)}%) scale(${Z.s.toFixed(4)})` : '';
  for(const id of IDS){ const e = $(id); if(e) e.style.transform = tf; }
  $('stage').classList.toggle('cz-zoomed', zoomed());
  $('cmpView').classList.toggle('cz-zoomed', zoomed());
  if(badge){
    badge.hidden = !zoomed();
    badge.querySelector('.pct').textContent = Math.round(Z.s * 100) + '%';
  }
}

export function resetCompareZoom(){
  Z.s = 1; Z.x = 0; Z.y = 0;
  apply();
}

// 表示が変わるたびに呼ぶ。別の画像になったら元の大きさに戻す
export function syncCompareZoom(enabled, key){
  active = !!enabled;
  if(!active || key !== itemKey){ itemKey = key || ''; resetCompareZoom(); }
  else apply();
}

export const compareZoomActive = () => active;

function zoomAt(img, cx, cy, factor){
  const w = img.offsetWidth, h = img.offsetHeight;
  if(!w || !h) return;
  const r = img.getBoundingClientRect();
  // 変形前の箱の中心（いまの見た目の中心から、ずらした分を引く）
  const bx = r.left + r.width / 2 - Z.x * w;
  const by = r.top + r.height / 2 - Z.y * h;
  const u = (cx - bx) / w, v = (cy - by) / h;          // カーソルの位置（箱の大きさに対する割合）
  const qx = (u - Z.x) / Z.s, qy = (v - Z.y) / Z.s;    // カーソルの下にある画像の点
  const s = Math.max(1, Math.min(MAX, Z.s * factor));
  Z.x = u - s * qx; Z.y = v - s * qy; Z.s = s;
  clampPos();
  apply();
}

// ホイールの下にある画像（並べて比較なら、その側の画像）
function picAt(target){
  if(target?.id && PICS.has(target.id) && !target.hidden) return target;
  const pane = target?.closest?.('.cmp-pane');
  if(pane) return pane.querySelector('.cmp-pic');
  const v = $('view');
  return v && !v.hidden ? v : null;
}

export function initCompareZoom(){
  const stage = $('stage');
  badge = document.createElement('button');
  badge.type = 'button'; badge.className = 'cz-badge'; badge.hidden = true;
  badge.title = t('studio.compareZoom.reset');
  badge.append(Object.assign(document.createElement('span'), {className: 'pct'}), Object.assign(document.createElement('span'), {className: 'x', textContent: '×'}));
  badge.onclick = e => { e.stopPropagation(); resetCompareZoom(); };
  stage.append(badge);

  stage.addEventListener('wheel', e => {
    if(!active || e.ctrlKey) return;
    const img = picAt(e.target);
    if(!img) return;
    e.preventDefault();
    zoomAt(img, e.clientX, e.clientY, e.deltaY < 0 ? STEP : 1 / STEP);
  }, {passive: false});

  stage.addEventListener('pointerdown', e => {
    if(!active || !zoomed() || e.button !== 0 || !PICS.has(e.target.id)) return;
    e.preventDefault();
    drag = {img: e.target, sx: e.clientX, sy: e.clientY, x0: Z.x, y0: Z.y};
    e.target.setPointerCapture?.(e.pointerId);
    stage.classList.add('cz-panning');
  });
  stage.addEventListener('pointermove', e => {
    if(!drag) return;
    const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
    Z.x = drag.x0 + dx / drag.img.offsetWidth;
    Z.y = drag.y0 + dy / drag.img.offsetHeight;
    clampPos(); apply();
  });
  const endDrag = () => { if(!drag) return; drag = null; stage.classList.remove('cz-panning'); };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);

  // ズーム中のクリックで拡大表示を開かない（先に拾って止める）
  stage.addEventListener('click', e => {
    if(active && PICS.has(e.target.id) && zoomed()){ e.stopImmediatePropagation(); e.preventDefault(); }
  }, true);
  stage.addEventListener('dblclick', e => {
    if(active && PICS.has(e.target.id) && zoomed()){ e.preventDefault(); resetCompareZoom(); }
  });
}
