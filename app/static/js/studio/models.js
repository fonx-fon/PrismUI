import { t } from '../core/i18n.js';
import { $, el, store, toast } from '../core/dom.js';
import { closePop, pick } from '../core/menus.js';
import { DEF, FIELDS, GEN_KEYS, appState } from '../core/state.js';
import { openToken } from '../prompt/assist.js';
import { DICT_PICK, DICT_TOKEN, SHEET_PICK, SHEET_TOKEN, WILD_TOKEN, maskComments, syncPromptHl } from '../prompt/highlight.js';
import { dictChildren, dictNames, sheetSyntaxOn, sheetTokenValid, pm, wildExists } from '../prompt/prompts-core.js';
import { nsfwOk, openDetail } from './detail.js';
import { applyForm, ensureOpt, save, updCanvasUI } from './form.js';
import { loadUpscalers, syncHiresOptionLists } from './hires.js';
import { setSpectrumAvailability, syncSpectrumUI } from './spectrum.js';
import { onModelPicked, updPpUI } from './param-presets.js';
import { poll } from './queue.js';
import { isOutpaintActive, refreshOutpaintMethod } from './outpaint.js';

export let loras = [];
// ---------- チェックポイント / LoRA の一覧 ----------
function makeBrowser(kind, opts){
  const pane = $('pane-' + kind);
  const q = el('input'); q.type = 'search'; q.placeholder = t('studio.models.searchNameTag'); q.autocomplete = 'off';
  const cnt = el('span', 'cnt');
  const reloadBtn = el('button', 'ghost', t('studio.models.rescan')); reloadBtn.type = 'button'; reloadBtn.title = t('studio.models.rescanFolders');
  const tool = el('div', 'mbtool'); tool.append(q, cnt, reloadBtn);
  const tree = el('nav', 'tree'), cards = el('div', 'cards');
  const body = el('div', 'mbbody'); body.append(tree, cards);
  pane.replaceChildren(tool, body);
  const st = store.get('browser:' + kind, {folder:'', closed:[]});
  let items = [];
  const save_ = () => store.set('browser:' + kind, st);
  function buildTree(){
    const root = {name:t('common.all'), path:'', kids:{}, n:0};
    for(const it of items){
      root.n++; let node = root; const parts = it.name.split('/').slice(0, -1), acc = [];
      for(const part of parts){ acc.push(part); node = node.kids[part] ??= {name:part, path:acc.join('/'), kids:{}, n:0}; node.n++; }
    }
    tree.innerHTML = '';
    const walk = (node, depth) => {
      const kids = Object.values(node.kids).sort((a,b) => a.name.localeCompare(b.name, 'ja'));
      const closed = st.closed.includes(node.path);
      const elNode = document.createElement('div'); elNode.className = 'node' + (st.folder === node.path ? ' sel' : '');
      elNode.style.paddingLeft = (6 + depth * 12) + 'px'; elNode.title = node.path || t('common.all');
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
  // 使用中かどうかの判定。prepare があれば 1 回の描画につき 1 回だけ準備して state に渡す（件数ぶんプロンプトを解析しないため）
  const stateFn = () => { const p = opts.prepare?.(); return name => opts.state(name, p); };
  function render(){
    const f = st.folder, word = q.value.trim().toLowerCase();
    const hay = it => (it._hay ??= [it.name, it.info?.model_name, it.info?.version_name, it.info?.base_model,
      ...(it.info?.tags || []), ...(it.info?.trained_words || [])].filter(Boolean).join('\n').toLowerCase());
    let hit = items.filter(it => (!f || it.name.startsWith(f + '/')) && (!word || hay(it).includes(word)));
    const ord = new Map(hit.map((it, i) => [it, i]));   // 使用中を先頭に寄せる前の並び（resort で使う）
    // 使用中のものを先頭へ（元の並びは保つ）。クリックのたびには並べ直さず、一覧を描き直すとき・タブを開き直したときだけ
    if(opts.pinOn){ const state = stateFn(), on = [], off = []; for(const it of hit) (state(it.name) ? on : off).push(it); hit = on.concat(off); }
    cnt.textContent = t('studio.models.text', {n: hit.length});
    cards.innerHTML = '';
    if(!hit.length){ cards.innerHTML = `<div class="none">${items.length ? t('studio.models.noMatches') : opts.empty}</div>`; return; }
    for(const it of hit){
      const c = document.createElement('div'); c.className = 'card' + (opts.bad?.(it) ? ' bad' : ''); c.dataset.name = it.name; c.title = it.name;
      if(it.info?.nsfw){ c.dataset.nsfw = '1'; c.classList.toggle('blur', !nsfwOk()); }
      if(it.preview){ const im = document.createElement('img'); im.loading = 'lazy'; im.alt = '';
        im.src = `/api/thumb/${kind}/` + it.preview.split('/').map(encodeURIComponent).join('/') + '?profile=' + encodeURIComponent(appState.curProfile); im.onerror = () => im.remove(); c.append(im); }
      else { const ph = document.createElement('div'); ph.className = 'ph'; ph.textContent = stemOf(it.name).slice(0, 2).toUpperCase(); c.append(ph); }
      const cap = document.createElement('div'); cap.className = 'cap'; cap.append(el('span', null, it.info?.model_name || stemOf(it.name))); c.append(cap);
      if(it.info?.base_model){ const bm = document.createElement('span'); bm.className = 'bm'; bm.textContent = it.info.base_model; c.append(bm); }
      const ib = document.createElement('button'); ib.type = 'button'; ib.className = 'ib'; ib.textContent = 'i'; ib.title = t('studio.models.detailsSamples');
      ib.onclick = e => { e.stopPropagation(); openDetail(kind, it); }; c.append(ib);
      c.onclick = () => opts.click(it);
      c._i = ord.get(it);
      cards.append(c);
    }
    mark();
  }
  function mark(){ const state = stateFn(); for(const c of cards.querySelectorAll('.card')){ const r = state(c.dataset.name); c.classList.toggle('on', !!r);
    let w = c.querySelector('.wt'); if(typeof r === 'string'){ if(!w){ w = document.createElement('span'); w.className = 'wt'; c.append(w); } w.textContent = r; } else w?.remove(); } }
  // タブを開き直したとき: 描画済みのカードを作り直さず、使用中のものを先頭へ並べ替えて一覧の先頭を見せる
  function resort(){
    mark();
    if(opts.pinOn){
      const cs = [...cards.querySelectorAll('.card')];
      const want = [...cs].sort((a, b) => (b.classList.contains('on') - a.classList.contains('on')) || (a._i - b._i));
      if(want.some((c, i) => c !== cs[i])) cards.append(...want);
    }
    cards.scrollTop = 0;
  }
  q.addEventListener('input', render);
  pane.querySelector('.mbtool button').onclick = () => opts.reload().then(() => toast(t('studio.models.foldersRescanned'), 1500));
  return { items: () => items, click: it => opts.click(it), set(list){ items = list; if(st.folder && !items.some(i => i.name.startsWith(st.folder + '/'))) st.folder = ''; buildTree(); render(); }, mark, resort };
}
const ckptByProf = () => store.get('ckptByProfile', {});
export function rememberCkpt(){ const m = ckptByProf(); if(appState.curProfile && $('ckpt').value){ m[appState.curProfile] = $('ckpt').value; store.set('ckptByProfile', m); } }
// 生成設定（サンプラー・スケジューラー・CFG・ステップ）もプロファイルごとに覚える。初めてのプロファイルは標準値
export function rememberGen(){
  if(!appState.curProfile) return;
  const m = store.get('genByProfile', {}); m[appState.curProfile] = Object.fromEntries(GEN_KEYS.filter(k => k !== 'clipSkip' || clipSkipUsable()).map(k => [k, $(k).value])); store.set('genByProfile', m);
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
  if(appState.curProfile && appState.curProfile !== 'sdxl'){ const g = restoreGen(appState.curProfile); if(g) toast(t('studio.models.appliedDefaultsCFGSteps', {curProfile: appState.profList.find(p => p.id === appState.curProfile)?.label || appState.curProfile, sampler: g.vals.sampler, scheduler: g.vals.scheduler, cfg: g.vals.cfg, steps: g.vals.steps}), 4000); }
  rememberGen();
}

// 今のプロファイルで Clip skip を使えるか（Anima は Text Encoder が CLIP ではないので使えない）
export const clipSkipUsable = () => !!appState.profList.find(p => p.id === appState.curProfile)?.clip_skip;
// Clip skip の値を 1〜12 の整数として読む。範囲外・数でないときは null
export function parseClipSkip(v){
  const s = String(v ?? '').trim();
  if(!/^\d+$/.test(s)) return null;
  const n = parseInt(s, 10);
  return n >= 1 && n <= 12 ? n : null;
}
export function renderBackendProfileUI(){
  if(isOutpaintActive()) refreshOutpaintMethod();
  $('clipSkipF').hidden = !clipSkipUsable();
  const en = appState.backendsEnabled || {};
  for(const b of $('backendSw').querySelectorAll('button')){
    b.classList.toggle('on', b.dataset.backend === appState.curBackend);
    b.hidden = en[b.dataset.backend] === false;
  }
  // 使うバックエンドが 1 つだけなら切り替えは出さない
  $('backendSw').hidden = Object.values(en).filter(v => v !== false).length < 2 && Object.keys(en).length > 0;
  const sw = $('profileSw'); sw.innerHTML = '';
  for(const p of appState.profList){
    const b = el('button', p.id === appState.curProfile ? 'on' : '', p.label || p.id);
    b.type = 'button'; b.dataset.profile = p.id;
    b.onclick = () => switchProfile(p.id);
    sw.append(b);
  }
  // XYZ Plot の Clip skip の軸などが描き直せるように知らせる（xyplot.js は models.js を読み込むので、ここからは呼ばない）
  window.dispatchEvent(new Event('profileuichange'));
}
async function switchBackend(bid){
  if(bid === appState.curBackend) return;
  try{
    const r = await fetch('/api/backend', {method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({backend:bid})});
    const j = await r.json();
    if(!r.ok) throw new Error(j.detail || r.statusText);
    appState.curBackend = j.backend; appState.profList = j.profiles || appState.profList;
    renderBackendProfileUI();
    await Promise.all([loadCheckpoints(), loadOptions(), loadUpscalers(), poll()]);
    toast(t('studio.models.backend') + (bid === 'forge' ? 'Forge Neo' : 'ComfyUI'), 1600);
  }catch(e){ toast(t('studio.models.canTSwitch') + e.message, 4000); }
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
    syncSpectrumUI();
    const g = restoreGen(appState.curProfile);
    await Promise.all([loadCheckpoints(), loadLoras(), loadComponents()]);
    if(!silent){
      const lbl = appState.profList.find(x => x.id === appState.curProfile)?.label || appState.curProfile;
      const gs = g ? t('studio.models.cfgSteps', {...g.vals, def: g.isDefault ? t('studio.models.defaults') : ''}) : '';
      toast(t('studio.models.profile') + lbl + gs, g ? 3000 : 1600);
    }
  }catch(e){ toast(t('studio.models.canTSwitch') + e.message, 4000); }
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
  // LoRA タブを開き直したら、プロンプトで使用中の LoRA が先頭に来るよう並べ直す
  if(curPane === 'lora') browsers.lora?.resort();
}

export async function loadCheckpoints(){
  const sel = $('ckpt');
  try{
    const j = await (await fetch('/api/checkpoints')).json();
    if(j.profile) appState.curProfile = j.profile;
    const savedForProf = ckptByProf()[appState.curProfile] || '';
    const cur = (sel.value && [...sel.options].some(o => o.value === sel.value) ? sel.value : '') || savedForProf || store.get('form', {}).ckpt || '';
    const lbl = j.backend_label || t('studio.models.backends');
    const ok = j.backend_ok ?? j.comfy_ok;
    sel.innerHTML = '';
    if(j.error){ toast(j.error, 6000); }
    if(!j.items.length) sel.add(new Option(t('studio.models.noCheckpoints'), ''));
    for(const it of j.items){
      const resolved = it.backend_name ?? it.comfy;
      const o = new Option(it.name.replace(/\.(safetensors|ckpt|pt)$/i, '') + (ok && !resolved ? t('studio.models.notVisible', {lbl}) : ''), it.name);
      if(ok && !resolved) o.dataset.bad = '1';
      sel.add(o);
    }
    if(savedForProf && [...sel.options].some(o => o.value === savedForProf)) sel.value = savedForProf;
    else if(cur && [...sel.options].some(o => o.value === cur)) sel.value = cur;
    markCkpt(); rememberCkpt(); save();
    ckptInfo = {...j, backend_ok: ok}; browsers.ckpt.set(j.items || []); updPpUI();
  }catch{ toast(t('studio.models.canTGetCheckpointList')); }
}
export function markCkpt(){ const o = $('ckpt').selectedOptions[0]; $('ckpt').classList.toggle('bad', !!o?.dataset.bad); }

// ---------- VAE / Text Encoder（プロファイルのフォルダから候補を読み、モデルの横で選ぶ） ----------
let comps = {vaes: [], text_encoders: []};
export function getVaeList(){ return comps.vaes || []; }
const compStem = s => (s || '').replace(/\\/g, '/').split('/').pop().replace(/\.(safetensors|ckpt|pt|gguf)$/i, '');
export async function loadComponents(){
  try{ comps = await (await fetch('/api/components')).json(); }catch{ comps = {vaes: [], text_encoders: []}; }
  updCompChips();
}
function updCompChips(){
  const v = $('cmpVae'), tx = $('cmpTe');
  const vae = comps.vae || '', te = comps.text_encoder || '';
  v.classList.toggle('auto', !vae);
  $('cmpVaeV').textContent = vae ? compStem(vae) : (comps.default_vae ? t('studio.models.default') : t('common.auto'));
  v.title = vae ? `VAE: ${vae}` : (comps.default_vae ? t('studio.models.vaeWorkflowDefault', {default_vae: comps.default_vae}) : t('studio.models.vaeAuto'));
  v.classList.toggle('bad', !!vae && comps.vaes?.length > 0 && !comps.vaes.some(x => compStem(x).toLowerCase() === compStem(vae).toLowerCase()));
  tx.hidden = !comps.needs_text_encoder;
  $('cmpTeV').textContent = te ? compStem(te) : t('studio.models.default');
  tx.title = te ? `Text Encoder: ${te}` : t('studio.models.textEncoderWorkflowDefault', {te: comps.default_text_encoder || '-'});
  tx.classList.toggle('bad', !!te && comps.text_encoders?.length > 0 && !comps.text_encoders.some(x => compStem(x).toLowerCase() === compStem(te).toLowerCase()));
}
async function setComponent(kind, value){
  try{
    const r = await fetch('/api/components', {method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({[kind]: value})});
    const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
    comps.vae = j.vae; comps.text_encoder = j.text_encoder; updCompChips();
    const p = appState.profList.find(x => x.id === appState.curProfile); if(p){ p.vae = j.vae; p.text_encoder = j.text_encoder; }
  }catch(e){ toast(t('studio.models.canTChange') + e.message, 4000); }
}
function openCompPicker(kind){
  const isVae = kind === 'vae', btn = isVae ? $('cmpVae') : $('cmpTe');
  const list = (isVae ? comps.vaes : comps.text_encoders) || [], cur = (isVae ? comps.vae : comps.text_encoder) || '';
  const def = isVae ? comps.default_vae : comps.default_text_encoder;
  const items = [{label: def ? t('studio.models.default2', {def: compStem(def)}) : t('common.auto'), value: '', on: !cur}]
    .concat(list.map(f => ({label: compStem(f), sub: f, value: f, on: compStem(f).toLowerCase() === compStem(cur).toLowerCase()})));
  pick(btn, items, it => setComponent(kind, it.value), {placeholder: isVae ? t('studio.models.searchVAEs') : t('studio.models.searchTextEncoders'),
    empty: (comps.errors || []).join(' / ') || t('studio.models.notFoundFolder')});
  // 選択中の印と、どのフォルダから読んでいるか
  const pop = appState.popEl; if(!pop) return;
  pop.classList.add('cmp-pop');
  const mark = () => { const q = pop.querySelector('input').value.trim().toLowerCase();
    const shownItems = items.filter(i => !q || (i.label + ' ' + (i.sub || '')).toLowerCase().includes(q));
    pop.querySelectorAll('.pi').forEach((row, i) => row.classList.toggle('on', !!shownItems[i]?.on)); };
  mark(); pop.querySelector('input').addEventListener('input', () => setTimeout(mark));
  const src = el('div', 'cmp-src'); const dir = isVae ? comps.vae_dir : comps.text_encoder_dir;
  src.append(el('code', null, t('studio.models.folder') + (dir || t('studio.models.setSettings')))); src.querySelector('code').title = dir || '';
  const rb = el('button', 'ghost', t('studio.models.rescan')); rb.type = 'button';
  rb.onmousedown = async e => { e.preventDefault(); closePop(); await loadComponents(); openCompPicker(kind); };
  src.append(rb); pop.append(src);
}
let optSeq = 0; // loadOptions の呼び出し番号（後から返ってきた古い応答で上書きしないため）
export async function loadOptions(){
  const seq = ++optSeq;
  try{
    const r = await fetch('/api/options');
    const o = await r.json();
    if(seq !== optSeq) return;
    // 取れなかった（502 など）ときは一覧を触らず、Spectrum だけ「確かめられなかった」にする
    if(!r.ok) throw new Error(o?.detail || r.statusText);
    for(const [id, list] of [['sampler', o.samplers], ['scheduler', o.schedulers]]){
      if(!list?.length) continue;
      const sel = $(id), cur = sel.value; sel.innerHTML = '';
      for(const v of list) sel.add(new Option(v, v));
      ensureOpt(sel, cur); sel.value = cur;
    }
    syncHiresOptionLists(o.samplers, o.schedulers);
    setSpectrumAvailability(o.spectrum, appState.curBackend, loadOptions);
  }catch{
    if(seq !== optSeq) return;
    // 一覧が取れなかった・サーバーにも届かなかったときは「確かめられなかった」にする（再取得ボタンを出す）
    setSpectrumAvailability(null, appState.curBackend, loadOptions);
  }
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
    c.title = t('studio.models.loraNotFoundSkippedWhen');
    c.append(el('small', null, t('studio.models.loraMissing')), document.createTextNode(m[1]));
    const x = el('button', 'x', '×'); x.type = 'button'; x.title = t('studio.models.removePrompt');
    x.onclick = () => { removePosRange(m.index, m[0].length); renderChips(); syncPromptHl(); save(); browsers?.lora?.mark(); };
    c.append(x); box.append(c);
  });
  if(typeof pm === 'undefined' || !pm.loaded) return;
  const dn = dictNames();
  // $親/* は /* まで 1 つとして扱う（× で $親 だけを消すと、残った /* から後ろがコメントになるため）
  const picks = new Map([...masked.matchAll(DICT_PICK)].map(m => [m.index, m]));
  [...masked.matchAll(DICT_TOKEN)].forEach(dm => {
    const m = picks.get(dm.index) || dm, isPick = m !== dm;
    if(isPick ? dn.has(m[1]) && dictChildren(m[1]).length : dn.has(m[1])) return;
    const c = el('span', 'chip');
    // 親はあるのに子がないときは、クリックで親を開く
    c.title = isPick && dn.has(m[1]) ? t('studio.models.noChildrenClickOpen') : t('studio.models.notDictionaryClickCreate');
    const nm = el('span', 'nm', isPick ? `$${m[1]}/*` : '$' + m[1]);
    nm.onclick = () => openToken({type: 'dict', name: m[1]});
    const x = el('button', 'x', '×'); x.type = 'button'; x.title = t('studio.models.removePrompt');
    x.onclick = () => { removePosRange(m.index, m[0].length); renderChips(); syncPromptHl(); save(); };
    c.append(el('small', null, t('studio.models.undefined')), nm, x); box.append(c);
  });
  const spicks = new Map([...masked.matchAll(SHEET_PICK)].map(m => [m.index, m]));
  if(sheetSyntaxOn()) [...masked.matchAll(SHEET_TOKEN)].forEach(sm => {
    const m = spicks.get(sm.index) || sm, isPick = m !== sm;
    const path = m[1] + (m[4] || '');
    if(sheetTokenValid(path, isPick ? null : m[5], isPick)) return;
    const c = el('span', 'chip');
    c.title = t('studio.models.notSheetFound');
    const nm = el('span', 'nm', m[0]);
    nm.onclick = () => openToken({type: 'sheet', name: path});
    const x = el('button', 'x', '×'); x.type = 'button'; x.title = t('studio.models.removePrompt');
    x.onclick = () => { removePosRange(m.index, m[0].length); renderChips(); syncPromptHl(); save(); };
    c.append(el('small', null, t('studio.models.undefined')), nm, x); box.append(c);
  });
  [...masked.matchAll(WILD_TOKEN)].forEach(m => {
    if(wildExists(m[1])) return;
    const c = el('span', 'chip');
    c.title = t('studio.models.wildcardDoesnTExistClick');
    const nm = el('span', 'nm', `__${m[1]}__`);
    nm.onclick = () => openToken({type: 'wild', name: m[1]});
    const x = el('button', 'x', '×'); x.type = 'button'; x.title = t('studio.models.removePrompt');
    x.onclick = () => { removePosRange(m.index, m[0].length); renderChips(); syncPromptHl(); save(); };
    c.append(el('small', null, t('studio.models.undefined')), nm, x); box.append(c);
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
  // 設定で今のバックエンドを「使わない」にすると、サーバーがもう片方へ切り替える。そのときは一覧も読み直す
  window.addEventListener('hub:backends-changed', async e => {
    const bid = e.detail?.backend;
    if(!bid || bid === appState.curBackend){ poll(); return; }
    appState.curBackend = bid;
    renderBackendProfileUI();
    await Promise.all([loadCheckpoints(), loadOptions(), loadUpscalers(), poll()]);
  });
  // 今のバックエンドのエンジンが起動し終わったら、起動中に取れなかった選択肢・一覧・照合を読み直す（engine-install.md 14 章）
  window.addEventListener('hub:engine-ready', async e => {
    if(e.detail?.backend !== appState.curBackend) return;
    renderBackendProfileUI();   // Outpaint の方式も確かめ直す
    await Promise.all([loadCheckpoints(), loadOptions(), loadUpscalers()]);
  });
  Object.assign(browsers, {
    ckpt: makeBrowser('ckpt', {empty:t('studio.models.noCheckpointsFoundCheckFolders'),
      bad: it => ckptInfo.backend_ok && !it.backend_name,
      state: name => $('ckpt').value === name,
      click: it => { const changed = $('ckpt').value !== it.name; $('ckpt').value = it.name; markCkpt(); rememberCkpt(); save(); browsers.ckpt.mark(); toast(t('studio.models.checkpoint') + stemOf(it.name), 1500); if(changed) onModelPicked(); },
      reload: () => loadCheckpoints()}),
    lora: makeBrowser('lora', {empty:t('studio.models.noLoRAsFoundCheckFolders'), pinOn: true,
      prepare: () => loraTags(),
      state: (name, tags) => tags[stemOf(name).toLowerCase()],
      click: it => toggleLora(it.name),
      reload: () => loadLoras()}),
  });
  for(const b of $('subtabs').querySelectorAll('button')) b.onclick = () => setSubPane(curPane === b.dataset.pane ? 'gen' : b.dataset.pane);
  $('paneBack').onclick = () => setSubPane('gen');
  $('ckpt').addEventListener('change', () => { markCkpt(); rememberCkpt(); browsers.ckpt.mark(); onModelPicked(); });
  $('rescan').onclick = () => {
    loadCheckpoints(); loadComponents(); loadLoras().then(() => toast(t('studio.models.foldersRescanned')));
    refreshOutpaintMethod({refresh: true});   // Outpaint の LoRA を置いた・消したときも合うように
  };
  $('cmpVae').onclick = () => openCompPicker('vae');
  $('cmpTe').onclick = () => openCompPicker('text_encoder');
  FIELDS.forEach(f => { $(f).addEventListener('input', save); $(f).addEventListener('change', save); });

  $('swap').onclick = () => { [$('w').value, $('h').value] = [$('h').value, $('w').value]; updCanvasUI(); save(); };
  $('seedRand').onclick = () => { $('seed').value = -1; save(); };
  $('seedLast').onclick = () => { const s = store.get('lastSeed', null); if(s!=null){ $('seed').value = s; save(); } else toast(t('studio.models.nothingGeneratedYet')); };
  $('pos').addEventListener('input', () => { renderChips(); browsers?.lora?.mark(); });
  applyForm({...DEF, ...store.get('form', {})});
}
