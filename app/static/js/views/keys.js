// ショートカット一覧（? キーかヘッダーのボタンで開く）と、マスク編集画面の操作ヒント
// 一覧は今いるタブで効く節だけを出す（いちばん関係の深い節を先頭に）。ほかのタブの分は下のボタンで出せる
// キーの表記で '@' から始まるものは i18n のキー（ホイール・ドラッグなど）。行の3番目はその行が効くタブ（なければどこでも）
import { $, el, store } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { appState } from '../core/state.js';
import { compareZoomActive } from '../studio/compare-zoom.js';
import { isInpaintActive } from '../studio/i2i-canvas.js';

const SECTIONS = [
  {id: 'general', rows: [
    [['Ctrl+Enter'], 'generate'],
    [['Ctrl+S'], 'savePreset', ['gen']],
    [['Ctrl+S'], 'saveItem', ['prompts', 'sheets']],
    [['Ctrl+V'], 'pastePngInfo', ['gen']],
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
const MODE_LABEL = {gen: 'nav.studio', prompts: 'nav.prompts', sheets: 'nav.sheets'};

let showAll = false;

function currentMode(){
  const c = document.body.classList;
  for(const m of ['prompts', 'sheets', 'gallery', 'models', 'llm']) if(c.contains('mode-' + m)) return m;
  return 'gen';
}

function xyInUse(){
  return !$('xyStage').hidden || !$('xyNav').hidden || $('xyEnabled').checked;
}

// 今のタブで効く節（先頭がいちばん関係の深い節）
function relevantSections(mode){
  if(mode === 'gallery') return ['gallery', 'general'];
  if(mode === 'prompts') return ['prompt', 'general'];
  if(mode !== 'gen') return ['general'];
  const list = ['general', 'prompt'];
  if(isInpaintActive()) list.push('mask');
  if(compareZoomActive()) list.push('compare');
  if(xyInUse()) list.push('xy');
  // 開いている画面の節を先頭に
  let first = 'general';
  if(isInpaintActive() && appState.inpView === 'edit') first = 'mask';
  else if(compareZoomActive() && $('stage').offsetParent) first = 'compare';
  else if(!$('xyStage').hidden || !$('xyNav').hidden) first = 'xy';
  return [first, ...list.filter(x => x !== first)];
}

function keyLabel(k){ return k.startsWith('@') ? t(k.slice(1)) : k; }

function renderSec(s, mode, cur, all){
  const rows = s.rows.filter(r => all || !r[2] || r[2].includes(mode));
  if(!rows.length) return null;
  const sec = el('section', 'keys-sec' + (cur ? ' cur' : ''));
  sec.append(el('h3', '', t('keys.sec.' + s.id)));
  const tbl = el('div', 'keys-tbl');
  for(const [keys, desc, modes] of rows){
    const kc = el('div', 'kc');
    keys.forEach((k, i) => { if(i) kc.append(el('span', 'or', '/')); kc.append(el('kbd', '', keyLabel(k))); });
    const kd = el('div', 'kd', t('keys.d.' + desc));
    // ほかのタブの分も並べているときは、タブを限る行にどのタブかを添える
    if(all && modes) kd.append(el('span', 'kmode', modes.map(m => t(MODE_LABEL[m])).join(' / ')));
    tbl.append(kc, kd);
  }
  sec.append(tbl);
  return sec;
}

function render(){
  const mode = currentMode();
  const rel = relevantSections(mode);
  // ほかのタブの分は、長さの近い節を組にした順で後ろに足す（2段組みで見出しの高さが揃う）
  const rest = showAll ? PAIRS.flat().filter(id => !rel.includes(id)) : [];
  const body = $('keysBody');
  body.replaceChildren();
  for(const id of [...rel, ...rest]){
    const sec = renderSec(SECTIONS.find(s => s.id === id), mode, id === rel[0] && (rel.length > 1 || showAll), showAll);
    if(sec) body.append(sec);
  }
  const more = el('button', 'ghost keys-more', t(showAll ? 'keys.showCurrent' : 'keys.showAll'));
  more.type = 'button';
  more.onclick = () => { showAll = !showAll; render(); };
  body.append(more);
}

export function openKeys(){
  showAll = false;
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
