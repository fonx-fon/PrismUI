import { $, el, store, toast } from '../core/dom.js';
import { closePop, pick } from '../core/menus.js';
import { DEF, FIELDS, GEN_KEYS, appState } from '../core/state.js';
import { openToken } from '../prompt/assist.js';
import { DICT_TOKEN, WILD_TOKEN, maskComments, syncPromptHl } from '../prompt/highlight.js';
import { dictNames, sz, wildExists } from '../prompt/sozai-core.js';
import { openDetail } from './detail.js';
import { applyForm, ensureOpt, save, updCanvasUI } from './form.js';
import { poll } from './queue.js';

export let loras = [];
// ---------- チェックポイント / LoRA の一覧 ----------
function makeBrowser(kind, opts){
  const pane = $('pane-' + kind);
  pane.innerHTML = `<div class="mbtool"><input type="search" placeholder="名前・タグで検索" autocomplete="off"><span class="cnt"></span>
    <button class="ghost" type="button" title="フォルダを読み直す">↻ 読み直す</button></div>
    <div class="mbbody"><nav class="tree"></nav><div class="cards"></div></div>`;
  const q = pane.querySelector('input'), cnt = pane.querySelector('.cnt'), tree = pane.querySelector('.tree'), cards = pane.querySelector('.cards');
  const st = store.get('browser:' + kind, {folder:'', closed:[]});
  let items = [];
  const save_ = () => store.set('browser:' + kind, st);
  function buildTree(){
    const root = {name:'すべて', path:'', kids:{}, n:0};
    for(const it of items){
      root.n++; let node = root; const parts = it.name.split('/').slice(0, -1), acc = [];
      for(const part of parts){ acc.push(part); node = node.kids[part] ??= {name:part, path:acc.join('/'), kids:{}, n:0}; node.n++; }
    }
    tree.innerHTML = '';
    const walk = (node, depth) => {
      const kids = Object.values(node.kids).sort((a,b) => a.name.localeCompare(b.name, 'ja'));
      const closed = st.closed.includes(node.path);
      const elNode = document.createElement('div'); elNode.className = 'node' + (st.folder === node.path ? ' sel' : '');
      elNode.style.paddingLeft = (6 + depth * 12) + 'px'; elNode.title = node.path || 'すべて';
      elNode.innerHTML = `<span class="tw">${kids.length ? (closed ? '▸' : '▾') : ''}</span><span class="nm"></span><span class="n">${node.n}</span>`;
      elNode.querySelector('.nm').textContent = node.name;
      elNode.querySelector('.tw').onclick = e => { if(!kids.length) return; e.stopPropagation();
        st.closed = closed ? st.closed.filter(x => x !== node.path) : [...st.closed, node.path]; save_(); buildTree(); };
      elNode.onclick = () => { st.folder = node.path; save_(); buildTree(); render(); };
      tree.append(elNode);
      if(!closed) for(const k of kids) walk(k, depth + 1);
    };
    walk(root, 0);
  }
  function render(){
    const f = st.folder, word = q.value.trim().toLowerCase();
    const hay = it => (it._hay ??= [it.name, it.info?.model_name, it.info?.version_name, it.info?.base_model,
      ...(it.info?.tags || []), ...(it.info?.trained_words || [])].filter(Boolean).join('\n').toLowerCase());
    const hit = items.filter(it => (!f || it.name.startsWith(f + '/')) && (!word || hay(it).includes(word)));
    cnt.textContent = `${hit.length} 件`;
    cards.innerHTML = '';
    if(!hit.length){ cards.innerHTML = `<div class="none">${items.length ? '該当なし' : opts.empty}</div>`; return; }
    for(const it of hit){
      const c = document.createElement('div'); c.className = 'card' + (opts.bad?.(it) ? ' bad' : ''); c.dataset.name = it.name; c.title = it.name;
      if(it.preview){ const im = document.createElement('img'); im.loading = 'lazy'; im.alt = '';
        im.src = `/api/thumb/${kind}/` + it.preview.split('/').map(encodeURIComponent).join('/') + '?profile=' + encodeURIComponent(appState.curProfile); im.onerror = () => im.remove(); c.append(im); }
      else { const ph = document.createElement('div'); ph.className = 'ph'; ph.textContent = stemOf(it.name).slice(0, 2).toUpperCase(); c.append(ph); }
      const cap = document.createElement('div'); cap.className = 'cap'; cap.append(el('span', null, it.info?.model_name || stemOf(it.name))); c.append(cap);
      if(it.info?.base_model){ const bm = document.createElement('span'); bm.className = 'bm'; bm.textContent = it.info.base_model; c.append(bm); }
      const ib = document.createElement('button'); ib.type = 'button'; ib.className = 'ib'; ib.textContent = 'i'; ib.title = '詳細・サンプル画像';
      ib.onclick = e => { e.stopPropagation(); openDetail(kind, it); }; c.append(ib);
      c.onclick = () => opts.click(it);
      cards.append(c);
    }
    mark();
  }
  function mark(){ for(const c of cards.querySelectorAll('.card')){ const r = opts.state(c.dataset.name); c.classList.toggle('on', !!r);
    let w = c.querySelector('.wt'); if(typeof r === 'string'){ if(!w){ w = document.createElement('span'); w.className = 'wt'; c.append(w); } w.textContent = r; } else w?.remove(); } }
  q.addEventListener('input', render);
  pane.querySelector('.mbtool button').onclick = () => opts.reload().then(() => toast('フォルダを読み直しました', 1500));
  return { items: () => items, click: it => opts.click(it), set(list){ items = list; if(st.folder && !items.some(i => i.name.startsWith(st.folder + '/'))) st.folder = ''; buildTree(); render(); }, mark };
}
const ckptByProf = () => store.get('ckptByProfile', {});
export function rememberCkpt(){ const m = ckptByProf(); if(appState.curProfile && $('ckpt').value){ m[appState.curProfile] = $('ckpt').value; store.set('ckptByProfile', m); } }
// 生成設定（サンプラー・スケジューラー・CFG・ステップ）もプロファイルごとに覚える。初めてのプロファイルは標準値
function rememberGen(){
  if(!appState.curProfile) return;
  const m = store.get('genByProfile', {}); m[appState.curProfile] = Object.fromEntries(GEN_KEYS.map(k => [k, $(k).value])); store.set('genByProfile', m);
}
function restoreGen(pid){
  const saved = store.get('genByProfile', {})[pid];
  const vals = saved || (appState.profList.find(p => p.id === pid)?.gen_defaults) || null;
  if(!vals) return null;
  applyForm(Object.fromEntries(GEN_KEYS.filter(k => vals[k] !== undefined && vals[k] !== '').map(k => [k, vals[k]]))); save();
  return {vals, isDefault: !saved};
}
// 初回だけ: まだ何も覚えていなければ、今のプロファイルが標準値を持つもの（Anima など SDXL 以外）は標準値に合わせる
export function initGenByProfile(){
  if(Object.keys(store.get('genByProfile', {})).length) return;
  if(appState.curProfile && appState.curProfile !== 'sdxl'){ const g = restoreGen(appState.curProfile); if(g) toast(`${appState.profList.find(p => p.id === appState.curProfile)?.label || appState.curProfile} の標準の設定にしました（${g.vals.sampler} / ${g.vals.scheduler} / CFG ${g.vals.cfg} / ${g.vals.steps}ステップ）`, 4000); }
  rememberGen();
}

