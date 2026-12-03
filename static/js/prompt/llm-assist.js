// LLM 補助（スタジオ）：✦ LLM メニュー・右クリック・結果欄（× / Esc / 採用で閉じる、前回の結果を開ける）
import { $, copyText, el, postJSON, store, toast } from '../core/dom.js';
import { appState } from '../core/state.js';
import { escHtml, replaceRange, syncPromptHl } from './highlight.js';
import { save } from '../studio/form.js';
import { renderChips } from '../studio/models.js';
import { setMode, trySelect } from '../views/sozai.js';

export const LLM_FUNCS = [
  {id: 'convert', icon: '文', label: '自然文に変換', desc: 'タグから説明文を作って足す'},
  {id: 'ja', icon: 'あ', label: '日本語から作る', desc: '「夕暮れの湖畔に立つ少女」→ プロンプト'},
  {id: 'organize', icon: '≡', label: '整理する', desc: '分類ごとに // コメントを付けて並べる'},
];
const LABEL = Object.fromEntries(LLM_FUNCS.map(f => [f.id, f.label]));

let llmCfg = null;          // /api/llm/config
let last = null;            // 直前の結果（閉じても残す）
let busy = null;            // AbortController
let menuEl = null;

export async function loadLlmCfg(){
  try{ const r = await fetch('/api/llm/config'); if(r.ok) llmCfg = await r.json(); }catch{}
  return llmCfg;
}
const activePreset = f => {
  const fc = llmCfg?.funcs?.[f];
  return fc?.presets?.find(p => p.id === fc.active) || fc?.presets?.[0] || null;
};
const modelOf = f => activePreset(f)?.model || '（先頭のモデル）';

// ---------- 結果欄 ----------
function panel(){
  let p = $('llmRes');
  if(!p){
    p = el('div', 'llm-res'); p.id = 'llmRes'; p.hidden = true;
    $('posBox').after(p);
  }
  return p;
}
export const llmPanelOpen = () => !!$('llmRes') && !$('llmRes').hidden;
export function closeLlmPanel(){
  busy?.abort(); busy = null;
  const p = $('llmRes'); if(p) p.hidden = true;
  $('llmBtn')?.classList.remove('on');
}
function showPanel(){ panel().hidden = false; $('llmBtn')?.classList.add('on'); }

const convStyle = () => store.get('llmConvStyle', activePreset('convert')?.style || 'tags_nat');
const orgMode = () => store.get('llmOrgMode', 'keep');
const jaMode = () => store.get('llmJaMode', 'replace');

