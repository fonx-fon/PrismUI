// かんたん設定（ウィザード）：StabilityMatrix のデータフォルダから設定を埋め、接続を確かめる
// 1. 場所 → 2. 見つかった内容（直せる）→ 3. 接続の確認
// 1 から「PrismUI で入れる」（i）へも進める（engines.js。入れたら 3 へ）
import { $, el, postJSON, store, toast } from '../core/dom.js';
import { attachPicker } from '../core/folders.js';
import { t } from '../core/i18n.js';
import { loadPrompts } from '../prompt/prompts-core.js';
import { loadAdModels } from '../studio/adetailer.js';
import { loadCheckpoints, loadComponents, loadLoras, loadOptions } from '../studio/models.js';
import { poll } from '../studio/queue.js';
import { engineSnap, loadEngines, onEngines, renderInstall } from './engines.js';

const PROFILES = [
  ['sdxl', 'SDXL', [['checkpoint_dir', 'settings.checkpoints'], ['lora_dir', 'LoRA'], ['vae_dir', 'VAE']]],
  ['anima', 'Anima', [['checkpoint_dir', 'settings.diffusionModels'], ['lora_dir', 'LoRA'], ['vae_dir', 'VAE'], ['text_encoder_dir', 'Text Encoder']]],
];
const BACKENDS = [['comfy', 'ComfyUI'], ['forge', 'Forge Neo']];
const tl = k => (k.includes('.') ? t(k) : k);

let found = null;   // /api/setup/detect の結果

function setStep(n){
  for(const s of document.querySelectorAll('#setupDlg .su-step')) s.hidden = s.dataset.step !== String(n);
  const k = n === 'i' ? 2 : n;   // 「PrismUI で入れる」は 2 番目の段に数える
  for(const d of document.querySelectorAll('#setupDlg .su-dots i')) d.classList.toggle('on', +d.dataset.step <= k);
  if(n !== 'i') stopInstall?.();
  if(n !== 3) stopCheckWatch?.();
}

// ---------- i. PrismUI で入れる ----------
let stopInstall = null;
async function openInstall(engine = null){
  // 入れる入口は実験的機能のフラグ（config.json の engine_install）で閉じている。
  // エンジンの状態をまだ読んでいなければ、読み終わるまで最初の段を出しておく（前回開いていた段を見せない）
  let snap = engineSnap();
  if(!snap){
    setStep(1);
    snap = await loadEngines();
    if(!$('setupDlg').open) return;   // 待っている間に閉じられた
  }
  if(!snap?.install_enabled){ setStep(1); loadCandidates(); return; }
  setStep('i');
  stopInstall?.();
  $('suInstGo').hidden = false; $('suInstGo').disabled = true; $('suInstNext').hidden = true;
  let out = '';
  try{ out = (await fetch('/api/config').then(r => r.json())).output_dir || ''; }catch{ /* 空欄のまま */ }
  stopInstall = renderInstall($('suInstall'), {preselect: engine, outputDir: out, onFinished: reloadAll});
}

function card(title, ...children){
  const c = el('div', 'su-card');
  if(title) c.append(el('div', 'su-card-h', title));
  c.append(...children);
  return c;
}

function issueList(codes){
  const ul = el('ul', 'su-issues');
  for(const c of codes) ul.append(el('li', 'warn', t('setup.issue.' + c)));
  return ul;
}

// ---------- 1. 場所 ----------
async function loadCandidates(){
  const box = $('suCands');
  box.replaceChildren();
  let j;
  try{ j = await fetch('/api/setup/candidates').then(r => r.json()); }catch{ return; }
  const list = j.candidates || [];
  if(!list.length) return;
  if(!$('suPath').value) $('suPath').value = list[0];
  box.append(el('span', 'lbl', t('setup.foundHere')));
  for(const p of list){
    const b = el('button', 'ghost su-chip', p); b.type = 'button';
    b.onclick = () => { $('suPath').value = p; detect(); };
    box.append(b);
  }
}