export function renderBackendProfileUI(){
  for(const b of $('backendSw').querySelectorAll('button')) b.classList.toggle('on', b.dataset.backend === appState.curBackend);
  const sw = $('profileSw'); sw.innerHTML = '';
  for(const p of appState.profList){
    const b = el('button', p.id === appState.curProfile ? 'on' : '', p.label || p.id);
    b.type = 'button'; b.dataset.profile = p.id;
    b.onclick = () => switchProfile(p.id);
    sw.append(b);
  }
}
async function switchBackend(bid){
  if(bid === appState.curBackend) return;
  try{
    const r = await fetch('/api/backend', {method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({backend:bid})});
    const j = await r.json();
    if(!r.ok) throw new Error(j.detail || r.statusText);
    appState.curBackend = j.backend; appState.profList = j.profiles || appState.profList;
    renderBackendProfileUI();
    await Promise.all([loadCheckpoints(), loadOptions(), poll()]);
    toast('バックエンド: ' + (bid === 'forge' ? 'Forge Neo' : 'ComfyUI'), 1600);
  }catch(e){ toast('切替できません: ' + e.message, 4000); }
}
export async function switchProfile(pid, silent){
  if(pid === appState.curProfile) return;
  rememberCkpt(); rememberGen();
  try{
    const r = await fetch('/api/profile', {method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({profile:pid})});
    const j = await r.json();
    if(!r.ok) throw new Error(j.detail || r.statusText);
    appState.curProfile = j.profile; appState.profList = j.profiles || appState.profList;
    renderBackendProfileUI();
    const g = restoreGen(appState.curProfile);
    await Promise.all([loadCheckpoints(), loadLoras(), loadComponents()]);
    if(!silent){
      const lbl = appState.profList.find(x => x.id === appState.curProfile)?.label || appState.curProfile;
      const gs = g ? `（${g.vals.sampler} / ${g.vals.scheduler} / CFG ${g.vals.cfg} / ${g.vals.steps}ステップ${g.isDefault ? '・標準値' : ''}）` : '';
      toast('プロファイル: ' + lbl + gs, g ? 3000 : 1600);
    }
  }catch(e){ toast('切替できません: ' + e.message, 4000); }
}