export function composeConvert(input, res, style){
  const keep = (res.keep || []).filter(Boolean);
  if(style === 'nat') return [res.sentence, keep.join(', ')].filter(Boolean).join('\n\n');
  return [input.replace(/\s+$/, '').replace(/,\s*$/, ''), res.sentence].filter(Boolean).join(',\n\n');
}
function resultText(){
  if(!last?.res) return '';
  const {func, res, input} = last;
  if(func === 'convert') return composeConvert(input, res, convStyle());
  if(func === 'organize') return res.variants?.[orgMode()] ?? res.output;
  if(func === 'ja'){
    if(jaMode() === 'append' && $('pos').value.trim()) return $('pos').value.replace(/[\s,]+$/, '') + ',\n' + res.output;
    return res.output;
  }
  return '';
}
function hl(text, func){
  let h = escHtml(text);
  h = h.replace(/^(\/\/.*)$/gm, '<span class="lr-cm">$1</span>');
  h = h.replace(/(&lt;lora:[^&]*?&gt;)/gi, '<span class="lr-keep">$1</span>');
  if(func === 'convert' && last?.res?.sentence){
    const s = escHtml(last.res.sentence);
    const i = h.lastIndexOf(s);
    if(i >= 0) h = h.slice(0, i) + `<span class="lr-add">${s}</span>` + h.slice(i + s.length);
  }
  if(func === 'ja' && last?.res?.output){
    const s = escHtml(last.res.output);
    const i = h.lastIndexOf(s);
    if(i >= 0) h = h.slice(0, i) + `<span class="lr-add">${s}</span>` + h.slice(i + s.length);
  }
  return h;
}
function seg(opts, cur, onPick){
  const s = el('div', 'lr-seg');
  for(const [v, lab] of opts){
    const b = el('button', v === cur ? 'on' : '', lab); b.type = 'button';
    b.onclick = () => onPick(v);
    s.append(b);
  }
  return s;
}
function render(){
  const p = panel();
  p.replaceChildren();
  if(!last) return;
  const {func} = last;
  // 見出し
  const h = el('div', 'lr-h');
  h.append(el('b', '', '✦ ' + LABEL[func]));
  const meta = last.res ? `${last.res.model} · ${(last.res.ms / 1000).toFixed(1)}秒` : (busy ? `${modelOf(func)} · 考え中…` : modelOf(func));
  h.append(el('span', 'lr-m' + (busy ? ' busy' : ''), meta));
  if(func === 'convert' && last.res) h.append(seg([['tags_nat', 'タグ＋自然文'], ['nat', '自然文だけ']], convStyle(), v => { store.set('llmConvStyle', v); render(); }));
  if(func === 'organize' && last.res) h.append(seg([['keep', '順番はそのまま'], ['regroup', 'まとめ直す']], orgMode(), v => { store.set('llmOrgMode', v); render(); }));
  if(func === 'ja') h.append(seg([['replace', '置き換える'], ['append', '後ろに足す']], jaMode(), v => { store.set('llmJaMode', v); render(); }));
  const x = el('button', 'lr-x', '×'); x.type = 'button'; x.title = '閉じる（Esc）'; x.setAttribute('aria-label', '閉じる');
  x.onclick = closeLlmPanel;
  h.append(x);
  p.append(h);

  // 日本語入力
  if(func === 'ja'){
    const row = el('div', 'lr-ja');
    const ta = el('textarea'); ta.id = 'llmJaIn'; ta.rows = 2; ta.spellcheck = false;
    ta.placeholder = '日本語で場面を書く（例：夕暮れの湖畔で、白いワンピースの青髪の少女が振り返って微笑んでいる）';
    ta.value = last.input || store.get('llmJaLast', '');
    ta.onkeydown = e => { if(e.key === 'Enter' && (e.ctrlKey || e.metaKey)){ e.preventDefault(); e.stopPropagation(); runJa(); } };
    const go = el('button', 'lr-go', busy ? '作成中…' : '作る'); go.type = 'button'; go.disabled = !!busy;
    go.title = 'Ctrl+Enter'; go.onclick = runJa;
    row.append(ta, go);
    p.append(row);
    if(!last.res && !busy && !last.err){ setTimeout(() => ta.focus(), 0); }
  }

  if(last.err){
    p.append(el('div', 'lr-err', last.err));
  } else if(busy && func !== 'ja'){
    p.append(el('div', 'lr-wait', 'LLM が考えています…（初回はモデルの読み込みに時間がかかります）'));
  }

  if(last.res){
    const after = resultText();
    const cols = el('div', func === 'ja' ? 'lr-cols one' : 'lr-cols');
    if(func !== 'ja'){
      const a = el('div', 'lr-col'); a.append(el('div', 'lr-t', 'いま'));
      const ab = el('div', 'lr-body'); ab.innerHTML = hl(last.input, ''); a.append(ab); cols.append(a);
    }
    const b = el('div', 'lr-col after');
    const bt = func === 'organize' ? (orgMode() === 'regroup' ? '整理後（まとめ直す）' : '整理後（順番はそのまま）')
      : func === 'ja' ? `結果（${last.res.style === 'tags_nat' ? 'Anima 向け：タグ＋自然文' : 'タグ'}）` : '変換後';
    b.append(el('div', 'lr-t', bt));
    const bb = el('div', 'lr-body'); bb.innerHTML = hl(after, func); b.append(bb);
    cols.append(b);
    p.append(cols);

    const notes = [...(last.res.warnings || [])];
    if(func === 'organize' && last.res.duplicates?.length) notes.push('重複：' + [...new Set(last.res.duplicates)].join(' / '));
    if(func === 'organize' && orgMode() === 'regroup') notes.push('並べ替えると絵が少し変わることがあります');
    for(const n of notes) p.append(el('div', 'lr-note', '⚠ ' + n));
  }

  // 下のボタン
  const ft = el('div', 'lr-ft');
  if(last.res){
    const ok = el('button', 'lr-go', '採用'); ok.type = 'button'; ok.onclick = adopt; ft.append(ok);
  }
  if(func !== 'ja' && (last.res || last.err)){
    const re = el('button', '', 'やり直す'); re.type = 'button'; re.onclick = () => runLlm(func, {input: last.input}); ft.append(re);
  }
  if(func === 'ja' && last.res){
    const re = el('button', '', 'やり直す'); re.type = 'button'; re.onclick = runJa; ft.append(re);
  }
  if(busy){
    const st = el('button', '', '中止'); st.type = 'button'; st.onclick = () => { busy?.abort(); }; ft.append(st);
  }
  if(last.res){
    const cp = el('button', '', 'コピー'); cp.type = 'button'; cp.onclick = () => copyText(resultText(), '結果'); ft.append(cp);
  }
  if(func === 'organize' && last.res?.groups?.length){
    const dr = el('button', '', '辞書に登録 ▾'); dr.type = 'button';
    dr.onclick = () => openMenu(dr, last.res.groups.map(g => ({
      icon: '$', label: g.category, desc: g.text.length > 46 ? g.text.slice(0, 45) + '…' : g.text,
      action: () => { setMode('sozai'); trySelect({type: 'dict', name: '', isNew: true, seed: {name: '', category: g.category, content: g.text, memo: ''}}); },
    })), {width: 340});
    ft.append(dr);
  }
  const sp = el('span', 'lr-sp',
    func === 'convert' ? 'LoRA・$辞書・__ワイルドカード__ はそのまま残します'
    : func === 'organize' ? 'タグそのものは書き換えません（分類と並びだけ）' : 'Ctrl+Enter で作る');
  ft.append(sp);
  p.append(ft);
}

