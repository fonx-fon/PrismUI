// ADetailer の検出プレビュー
// - 中央に 1 枚出している画像で、有効なユニットの検出だけを CPU で行い（VRAM を使わない）、
//   マスク（拡張後）・検出枠・描き直す範囲（クロップ）を画像に重ねて見せる。生成はしない
// - 重ね表示は見ている画像に付く。別の画像を表示したら消える（隠れた状態を残さない）
// - 表示している間に検出に関わる設定（信頼度・最大数・SAM・マスク拡張・余白など）を変えると、自動で検出し直す
// - 画像は URL ではなく入力と同じキー（保存先の相対パス、外部画像は imp:<ハッシュ>）で見分ける。
//   外部画像はキャッシュ切れで再登録すると URL が変わるが、同じ画像として扱うため
import { t } from '../core/i18n.js';
import { $, el, toast } from '../core/dom.js';
import { appState } from '../core/state.js';
import { adState } from './adetailer.js';
import { ensureActiveInputId, invalidateInputCache, targetStatusOf, UNIT_MASK_COLORS } from './i2i-canvas.js';

const SVGNS = 'http://www.w3.org/2000/svg';
let prev = null;        // 表示中の結果 {key, src, sig, width, height, units: [...]}
let inflight = null;    // 実行中の検出 {seq, key, sig}。null なら実行していない
let reqSeq = 0;         // 進めると、実行中の検出の結果は捨てられる
let rerunTimer = 0;
const hiddenUnits = new Set();
// SVG 要素には hidden プロパティがない（HTML 要素だけ）ので、属性で付け外しする
const ovShown = () => !$('adPrevOv').hasAttribute('hidden');

const shortModel = name => String(name || '').replace(/\\/g, '/').split('/').pop().replace(/\.(pt|onnx)$/i, '');

function activeUnits(){
  return adState.units
    .map((u, i) => ({u, slot: i + 1}))
    .filter(({u}) => u.enabled && u.model)
    .map(({u, slot}) => ({
      unit: slot,
      model: u.model,
      confidence: +u.confidence || 0.3,
      max_detections: Math.max(1, parseInt(u.max_detections) || 4),
      sort_by: u.sort_by || 'area',
      use_sam: !!u.use_sam,
      sam_model: u.sam_model || 'sam2.1_t.pt',
      sam_mask_threshold: +u.sam_mask_threshold || 0,
      mask_dilation: parseInt(u.mask_dilation) || 0,
      mask_blur: Math.max(0, parseInt(u.mask_blur) || 0),
      padding: Math.max(0, parseInt(u.padding) || 0),
      resolution: parseInt(u.resolution) || 768,
    }));
}
const unitsSig = units => JSON.stringify(units);
const keyOf = s => (s ? targetStatusOf(s).target?.key || null : null);

// 中央に 1 枚だけ出ていて、それが表示中の画像そのもの（途中経過・比較の元画像・並べて比較ではない）か
function viewedImage(){
  const v = $('view');
  const src = v.getAttribute('src') || '';
  if(v.hidden || !src || src.startsWith('blob:')) return null;
  if($('xyStage') && !$('xyStage').hidden) return null;
  if($('cmpView') && !$('cmpView').hidden) return null;
  const s = appState.shown;
  if(!s?.src || s.src !== src) return null;
  return s;
}

// 実行中の検出を捨てる（結果が返っても使わない）
function cancelInflight(){
  if(!inflight) return;
  reqSeq++;
  inflight = null;
}

