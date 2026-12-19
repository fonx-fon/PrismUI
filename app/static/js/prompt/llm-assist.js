// LLM 補助（スタジオ）：✦ LLM メニュー・右クリック・結果欄（× / Esc / 採用で閉じる、前回の結果を開ける）
import { $, copyText, el, postJSON, store, toast } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { appState } from '../core/state.js';
import { escHtml, replaceRange, syncPromptHl } from './highlight.js';
import { dictNames } from './prompts-core.js';
import { save } from '../studio/form.js';
import { renderChips } from '../studio/models.js';
import { setMode, trySelect } from '../views/prompts.js';

export const LLM_FUNCS = [
  {id: 'convert', icon: t('prompt.llm.text'), label: t('prompt.llm.tagsSentence')},
  {id: 'ja', icon: '✎', label: t('prompt.llm.fromDescription')},
  {id: 'organize', icon: '≡', label: t('prompt.llm.organize')},
];
const LABEL = Object.fromEntries(LLM_FUNCS.map(f => [f.id, f.label]));

let llmCfg = null;          // /api/llm/config
let models = null;          // Ollama のモデル一覧（メニューを開くたびに読み直す。読めなかったときは null）
let modelsErr = '';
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
// 詳細設定（LLM タブ）がオンならプリセットのモデル（空なら共通のモデル）、オフなら共通のモデル
const modelOf = f => (llmCfg?.advanced ? activePreset(f)?.model : '') || llmCfg?.model || t('prompt.llm.firstModel');

async function loadModels(){
  try{
    const r = await fetch('/api/llm/models');
    const j = await r.json().catch(() => ({}));
    if(r.ok){ models = j.models || []; modelsErr = ''; } else { models = null; modelsErr = j.detail || t('llm.canTConnectOllama'); }
  }catch{ models = null; modelsErr = t('llm.canTConnectOllama'); }
}
// どの機能でも使うモデル・考える設定を保存する。保存できなかったら元の値に戻して false を返す
async function saveCommon(patch){
  if(!llmCfg) return false;
  const prev = {model: llmCfg.model, think: llmCfg.think};
  const next = {...prev, ...patch};
  const r = await fetch('/api/llm/common', {method: 'PUT', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({model: next.model || '', think: !!next.think})}).catch(() => null);
  if(!r?.ok){ toast(t('common.saveFailed'), 2400); return false; }
  Object.assign(llmCfg, next);
  return true;
}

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
  const meta = last.res ? `${last.res.model} · ${t('prompt.llm.s', {s: (last.res.ms / 1000).toFixed(1)})}` : (busy ? `${modelOf(func)} · ${t('prompt.llm.thinking')}` : modelOf(func));
  h.append(el('span', 'lr-m' + (busy ? ' busy' : ''), meta));
  if(func === 'convert' && last.res) h.append(seg([['tags_nat', t('prompt.llm.tagsSentence2')], ['nat', t('prompt.llm.sentenceOnly')]], convStyle(), v => { store.set('llmConvStyle', v); render(); }));
  if(func === 'organize' && last.res) h.append(seg([['keep', t('prompt.llm.keepOrder')], ['regroup', t('prompt.llm.regroup')]], orgMode(), v => { store.set('llmOrgMode', v); render(); }));
  if(func === 'ja') h.append(seg([['replace', t('prompt.llm.replace')], ['append', t('prompt.llm.append')]], jaMode(), v => { store.set('llmJaMode', v); render(); }));
  const x = el('button', 'lr-x', '×'); x.type = 'button'; x.title = t('prompt.llm.closeEsc'); x.setAttribute('aria-label', t('common.close'));
  x.onclick = closeLlmPanel;
  h.append(x);
  p.append(h);

  // 日本語入力
  if(func === 'ja'){
    const row = el('div', 'lr-ja');
    const ta = el('textarea'); ta.id = 'llmJaIn'; ta.rows = 2; ta.spellcheck = false;
    ta.placeholder = t('prompt.llm.describeSceneEGLakeside');
    ta.value = last.input || store.get('llmJaLast', '');
    ta.onkeydown = e => { if(e.key === 'Enter' && (e.ctrlKey || e.metaKey)){ e.preventDefault(); e.stopPropagation(); runJa(); } };
    const go = el('button', 'lr-go', busy ? t('prompt.llm.creating') : t('prompt.llm.create')); go.type = 'button'; go.disabled = !!busy;
    go.title = 'Ctrl+Enter'; go.onclick = runJa;
    row.append(ta, go);
    p.append(row);
    if(!last.res && !busy && !last.err){ setTimeout(() => ta.focus(), 0); }
  }

  if(last.err){
    p.append(el('div', 'lr-err', last.err));
  } else if(busy && func !== 'ja'){
    p.append(el('div', 'lr-wait', t('prompt.llm.thinking')));
  }

  if(last.res){
    const after = resultText();
    const cols = el('div', func === 'ja' ? 'lr-cols one' : 'lr-cols');
    if(func !== 'ja'){
      const a = el('div', 'lr-col'); a.append(el('div', 'lr-t', t('prompt.llm.current')));
      const ab = el('div', 'lr-body'); ab.innerHTML = hl(last.input, ''); a.append(ab); cols.append(a);
    }
    const b = el('div', 'lr-col after');
    const bt = func === 'organize' ? (orgMode() === 'regroup' ? t('prompt.llm.organizedRegrouped') : t('prompt.llm.organizedOrderKept'))
      : func === 'ja' ? t('prompt.llm.result') : t('prompt.llm.converted');
    b.append(el('div', 'lr-t', bt));
    const bb = el('div', 'lr-body'); bb.innerHTML = hl(after, func); b.append(bb);
    cols.append(b);
    p.append(cols);

    const notes = [...(last.res.warnings || [])];
    if(func === 'organize' && last.res.duplicates?.length) notes.push(t('prompt.llm.duplicates') + [...new Set(last.res.duplicates)].join(' / '));
    if(func === 'organize' && orgMode() === 'regroup') notes.push(t('prompt.llm.reorderingTagsMaySlightlyChange'));
    for(const n of notes) p.append(el('div', 'lr-note', '⚠ ' + n));
  }

  // 下のボタン
  const ft = el('div', 'lr-ft');
  if(last.res){
    const ok = el('button', 'lr-go', t('prompt.llm.apply')); ok.type = 'button'; ok.onclick = adopt; ft.append(ok);
  }
  if(func !== 'ja' && (last.res || last.err)){
    const re = el('button', '', t('prompt.llm.retry')); re.type = 'button'; re.onclick = () => runLlm(func, {input: last.input}); ft.append(re);
  }
  if(func === 'ja' && last.res){
    const re = el('button', '', t('prompt.llm.retry')); re.type = 'button'; re.onclick = runJa; ft.append(re);
  }
  if(busy){
    const st = el('button', '', t('prompt.llm.stop')); st.type = 'button'; st.onclick = () => { busy?.abort(); }; ft.append(st);
  }
  if(last.res){
    const cp = el('button', '', t('common.copy')); cp.type = 'button'; cp.onclick = () => copyText(resultText(), t('prompt.llm.result')); ft.append(cp);
  }
  if(func === 'organize' && last.res?.groups?.length){
    const dr = el('button', '', t('prompt.llm.addDictionary')); dr.type = 'button';
    dr.onclick = () => openMenu(dr, last.res.groups.map(g => {
      const key = uniqueDictKey(g.key || '');
      return {
        icon: '$', label: key ? `${key} · ${g.category}` : g.category,
        desc: g.text.length > 46 ? g.text.slice(0, 45) + '…' : g.text,
        action: () => { setMode('prompts'); trySelect({type: 'dict', name: '', isNew: true, seed: {name: key, category: g.category, content: g.text, memo: ''}}); },
      };
    }), {width: 340});
    ft.append(dr);
  }
  const sp = el('span', 'lr-sp');
  ft.append(sp);
  p.append(ft);
}