async function detect(){
  const path = $('suPath').value.trim();
  const msg = $('suFindMsg');
  if(!path){ $('suPath').focus(); return; }
  msg.textContent = t('setup.searching'); msg.className = 'su-msg';
  let j;
  try{ j = await postJSON('/api/setup/detect', {path}).then(r => r.json()); }
  catch{ msg.textContent = t('setup.cantSearch'); msg.className = 'su-msg err'; return; }
  if(!j.ok){ msg.textContent = t('setup.notFound'); msg.className = 'su-msg err'; return; }
  msg.textContent = '';
  found = j;
  renderFound();
  setStep(2);
}

// ---------- 2. 見つかった内容 ----------
function renderFound(){
  const box = $('suFound');
  box.replaceChildren(el('p', 'su-lead', t('setup.foundLead', {dir: found.data_dir})));

  for(const [kind, label] of BACKENDS){
    const pkgs = found.packages.filter(p => p.kind === kind);
    const c = card(label);
    if(!pkgs.length){
      c.append(el('p', 'su-note', t('setup.noPackage', {label})));
    }else{
      const sel = el('select', 'su-pkg'); sel.dataset.kind = kind;
      pkgs.forEach((p, i) => sel.add(new Option(p.name, String(i))));
      sel.hidden = pkgs.length < 2;
      const url = el('input'); url.id = 'suUrl_' + kind; url.spellcheck = false;
      const iss = el('div');
      const show = () => {
        const p = pkgs[+sel.value || 0];
        url.value = p.url;
        iss.replaceChildren(p.issues.length ? issueList(p.issues) : el('p', 'su-ok', t('setup.argsOk')));
      };
      sel.onchange = show; show();
      const f = el('div', 'su-f'); f.append(el('label', '', t('setup.url')), url);
      c.append(sel, f, iss);
    }
    box.append(c);
  }

  for(const [pid, label, keys] of PROFILES){
    const c = card(label);
    for(const [k, lk] of keys){
      const f = el('div', 'su-f');
      const inp = el('input'); inp.id = `suDir_${pid}_${k}`; inp.spellcheck = false;
      inp.value = found.profiles?.[pid]?.[k] || '';
      f.append(el('label', '', tl(lk)), inp);
      attachPicker(inp);
      c.append(f);
    }
    box.append(c);
  }

  box.append(folderCard());

  // LLM（任意）：使わないなら LLM の入口を画面から消す
  const llm = found.llm || {};
  const lc = card(t('setup.llmTitle'));
  const chk = el('input'); chk.type = 'checkbox'; chk.id = 'suLlm'; chk.checked = !!llm.enabled;
  const lab = el('label', 'su-chk'); lab.append(chk, el('span', '', t('setup.useLlm')));
  const urlF = el('div', 'su-f');
  const url = el('input'); url.id = 'suOllama'; url.spellcheck = false; url.value = llm.url || '';
  urlF.append(el('label', '', t('settings.ollamaURL')), url);
  const note = el('p', 'su-note', llm.reachable ? t('setup.llmReachable') : t('setup.llmNotReachable'));
  const sync = () => { urlF.hidden = note.hidden = !chk.checked; };
  chk.onchange = sync; sync();
  lc.append(el('p', 'su-note', t('setup.llmLead')), lab, urlF, note);
  box.append(lc);

  // 新しい版の確認
  const uc = card(t('update.cardTitle'));
  const uchk = el('input'); uchk.type = 'checkbox'; uchk.id = 'suUpd'; uchk.checked = found.update_check !== false;
  const ulab = el('label', 'su-chk'); ulab.append(uchk, el('span', '', t('update.checkSetting')));
  uc.append(el('p', 'su-note', t('update.lead')), ulab);
  box.append(uc);
}