export const browsers = {};
let ckptInfo = {backend_ok:false, comfy_ok:false};
// 下部ペイン切り替え（基本＝パラメータ、モデル/LoRA/PNG Info はトグル開閉）
let curPane = 'gen';
export function setSubPane(pane){
  curPane = pane || 'gen';
  for(const x of $('subtabs').querySelectorAll('button')){
    const on = x.dataset.pane === curPane;
    x.classList.toggle('on', on);
    x.setAttribute('aria-pressed', String(on));
  }
  for(const p of document.querySelectorAll('.left .pane')) p.classList.toggle('on', p.id === 'pane-' + curPane);
  const browsing = curPane !== 'gen';
  $('deck').classList.toggle('browse', browsing);
  $('paneTitle').hidden = browsing;
  $('paneBack').hidden = !browsing;
}

export async function loadCheckpoints(){
  const sel = $('ckpt');
  try{
    const j = await (await fetch('/api/checkpoints')).json();
    if(j.profile) appState.curProfile = j.profile;
    const savedForProf = ckptByProf()[appState.curProfile] || '';
    const cur = (sel.value && [...sel.options].some(o => o.value === sel.value) ? sel.value : '') || savedForProf || store.get('form', {}).ckpt || '';
    const lbl = j.backend_label || 'バックエンド';
    const ok = j.backend_ok ?? j.comfy_ok;
    sel.innerHTML = '';
    if(j.error){ toast(j.error, 6000); }
    if(!j.items.length) sel.add(new Option('（チェックポイントがありません）', ''));
    for(const it of j.items){
      const resolved = it.backend_name ?? it.comfy;
      const o = new Option(it.name.replace(/\.(safetensors|ckpt|pt)$/i, '') + (ok && !resolved ? `　※${lbl}から見えません` : ''), it.name);
      if(ok && !resolved) o.dataset.bad = '1';
      sel.add(o);
    }
    if(savedForProf && [...sel.options].some(o => o.value === savedForProf)) sel.value = savedForProf;
    else if(cur && [...sel.options].some(o => o.value === cur)) sel.value = cur;
    markCkpt(); rememberCkpt(); save();
    ckptInfo = {...j, backend_ok: ok}; browsers.ckpt.set(j.items || []);
  }catch{ toast('チェックポイント一覧を取得できません'); }
}
export function markCkpt(){ const o = $('ckpt').selectedOptions[0]; $('ckpt').classList.toggle('bad', !!o?.dataset.bad); }

