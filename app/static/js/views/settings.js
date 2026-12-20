import { $, UI_SCALES, applyUiScale, el, getUiScale, postJSON, store, toast } from '../core/dom.js';
import { LANGS, lang, t } from '../core/i18n.js';
import { attachPicker, openFolder } from '../core/folders.js';
import { appState } from '../core/state.js';
import { loadPrompts } from '../prompt/prompts-core.js';
import { addAlias, findTag, loadTagIndex, removeAlias, resetTagIndex, tagIndexOff, tagIndexReady, unhideAlias, userAliases } from '../prompt/tagindex.js';
import { attachAutocomplete } from '../prompt/assist.js';
import { loadAdModels } from '../studio/adetailer.js';
import { applyNsfw, nsfwOk } from '../studio/detail.js';
import { ensureOpt } from '../studio/form.js';
import { loadCheckpoints, loadComponents, loadLoras, loadOptions } from '../studio/models.js';
import { loadUpscalers } from '../studio/hires.js';
import { poll, setSysPop } from '../studio/queue.js';
import { engineSnap, mountEngineSettings } from './engines.js';
import { glLoad, loadHistory } from './gallery.js';
import { applyUpdate, checkUpdate, describeUpdate, showNotes } from './update.js';

// ---------- 設定 ----------
let cfgTab = 'common';
let engMount = null;
let formDirty = false;
let otherDirty = false;
let savedUiScale = 100;

function setDirty(dirty){
  formDirty = !!dirty;
  const h = $('cfgFootHint');
  if(!h) return;
  h.classList.toggle('dirty', formDirty);
  h.textContent = formDirty ? t('settings.unsavedChanges') : '';
}
function refreshDirty(){
  setDirty(otherDirty || !!engMount?.hasDrafts());
}

function setCfgTab(tab){
  const resolved = tab === 'engines' ? 'comfy' : tab;
  cfgTab = resolved;
  for(const b of $('cfgNav').querySelectorAll('button[data-ctab]')) b.classList.toggle('on', b.dataset.ctab === resolved);
  for(const p of document.querySelectorAll('#cfgDlg .cfg-pane')) p.classList.toggle('on', p.id === 'cpane-' + resolved);
  // タブ切替時に右ペインを先頭へ戻す
  const main = document.querySelector('#cfgDlg .cfg-main');
  if(main) main.scrollTop = 0;
}

function syncNavStates(snap = engineSnap()){
  const en = appState.backendsEnabled || {};
  const cOn = snap?.engines?.comfy ? snap.engines.comfy.enabled : en.comfy !== false;
  const fOn = snap?.engines?.forge ? snap.engines.forge.enabled : en.forge !== false;
  const oOn = !!$('c_llm')?.checked;

  $('cfgOffC').hidden = cOn;
  $('cfgDotC').hidden = !cOn;
  $('cfgDotC').className = $('cDot2')?.className || 'dot';
  $('cfgNavComfy')?.classList.toggle('is-off', !cOn);
  $('c_comfyWfCard')?.classList.toggle('off', !cOn);

  $('cfgOffF').hidden = fOn;
  $('cfgDotF').hidden = !fOn;
  $('cfgDotF').className = $('fDot2')?.className || 'dot';
  $('cfgNavForge')?.classList.toggle('is-off', !fOn);

  $('cfgOffO').hidden = oOn;
  $('cfgDotO').hidden = !oOn;
  $('cfgDotO').className = $('oDot2')?.className || 'dot';
  $('cfgNavLlm')?.classList.toggle('is-off', !oOn);

  const lb = $('c_llmStateBadge');
  if(lb){
    if(!oOn){
      lb.className = 'eng-state';
      lb.textContent = t('engines.stateDisabled');
    }else if($('oDot2')?.classList.contains('ok')){
      lb.className = 'eng-state ok';
      lb.textContent = t('studio.queue.connected');
    }else{
      lb.className = 'eng-state ng';
      lb.textContent = t('studio.queue.notConnected2');
    }
  }
}

function syncAutoVramUI(){
  $('autoVramSub')?.classList.toggle('off', !$('c_autoVram')?.checked);
}
function syncLlmUI(){
  const off = !$('c_llm').checked;
  $('c_ollamaRow').classList.toggle('off', off);
  $('c_llmKeepRow').classList.toggle('off', off);
  syncNavStates();
}