// 画像の保存先とワイルドカードの置き場所。候補をチップで出し、押すと欄に入る
const samePath = (a, b) => String(a || '').replace(/[\\/]+$/, '').toLowerCase() === String(b || '').replace(/[\\/]+$/, '').toLowerCase();

function pathField(id, label, value, choices){
  const f = el('div', 'su-f');
  const inp = el('input'); inp.id = id; inp.spellcheck = false; inp.value = value || '';
  f.append(el('label', '', label), inp);
  attachPicker(inp);
  if(choices.length){
    const row = el('div', 'su-cands su-cands-in');
    const chips = choices.map(c => {
      const b = el('button', 'ghost su-chip', c.label); b.type = 'button'; b.title = c.path;
      b.onclick = () => { inp.value = c.path; mark(); };
      row.append(b);
      return [b, c.path];
    });
    const mark = () => { for(const [b, path] of chips) b.classList.toggle('on', samePath(inp.value.trim(), path)); };
    inp.addEventListener('input', mark); mark();
    f.append(row);
  }
  return f;
}

function folderCard(){
  const c = card(t('setup.placesTitle'));
  const outs = [{label: t('setup.outDefault'), path: found.output_default}];
  for(const o of found.output_dirs || []) outs.push({label: t('setup.outMatrix'), path: o.path});
  if(!outs.some(o => samePath(o.path, found.output_dir))) outs.unshift({label: t('setup.current'), path: found.output_dir});
  c.append(pathField('suOut', t('setup.outLabel'), found.output_dir, outs));

  const wcs = [{label: t('setup.wcDefault'), path: found.wildcards_default}];
  for(const w of found.wildcard_dirs || []) wcs.push({label: t('setup.wcFound', {where: w.where, n: w.count}), path: w.path});
  if(!wcs.some(w => samePath(w.path, found.wildcards_dir))) wcs.unshift({label: t('setup.wcCurrent', {n: found.wildcards_count || 0}), path: found.wildcards_dir});
  c.append(pathField('suWc', t('setup.wcLabel'), found.wildcards_dir, wcs));
  c.append(el('p', 'su-note', t((found.wildcard_dirs || []).length ? 'setup.wcFoundNote' : 'setup.wcNote')));
  return c;
}