function adopt(){
  const text = resultText();
  if(!text) return;
  const ta = $('pos');
  replaceRange(ta, 0, ta.value.length, text, text.length, text.length);
  renderChips(); syncPromptHl(); save();
  closeLlmPanel();
  toast('プロンプトを置き換えました（Ctrl+Z で元に戻せます）', 2200);
}

async function call(func, text, extra = {}){
  busy?.abort();
  const ac = new AbortController(); busy = ac;
  last = {func, input: text, res: null, err: null};
  showPanel(); render();
  try{
    const r = await fetch('/api/llm/run', {method: 'POST', headers: {'Content-Type': 'application/json'}, signal: ac.signal,
      body: JSON.stringify({func, text, profile: appState.curProfile, mode: func === 'organize' ? orgMode() : null, ...extra})});
    const j = await r.json().catch(() => ({}));
    if(busy !== ac) return;
    if(!r.ok) last.err = j.detail || `失敗しました（${r.status}）`;
    else last.res = j;
  }catch(e){
    if(busy !== ac) return;
    last.err = e.name === 'AbortError' ? '中止しました' : 'サーバーに接続できません';
  }
  busy = null;
  render();
}

export function runLlm(func, opts = {}){
  closeMenu();
  if(func === 'ja'){
    if(last?.func !== 'ja') last = {func: 'ja', input: store.get('llmJaLast', ''), res: null, err: null};
    showPanel(); render();
    return;
  }
  const text = opts.input ?? $('pos').value;
  if(!text.trim()){ toast('ポジティブが空です', 1800); return; }
  call(func, text);
}
function runJa(){
  const t = $('llmJaIn')?.value.trim();
  if(!t){ $('llmJaIn')?.focus(); return; }
  store.set('llmJaLast', t);
  call('ja', t);
}
export function reopenLast(){ if(last){ showPanel(); render(); } }

