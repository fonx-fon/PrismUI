// LLM タブ：機能ごとのプリセット（モデル・温度・システムプロンプト）の編集、試し実行、履歴
import { $, askConfirm, copyText, el, store, toast } from '../core/dom.js';
import { appState } from '../core/state.js';
import { escHtml, replaceRange, syncPromptHl } from '../prompt/highlight.js';
import { LLM_FUNCS, composeConvert } from '../prompt/llm-assist.js';
import { save } from '../studio/form.js';
import { renderChips } from '../studio/models.js';
import { setMode } from './sozai.js';

let cfg = null, models = [], modelErr = '', hist = [];
let curFunc = store.get('llmTabFunc', 'convert');
let dirty = false;
let test = {input: '', res: null, err: '', busy: null};

const VARS = {
  convert: '{{profile}} が使えます。入力のタグはユーザーメッセージで渡します',
  ja: '{{profile}} {{format}} が使えます（{{format}} は SDXL ならタグだけ、Anima ならタグ＋自然文の指示に置き換わります）',
  organize: '{{categories}} {{profile}} が使えます。返事は JSON（番号→分類）に固定しています',
};
const fc = () => cfg.funcs[curFunc];
const cur = () => fc().presets.find(p => p.id === fc().active) || fc().presets[0];
const label = f => LLM_FUNCS.find(x => x.id === f)?.label || f;

async function load(){
  const [c, m, h] = await Promise.all([
    fetch('/api/llm/config').then(r => r.json()).catch(() => null),
    fetch('/api/llm/models').then(async r => r.ok ? r.json() : Promise.reject((await r.json().catch(() => ({}))).detail || 'Ollama に接続できません')).catch(e => ({error: String(e)})),
    fetch('/api/llm/history').then(r => r.json()).catch(() => ({items: []})),
  ]);
  if(c) cfg = c;
  models = m?.models || []; modelErr = m?.error || '';
  hist = h?.items || [];
  dirty = false;
  render();
}
function markDirty(){ if(!dirty){ dirty = true; $('lvSave')?.classList.add('dirty'); } }

