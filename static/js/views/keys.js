// ショートカット一覧（? キーかステータスバーのボタンで開く）と、マスク編集画面の操作ヒント
// 一覧は今いる画面の節を先頭に並べる。キーの表記で '@' から始まるものは i18n のキー（ホイール・ドラッグなど）
import { $, el, store } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { appState } from '../core/state.js';
import { compareZoomActive } from '../studio/compare-zoom.js';
import { isInpaintActive } from '../studio/i2i-canvas.js';

const SECTIONS = [
  {id: 'general', rows: [
    [['Ctrl+Enter'], 'generate'],
    [['Ctrl+S'], 'savePreset'],
    [['Ctrl+V'], 'pastePngInfo'],
    [['?'], 'openKeys'],
    [['Esc'], 'close'],
  ]},
  {id: 'prompt', rows: [
    [['Ctrl+Space'], 'acOpen'],
    [['↑', '↓'], 'acMove'],
    [['Enter', 'Tab'], 'acAccept'],
    [['Ctrl+↑', 'Ctrl+↓'], 'weight'],
    [['Ctrl+Shift+↑', 'Ctrl+Shift+↓'], 'weightFine'],
    [['Ctrl+/'], 'lineComment'],
    [['Ctrl+Shift+/'], 'blockComment'],
    [['F12', '@keys.k.ctrlClick'], 'openToken'],
  ]},
  {id: 'mask', rows: [
    [['@keys.k.leftDrag'], 'maskDraw'],
    [['@keys.k.rightDrag'], 'maskErase'],
    [['B'], 'maskBrush'],
    [['E'], 'maskEraser'],
    [['[', ']'], 'maskSize'],
    [['@keys.k.ctrlWheel'], 'maskSize'],
    [['@keys.k.wheel'], 'maskZoom'],
    [['0'], 'maskZoomReset'],
    [['@keys.k.spaceDrag', '@keys.k.middleDrag'], 'maskPan'],
    [['@keys.k.holdH'], 'maskHide'],
    [['Ctrl+Z'], 'maskUndo'],
  ]},
  {id: 'gallery', rows: [
    [['←', '→', '↑', '↓'], 'glSelect'],
    [['Space'], 'glZoom'],
    [['Enter'], 'glUse'],
    [['X', 'Delete'], 'glReject'],
    [['S'], 'glPromote'],
    [['C', '@keys.k.ctrlClick'], 'glCompare'],
    [['Ctrl+A'], 'glPickAll'],
    [['Esc'], 'glPickClear'],
    [['X', 'S'], 'glBulk'],
    [['←', '→'], 'lbMove'],
  ]},
  {id: 'compare', rows: [
    [['@keys.k.wheel'], 'cmpZoom'],
    [['@keys.k.drag'], 'cmpPan'],
    [['@keys.k.holdB'], 'cmpHoldBefore'],
    [['0', '@keys.k.dblClick'], 'cmpReset'],
  ]},
  {id: 'xy', rows: [
    [['←', '→', '↑', '↓'], 'xyMove'],
    [['[', ']'], 'xyZ'],
    [['Esc'], 'xyBack'],
  ]},
];

const PAIRS = [['general', 'gallery'], ['mask', 'prompt'], ['compare', 'xy']];

function currentSection(){
  if(isInpaintActive() && appState.inpView === 'edit') return 'mask';
  if(!$('gallery').hidden) return 'gallery';
  if(compareZoomActive() && $('stage').offsetParent) return 'compare';
  return 'general';
}

function keyLabel(k){ return k.startsWith('@') ? t(k.slice(1)) : k; }

function render(){
  const first = currentSection();
  // 2段組みは行ごとに見出しの高さが揃うので、長さの近い節を組にする。今いる画面の組を先頭に、その節を左に置く
  const pairs = PAIRS.map(p => p.includes(first) ? [first, ...p.filter(x => x !== first)] : p)
    .sort((a, b) => b.includes(first) - a.includes(first));
  const order = pairs.flat().map(id => SECTIONS.find(s => s.id === id));
  const body = $('keysBody');
  body.replaceChildren();
  for(const s of order){
    const sec = el('section', 'keys-sec' + (s.id === first ? ' cur' : ''));
    sec.append(el('h3', '', t('keys.sec.' + s.id)));
    const tbl = el('div', 'keys-tbl');
    for(const [keys, desc] of s.rows){
      const kc = el('div', 'kc');
      keys.forEach((k, i) => { if(i) kc.append(el('span', 'or', '/')); kc.append(el('kbd', '', keyLabel(k))); });
      tbl.append(kc, el('div', 'kd', t('keys.d.' + desc)));
    }
    sec.append(tbl);
    body.append(sec);
  }
}

export function openKeys(){
  render();
  if(!$('keysDlg').open) $('keysDlg').showModal();
  $('keysBody').scrollTop = 0;
}

function isTyping(e){
  const a = e.target;
  return !!(a && (a.closest?.('input, textarea, select') || a.isContentEditable));
}

// マスク編集画面のヒントに出す分（よく使うものだけ。[キー, 説明の短い版]）
const MASK_HINT = [
  ['@keys.k.leftDrag', 'hDraw'],
  ['@keys.k.rightDrag', 'hErase'],
  ['@keys.k.wheel', 'hZoom'],
  ['@keys.k.spaceDrag', 'hPan'],
  ['[ ]', 'hSize'],
  ['H', 'hHide'],
  ['Ctrl+Z', 'hUndo'],
];

function renderMaskHint(){
  const box = $('inpKeysTxt');
  box.replaceChildren();
  for(const [k, d] of MASK_HINT){
    const it = el('span', 'ik');
    it.append(el('kbd', '', keyLabel(k)), ' ' + t('keys.' + d));
    box.append(it);
  }
}

// マスク編集画面の下に出す短いヒント（× で消せる。一覧の「マスク編集」に同じ内容が全部ある）
function syncMaskHint(){
  const on = isInpaintActive() && appState.inpView === 'edit' && !store.get('inpKeysHidden', false);
  $('inpKeys').hidden = !on;
}

export function initKeys(){
  $('keysClose').onclick = () => $('keysDlg').close();
  $('keysDlg').addEventListener('click', e => { if(e.target === $('keysDlg')) $('keysDlg').close(); });
  $('keysBtn').onclick = openKeys;
  document.addEventListener('keydown', e => {
    if(e.key !== '?' || e.ctrlKey || e.metaKey || e.altKey || isTyping(e)) return;
    if(document.querySelector('dialog[open]:not(#keysDlg)')) return;
    e.preventDefault();
    if($('keysDlg').open) $('keysDlg').close(); else openKeys();
  });

  renderMaskHint();
  $('inpKeysX').onclick = () => { store.set('inpKeysHidden', true); syncMaskHint(); };
  // 生成モードの切り替えや、マスク編集・生成結果の切り替えに合わせて出し分ける
  window.addEventListener('inpviewchange', syncMaskHint);
  syncMaskHint();
}