// ---------- タグ補完：日本語の別名（登録・出さない一覧）。変更はすぐ保存 ----------
function aliasRow(alias, tag, btnLabel, onClick){
  const r = el('div', 'alias-row');
  const b = el('button', 'ghost', btnLabel); b.type = 'button'; b.onclick = onClick;
  r.append(el('span', 'a', alias), el('span', 'arrow', '→'), el('span', 't', tag), b);
  return r;
}
async function renderAliasLists(){
  let u;
  try{ u = await userAliases(); }catch{ return; }
  const added = $('c_aliasAdded'), hidden = $('c_aliasHidden');
  added.innerHTML = ''; hidden.innerHTML = '';
  for(const p of u.added) added.append(aliasRow(p.alias, p.tag, t('settings.clear'), async () => {
    try{ await removeAlias(p.alias, p.tag); renderAliasLists(); }catch{ toast(t('common.saveFailed')); }
  }));
  for(const p of u.hidden) hidden.append(aliasRow(p.alias, p.tag, t('settings.restore'), async () => {
    try{ await unhideAlias(p.alias, p.tag); renderAliasLists(); }catch{ toast(t('common.saveFailed')); }
  }));
  // 出さないようにした別名は × で隠したときだけできるので、無ければ欄ごと出さない
  $('c_aliasHiddenN').textContent = t('settings.text', {n: u.hidden.length});
  hidden.closest('details').hidden = !u.hidden.length;
}
async function submitAlias(){
  const alias = $('c_aliasJp').value.trim();
  let tag = $('c_aliasTag').value.trim().replace(/,\s*$/, '');
  if(!alias){ $('c_aliasJp').focus(); return; }
  if(!tag){ $('c_aliasTag').focus(); return; }
  // 一覧が未読込なら読み終わるのを待つ（読み込み済み・使えないときはすぐ進む）
  if(!tagIndexReady() && !tagIndexOff()) await new Promise(r => { loadTagIndex(r); setTimeout(r, 5000); });
  const hit = findTag(tag);
  if(hit) tag = hit.name;
  else if(tagIndexReady()){ toast(t('settings.tagNotFoundUseDanbooru', {tag}), 3500); $('c_aliasTag').focus(); return; }
  try{
    await addAlias(alias, tag);
    $('c_aliasJp').value = ''; $('c_aliasTag').value = '';
    toast(t('settings.added', {alias, tag}), 2000);
    renderAliasLists();
  }catch{ toast(t('common.saveFailed')); }
}

// ---------- タグ補完：タグ一覧（同梱版／取得済み）と更新 ----------
let tagSrcTimer = null;
const fmtMB = n => (n / 1048576).toFixed(1) + 'MB';
function showTagSource(j){
  const cur = j.current;
  const now = $('c_tagSrc');
  if(!cur){ now.textContent = j.error || t('settings.noTagList'); }
  else{
    const head = cur.src === 'download'
      ? t('settings.downloadedDataAs', {fetched: cur.fetched_at || '?', date: cur.data_date || '?'})
      : t('settings.bundledEnglishOnlyDataAs', {date: cur.data_date || '?'});
    now.replaceChildren(head + t('settings.tags', {n: cur.count.toLocaleString()}),
      el('br'), el('span', 'warn', cur.has_alias ? t('settings.japaneseAliasesYes') : t('settings.japaneseAliasesNo')));
    if(cur.min_count_note) now.append(el('br'), el('span', 'warn', cur.min_count_note));
  }
  const links = $('c_tagSrcLinks');
  if(j.sources && !links.childElementCount){
    j.sources.forEach((s, i) => {
      const a = el('a', '', s.name); a.href = s.url; a.target = '_blank'; a.rel = 'noopener';
      links.append(...(i ? [' / ', a] : [a]));
    });
  }
  const u = j.update || {};
  const prog = $('c_tagProg'), btn = $('c_tagUpd');
  btn.disabled = !!u.running;
  btn.textContent = cur?.src === 'download' ? t('settings.updateTagList') : t('settings.downloadTagList');
  prog.hidden = !u.running;
  if(u.running){
    const pct = u.total ? Math.min(100, u.done / u.total * 100) : 0;
    prog.classList.toggle('busy', !u.total);
    prog.querySelector('i').style.width = pct + '%';
    prog.querySelector('span').textContent = u.step + (u.total ? `　${fmtMB(u.done)} / ${fmtMB(u.total)}` : '');
  }
}
async function refreshTagSource(){
  clearTimeout(tagSrcTimer);
  let j;
  try{ j = await fetch('/api/tags/source').then(r => r.json()); }catch{ return; }
  showTagSource(j);
  if(j.update?.running){ tagSrcTimer = setTimeout(refreshTagSource, 700); return; }
  return j;
}
async function startTagUpdate(){
  const btn = $('c_tagUpd');
  btn.disabled = true;
  let st;
  try{ st = await fetch('/api/tags/update', {method: 'POST'}).then(r => r.json()); }
  catch{ btn.disabled = false; toast(t('settings.couldnTStartUpdate')); return; }
  if(!st.running && st.error){ btn.disabled = false; toast(st.error, 5000); return; }
  // 終わるまで進み具合を出す
  let j;
  do{
    await new Promise(r => setTimeout(r, 700));
    try{ j = await fetch('/api/tags/source').then(r => r.json()); }catch{ continue; }
    showTagSource(j);
  }while(j?.update?.running);
  if(j?.update?.error){ toast(t('settings.couldnTUpdateTagList') + j.update.error, 6000); return; }
  resetTagIndex(); loadTagIndex();
  toast(t('settings.tagListUpdated'), 2500);
}