async function saveCfg(){
  const body = {funcs: Object.fromEntries(Object.entries(cfg.funcs).map(([k, v]) => [k, {active: v.active, presets: v.presets}])), categories: cfg.categories};
  const r = await fetch('/api/llm/config', {method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  if(!r.ok){ toast('保存できませんでした', 2400); return; }
  dirty = false; $('lvSave')?.classList.remove('dirty');
  toast('LLM の設定を保存しました', 1400);
  window.dispatchEvent(new Event('llmcfgchange'));
}

function chipRow(opts, val, onPick){
  const d = el('div', 'lv-chips');
  for(const [v, lab] of opts){
    const b = el('button', v === val ? 'on' : '', lab); b.type = 'button';
    b.onclick = () => { onPick(v); render(); };
    d.append(b);
  }
  return d;
}
function fld(lab, ...kids){ const f = el('div', 'lv-fld'); f.append(el('label', '', lab), ...kids); return f; }

function renderLeft(){
  const l = el('div', 'lv-l');
  l.append(el('div', 'lv-lg', '機能'));
  for(const f of LLM_FUNCS){
    const b = el('button', 'lv-fn' + (f.id === curFunc ? ' on' : '')); b.type = 'button';
    b.append(el('span', 'lv-ic', f.icon), el('span', '', f.label));
    b.onclick = () => { curFunc = f.id; store.set('llmTabFunc', curFunc); test.res = null; test.err = ''; render(); };
    l.append(b);
    for(const p of cfg.funcs[f.id].presets){
      const on = cfg.funcs[f.id].active === p.id;
      const r = el('button', 'lv-pr' + (on ? ' on' : '')); r.type = 'button';
      r.title = on ? 'スタジオではこのプリセットを使います' : 'クリックでこのプリセットを使う';
      r.append(el('span', '', p.name), el('small', '', p.model || '先頭のモデル'));
      r.onclick = () => { cfg.funcs[f.id].active = p.id; curFunc = f.id; store.set('llmTabFunc', curFunc); markDirty(); render(); };
      l.append(r);
    }
  }
  const sp = el('div', 'lv-grow'); l.append(sp);
  l.append(el('div', 'lv-hint', '● の付いたプリセットをスタジオで使います'));
  const dup = el('button', 'ghost', '＋ このプリセットを複製'); dup.type = 'button';
  dup.onclick = () => {
    const p = cur(), id = Math.random().toString(36).slice(2, 10);
    fc().presets.push({...p, id, name: p.name + ' のコピー'}); fc().active = id; markDirty(); render();
    setTimeout(() => $('lvName')?.select(), 0);
  };
  l.append(dup);
  if(fc().presets.length > 1){
    const del = el('button', 'ghost lv-del', 'このプリセットを削除'); del.type = 'button';
    del.onclick = async () => {
      if(!await askConfirm({title: 'プリセットを削除', message: `「${cur().name}」を削除します（保存するまで確定しません）`})) return;
      fc().presets = fc().presets.filter(p => p.id !== fc().active); fc().active = fc().presets[0].id; markDirty(); render();
    };
    l.append(del);
  }
  return l;
}

function renderCenter(){
  const p = cur();
  const c = el('div', 'lv-c');
  const top = el('div', 'lv-row');
  top.append(el('b', 'lv-title', label(curFunc)), el('span', 'lv-mute', '／ プリセット'));
  const nm = el('input'); nm.id = 'lvName'; nm.value = p.name; nm.maxLength = 40; nm.className = 'lv-name';
  nm.oninput = () => { p.name = nm.value; markDirty(); };
  nm.onchange = () => render();
  top.append(nm, el('span', 'lv-grow'));
  const rs = el('button', '', '標準に戻す'); rs.type = 'button'; rs.title = 'システムプロンプトを最初の内容に戻します';
  rs.onclick = () => { p.system = cfg.defaults[curFunc].system; if(curFunc === 'organize') cfg.categories = [...cfg.default_categories]; markDirty(); render(); };
  const sv = el('button', 'lv-save' + (dirty ? ' dirty' : ''), '保存'); sv.type = 'button'; sv.id = 'lvSave'; sv.onclick = saveCfg;
  top.append(rs, sv);
  c.append(top);

  const row = el('div', 'lv-row wrap');
  const sel = el('select'); sel.className = 'lv-model';
  sel.append(new Option('先頭のモデル（自動）', ''));
  for(const m of models) sel.append(new Option(`${m.name}${m.params ? '  · ' + m.params : ''}`, m.name));
  if(p.model && !models.some(m => m.name === p.model)) sel.append(new Option(p.model + '（見つかりません）', p.model));
  sel.value = p.model || '';
  sel.onchange = () => { p.model = sel.value; markDirty(); render(); };
  const rf = el('button', 'ghost lv-icon', '↻'); rf.type = 'button'; rf.title = 'Ollama のモデル一覧を取り直す'; rf.onclick = load;
  const mrow = el('div', 'lv-inl'); mrow.append(el('label', '', 'モデル'), sel, rf);
  const tmp = el('input'); tmp.type = 'number'; tmp.step = '0.05'; tmp.min = '0'; tmp.max = '2'; tmp.value = p.temperature; tmp.className = 'lv-num';
  tmp.oninput = () => { p.temperature = parseFloat(tmp.value) || 0; markDirty(); };
  const trow = el('div', 'lv-inl'); trow.append(el('label', '', '温度'), tmp);
  const krow = el('div', 'lv-inl'); krow.append(el('label', '', '考えさせる'), chipRow([[false, 'しない'], [true, 'する']], !!p.think, v => { p.think = v; markDirty(); }));
  krow.title = 'Qwen3 などの考えるモデルで、答える前に考えさせるか（する＝遅いが丁寧）';
  row.append(mrow, trow, krow);
  c.append(row);
  if(modelErr) c.append(el('div', 'lv-err', modelErr));

  if(curFunc === 'convert'){
    c.append(fld('出力の形（スタジオでの最初の表示）', chipRow([['tags_nat', 'タグ＋自然文'], ['nat', '自然文だけ']], p.style || 'tags_nat', v => { p.style = v; markDirty(); })));
  }
  if(curFunc === 'organize'){
    const ci = el('input'); ci.className = 'lv-cats'; ci.value = cfg.categories.join('、');
    ci.placeholder = '品質、キャラ・外見、服装 …';
    ci.oninput = () => { cfg.categories = ci.value.split(/[、,，\n]/).map(s => s.trim()).filter(Boolean); markDirty(); };
    c.append(fld('分類（この順に並べます。「、」区切り。LoRA と その他 は自動で付きます）', ci));
  }
  const ta = el('textarea', 'lv-sys'); ta.value = p.system; ta.spellcheck = false;
  ta.oninput = () => { p.system = ta.value; markDirty(); };
  const f = fld('システムプロンプト', ta); f.classList.add('grow');
  f.querySelector('label').append(el('span', 'lv-mute', '　' + VARS[curFunc]));
  c.append(f);
  return c;
}

function testOutputText(){
  const r = test.res; if(!r) return '';
  if(curFunc === 'convert') return composeConvert(test.input, r, cur().style || 'tags_nat');
  return r.output || '';
}
function renderRight(){
  const r = el('div', 'lv-r');
  const h = el('div', 'lv-row'); h.append(el('b', '', '試す'), el('span', 'lv-grow'), el('span', 'lv-mute sm', '保存前の内容で試せます'));
  r.append(h);
  const inp = el('textarea', 'lv-box lv-in'); inp.spellcheck = false;
  inp.placeholder = curFunc === 'ja' ? '日本語で場面を書く' : 'プロンプト（空なら生成画面のポジティブを使います）';
  inp.value = test.input;
  inp.oninput = () => { test.input = inp.value; };
  inp.onkeydown = e => { if(e.key === 'Enter' && (e.ctrlKey || e.metaKey)){ e.preventDefault(); e.stopPropagation(); run(); } };
  r.append(fld(curFunc === 'ja' ? '入力（日本語）' : '入力', inp));
  const br = el('div', 'lv-row');
  const go = el('button', 'lv-run', test.busy ? '実行中…' : '▶ 実行'); go.type = 'button'; go.disabled = !!test.busy; go.onclick = run; go.title = 'Ctrl+Enter';
  br.append(go);
  if(test.busy){ const st = el('button', '', '中止'); st.type = 'button'; st.onclick = () => test.busy?.abort(); br.append(st); }
  if(curFunc !== 'ja'){ const im = el('button', '', '生成画面から取り込む'); im.type = 'button'; im.onclick = () => { test.input = $('pos').value; renderRightOnly(); }; br.append(im); }
  br.append(el('span', 'lv-grow'));
  if(test.res) br.append(el('span', 'lv-mute sm', `${test.res.model} · ${(test.res.ms / 1000).toFixed(1)}秒${test.res.tokens ? ' · ' + test.res.tokens + ' tok' : ''}`));
  r.append(br);
  const out = el('div', 'lv-box lv-out');
  if(test.err) out.append(el('span', 'lv-errt', test.err));
  else if(test.res){
    let hh = escHtml(testOutputText()).replace(/^(\/\/.*)$/gm, '<span class="lr-cm">$1</span>');
    if(curFunc === 'convert' && test.res.sentence){ const s = escHtml(test.res.sentence); hh = hh.replace(s, `<span class="lr-add">${s}</span>`); }
    out.innerHTML = hh;
  } else out.append(el('span', 'lv-mute', test.busy ? 'LLM が考えています…' : 'ここに結果が出ます'));
  r.append(fld('出力', out));
  for(const w of test.res?.warnings || []) r.append(el('div', 'lr-note', '⚠ ' + w));
  if(test.res?.duplicates?.length) r.append(el('div', 'lr-note', '⚠ 重複：' + [...new Set(test.res.duplicates)].join(' / ')));
  if(test.res){
    const ar = el('div', 'lv-row');
    const send = el('button', '', '生成画面に送る'); send.type = 'button';
    send.onclick = () => {
      const t = testOutputText(), ta = $('pos');
      setMode('gen');
      replaceRange(ta, 0, ta.value.length, t, t.length, t.length);
      renderChips(); syncPromptHl(); save();
      toast('ポジティブを置き換えました（Ctrl+Z で元に戻せます）', 2200);
    };
    const cp = el('button', '', 'コピー'); cp.type = 'button'; cp.onclick = () => copyText(testOutputText(), '結果');
    ar.append(send, cp); r.append(ar);
  }
  const hh = el('div', 'lv-row'); hh.append(el('div', 'lv-lg', '履歴'), el('span', 'lv-grow'));
  if(hist.length){
    const clr = el('button', 'ghost sm', '消す'); clr.type = 'button';
    clr.onclick = async () => { if(!await askConfirm({title: '履歴を消す', message: 'LLM の履歴をすべて消します'})) return; await fetch('/api/llm/history', {method: 'DELETE'}); hist = []; render(); };
    hh.append(clr);
  }
  r.append(hh);
  const hl = el('div', 'lv-hist');
  if(!hist.length) hl.append(el('div', 'lv-mute sm', 'まだありません'));
  for(const it of hist.slice(0, 60)){
    const b = el('button', 'lv-hi'); b.type = 'button';
    const d = new Date(it.t * 1000);
    b.append(el('span', 'lv-mute', `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`),
      el('span', 'lv-hf', label(it.func).slice(0, 2)),
      el('b', '', (it.output || '').replace(/\s+/g, ' ')), el('small', '', it.model || ''));
    b.title = `入力：\n${it.input}\n\n出力：\n${it.output}`;
    b.onclick = () => { curFunc = it.func; store.set('llmTabFunc', curFunc); test = {input: it.input, res: {output: it.output, sentence: it.func === 'convert' ? it.output : '', keep: [], model: it.model, ms: it.ms || 0}, err: '', busy: null}; render(); };
    hl.append(b);
  }
  r.append(hl);
  return r;
}

async function run(){
  if(!test.input.trim() && curFunc !== 'ja') test.input = $('pos').value;
  if(!test.input.trim()){ toast('入力が空です', 1600); return; }
  test.busy?.abort();
  const ac = new AbortController(); test.busy = ac; test.res = null; test.err = ''; renderRightOnly();
  try{
    const r = await fetch('/api/llm/run', {method: 'POST', headers: {'Content-Type': 'application/json'}, signal: ac.signal,
      body: JSON.stringify({func: curFunc, text: test.input, profile: appState.curProfile, preset: cur(), mode: store.get('llmOrgMode', 'keep')})});
    const j = await r.json().catch(() => ({}));
    if(test.busy !== ac) return;
    if(!r.ok) test.err = j.detail || `失敗しました（${r.status}）`; else test.res = j;
  }catch(e){ if(test.busy !== ac) return; test.err = e.name === 'AbortError' ? '中止しました' : 'サーバーに接続できません'; }
  test.busy = null;
  renderRightOnly();
  fetch('/api/llm/history').then(r => r.json()).then(h => { hist = h.items || []; renderRightOnly(); }).catch(() => {});
}

function renderRightOnly(){
  const old = $('llmView').querySelector('.lv-r');
  if(old) old.replaceWith(renderRight()); else render();
}
function render(){
  const v = $('llmView');
  if(!cfg){ v.replaceChildren(el('div', 'lv-mute', '読み込み中…')); return; }
  if(!cfg.funcs[curFunc]) curFunc = 'convert';
  const scroll = v.querySelector('.lv-c')?.scrollTop;
  v.replaceChildren(renderLeft(), renderCenter(), renderRight());
  if(scroll) v.querySelector('.lv-c').scrollTop = scroll;
}

export function initLlmView(){
  window.addEventListener('modechange', e => { if(e.detail === 'llm') load(); });
  window.addEventListener('beforeunload', e => { if(dirty){ e.preventDefault(); e.returnValue = ''; } });
}
