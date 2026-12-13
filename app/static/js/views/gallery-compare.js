// ギャラリーで選んだ画像を並べて比較する
// - 並べた画像はホイールでカーソル位置を中心にズーム、ドラッグで移動。すべて同じ場所・同じ倍率でそろって動く
// - 位置は画像の箱の大きさに対する割合で持つので、大きさの違う画像でも画像の中の同じ場所が合う（compare-zoom.js と同じ考え方）
// - 各画像の下に、ほかと違う設定とその画像だけにあるタグを出す。全部で同じ設定は上のバーにまとめる
import { $, el } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { A1111_SAMPLER, A1111_SCHED } from '../core/state.js';

export const CMP_MAX = 6;
const ZMAX = 16, STEP = 1.2;

const Z = {s: 1, x: 0, y: 0};
let items = [];
let drag = null;
let onRemove = null;   // 比較の画面で外したとき、ギャラリーの選択からも外す

const zoomed = () => Z.s > 1.001;
const pics = () => [...$('gcPanes').querySelectorAll('.gcp-pic')];

function clampPos(){
  const m = (Z.s - 1) / 2;
  Z.x = Math.max(-m, Math.min(m, Z.x));
  Z.y = Math.max(-m, Math.min(m, Z.y));
}
function apply(){
  const tf = zoomed() ? `translate(${(Z.x * 100).toFixed(3)}%, ${(Z.y * 100).toFixed(3)}%) scale(${Z.s.toFixed(4)})` : '';
  for(const p of pics()) p.style.transform = tf;
  $('gcDlg').classList.toggle('gc-zoomed', zoomed());
  const r = $('gcReset');
  r.hidden = !zoomed();
  r.querySelector('.pct').textContent = Math.round(Z.s * 100) + '%';
}
function resetZoom(){ Z.s = 1; Z.x = 0; Z.y = 0; apply(); }

function zoomAt(img, cx, cy, factor){
  const w = img.offsetWidth, h = img.offsetHeight;
  if(!w || !h) return;
  const r = img.getBoundingClientRect();
  const bx = r.left + r.width / 2 - Z.x * w;
  const by = r.top + r.height / 2 - Z.y * h;
  const u = (cx - bx) / w, v = (cy - by) / h;
  const qx = (u - Z.x) / Z.s, qy = (v - Z.y) / Z.s;
  const s = Math.max(1, Math.min(ZMAX, Z.s * factor));
  Z.x = u - s * qx; Z.y = v - s * qy; Z.s = s;
  clampPos(); apply();
}