// ---------- 保存する名前（[seed] などの語で書く） ----------
const SAVE_TOKENS = ['number', 'seed', 'date', 'datetime', 'time', 'model_name', 'prompt_words', 'width', 'height', 'sampler', 'steps', 'cfg', 'profile', 'backend'];
let saveField = 'c_saveName';   // 語のボタンを押したときに入れる欄（最後に触った方）
let savePrevTimer = 0;

function updateSavePreview(){
  clearTimeout(savePrevTimer);
  savePrevTimer = setTimeout(async () => {
    try{
      const j = await postJSON('/api/savename/preview', {dir: $('c_saveDir').value, name: $('c_saveName').value}).then(r => r.json());
      $('c_savePreview').textContent = j.path || '';
    }catch{ /* 見本が出せないだけ */ }
  }, 200);
}

function initSaveName(){
  const box = $('c_saveTokens');
  for(const k of SAVE_TOKENS){
    const b = el('button', 'ghost', `[${k}]`); b.type = 'button'; b.title = t('settings.saveTok.' + k);
    b.onmousedown = e => e.preventDefault();   // 欄のカーソル位置を保つ
    b.onclick = () => {
      const inp = $(saveField);
      const s = inp.selectionStart ?? inp.value.length, e2 = inp.selectionEnd ?? s;
      // 語の直後に入れるときは - で区切る（[seed][model_name] とくっつかないように）
      inp.setRangeText((inp.value[s - 1] === ']' ? '-' : '') + `[${k}]`, s, e2, 'end');
      inp.focus(); updateSavePreview(); otherDirty = true; refreshDirty();
    };
    box.append(b);
  }
  for(const id of ['c_saveDir', 'c_saveName']){
    $(id).addEventListener('focus', () => { saveField = id; });
    $(id).addEventListener('input', updateSavePreview);
  }
}