// ---------- VAE / Text Encoder（プロファイルのフォルダから候補を読み、モデルの横で選ぶ） ----------
let comps = {vaes: [], text_encoders: []};
const compStem = s => (s || '').replace(/\\/g, '/').split('/').pop().replace(/\.(safetensors|ckpt|pt|gguf)$/i, '');
export async function loadComponents(){
  try{ comps = await (await fetch('/api/components')).json(); }catch{ comps = {vaes: [], text_encoders: []}; }
  updCompChips();
}
function updCompChips(){
  const v = $('cmpVae'), t = $('cmpTe');
  const vae = comps.vae || '', te = comps.text_encoder || '';
  v.classList.toggle('auto', !vae);
  $('cmpVaeV').textContent = vae ? compStem(vae) : (comps.default_vae ? '標準' : '自動');
  v.title = vae ? `VAE: ${vae}` : (comps.default_vae ? `VAE: ワークフローの標準（${comps.default_vae}）` : 'VAE: 自動（チェックポイントに内蔵のもの）');
  v.classList.toggle('bad', !!vae && comps.vaes?.length > 0 && !comps.vaes.some(x => compStem(x).toLowerCase() === compStem(vae).toLowerCase()));
  t.hidden = !comps.needs_text_encoder;
  $('cmpTeV').textContent = te ? compStem(te) : '標準';
  t.title = te ? `Text Encoder: ${te}` : `Text Encoder: ワークフローの標準（${comps.default_text_encoder || '-'}）`;
  t.classList.toggle('bad', !!te && comps.text_encoders?.length > 0 && !comps.text_encoders.some(x => compStem(x).toLowerCase() === compStem(te).toLowerCase()));
}
async function setComponent(kind, value){
  try{
    const r = await fetch('/api/components', {method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({[kind]: value})});
    const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
    comps.vae = j.vae; comps.text_encoder = j.text_encoder; updCompChips();
    const p = appState.profList.find(x => x.id === appState.curProfile); if(p){ p.vae = j.vae; p.text_encoder = j.text_encoder; }
  }catch(e){ toast('変更できません: ' + e.message, 4000); }
}
function openCompPicker(kind){
  const isVae = kind === 'vae', btn = isVae ? $('cmpVae') : $('cmpTe');
  const list = (isVae ? comps.vaes : comps.text_encoders) || [], cur = (isVae ? comps.vae : comps.text_encoder) || '';
  const def = isVae ? comps.default_vae : comps.default_text_encoder;
  const items = [{label: def ? `標準（${compStem(def)}）` : '自動（チェックポイントに内蔵のもの）',
                  sub: def ? 'ワークフロー / プリセットの標準を使う' : 'VAEを変えないときはこれ', value: '', on: !cur}]
    .concat(list.map(f => ({label: compStem(f), sub: f, value: f, on: compStem(f).toLowerCase() === compStem(cur).toLowerCase()})));
  pick(btn, items, it => setComponent(kind, it.value), {placeholder: isVae ? 'VAE を検索' : 'Text Encoder を検索',
    empty: (comps.errors || []).join(' / ') || 'フォルダに見つかりません'});
  // 選択中の印と、どのフォルダから読んでいるか
  const pop = appState.popEl; if(!pop) return;
  pop.classList.add('cmp-pop');
  const mark = () => { const q = pop.querySelector('input').value.trim().toLowerCase();
    const shownItems = items.filter(i => !q || (i.label + ' ' + (i.sub || '')).toLowerCase().includes(q));
    pop.querySelectorAll('.pi').forEach((row, i) => row.classList.toggle('on', !!shownItems[i]?.on)); };
  mark(); pop.querySelector('input').addEventListener('input', () => setTimeout(mark));
  const src = el('div', 'cmp-src'); const dir = isVae ? comps.vae_dir : comps.text_encoder_dir;
  src.append(el('code', null, 'フォルダ: ' + (dir || '（設定で指定）'))); src.querySelector('code').title = dir || '';
  const rb = el('button', 'ghost', '↻ 読み直す'); rb.type = 'button';
  rb.onmousedown = async e => { e.preventDefault(); closePop(); await loadComponents(); openCompPicker(kind); };
  src.append(rb); pop.append(src);
}
export async function loadOptions(){
  try{
    const o = await (await fetch('/api/options')).json();
    for(const [id, list] of [['sampler', o.samplers], ['scheduler', o.schedulers]]){
      if(!list?.length) continue;
      const sel = $(id), cur = sel.value; sel.innerHTML = '';
      for(const v of list) sel.add(new Option(v, v));
      ensureOpt(sel, cur); sel.value = cur;
    }
  }catch{}
}