// reuse: 設定を変えたときの自動の検出し直し。設定が変わっていないユニットは前の結果を使い、変わったユニットだけ検出する
export async function runAdPreview({quiet = false, reuse = false} = {}){
  // 予約済みの自動の検出し直しが、あとから割り込まないように
  clearTimeout(rerunTimer);
  rerunTimer = 0;
  const shown = viewedImage();
  const target = shown ? targetStatusOf(shown).target : null;
  if(!target){ if(!quiet) toast(t('studio.ad.preview.needImage'), 2600); return; }
  const units = activeUnits();
  if(!units.length){ if(!quiet) toast(t('studio.ad.preview.noUnits'), 2600); return; }
  const key = target.key;
  const sig = unitsSig(units);
  // 同じ画像なら古い重ね表示は残したまま「検出中」を出す（ちらつかせない）
  if(prev && prev.key !== key){ prev = null; hiddenUnits.clear(); }
  const kept = new Map();
  if(reuse && prev){
    for(const r of prev.units) if(!r.error) kept.set(r.sig, r);
  }
  const todo = units.filter(u => !kept.has(unitsSig(u)));
  const merge = j => {
    const got = new Map((j?.units || []).map(r => [r.unit, r]));
    return units.map(u => {
      const us = unitsSig(u);
      const r = kept.get(us) || got.get(u.unit) || {unit: u.unit, count: 0, mask: null, boxes: [], sam_used: false};
      return {...r, unit: u.unit, model: u.model, sig: us};
    });
  };
  // 新しく始める検出（または検出なしの組み直し）が、それより前の検出に優先する
  cancelInflight();
  if(!todo.length){
    // ユニットを外しただけなど、検出し直すものがない
    if(prev) prev = {...prev, sig, units: merge(null)};
    render();
    return;
  }
  const seq = ++reqSeq;
  inflight = {seq, key, sig};
  render();
  try{
    const call = async forceRefresh => {
      const info = await ensureActiveInputId(target, {forceRefresh});
      if(!info?.id) throw new Error(target.imported ? t('studio.queue.externalInputExpired') : t('studio.ad.preview.needImage'));
      const r = await fetch('/api/adetailer/preview', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({image_id: info.id, units: todo}),
      });
      if(r.status === 404 && !forceRefresh && (info.cached || (target.imported && target.importHash))){
        if(!target.imported) invalidateInputCache(target.key);
        return call(true);
      }
      const j = await r.json().catch(() => ({}));
      if(!r.ok) throw new Error(j.detail || r.statusText);
      return j;
    };
    const j = await call(false);
    if(seq !== reqSeq) return;
    inflight = null;
    // 待っている間に別の画像へ移っていたら出さない（外部画像の再登録で URL が変わっただけなら同じ画像）。
    // 比較・編集画面などで一時的に隠れているだけなら結果は残し、出すかどうかは finally の render() に任せる
    if(keyOf(appState.shown) !== key){ prev = null; hiddenUnits.clear(); return; }
    prev = {key, src: appState.shown.src, sig, width: j.width, height: j.height, units: merge(j)};
    for(const u of j.units || []) if(u.error) toast(`Unit ${u.unit}: ${u.error}`, 5000);
  }catch(e){
    if(seq !== reqSeq) return;
    inflight = null;
    // 失敗したら古い結果も消す（設定と合わない表示を残さない。残すと設定のずれを見て検出し直し続ける）
    prev = null;
    hiddenUnits.clear();
    toast(t('studio.ad.preview.error', {msg: e.message}), 5000);
  }finally{
    if(seq === reqSeq || !inflight) render();
  }
}

export function clearAdPreview(){
  cancelInflight();
  prev = null;
  hiddenUnits.clear();
  clearTimeout(rerunTimer);
  rerunTimer = 0;
  render();
}

function syncRect(){
  const ov = $('adPrevOv'), v = $('view');
  if(!ovShown()) return;
  ov.style.left = v.offsetLeft + 'px';
  ov.style.top = v.offsetTop + 'px';
  ov.style.width = v.offsetWidth + 'px';
  ov.style.height = v.offsetHeight + 'px';
}