// ---------- ✦ LLM メニュー ----------
function closeMenu(){ menuEl?.remove(); menuEl = null; }
function openMenu(anchor, items, opts = {}){
  closeMenu();
  const m = el('div', 'llm-menu'); m.setAttribute('role', 'menu');
  if(opts.width) m.style.width = opts.width + 'px';
  for(const it of items){
    if(it.sep){ m.append(el('div', 'lm-sep')); continue; }
    const b = el('button', 'lm-it'); b.type = 'button'; b.setAttribute('role', 'menuitem');
    b.append(el('span', 'lm-ic', it.icon || ''));
    const tx = el('span', 'lm-tx'); tx.append(el('b', '', it.label)); if(it.desc) tx.append(el('small', '', it.desc));
    b.append(tx);
    b.onclick = () => { closeMenu(); it.action(); };
    m.append(b);
  }
  if(opts.footer){
    const f = el('div', 'lm-ft');
    f.append(el('span', '', opts.footer));
    const go = el('button', 'lm-link', 'LLM タブで調整 →'); go.type = 'button';
    go.onclick = () => { closeMenu(); setMode('llm'); };
    f.append(go); m.append(f);
  }
  document.body.append(m);
  const r = anchor.getBoundingClientRect(), mr = m.getBoundingClientRect();
  m.style.left = Math.max(8, Math.min(r.right - mr.width, innerWidth - mr.width - 8)) + 'px';
  m.style.top = (r.bottom + 6 + mr.height > innerHeight - 8 ? Math.max(8, r.top - mr.height - 6) : r.bottom + 6) + 'px';
  menuEl = m;
  m.querySelector('.lm-it')?.focus();
}
function menuItems(){
  const items = LLM_FUNCS.map(f => ({...f, action: () => runLlm(f.id)}));
  if(last && !llmPanelOpen()) items.push({sep: true}, {icon: '↺', label: '前回の結果を開く', desc: LABEL[last.func], action: reopenLast});
  return items;
}

// 右クリックメニュー用（ポジティブ欄）
export function llmCtxItems(){
  const sub = LLM_FUNCS.map(f => ({label: f.label, sub: modelOf(f.id), action: () => runLlm(f.id)}));
  if(last && !llmPanelOpen()) sub.push({sep: true}, {label: '前回の結果を開く', action: reopenLast});
  return {label: '✦ LLM', submenu: sub};
}

export function initLlmAssist(){
  const btn = el('button', 'llm-btn', '✦ LLM'); btn.type = 'button'; btn.id = 'llmBtn';
  btn.title = 'LLM：自然文に変換・日本語から作る・整理する';
  btn.onclick = e => {
    e.stopPropagation();
    if(menuEl){ closeMenu(); return; }
    openMenu(btn, menuItems(), {width: 300, footer: `モデル: ${modelOf('convert')}`});
  };
  $('tagAcTog').before(btn);
  panel();
  document.addEventListener('mousedown', e => { if(menuEl && !menuEl.contains(e.target) && e.target !== btn) closeMenu(); });
  document.addEventListener('keydown', e => {
    if(e.key !== 'Escape' || e.defaultPrevented) return;
    if(menuEl){ e.preventDefault(); closeMenu(); return; }
    if(!llmPanelOpen() || document.body.classList.contains('mode-llm')) return;
    if(document.querySelector('dialog[open], .ctxm, .pop')) return;
    e.preventDefault(); closeLlmPanel();
  });
  window.addEventListener('llmcfgchange', loadLlmCfg);
  loadLlmCfg();
}