function uniqueDictKey(base){
  if(!base) return '';
  const used = dictNames();
  if(!used.has(base)) return base;
  for(let i = 2; i < 100; i++){
    const k = `${base}_${i}`;
    if(!used.has(k)) return k;
  }
  return base;
}

function adopt(){
  const text = resultText();
  if(!text) return;
  const ta = $('pos');
  replaceRange(ta, 0, ta.value.length, text, text.length, text.length);
  renderChips(); syncPromptHl(); save();
  closeLlmPanel();
  toast(t('prompt.llm.promptReplacedCtrlZUndo'), 2200);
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
    if(!r.ok) last.err = j.detail || t('prompt.llm.failed', {status: r.status});
    else last.res = j;
  }catch(e){
    if(busy !== ac) return;
    last.err = e.name === 'AbortError' ? t('prompt.llm.stopped') : t('prompt.llm.canTConnectServer');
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
  if(!text.trim()){ toast(t('prompt.llm.positivePromptEmpty'), 1800); return; }
  call(func, text);
}
function runJa(){
  const txt = $('llmJaIn')?.value.trim();
  if(!txt){ $('llmJaIn')?.focus(); return; }
  store.set('llmJaLast', txt);
  call('ja', txt);
}
export function reopenLast(){ if(last){ showPanel(); render(); } }

