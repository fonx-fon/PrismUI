// プロンプト記法の早見表（ポジティブ見出しの「?」から開く）
import { t } from '../core/i18n.js';
import { $, el } from '../core/dom.js';
import { appState } from '../core/state.js';
import { closePop } from '../core/menus.js';
import { showPanel } from './presets.js';
import { sheetSyntaxOn } from './prompts-core.js';

// 書き方は訳さない（そのまま入力する文字列）。説明だけ辞書から引く
const SECTIONS = [
  {key: 'weight', rows: [['(tag:1.2)', 'weightTag'], ['\\( \\)', 'weightEscape']]},
  {key: 'lora', rows: [['<lora:name:0.8>', 'loraBasic'], ['<lora:name:0.8:0.6>', 'loraTe']]},
  {key: 'dict', rows: [['$name', 'dictName'], ['$name/child', 'dictChild'], ['$name/*', 'dictPick']]},
  {key: 'sheet', rows: [['%name', 'sheetBase'], ['%name/pattern', 'sheetOutfit'], ['%name:0.8/pattern', 'sheetWeight'], ['%name/pattern(opt, +add, -off)', 'sheetOpt'], ['%name/*', 'sheetPick']]},
  {key: 'wildcard', rows: [['__name__', 'wildName'], ['__chara/*__', 'wildFolder']]},
  {key: 'choice', rows: [['{a|b|c}', 'choiceOne'], ['{2$$a|b|c}', 'choiceN'], ['{1-3$$a|b|c}', 'choiceRange'],
    ['{2$$ and $$a|b|c}', 'choiceSep'], ['{0.5::a|2::b}', 'choiceWeight']]},
  {key: 'comment', rows: [['// …', 'commentLine'], ['/* … */', 'commentBlock']]},
];

function build(){
  const box = el('div', 'synhelp');
  box.append(el('b', 'synhelp-title', t('prompt.syntax.title')));
  for(const s of SECTIONS){
    if(s.key === 'sheet' && !sheetSyntaxOn()) continue;   // % が記法になっているときだけ載せる（sheetSyntaxOn）
    const sec = el('section');
    sec.append(el('h4', null, t(`prompt.syntax.sec.${s.key}`)));
    const dl = el('dl');
    for(const [code, desc] of s.rows) dl.append(el('dt', null, code), el('dd', null, t(`prompt.syntax.row.${desc}`)));
    sec.append(dl); box.append(sec);
  }
  box.append(el('p', 'synhelp-note', t('prompt.syntax.note')));
  return box;
}

const isOpen = () => appState.popEl?.dataset?.kind === 'syntax';

export function initSyntaxHelp(){
  const btn = $('syntaxHelp'); if(!btn) return;
  btn.onclick = () => {
    if(isOpen()){ closePop(); return; }
    const pop = showPanel(btn, build(), 420, 'synpop');
    pop.dataset.kind = 'syntax';
  };
  document.addEventListener('keydown', e => {
    if(e.key !== 'Escape' || e.defaultPrevented || !isOpen()) return;
    // 前面のダイアログがあれば、そちらを閉じる標準の Esc に任せる
    if(document.querySelector('dialog[open]')) return;
    // 後ろの Esc 処理（XYZ の1枚表示を閉じる など）まで動かさない
    e.preventDefault(); e.stopImmediatePropagation(); closePop();
  });
}