// ---------- LoRA ----------
export const LORA_RE = /<lora:([^:>]+)(?::\s*([-\d.]+))?(?::\s*([-\d.]+))?\s*>/gi;
const norm = s => s.replace(/\\/g,'/').replace(/\.(safetensors|ckpt|pt|bin)$/i,'').toLowerCase();
export const base = s => norm(s).split('/').pop();
const loose = s => base(s).replace(/_\d{5,}$/, '').replace(/[^0-9a-z\u3040-\u30ff\u3400-\u9fff]/g, '');
export function findLoraName(name){
  const n = norm(name), b = n.split('/').pop();
  const hit = loras.find(l => norm(l) === n) || loras.find(l => base(l) === b);
  if(hit) return hit;
  const ls = loras.filter(l => loose(l) === loose(name));
  return ls.length === 1 ? ls[0] : null;
}
export function known(name){ return !!findLoraName(name); }
export function fixLoraNames(text){
  const fixed = [];
  const out = (text || '').replace(LORA_RE, (all, name, w, wc) => {
    const hit = findLoraName(name); if(!hit) return all;
    const st = stemOf(hit); if(st === name) return all;
    fixed.push(`${name} → ${st}`); return `<lora:${st}:${w || 1}${wc ? ':' + wc : ''}>`;
  });
  return {text: out, fixed};
}
function editNthLora(n, fn){
  let i = 0;
  return $('pos').value.replace(LORA_RE, (all, name, w, wc) => i++ === n ? fn(name, w, wc) : all);
}
const tidyCommas = v => v.replace(/\s*,\s*(,\s*)+/g, ', ').replace(/^[\s,]+|[\s,]+$/g, '');
function removePosRange(start, len){
  const v = $('pos').value;
  $('pos').value = tidyCommas(v.slice(0, start) + v.slice(start + len));
}
export function renderChips(){
  const box = $('chips'); box.innerHTML = '';
  const masked = maskComments($('pos').value);
  const loraMatches = [...masked.matchAll(LORA_RE)];
  $('loraBadge').textContent = loraMatches.length;
  $('loraBadge').hidden = !loraMatches.length;
  // 正常なトークンは本文ハイライトで視認し、欠損・未定義のみ警告表示
  loraMatches.forEach(m => {
    if(!loras.length || known(m[1])) return;
    const c = el('span', 'chip');
    c.title = 'このLoRAは見つかりません（生成では読み飛ばします）';
    c.append(el('small', null, '⚠ LoRA未検出'), document.createTextNode(m[1]));
    const x = el('button', 'x', '×'); x.type = 'button'; x.title = 'プロンプトから外す';
    x.onclick = () => { removePosRange(m.index, m[0].length); renderChips(); syncPromptHl(); save(); browsers?.lora?.mark(); };
    c.append(x); box.append(c);
  });
  if(typeof sz === 'undefined' || !sz.loaded) return;
  const dn = dictNames();
  [...masked.matchAll(DICT_TOKEN)].forEach(m => {
    if(dn.has(m[1])) return;
    const c = el('span', 'chip');
    c.title = '辞書にありません（クリックして作成）';
    const nm = el('span', 'nm', '$' + m[1]);
    nm.onclick = () => openToken({type: 'dict', name: m[1]});
    const x = el('button', 'x', '×'); x.type = 'button'; x.title = 'プロンプトから外す';
    x.onclick = () => { removePosRange(m.index, m[0].length); renderChips(); syncPromptHl(); save(); };
    c.append(el('small', null, '⚠ 未定義'), nm, x); box.append(c);
  });
  [...masked.matchAll(WILD_TOKEN)].forEach(m => {
    if(wildExists(m[1])) return;
    const c = el('span', 'chip');
    c.title = 'ワイルドカードがありません（クリックして作成）';
    const nm = el('span', 'nm', `__${m[1]}__`);
    nm.onclick = () => openToken({type: 'wild', name: m[1]});
    const x = el('button', 'x', '×'); x.type = 'button'; x.title = 'プロンプトから外す';
    x.onclick = () => { removePosRange(m.index, m[0].length); renderChips(); syncPromptHl(); save(); };
    c.append(el('small', null, '⚠ 未定義'), nm, x); box.append(c);
  });
}