// ---------- Civitai のダウンロード先サブフォルダ（プロファイルごとに設定） ----------
const DL_PROFILES = [
  {
    pid: 'sdxl', inferBtn: 'p_sdxl_dlInfer', inferBox: 'p_sdxl_dlInferBox',
    fields: [
      {kind: 'ckpt', input: 'p_sdxl_dlCkpt', tokens: 'p_sdxl_tokCkpt', preview: 'p_sdxl_prevCkpt', keys: ['base_model', 'sub_type']},
      {kind: 'lora', input: 'p_sdxl_dlLora', tokens: 'p_sdxl_tokLora', preview: 'p_sdxl_prevLora', keys: ['base_model', 'sub_type', 'category']},
    ],
  },
  {
    pid: 'anima', inferBtn: 'p_anima_dlInfer', inferBox: 'p_anima_dlInferBox',
    fields: [
      {kind: 'ckpt', input: 'p_anima_dlCkpt', tokens: 'p_anima_tokCkpt', preview: 'p_anima_prevCkpt', keys: ['base_model']},
      {kind: 'lora', input: 'p_anima_dlLora', tokens: 'p_anima_tokLora', preview: 'p_anima_prevLora', keys: ['base_model', 'category']},
    ],
  },
];
const dlPrevTimers = {};
const dlPrevSeqs = {};
const dlKindLabel = (pid, kind) => kind === 'lora' ? 'LoRA' : t(pid === 'anima' ? 'settings.diffusionModels' : 'settings.checkpoints');
const dlPath = sub => sub ? '\\' + sub.replace(/\//g, '\\') : t('settings.dlTpl.top');

// 入力欄にすでに入っている {…} を拾い、該当チップを無効化する（重複挿入防止）
function syncDlTokens(f){
  const used = new Set([...($(f.input).value || '').matchAll(/\{([^{}\\/]+)\}/g)].map(m => m[1]));
  for(const b of $(f.tokens).querySelectorAll('button[data-tok]')) b.disabled = used.has(b.dataset.tok);
}
function syncAllDlTokens(){
  for(const p of DL_PROFILES) for(const f of p.fields) syncDlTokens(f);
}

function updateDlPreview(prof){
  clearTimeout(dlPrevTimers[prof.pid]);
  dlPrevTimers[prof.pid] = setTimeout(async () => {
    const seq = (dlPrevSeqs[prof.pid] = (dlPrevSeqs[prof.pid] || 0) + 1);
    try{
      const res = await Promise.all(prof.fields.map(async f => {
        const r = await postJSON('/api/civitai/dest-preview', {kind: f.kind, template: $(f.input).value, profile: prof.pid});
        const j = await r.json().catch(() => ({}));
        if(!r.ok) throw new Error(j.detail || r.statusText);
        return [f, j];
      }));
      if(seq !== dlPrevSeqs[prof.pid]) return;
      for(const [f, j] of res){
        const nodes = [];
        for(const x of j.examples || []){
          const p = {base_model: x.base_model, category: x.category, path: dlPath(x.subdir)};
          nodes.push(el('code', null, x.category ? t('settings.dlTpl.exampleCat', p) : t('settings.dlTpl.example', p)));
        }
        if(j.unknown?.length) nodes.push(el('div', 'cvwarn', '⚠ ' + t('settings.dlTpl.unknown', {names: j.unknown.map(n => `{${n}}`).join(' ')})));
        $(f.preview).replaceChildren(...nodes);
      }
    }catch{ /* 見本が出せないだけ */ }
  }, 200);
}
function updateAllDlPreview(){ for(const p of DL_PROFILES) updateDlPreview(p); }

// プロファイルごとに今のフォルダ構成から並びを自動推測して入力欄に反映する
async function inferDlProfile(prof){
  const btn = $(prof.inferBtn), box = $(prof.inferBox);
  btn.disabled = true;
  box.hidden = false;
  box.replaceChildren(el('small', null, t('settings.dlTpl.inferring')));
  try{
    const res = await Promise.all(prof.fields.map(async f => {
      const r = await fetch(`/api/civitai/dest-layout?kind=${f.kind}&profile=${encodeURIComponent(prof.pid)}`);
      const j = await r.json().catch(() => ({}));
      if(!r.ok) throw new Error(j.detail || r.statusText);
      return [f, j];
    }));
    if(!('inferred' in res[0][1])){
      box.replaceChildren(el('div', 'cvwarn', t('settings.dlTpl.inferNeedRestart')));
      return;
    }
    if(!res[0][1].synced_at){
      box.replaceChildren(el('div', 'cvwarn', t('settings.dlTpl.layoutNoRegistry')));
      return;
    }
    const parts = [];
    let changed = false;
    for(const [f, j] of res){
      const inf = j.inferred || {};
      const kind = dlKindLabel(prof.pid, f.kind);
      if(!inf.total){
        parts.push(el('div', 'cf-dlinfer-row mute', t('settings.dlTpl.inferNoModels', {kind})));
      }else if(inf.template === null || inf.template === undefined){
        parts.push(el('div', 'cf-dlinfer-row mute', t('settings.dlTpl.inferFailed', {kind})));
      }else{
        const inp = $(f.input);
        if(inp.value !== inf.template){ inp.value = inf.template; changed = true; }
        syncDlTokens(f);
        const tplDisp = inf.template || t('settings.dlTpl.top');
        const hit = (inf.matched || 0) + (inf.partial || 0);
        parts.push(el('div', 'cf-dlinfer-row', t('settings.dlTpl.inferApplied', {kind, tpl: tplDisp, hit, total: inf.total})));
      }
    }
    if(changed){ updateDlPreview(prof); otherDirty = true; refreshDirty(); }

    // 確認したい人向けに、このプロファイルの既存フォルダ内訳を折りたたみで添える
    const det = el('details');
    det.append(el('summary', null, t('settings.dlTpl.inferDetails')));
    const list = el('div', 'cf-dllayout');
    for(const [f, j] of res){
      const sec = el('div', 'cf-dllayout-sec');
      sec.append(el('b', null, dlKindLabel(prof.pid, f.kind)));
      const rows = (j.layout || {})[prof.pid] || [];
      if(!rows.length) sec.append(el('small', null, t('settings.dlTpl.layoutEmpty')));
      for(const r of rows){
        const row = el('div', 'cf-dlrow');
        const groups = r.groups.map(g => ([g.sub || g.base, g.category].filter(Boolean).join(' · ') || t('settings.dlTpl.unknownVal')) + ' ×' + g.count).join(', ');
        row.append(el('code', null, dlPath(r.folder)), el('span', 'cf-dlrow-n', t('settings.dlTpl.count', {count: r.count})), el('span', 'cf-dlrow-g', groups));
        sec.append(row);
      }
      list.append(sec);
    }
    det.append(list);
    parts.push(det);
    box.replaceChildren(...parts);
  }catch(e){
    box.replaceChildren(el('div', 'cvwarn', String(e.message || e)));
  }finally{
    btn.disabled = false;
  }
}

function initDlTemplate(){
  for(const prof of DL_PROFILES){
    for(const f of prof.fields){
      const box = $(f.tokens), inp = $(f.input);
      for(const k of f.keys){
        const b = el('button', 'ghost');
        b.type = 'button'; b.dataset.tok = k;
        b.title = t('settings.dlTpl.tokTip.' + k);
        b.append(el('span', null, t('settings.dlTpl.tok.' + k)), el('code', null, `{${k}}`));
        b.onmousedown = e => e.preventDefault();   // 欄のカーソル位置を保つ
        b.onclick = () => {
          if(b.disabled) return;
          const active = document.activeElement === inp;
          const s = active ? (inp.selectionStart ?? inp.value.length) : inp.value.length;
          const e2 = active ? (inp.selectionEnd ?? s) : s;
          const before = inp.value.slice(0, s), after = inp.value.slice(e2);
          const pre = before && !/[\\/]$/.test(before) ? '/' : '';
          const suf = after && !/^[\\/]/.test(after) ? '/' : '';
          inp.setRangeText(`${pre}{${k}}${suf}`, s, e2, 'end');
          inp.focus(); syncDlTokens(f); updateDlPreview(prof); otherDirty = true; refreshDirty();
        };
        box.append(b);
      }
      inp.addEventListener('input', () => { syncDlTokens(f); updateDlPreview(prof); });
    }
    $(prof.inferBtn).onclick = () => inferDlProfile(prof);
  }
}

export function initSettings() {
  $('c_tagUpd').onclick = startTagUpdate;
  $('c_aliasAdd').onclick = submitAlias;
  for(const id of ['c_aliasJp', 'c_aliasTag']) $(id).addEventListener('keydown', e => {
    if(e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && !document.querySelector('.ac-pop')){ e.preventDefault(); submitAlias(); }
  });
  attachAutocomplete($('c_aliasTag'), {sepComma: false});
  // 補完ポップアップの「別名を登録・管理」から開く
  window.addEventListener('hub:open-settings', e => {
    const d = e.detail || {};
    if(d.alias) $('c_aliasJp').value = d.alias;
    cfgTab = d.tab || 'common';
    $('openCfg').click();
    const targetId = d.focus || (d.alias ? 'c_aliasTag' : (d.tab === 'tags' ? 'c_aliasJp' : null));
    if(targetId) setTimeout(() => $(targetId)?.focus(), 400);
  });
  $('c_outOpen').onclick = () => openFolder('outputs');
  initSaveName();
  initDlTemplate();
  for(const id of ['c_out', 'c_temp', 'c_wc', 'c_adDir', 'p_sdxl_ckpt', 'p_sdxl_lora', 'p_sdxl_vae', 'p_anima_ckpt', 'p_anima_lora', 'p_anima_vae', 'p_anima_te']) attachPicker($(id));
  $('c_wcOpen').onclick = () => openFolder('wildcards');
  for(const b of $('cfgNav').querySelectorAll('button[data-ctab]')) b.onclick = () => setCfgTab(b.dataset.ctab);
  $('c_autoVram')?.addEventListener('change', syncAutoVramUI);
  $('c_llm').addEventListener('change', syncLlmUI);
  // 文字・UIサイズは選んだ瞬間にプレビューし、キャンセルで元に戻す
  $('c_uiScale')?.addEventListener('change', () => applyUiScale($('c_uiScale').value, false));
  window.addEventListener('hub:status-updated', () => { if($('cfgDlg')?.open) syncNavStates(); });
  $('c_updApply').onclick = () => applyUpdate();
  $('c_updNotes').onclick = () => showNotes();
  $('c_updNow').onclick = async () => {
    $('c_updNow').disabled = true; $('c_updState').textContent = t('update.checking');
    const j = await checkUpdate(true);
    $('c_updNow').disabled = false;
    $('c_updState').textContent = describeUpdate(j);
  };
  for(const btnId of ['sysAutoCfg', 'sbAutoBtn']){
    $(btnId)?.addEventListener('click', () => {
      setSysPop(false);
      cfgTab = 'vram';
      $('openCfg').click();
    });
  }

  // 未保存の変更を検知（即時反映する操作・エイリアス入力・エンジン個別ドラフト管理の欄は除く）
  const onFormChange = e => {
    const tgt = e.target;
    if(!tgt || tgt.id === 'c_aliasJp' || tgt.id === 'c_aliasTag' || tgt.classList?.contains('eng-live-ctl') || tgt.dataset?.engDraft) return;
    otherDirty = true;
    refreshDirty();
  };
  $('cfgForm').addEventListener('input', onFormChange);
  $('cfgForm').addEventListener('change', onFormChange);

  $('openCfg').onclick = async () => {
    try{
      const [c, wfs] = await Promise.all([
        fetch('/api/config').then(r => r.json()),
        fetch('/api/workflows').then(r => r.json()).catch(() => ({workflows: ['txt2img', 'anima']})),
      ]);
      $('c_comfy').value = c.comfy || ''; $('c_forge').value = c.forge || ''; $('c_ollama').value = c.ollama || '';
      $('c_out').value = c.output_dir || ''; $('c_wc').value = c.wildcards_dir || '';
      $('c_temp').value = c.temp_dir || '';
      $('c_saveDir').value = c.save_dir_pattern ?? '[date]'; $('c_saveName').value = c.save_name_pattern || '[number]-[seed]';
      updateSavePreview();
      $('c_genTimePng').checked = !!c.gen_time_in_png;
      $('c_temp').placeholder = c.temp_dir_default ? t('settings.ifEmptyUses', {temp_dir_default: c.temp_dir_default}) : t('settings.ifEmptyUsesTempInside');
      $('c_nsfw').checked = nsfwOk();
      $('c_lang').replaceChildren(...LANGS.map(([v, n]) => new Option(n, v, false, v === lang)));
      savedUiScale = getUiScale();
      $('c_uiScale').replaceChildren(...UI_SCALES.map(v => new Option(v === 100 ? t('settings.uiScaleDefault') : `${v}%`, String(v), false, v === savedUiScale)));
      $('c_autoVram').checked = !!c.auto_vram;
      $('c_tempOnStart').value = c.temp_on_start === 'trash' ? 'trash' : 'delete';
      $('c_trashDays').value = c.trash_keep_days ?? 0;
      $('c_autoVramOllama').checked = c.auto_vram_ollama !== false;
      $('c_llmKeep').value = c.llm_keep_alive ?? '';
      $('c_autoVramMargin').value = c.auto_vram_margin_gb ?? 2.0;
      syncAutoVramUI();
      $('c_llm').checked = c.llm_enabled !== false;
      $('c_updCheck').checked = c.update_check !== false;
      $('c_openBrowser').checked = c.open_browser !== false;
      $('c_updState').textContent = '';
      checkUpdate().then(j => { if(j){ $('c_ver').textContent = 'v' + j.current; $('c_updState').textContent = describeUpdate(j); } });
      syncLlmUI();
      $('c_civ').value = ''; $('c_civ').placeholder = c.civitai_key_set ? t('settings.setTypeOnlyChangeRemove') : '';

      const ps = c.profiles || {};
      const sdxl = ps.sdxl || {}, anima = ps.anima || {};
      $('p_sdxl_ckpt').value = sdxl.checkpoint_dir || '';
      $('p_sdxl_lora').value = sdxl.lora_dir || '';
      $('p_anima_ckpt').value = anima.checkpoint_dir || '';
      $('p_anima_lora').value = anima.lora_dir || '';
      $('p_sdxl_vae').value = sdxl.vae_dir || '';
      $('p_anima_vae').value = anima.vae_dir || '';
      $('p_anima_te').value = anima.text_encoder_dir || '';
      for(const prof of DL_PROFILES){
        const tpl = (ps[prof.pid] || {}).dl_template || {};
        for(const f of prof.fields) $(f.input).value = tpl[f.kind] ?? '';
        $(prof.inferBox).hidden = true;
      }
      syncAllDlTokens();
      updateAllDlPreview();
      $('c_tagMin').value = c.tag_min_count ?? 50;
      const cats = c.tag_categories || [0, 3, 4, 5];
      for(const cb of document.querySelectorAll('.c_tagCat')) cb.checked = cats.includes(+cb.value);
      for(const [pid, p] of [['sdxl', sdxl], ['anima', anima]]){
        const st = p.tag_style || {};
        $(`t_${pid}_sp`).checked = !st.underscore;
        $(`t_${pid}_esc`).checked = st.escape !== false;
      }
      $('c_adDir').value = c.adetailer_dir || '';

      const wfList = wfs.workflows?.length ? wfs.workflows : ['txt2img', 'anima'];
      for(const [selId, val] of [['p_sdxl_wf', sdxl.comfy_workflow || 'txt2img'], ['p_anima_wf', anima.comfy_workflow || 'anima']]){
        const sel = $(selId); sel.innerHTML = '';
        for(const w of wfList) sel.add(new Option(`workflows/${w}.json`, w));
        ensureOpt(sel, val); sel.value = val;
      }

      // エンジン管理 UI を ComfyUI / Forge Neo / VRAM・自動起動 の各ペインへマウント
      engMount?.stop();
      engMount = mountEngineSettings({
        cards: {
          comfy: {card: $('engComfyCard'), headBox: $('engComfyHead'), urlWrap: $('c_comfyUrlWrap'), bodyBox: $('engComfyBody')},
          forge: {card: $('engForgeCard'), headBox: $('engForgeHead'), urlWrap: $('c_forgeUrlWrap'), bodyBox: $('engForgeBody')},
        },
        autostartBox: $('engAutostartBox'),
        onInstall: eid => window.dispatchEvent(new CustomEvent('hub:open-setup', {detail: {step: 'i', engine: eid}})),
        onStateChange: snap => syncNavStates(snap),
        onDirty: () => refreshDirty(),
      });
      syncNavStates();
      otherDirty = false;
      setDirty(false);

      setCfgTab(cfgTab || 'common');
      renderAliasLists();
      refreshTagSource();
      $('cfgDlg').showModal();
    }catch{ toast(t('settings.canTLoadSettings')); }
  };
  $('cfgCancel').onclick = $('cfgCloseTop').onclick = () => $('cfgDlg').close();
  // 閉じたらエンジン欄の見張り（状態の受け取り・ログの読み直し）と未保存状態を片付ける
  $('cfgDlg').addEventListener('close', () => {
    engMount?.stop(); engMount = null; otherDirty = false; setDirty(false);
    if(Number($('c_uiScale')?.value) !== savedUiScale) applyUiScale(savedUiScale, false);
  });
  $('cfgForm').addEventListener('submit', async e => {
    e.preventDefault();
    const snap = engineSnap();
    const comfyEng = snap?.engines?.comfy;
    const comfyManaged = !!comfyEng?.managed;
    if(!comfyManaged && !$('c_comfy').value.trim()){ setCfgTab('comfy'); $('c_comfy').focus(); toast(t('settings.enterComfyUIURL'), 3000); return; }
    if($('c_llm').checked && !$('c_ollama').value.trim()){ setCfgTab('llm'); $('c_ollama').focus(); toast(t('settings.enterOllamaURL'), 3000); return; }
    const tagCfg = pid => ({
      tag_style: {underscore: !$(`t_${pid}_sp`).checked, escape: $(`t_${pid}_esc`).checked},
    });
    const profiles = {
      sdxl: {
        checkpoint_dir: $('p_sdxl_ckpt').value.trim(),
        lora_dir: $('p_sdxl_lora').value.trim(),
        vae_dir: $('p_sdxl_vae').value.trim(),
        comfy_workflow: $('p_sdxl_wf').value || 'txt2img',
        dl_template: {ckpt: $('p_sdxl_dlCkpt').value, lora: $('p_sdxl_dlLora').value},
        ...tagCfg('sdxl'),
      },
      anima: {
        checkpoint_dir: $('p_anima_ckpt').value.trim(),
        lora_dir: $('p_anima_lora').value.trim(),
        vae_dir: $('p_anima_vae').value.trim(),
        text_encoder_dir: $('p_anima_te').value.trim(),
        comfy_workflow: $('p_anima_wf').value || 'anima',
        dl_template: {ckpt: $('p_anima_dlCkpt').value, lora: $('p_anima_dlLora').value},
        ...tagCfg('anima'),
      },
    };
    try{
      // 管理エンジンの起動引数に変更があれば先に保存する
      let engNeedsRestart = false;
      if(engMount){
        const res = await engMount.saveEdits();
        engNeedsRestart = !!res?.needsRestart;
      }
      const r = await fetch('/api/config', {method:'PUT', headers:{'Content-Type':'application/json'}, body: JSON.stringify({
        comfy:$('c_comfy').value, forge:$('c_forge').value, ollama:$('c_ollama').value,
        profiles, output_dir:$('c_out').value, temp_dir:$('c_temp').value, wildcards_dir:$('c_wc').value,
        save_dir_pattern: $('c_saveDir').value, save_name_pattern: $('c_saveName').value,
        gen_time_in_png: $('c_genTimePng').checked,
        adetailer_dir: $('c_adDir').value.trim(),
        auto_vram: $('c_autoVram').checked,
        llm_enabled: $('c_llm').checked,
        update_check: $('c_updCheck').checked,
        open_browser: $('c_openBrowser').checked,
        temp_on_start: $('c_tempOnStart').value,
        trash_keep_days: Math.max(0, parseInt($('c_trashDays').value, 10) || 0),
        auto_vram_ollama: $('c_autoVramOllama').checked,
        llm_keep_alive: $('c_llmKeep').value,
        auto_vram_margin_gb: Math.max(0, parseFloat($('c_autoVramMargin').value) || 0),
        tag_min_count: Math.max(1, parseInt($('c_tagMin').value, 10) || 50),
        tag_categories: [...document.querySelectorAll('.c_tagCat')].filter(cb => cb.checked).map(cb => +cb.value),
        civitai_api_key: $('c_civ').value.trim() === '' ? null : ($('c_civ').value.trim() === '-' ? '' : $('c_civ').value.trim())})});
      const j = await r.json();
      if(!r.ok) throw new Error(j.detail || r.statusText);
      if($('c_nsfw').checked !== nsfwOk()){ store.set('civNsfw', $('c_nsfw').checked); applyNsfw(); }
      const nextScale = Number($('c_uiScale').value);
      if(nextScale !== savedUiScale){ savedUiScale = applyUiScale(nextScale, true); }
      otherDirty = false;
      setDirty(false);
      $('cfgDlg').close();
      if($('c_lang').value !== lang){
        // 言語は画面全体の文言に関わるので、保存してから読み込み直す
        store.set('lang', $('c_lang').value);
        await store.flush().catch(() => {});
        location.reload();
        return;
      }
      const baseMsg = j.purged
        ? t('settings.savedDeletedExpiredRejects', {purged: j.purged})
        : (engNeedsRestart ? t('engines.savedRestart') : t('common.saved'));
      const warnMsg = j.warnings?.length ? t('settings.text2', {msg: baseMsg, warnings: j.warnings.join(' / ')}) : baseMsg;
      toast(warnMsg, (j.warnings?.length || engNeedsRestart) ? 5000 : 2400);
      resetTagIndex();
      await poll();
      loadCheckpoints(); loadComponents(); loadLoras().then(loadPrompts); loadOptions(); loadUpscalers(); loadAdModels();
      window.dispatchEvent(new CustomEvent('hub:models-changed', { detail: { sync: true } }));
      appState.history = []; loadHistory();
      checkUpdate();
      if(!$('gallery').hidden) glLoad();
    }catch(err){
      if(err.engineId) setCfgTab(err.engineId);
      toast(t('settings.cannotSave', {msg: err.message}), 5000);
    }
  });
}