async function apply(){
  const profiles = {};
  for(const [pid, , keys] of PROFILES){
    profiles[pid] = {};
    for(const [k] of keys) profiles[pid][k] = $(`suDir_${pid}_${k}`).value.trim();
  }
  const body = {profiles};
  const kinds = [];
  for(const [kind] of BACKENDS){
    const u = $('suUrl_' + kind);
    if(u && u.value.trim()){ body[kind] = u.value.trim(); kinds.push(kind); }
  }
  body.llm_enabled = $('suLlm').checked;
  body.update_check = $('suUpd').checked;
  body.output_dir = $('suOut').value.trim();
  body.wildcards_dir = $('suWc').value.trim();
  if(body.llm_enabled && $('suOllama').value.trim()) body.ollama = $('suOllama').value.trim();
  // 片方しか入っていなければ、それを使うバックエンドにする
  if(kinds.length === 1) body.backend = kinds[0];
  const btn = $('suApply'); btn.disabled = true;
  try{
    const r = await postJSON('/api/setup/apply', body);
    if(!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
  }catch(err){ toast(t('settings.cannotSave', {msg: err.message}), 5000); return; }
  finally{ btn.disabled = false; }
  store.set('setupDone', true);
  reloadAll();
  setStep(3);
  runCheck();
}

function reloadAll(){
  poll().catch(() => {});
  loadCheckpoints(); loadComponents(); loadLoras().then(loadPrompts); loadOptions(); loadAdModels();
  window.dispatchEvent(new CustomEvent('hub:models-changed', { detail: { sync: true } }));
}

// ---------- 3. 接続の確認 ----------
function row(ok, title, ...details){
  const r = el('div', 'su-row ' + (ok === true ? 'ok' : ok === false ? 'ng' : 'warn'));
  r.append(el('span', 'mark', ok === true ? '✓' : ok === false ? '✕' : '!'));
  const body = el('div', 'body'); body.append(el('div', 'ttl', title));
  for(const d of details) if(d) body.append(typeof d === 'string' ? el('div', 'det', d) : d);
  r.append(body);
  return r;
}

// 管理しているエンジンが止まっていたら、接続の確認の画面から起動できるようにする
let stopCheckWatch = null;
function engineRow(id){
  const e = engineSnap()?.engines?.[id];
  if(!e?.managed || !e.installed) return null;
  if(e.state === 'starting') return row(null, t('engines.startingWait', {label: e.label}));
  if(e.state === 'ready') return null;
  const b = el('button', 'go', t('engines.start')); b.type = 'button';
  b.onclick = async () => {
    b.disabled = true;
    try{
      const r = await fetch(`/api/engines/${id}/start`, {method: 'POST'});
      if(!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
      loadEngines();
    }catch(err){ toast(err.message, 6000); b.disabled = false; }
  };
  return row(null, t('engines.stoppedHint', {label: e.label}), b);
}

async function runCheck(){
  const box = $('suCheck');
  await loadEngines();
  if(!stopCheckWatch){
    // 起動が終わったら確かめ直す
    let last = JSON.stringify(Object.values(engineSnap()?.engines || {}).map(e => e.state));
    const off = onEngines(s => {
      const now = JSON.stringify(Object.values(s.engines).map(e => e.state));
      if(now !== last && Object.values(s.engines).some(e => e.state === 'ready')){ last = now; runCheck(); }
      else last = now;
    });
    stopCheckWatch = () => { off(); stopCheckWatch = null; };
  }
  box.replaceChildren(el('p', 'su-lead', t('setup.checking')));
  $('suRecheck').disabled = true;
  let j;
  try{ j = await fetch('/api/setup/check').then(r => r.json()); }
  catch{ box.replaceChildren(el('p', 'su-msg err', t('setup.cantCheck'))); $('suRecheck').disabled = false; return; }
  $('suRecheck').disabled = false;
  box.replaceChildren();
  const labelOf = pid => PROFILES.find(p => p[0] === pid)?.[1] || pid;

  // モデルのフォルダ
  const fc = card(t('setup.foldersTitle'));
  for(const [pid, f] of Object.entries(j.folders || {})){
    if(!f.set) fc.append(row(null, t('setup.folderUnset', {p: labelOf(pid)})));
    else if(f.error) fc.append(row(false, t('setup.folderError', {p: labelOf(pid)}), f.error));
    else fc.append(row(true, t('setup.folderOk', {p: labelOf(pid), n: f.count})));
  }
  box.append(fc);

  let anyOk = false;
  for(const b of j.backends || []){
    const c = card(b.label);
    if(!b.ok){
      const er = engineRow(b.id);
      c.append(er || row(false, t('setup.cantConnect', {label: b.label, url: b.url || '-'}), b.error, b.issues.length ? issueList(b.issues) : null));
      box.append(c); continue;
    }
    anyOk = true;
    c.append(row(true, t('setup.connected', {url: b.url})));
    if(b.issues.length) c.append(issueList(b.issues));
    for(const [pid, m] of Object.entries(b.profiles || {})){
      const p = labelOf(pid);
      if(m.matched == null) c.append(row(null, t('setup.cantListModels', {p})));
      else if(!m.local) c.append(row(null, t('setup.noLocalModels', {p})));
      else if(m.matched === m.local) c.append(row(true, t('setup.allVisible', {p, n: m.local})));
      else c.append(row(m.matched ? null : false, t(m.matched ? 'setup.someMissing' : 'setup.noneVisible', {p, n: m.local - m.matched, total: m.local}),
        t('setup.examples', {names: m.missing.join(', ')}),
        t(m.matched ? 'setup.someMissingHint' : 'setup.noneVisibleHint', {label: b.label})));
    }
    box.append(c);
  }
  if(!anyOk) box.append(el('p', 'su-msg warn', t('setup.noBackendHint')));

  if(j.ollama?.enabled !== false){
    const oc = card(t('setup.ollamaTitle'));
    oc.append(j.ollama?.ok ? row(true, t('setup.connected', {url: j.ollama.url}))
      : row(false, t('setup.ollamaNg', {url: j.ollama?.url || '-'}), t('setup.ollamaNgHint')));
    box.append(oc);
  }
}

// ---------- 開く ----------
export function openSetup(step = 1, engine = null){
  $('cfgDlg').open && $('cfgDlg').close();
  syncInstallEntry();
  $('suFindMsg').textContent = '';
  if(step === 'i') openInstall(engine);   // エンジンの状態は openInstall が読む
  else{
    setStep(step);
    if(!engineSnap()) loadEngines();   // まだ読んでいなければ読む（読めたら onEngines から入口を出し直す）
  }
  if(step === 1) loadCandidates();
  else if(step === 3) runCheck();
  if(!$('setupDlg').open) $('setupDlg').showModal();
}

// 「PrismUI で入れる」の入口は、実験的機能のフラグ（config.json の engine_install）がオンのときだけ出す
function syncInstallEntry(){
  $('suInstallOpen').closest('.su-alt').hidden = !engineSnap()?.install_enabled;
}

export function initSetup(){
  onEngines(syncInstallEntry);
  syncInstallEntry();
  $('suFind').onclick = detect;
  attachPicker($('suPath'));
  $('suPath').addEventListener('folderpicked', detect);
  $('suPath').addEventListener('keydown', e => { if(e.key === 'Enter' && !e.isComposing){ e.preventDefault(); detect(); } });
  $('suManual').onclick = () => {
    $('setupDlg').close();
    store.set('setupDone', true);
    window.dispatchEvent(new CustomEvent('hub:open-settings', {detail: {tab: 'profiles'}}));
  };
  $('suSkipCheck').onclick = () => { setStep(3); runCheck(); };
  $('suBack').onclick = () => setStep(1);
  $('suApply').onclick = apply;
  $('suRecheck').onclick = runCheck;
  $('suDone').onclick = $('suClose').onclick = () => { store.set('setupDone', true); $('setupDlg').close(); };
  // 閉じたら見張りをやめる。導入中だけは終わりを待つ（終わったらモデルの一覧などを読み直すため。終われば自分で止まる）
  $('setupDlg').addEventListener('close', () => {
    stopCheckWatch?.();
    if(!engineSnap()?.install?.running){ stopInstall?.(); stopInstall = null; }
  });
  $('openSetup').onclick = () => openSetup(1);
  window.addEventListener('hub:open-setup', e => openSetup(e.detail?.step || 1, e.detail?.engine || null));
  $('suInstallOpen').onclick = () => openInstall();
  $('suInstBack').onclick = () => setStep(1);
  $('suInstGo').onclick = async () => {
    $('suInstGo').disabled = true;
    if(!await $('suInstall').startInstall?.()) $('suInstGo').disabled = false;
  };
  $('suInstNext').onclick = () => { store.set('setupDone', true); reloadAll(); setStep(3); runCheck(); };
  $('suInstall').addEventListener('eng:mode', e => {
    const d = e.detail;
    $('suInstGo').hidden = d.mode !== 'choose';
    $('suInstGo').disabled = !d.canStart;
    $('suInstNext').hidden = !d.finished;
    $('suInstBack').disabled = d.running;
  });
  $('openCheck').onclick = () => openSetup(3);

  // 初回（どのプロファイルにもモデルのフォルダがない）は自動で開く
  if(!store.get('setupDone', false)){
    fetch('/api/setup/state').then(r => r.json()).then(j => { if(j.needed) openSetup(1); }).catch(() => {});
  }
}