export async function loadLoras(){
  try{
    const r = await fetch('/api/loras'); if(!r.ok) throw 0; const j = await r.json();
    loras = j.loras || []; browsers.lora.set(j.items || []); if(j.error) toast(j.error, 6000); renderChips(); syncPromptHl();
  }catch{ loras = []; }
}
export const stemOf = s => s.replace(/\\/g,'/').split('/').pop().replace(/\.(safetensors|ckpt|pt|bin)$/i,'');
export function loraTags(){ const m = {}; for(const x of maskComments($('pos').value).matchAll(LORA_RE)) m[x[1].split(/[\\/]/).pop().toLowerCase()] = x[2] || '1'; return m; }
export function toggleLora(name){
  const ta = $('pos'), stem = stemOf(name), key = stem.toLowerCase();
  if(loraTags()[key] !== undefined){
    const matches = [...maskComments(ta.value).matchAll(LORA_RE)].filter(m => m[1].split(/[\\/]/).pop().toLowerCase() === key);
    let out = ta.value;
    for(let i = matches.length - 1; i >= 0; i--){
      const m = matches[i];
      out = out.slice(0, m.index) + out.slice(m.index + m[0].length);
    }
    ta.value = tidyCommas(out);
  } else {
    const v = ta.value.replace(/\s+$/, '');
    ta.value = v + (v && !/,$/.test(v) ? ', ' : (v ? ' ' : '')) + `<lora:${stem}:1>`;
  }
  renderChips(); syncPromptHl(); save(); browsers.lora.mark();
}

export function initModels() {
  GEN_KEYS.forEach(k => { $(k).addEventListener('change', rememberGen); $(k).addEventListener('input', rememberGen); });
  for(const b of $('backendSw').querySelectorAll('button')) b.onclick = () => switchBackend(b.dataset.backend);
  Object.assign(browsers, {
    ckpt: makeBrowser('ckpt', {empty:'チェックポイントが見つかりません（設定のフォルダを確認）',
      bad: it => ckptInfo.backend_ok && !it.backend_name,
      state: name => $('ckpt').value === name,
      click: it => { $('ckpt').value = it.name; markCkpt(); rememberCkpt(); save(); browsers.ckpt.mark(); toast('チェックポイント: ' + stemOf(it.name), 1500); },
      reload: () => loadCheckpoints()}),
    lora: makeBrowser('lora', {empty:'LoRAが見つかりません（設定のフォルダを確認）',
      state: name => loraTags()[stemOf(name).toLowerCase()],
      click: it => toggleLora(it.name),
      reload: () => loadLoras()}),
  });
  for(const b of $('subtabs').querySelectorAll('button')) b.onclick = () => setSubPane(curPane === b.dataset.pane ? 'gen' : b.dataset.pane);
  $('paneBack').onclick = () => setSubPane('gen');
  $('ckpt').addEventListener('change', () => { markCkpt(); rememberCkpt(); browsers.ckpt.mark(); });
  $('rescan').onclick = () => { loadCheckpoints(); loadComponents(); loadLoras().then(() => toast('フォルダを読み直しました')); };
  $('cmpVae').onclick = () => openCompPicker('vae');
  $('cmpTe').onclick = () => openCompPicker('text_encoder');
  FIELDS.forEach(f => { $(f).addEventListener('input', save); $(f).addEventListener('change', save); });

  $('swap').onclick = () => { [$('w').value, $('h').value] = [$('h').value, $('w').value]; updCanvasUI(); save(); };
  $('seedRand').onclick = () => { $('seed').value = -1; save(); };
  $('seedLast').onclick = () => { const s = store.get('lastSeed', null); if(s!=null){ $('seed').value = s; save(); } else toast('まだ生成していません'); };
  $('pos').addEventListener('input', () => { renderChips(); browsers?.lora?.mark(); });
  applyForm({...DEF, ...store.get('form', {})});
}