function svg(tag, attrs){
  const n = document.createElementNS(SVGNS, tag);
  for(const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
}
function hexToRgb01(hex){
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
}

function drawOverlay(){
  const ov = $('adPrevOv');
  ov.replaceChildren();
  const {width: W, height: H} = prev;
  ov.setAttribute('viewBox', `0 0 ${W} ${H}`);
  // 文字は画面上でおよそ 11px になるように（画像の大きさに対する表示倍率から）
  const scale = W / Math.max(1, $('view').offsetWidth || W);
  const fs = 11 * scale;
  const defs = svg('defs', {});
  ov.append(defs);
  for(const u of prev.units){
    if(u.error || !u.count || hiddenUnits.has(u.unit)) continue;
    const col = UNIT_MASK_COLORS[u.unit] || '#5b8cff';
    const [r, g, b] = hexToRgb01(col);
    const fid = `adpF${u.unit}`;
    const f = svg('filter', {id: fid, 'color-interpolation-filters': 'sRGB'});
    // 白黒のマスクを、明るさを不透明度にしてユニットの色で塗る
    f.append(svg('feColorMatrix', {type: 'matrix', values: `0 0 0 0 ${r}  0 0 0 0 ${g}  0 0 0 0 ${b}  0.42 0 0 0 0`}));
    defs.append(f);
    const grp = svg('g', {});
    if(u.mask) grp.append(svg('image', {href: u.mask, x: 0, y: 0, width: W, height: H, preserveAspectRatio: 'none', filter: `url(#${fid})`}));
    u.boxes.forEach((bx, i) => {
      if(bx.crop){
        const [x1, y1, x2, y2] = bx.crop;
        grp.append(svg('rect', {x: x1, y: y1, width: x2 - x1, height: y2 - y1, fill: 'none', stroke: col, 'stroke-width': 1.5, 'stroke-dasharray': '6 4', 'vector-effect': 'non-scaling-stroke', opacity: 0.9}));
        if(bx.infer){
          const tx = svg('text', {x: x2 - 4 * scale, y: y2 - 4 * scale, 'text-anchor': 'end', 'font-size': fs, class: 'adp-txt'});
          tx.textContent = `${bx.infer[0]}×${bx.infer[1]}`;
          grp.append(tx);
        }
      }
      const [x1, y1, x2, y2] = bx.box;
      grp.append(svg('rect', {x: x1, y: y1, width: x2 - x1, height: y2 - y1, fill: 'none', stroke: col, 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke'}));
      const tag = svg('text', {x: x1 + 3 * scale, y: Math.max(fs, y1 - 4 * scale), 'font-size': fs, class: 'adp-txt'});
      tag.textContent = `${i + 1}. ${bx.label} ${Math.round(bx.score * 100)}%`;
      grp.append(tag);
    });
    ov.append(grp);
  }
}

function renderBar(){
  const bar = $('adpBar');
  const legend = $('adpLegend');
  legend.replaceChildren();
  $('adpStatus').hidden = !inflight;
  $('adpRerun').disabled = !!inflight;
  if(!prev) return;
  for(const u of prev.units){
    const lbl = `Unit ${u.unit}`;
    const col = UNIT_MASK_COLORS[u.unit] || '#5b8cff';
    const miss = !!u.error || !u.count;
    const off = !miss && hiddenUnits.has(u.unit);
    const b = el('button', 'ba-leg-btn' + (miss ? ' miss' : (off ? ' off' : '')));
    b.type = 'button';
    const dot = el('span', 'ba-leg-dot' + (miss ? ' miss' : ''));
    if(miss) dot.style.borderColor = col;
    else dot.style.background = col;
    const model = shortModel(u.model);
    if(u.error){
      b.append(dot, t('studio.ad.preview.unitError', {lbl}));
      b.disabled = true;
      b.title = `${lbl} (${model}) · ${u.error}`;
    } else if(!u.count){
      b.append(dot, t('studio.i2i.notDetected', {lbl}));
      b.disabled = true;
      b.title = `${lbl} (${model}) · ` + t('studio.ad.preview.nothingTip');
    } else {
      b.append(dot, `${lbl} · ${u.count}`);
      b.title = `${lbl} (${model})${u.sam_used ? ' · SAM' : ''} · ` + t('studio.i2i.clickToggle');
      b.onclick = () => {
        if(hiddenUnits.has(u.unit)) hiddenUnits.delete(u.unit);
        else hiddenUnits.add(u.unit);
        render();
      };
    }
    legend.append(b);
  }
  bar.hidden = false;
}

function render(){
  const shown = viewedImage();
  const curKey = keyOf(shown);
  // 表示している画像（appState.shown）が別の画像になったら、結果も実行中の検出も捨てる。
  // 同じ画像に戻っても古い結果は出さない。編集画面・並べ表示などで一時的に隠れているだけなら残す
  const shownKey = keyOf(appState.shown);
  if(prev && shownKey !== prev.key){ prev = null; hiddenUnits.clear(); }
  if(inflight && shownKey !== inflight.key) cancelInflight();
  const visible = !!prev && !!shown && curKey === prev.key;
  if(visible) prev.src = shown.src;
  // 実行中の表示も、その画像が中央に出ている間だけ
  const showBar = visible || (!!inflight && !!shown && curKey === inflight.key);
  $('adpBar').hidden = !showBar;
  $('stage').classList.toggle('adp-on', visible);
  $('adPrevOv').toggleAttribute('hidden', !visible);
  if(visible){
    drawOverlay();
    requestAnimationFrame(syncRect);
  }
  if(showBar) renderBar();
  $('adPreviewBtn').disabled = !!inflight;
  // 隠れている間に設定が変わっていたら、出し直すときに合わせる
  if(visible && !inflight && unitsSig(activeUnits()) !== prev.sig) scheduleRerun(0);
}

function scheduleRerun(delay){
  clearTimeout(rerunTimer);
  rerunTimer = setTimeout(() => {
    rerunTimer = 0;
    if(!prev) return;
    const units = activeUnits();
    if(!units.length){ clearAdPreview(); return; }
    const sig = unitsSig(units);
    if(inflight){
      if(sig === inflight.sig) return;              // いま検出しているのと同じ設定
      if(sig === prev.sig){ cancelInflight(); render(); return; }   // 元の設定に戻した: 実行中の結果は使わない
    } else if(sig === prev.sig) return;
    // 隠れている間は走らせない（出し直すときに render() から呼ばれる）
    if(!ovShown()) return;
    runAdPreview({quiet: true, reuse: true});
  }, delay);
}

// 表示中に検出に関わる設定を変えたら、少し待って検出し直す（プロンプトなど関係のない変更では走らせない）
function onAdChanged(){
  if(!prev) return;
  scheduleRerun(450);
}

export function initAdPreview(){
  $('adPreviewBtn').onclick = () => runAdPreview();
  $('adpRerun').onclick = () => runAdPreview();
  $('adpClose').onclick = () => clearAdPreview();
  // 生成後の「マスク重ね」を押したら、そちらを見せる（検出プレビューを出している間は隠れているため）
  $('baMaskToggle').addEventListener('click', () => { if(prev || inflight) clearAdPreview(); });
  document.addEventListener('prism:ad-changed', onAdChanged);
  // 中央の表示が変わったら（別の画像・並べ表示・編集画面・比較など）付け外しする
  new MutationObserver(() => render()).observe($('view'), {attributes: true, attributeFilter: ['src', 'hidden']});
  for(const id of ['xyStage', 'cmpView']){
    const n = $(id);
    if(n) new MutationObserver(() => render()).observe(n, {attributes: true, attributeFilter: ['hidden']});
  }
  $('view').addEventListener('load', () => { if(ovShown()) render(); });
  if(typeof ResizeObserver !== 'undefined'){
    const ro = new ResizeObserver(() => { if(ovShown()) render(); });
    ro.observe($('stage'));
    ro.observe($('view'));
  }
}