// ---------- ✦ LLM メニュー ----------
function closeMenu(){ menuEl?.remove(); menuEl = null; }
function openMenu(anchor, items, opts = {}){
  closeMenu();
  const m = el('div', 'llm-menu'); m.setAttribute('role', 'menu');
  if(opts.width) m.style.width = `min(${opts.width / 16}rem, calc(100vw - 1rem))`;
  for(const it of items){
    if(it.sep){ m.append(el('div', 'lm-sep')); continue; }
    const b = el('button', 'lm-it'); b.type = 'button'; b.setAttribute('role', 'menuitem');
    b.append(el('span', 'lm-ic', it.icon || ''));
    const tx = el('span', 'lm-tx'); tx.append(el('b', '', it.label)); if(it.desc) tx.append(el('small', '', it.desc));
    b.append(tx);
    b.onclick = () => { closeMenu(); it.action(); };
    m.append(b);
  }
  if(opts.footer) m.append(opts.footer);
  document.body.append(m);
  const r = anchor.getBoundingClientRect(), mr = m.getBoundingClientRect();
  m.style.left = Math.max(8, Math.min(r.right - mr.width, innerWidth - mr.width - 8)) + 'px';
  m.style.top = (r.bottom + 6 + mr.height > innerHeight - 8 ? Math.max(8, r.top - mr.height - 6) : r.bottom + 6) + 'px';
  menuEl = m;
  m.querySelector('.lm-it')?.focus();
}
// メニューの下：どの機能でも使うモデルと考える設定（詳細設定がオンなら、考える設定は LLM タブのプリセットで）
function fillModels(sel){
  const cur = llmCfg?.model || '';
  sel.disabled = !llmCfg;
  const opts = [new Option(t('prompt.llm.firstModel'), '')];
  for(const m of models || []) opts.push(new Option(`${m.name}${m.params ? '  · ' + m.params : ''}`, m.name));
  if(cur && models && !models.some(m => m.name === cur)) opts.push(new Option(cur + t('llm.notFound'), cur));
  else if(cur && !models) opts.push(new Option(cur, cur));
  sel.replaceChildren(...opts);
  sel.value = cur;
  sel.title = modelsErr || t('prompt.llm.modelTip');
  sel.classList.toggle('err', !!modelsErr);
}
function menuFooter(){
  const wrap = el('div', 'lm-fw');
  const f = el('div', 'lm-ft');
  const err = el('div', 'lm-err'); err.hidden = true;
  const sel = el('select', 'lm-model'); sel.setAttribute('aria-label', t('prompt.llm.modelTip'));
  sel.onchange = async () => { await saveCommon({model: sel.value}); fillModels(sel); };
  f.append(sel);
  const th = el('button', 'lm-think', t('llm.thinking')); th.type = 'button'; th.title = t('prompt.llm.thinkTip');
  const go = el('button', 'lm-link', t('prompt.llm.adjustLLMTab')); go.type = 'button';
  go.onclick = () => { closeMenu(); setMode('llm'); };
  // 詳細設定がオンなら考える設定は LLM タブのプリセットで決めるので、代わりに LLM タブへの入口を出す
  const sync = () => {
    fillModels(sel);
    const adv = !!llmCfg?.advanced;
    th.hidden = adv; go.hidden = !adv;
    th.disabled = !llmCfg;
    th.classList.toggle('on', !!llmCfg?.think); th.setAttribute('aria-pressed', String(!!llmCfg?.think));
    err.textContent = modelsErr; err.hidden = !modelsErr;
  };
  th.onclick = async () => { th.disabled = true; await saveCommon({think: !llmCfg?.think}); sync(); };
  f.append(th, go);
  wrap.append(f, err);
  sync();
  // 設定がまだ読めていなければ読み直す（起動直後・読み込みに失敗したとき）
  Promise.all([llmCfg ? null : loadLlmCfg(), loadModels()]).then(() => { if(sel.isConnected) sync(); });
  return wrap;
}
function menuItems(){
  const items = LLM_FUNCS.map(f => ({...f, action: () => runLlm(f.id)}));
  if(last && !llmPanelOpen()) items.push({sep: true}, {icon: '↺', label: t('prompt.llm.reopenLastResult'), desc: LABEL[last.func], action: reopenLast});
  return items;
}

// 右クリックメニュー用（ポジティブ欄）
export function llmCtxItems(){
  const sub = LLM_FUNCS.map(f => ({label: f.label, sub: modelOf(f.id), action: () => runLlm(f.id)}));
  if(last && !llmPanelOpen()) sub.push({sep: true}, {label: t('prompt.llm.reopenLastResult'), action: reopenLast});
  return {label: '✦ LLM', submenu: sub};
}

export function initLlmAssist(){
  const btn = el('button', 'llm-btn llm-only', '✦ LLM'); btn.type = 'button'; btn.id = 'llmBtn';
  btn.title = t('prompt.llm.llmTagsSentenceDescriptionOrganize');
  btn.onclick = e => {
    e.stopPropagation();
    if(menuEl){ closeMenu(); return; }
    openMenu(btn, menuItems(), {width: 300, footer: menuFooter()});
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
  window.addEventListener('llmadvancedchange', () => { closeMenu(); loadLlmCfg(); });
  window.addEventListener('llmenabledchange', e => { if(!e.detail){ closeMenu(); closeLlmPanel(); } });
  loadLlmCfg();
}