// ---------- 設定の違い ----------
const stem = s => (s || '').replace(/\\/g, '/').split('/').pop().replace(/\.(safetensors|ckpt|pt)$/i, '');
const LORA_RE = /<lora:([^:>]+)(?::([^>]*))?>/gi;
function loras(p){
  const out = [];
  for(const m of (p.positive || '').matchAll(LORA_RE)) out.push(`${stem(m[1])}${m[2] ? ':' + m[2] : ''}`);
  return out.join(', ');
}
function fields(it){
  const p = it.params || {};
  const hr = p.hires?.upscaler ? `${p.hires.upscaler} ×${p.hires.scale ?? ''}` : '';
  return [
    ['Model', stem(p.checkpoint || p.model)],
    ['LoRA', loras(p)],
    ['Seed', p.seed],
    ['Steps', p.steps],
    ['CFG', p.cfg],
    ['Clip skip', p.clip_skip > 1 ? p.clip_skip : ''],
    ['Sampler', A1111_SAMPLER[p.sampler_name] || p.sampler_name],
    ['Schedule', A1111_SCHED[p.scheduler] || p.scheduler],
    ['Size', p.width && p.height ? `${p.width}×${p.height}` : (it.w ? `${it.w}×${it.h}` : '')],
    ['Denoise', p.denoise],
    ['Hires', hr],
    ['ADetailer', Array.isArray(p.adetailer) ? p.adetailer.filter(u => u?.model).map(u => stem(u.model)).join(', ') : ''],
    ['Spectrum', p.spectrum && typeof p.spectrum === 'object' ? 'on' : ''],
    ['Negative', (p.negative || '').trim() ? t('gallery.cmp.negDiffers') : ''],
  ].map(([k, v]) => [k, v == null ? '' : String(v)]);
}
// プロンプトをタグに分ける（LoRA・コメント・改行の違いは無視）
function tags(it){
  const s = (it.params?.positive || '').replace(LORA_RE, '').replace(/^\s*#.*$/gm, '');
  return new Set(s.split(/[,\n]/).map(x => x.trim().replace(/\s+/g, ' ')).filter(Boolean));
}

function analyze(){
  const fs = items.map(fields);
  const keys = fs[0]?.map(([k]) => k) || [];
  const same = [], diff = [];
  keys.forEach((k, j) => {
    const vals = fs.map(f => f[j][1]);
    if(vals.every(v => v === vals[0])){ if(vals[0] !== '' && k !== 'Negative') same.push([k, vals[0]]); }
    else diff.push(j);
  });
  // ネガティブは中身が違うかを見る
  const negs = items.map(it => (it.params?.negative || '').trim());
  const negDiff = negs.some(n => n !== negs[0]);
  const ts = items.map(tags);
  const common = ts.length ? [...ts[0]].filter(x => ts.every(s => s.has(x))) : [];
  const commonSet = new Set(common);
  // 全部に共通ではないタグ。ほかのどの画像にもないものは uniq で印を付ける
  const only = ts.map((s, i) => [...s].filter(x => !commonSet.has(x)).map(x => ({tag: x, uniq: ts.every((o, k) => k === i || !o.has(x))})));
  return {fs, same, diff, negDiff, negs, only, commonCount: common.length};
}

function render(){
  const box = $('gcPanes');
  box.replaceChildren();
  box.dataset.n = items.length;
  const a = analyze();
  const n = items.length;
  $('gcInfo').replaceChildren(
    el('b', null, t('gallery.cmp.title', {n})),
    ...(a.same.length ? [el('span', 'gc-same', t('gallery.cmp.same') + ' ' + a.same.map(([k, v]) => `${k} ${v}`).join(' · '))] : []),
  );
  items.forEach((it, i) => {
    const pane = el('div', 'gcp');
    const frame = el('div', 'gcp-frame');
    const im = el('img', 'gcp-pic'); im.src = it.url; im.alt = ''; im.draggable = false;
    frame.append(im, el('span', 'gcp-no', String(i + 1)));
    const x = el('button', 'gcp-x', '×'); x.type = 'button'; x.title = t('gallery.cmp.remove');
    x.onclick = () => removeAt(i);
    frame.append(x);
    const cap = el('div', 'gcp-cap');
    const head = el('div', 'gcp-head', `${new Date(it.t).toLocaleString()}` + (it.temp ? ' · ' + t('gallery.cmp.temp') : '') + (it.trash ? ' · ' + t('gallery.rejects2') : ''));
    head.title = it.rel;
    cap.append(head);
    if(!it.params || !(it.params.positive || it.params.steps)){
      cap.append(el('div', 'gcp-none', t('gallery.cmp.noParams')));
    } else {
      const kv = el('div', 'gcp-kv');
      for(const j of a.diff){
        const [k, v] = a.fs[i][j];
        if(k === 'Negative') continue;
        kv.append(el('span', 'k', k), el('span', 'v', v || '—'));
      }
      if(a.negDiff) kv.append(el('span', 'k', 'Negative'), el('span', 'v neg', a.negs[i] || '—'));
      if(kv.childElementCount) cap.append(kv);
      const only = a.only[i];
      if(only.length){
        const tg = el('div', 'gcp-tags');
        tg.append(el('small', null, t(n > 2 ? 'gallery.cmp.notShared' : 'gallery.cmp.onlyHere')));
        for(const {tag, uniq} of only){
          const s = el('span', 'tag' + (uniq && n > 2 ? ' uniq' : ''), tag);
          if(uniq && n > 2) s.title = t('gallery.cmp.uniqTitle');
          tg.append(s);
        }
        cap.append(tg);
      } else if(n > 1 && !kv.childElementCount){
        cap.append(el('div', 'gcp-none', t('gallery.cmp.noDiff')));
      }
    }
    pane.append(frame, cap);
    box.append(pane);
  });
  apply();
}

function removeAt(i){
  const [it] = items.splice(i, 1);
  onRemove?.(it);
  if(items.length < 2){ $('gcDlg').close(); return; }
  render();
}

export function openCompare(list, removeCb){
  items = list.slice(0, CMP_MAX);
  onRemove = removeCb;
  Z.s = 1; Z.x = 0; Z.y = 0;
  render();
  if(!$('gcDlg').open) $('gcDlg').showModal();
}

export function initGalleryCompare(){
  const dlg = $('gcDlg'), box = $('gcPanes');
  $('gcClose').onclick = () => dlg.close();
  $('gcReset').onclick = resetZoom;
  box.addEventListener('wheel', e => {
    const img = e.target.closest('.gcp-frame')?.querySelector('.gcp-pic');
    if(!img) return;
    e.preventDefault();
    zoomAt(img, e.clientX, e.clientY, e.deltaY < 0 ? STEP : 1 / STEP);
  }, {passive: false});
  box.addEventListener('pointerdown', e => {
    if(!zoomed() || e.button !== 0) return;
    const img = e.target.closest('.gcp-frame')?.querySelector('.gcp-pic');
    if(!img || e.target.closest('button')) return;
    e.preventDefault();
    drag = {img, sx: e.clientX, sy: e.clientY, x0: Z.x, y0: Z.y};
    box.setPointerCapture?.(e.pointerId);
    dlg.classList.add('gc-panning');
  });
  box.addEventListener('pointermove', e => {
    if(!drag) return;
    Z.x = drag.x0 + (e.clientX - drag.sx) / drag.img.offsetWidth;
    Z.y = drag.y0 + (e.clientY - drag.sy) / drag.img.offsetHeight;
    clampPos(); apply();
  });
  const end = () => { if(!drag) return; drag = null; dlg.classList.remove('gc-panning'); };
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', end);
  box.addEventListener('dblclick', e => { if(e.target.closest('.gcp-frame')) resetZoom(); });
  dlg.addEventListener('keydown', e => {
    if(e.key === '0' && !e.ctrlKey && !e.metaKey && !e.altKey){ e.preventDefault(); resetZoom(); }
  });
  dlg.addEventListener('close', () => { drag = null; items = []; box.replaceChildren(); });
}
