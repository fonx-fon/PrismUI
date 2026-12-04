import { t } from '../core/i18n.js';
import { $, askConfirm, el, store, toast } from '../core/dom.js';
import { closePop } from '../core/menus.js';
import { appState } from '../core/state.js';
import { showPanel } from '../prompt/presets.js';
import { applyForm, save } from './form.js';
import { browsers, rememberGen, stemOf } from './models.js';

// ======================================================================
// パラメータプリセット（サンプラー・スケジューラー・ステップ・CFG・画像サイズ）
//   プロファイルごと。対象モデルを付けたものは「そのモデルの推奨設定」として扱う
// ======================================================================
const KEYS = ['sampler', 'scheduler', 'steps', 'cfg', 'w', 'h'];
// 保存するかを選ぶ単位（サイズは幅と高さをまとめて1つ）
const PARTS = [
  {id: 'sampler', keys: ['sampler'], label: () => t('studio.sampler')},
  {id: 'scheduler', keys: ['scheduler'], label: () => t('studio.scheduler')},
  {id: 'steps', keys: ['steps'], label: () => t('studio.steps')},
  {id: 'cfg', keys: ['cfg'], label: () => 'CFG'},
  {id: 'size', keys: ['w', 'h'], label: () => t('studio.paramPresets.size')},
];
const AUTO_KEY = 'ppAutoApply';

let items = [], lastApplied = null, undoSnap = null;

const profItems = () => items.filter(p => p.profile === appState.curProfile);
const formVals = () => Object.fromEntries(KEYS.map(k => [k, $(k).value]));
const ckptItem = name => browsers.ckpt?.items().find(i => i.name === name);
const curModelRef = (name = $('ckpt').value) => {
  if(!name) return null;
  const vid = ckptItem(name)?.info?.version_id;
  return vid ? {name, version_id: vid} : {name};
};
// Civitai のバージョン ID が両方にあれば ID で、無ければファイル名（フォルダを除く）で照合する
function refMatches(ref, name){
  if(!ref || !name) return false;
  const vid = ckptItem(name)?.info?.version_id;
  if(ref.version_id && vid) return +ref.version_id === +vid;
  return stemOf(ref.name).toLowerCase() === stemOf(name).toLowerCase();
}
const linkedFor = name => profItems().filter(p => (p.models || []).some(r => refMatches(r, name)));
const same = (k, a, b) => ['sampler', 'scheduler'].includes(k) ? String(a) === String(b) : +a === +b;
const matchesForm = p => Object.entries(p.values || {}).every(([k, v]) => same(k, v, $(k).value));

export function ppSummary(v){
  const out = [];
  if(v.sampler) out.push(v.sampler);
  if(v.scheduler) out.push(v.scheduler);
  if(v.steps) out.push(t('studio.paramPresets.stepsN', {n: v.steps}));
  if(v.cfg) out.push('CFG ' + v.cfg);
  if(v.w && v.h) out.push(`${v.w}×${v.h}`);
  return out.join(' · ');
}

export async function loadParamPresets(){
  try{ items = (await (await fetch('/api/param-presets')).json()).presets || []; }catch{ items = []; }
  updPpUI();
}

export function applyParamPreset(p, {auto = false} = {}){
  const snap = formVals();
  applyForm(p.values || {}); save(); rememberGen();
  lastApplied = p.name;
  undoSnap = auto ? snap : null;
  updPpUI();
  toast(t(auto ? 'studio.paramPresets.autoApplied' : 'studio.paramPresets.applied', {name: p.name, summary: ppSummary(p.values || {})}), auto ? 3500 : 1800);
}
function undoAuto(){
  if(!undoSnap) return;
  applyForm(undoSnap); save(); rememberGen();
  undoSnap = null; updPpUI();
  toast(t('studio.paramPresets.undone'), 1500);
}

// 利用者がモデルを選び直したとき（起動時の読み込みでは呼ばない）
export function onModelPicked(){
  undoSnap = null;
  const linked = linkedFor($('ckpt').value);
  if(linked.length && store.get(AUTO_KEY, false) && !linked.some(matchesForm)){
    const p = linked.find(x => x.name === lastApplied) || linked[0];
    applyParamPreset(p, {auto: true});
  } else updPpUI();
}

// ---------- 表示の更新：モデル横の「推奨」と、パラメータ欄のプリセット名 ----------
export function updPpUI(){
  const btn = $('ckRec'), linked = linkedFor($('ckpt').value);
  if(btn){
    btn.classList.remove('on', 'undo');
    if(undoSnap){
      btn.hidden = false; btn.classList.add('undo');
      $('ckRecV').textContent = t('studio.paramPresets.undo');
      btn.title = t('studio.paramPresets.undoTitle');
    } else if(linked.length){
      const hit = linked.find(matchesForm);
      btn.hidden = false; btn.classList.toggle('on', !!hit);
      $('ckRecV').textContent = hit ? t('studio.paramPresets.recApplied') : t('studio.paramPresets.recApply');
      btn.title = linked.map(p => `${p.name}: ${ppSummary(p.values || {})}`).join('\n');
    } else btn.hidden = true;
  }
  const cur = $('ppCur');
  if(cur){
    const list = profItems();
    const hit = list.find(p => p.name === lastApplied && matchesForm(p)) || list.find(matchesForm);
    cur.textContent = hit ? hit.name : (list.length ? t('studio.paramPresets.none') : t('studio.paramPresets.empty'));
    cur.classList.toggle('dim', !hit);
  }
}

function onRecClick(){
  if(undoSnap){ undoAuto(); return; }
  const linked = linkedFor($('ckpt').value);
  if(linked.length === 1) applyParamPreset(linked[0]);
  else if(linked.length > 1) openPpList($('ckRec'));
}

// ---------- 一覧（呼び出し・削除・自動適用の切り替え） ----------
function openPpList(anchor){
  const box = el('div', 'pplist');
  const model = $('ckpt').value, list = profItems();
  const groups = [
    {label: t('studio.paramPresets.forThisModel', {model: stemOf(model || '-')}), rows: list.filter(p => (p.models || []).some(r => refMatches(r, model)))},
    {label: t('studio.paramPresets.general'), rows: list.filter(p => !(p.models || []).length)},
    {label: t('studio.paramPresets.forOtherModels'), rows: list.filter(p => (p.models || []).length && !(p.models || []).some(r => refMatches(r, model)))},
  ];
  const body = el('div', 'pl');
  const draw = () => {
    body.innerHTML = '';
    if(!profItems().length){ body.append(el('div', 'none', t('studio.paramPresets.noneYet'))); return; }
    for(const g of groups){
      const rows = g.rows.filter(p => items.includes(p));
      if(!rows.length) continue;
      body.append(el('div', 'grp', g.label));
      for(const p of rows){
        const row = el('div', 'pi' + (matchesForm(p) ? ' cur' : ''));
        const tx = el('div', 'tx'); tx.append(el('b', null, p.name), el('small', null, ppSummary(p.values || {})));
        if((p.models || []).length) tx.append(el('small', 'mdl', '⛓ ' + p.models.map(r => stemOf(r.name)).join(', ')));
        const del = el('button', 'ghost x', '×'); del.type = 'button'; del.title = t('common.deleteAction');
        del.onmousedown = e => e.stopPropagation();
        del.onclick = async e => {
          e.stopPropagation();
          if(!await askConfirm({title: t('studio.paramPresets.deleteTitle'), message: t('studio.paramPresets.deleteMsg', {name: p.name})})) return;
          try{
            const r = await fetch('/api/param-presets?' + new URLSearchParams({profile: p.profile, name: p.name}), {method: 'DELETE'});
            if(!r.ok) throw new Error(r.statusText);
            items = items.filter(x => x !== p); if(lastApplied === p.name) lastApplied = null;
            draw(); updPpUI();
          }catch(err){ toast(t('studio.paramPresets.cantDelete') + err.message, 4000); }
        };
        row.append(tx, del);
        row.onclick = () => { closePop(); applyParamPreset(p); };
        body.append(row);
      }
    }
  };
  draw();
  const foot = el('div', 'ppfoot');
  const lb = el('label'), cb = el('input'); cb.type = 'checkbox'; cb.checked = store.get(AUTO_KEY, false);
  cb.onchange = () => store.set(AUTO_KEY, cb.checked);
  lb.append(cb, document.createTextNode(t('studio.paramPresets.autoApply')));
  const sv = el('button', 'ghost', t('studio.paramPresets.saveCurrent')); sv.type = 'button'; sv.dataset.popbtn = '1';
  sv.onclick = () => openPpSave(anchor);
  foot.append(lb, sv);
  box.append(el('b', null, t('studio.paramPresets.title')), body, foot);
  showPanel(anchor, box, 360);
}

// ---------- 保存（model を渡すと、そのモデルに紐づけた状態で開く） ----------
export function openPpSave(anchor, {model = null} = {}){
  const box = el('div', 'prsave ppsave');
  box.append(el('b', null, t('studio.paramPresets.saveTitle')));
  const list = profItems();
  const nm = el('input'); nm.placeholder = t('studio.paramPresets.namePlaceholder');
  nm.value = model ? stemOf(model.name) : (lastApplied && list.some(p => p.name === lastApplied && matchesForm(p)) ? lastApplied : '');
  const dlId = 'ppNameList';
  let dl = $(dlId); if(!dl){ dl = document.createElement('datalist'); dl.id = dlId; document.body.append(dl); }
  dl.innerHTML = ''; for(const p of list) dl.append(new Option(p.name));
  nm.setAttribute('list', dlId);
  box.append(nm);
  const ex = el('div', 'hint'); box.append(ex);

  // 保存する項目（今の値を添えて）
  const vals = formVals(), chks = {};
  const grid = el('div', 'ppchk');
  for(const part of PARTS){
    const lb = el('label'), c = el('input'); c.type = 'checkbox'; c.checked = true;
    const shown = part.id === 'size' ? `${vals.w}×${vals.h}` : vals[part.keys[0]];
    lb.append(c, document.createTextNode(part.label() + ' '), el('code', null, shown));
    grid.append(lb); chks[part.id] = c;
  }
  box.append(grid);

  // 対象モデル
  const target = model || curModelRef();
  let linkCb = null;
  if(target){
    const lb = el('label', 'pplink'); linkCb = el('input'); linkCb.type = 'checkbox'; linkCb.checked = !!model;
    lb.append(linkCb, document.createTextNode(t('studio.paramPresets.linkModel', {model: stemOf(target.name)})));
    box.append(lb);
  }
  const go = el('button', 'go', t('common.save')); go.type = 'button'; go.style.alignSelf = 'flex-end'; go.style.minHeight = '34px';
  box.append(go);
  const updEx = () => {
    const old = list.find(p => p.name === nm.value.trim());
    ex.textContent = old ? t('studio.paramPresets.willOverwrite') + ((old.models || []).length ? ' ' + t('studio.paramPresets.keepsModels', {models: old.models.map(r => stemOf(r.name)).join(', ')}) : '') : '';
    go.textContent = old ? t('studio.paramPresets.overwrite') : t('common.save');
  };
  const updGo = () => { go.disabled = !PARTS.some(p => chks[p.id].checked); };
  Object.values(chks).forEach(c => c.onchange = updGo);
  nm.oninput = updEx; updEx(); updGo();

  const doSave = async () => {
    const name = nm.value.trim(); if(!name){ nm.focus(); return; }
    const values = {};
    for(const part of PARTS) if(chks[part.id].checked) for(const k of part.keys) values[k] = vals[k];
    if(!Object.keys(values).length){ toast(t('studio.paramPresets.pickSomething'), 2000); return; }
    const old = list.find(p => p.name === name);
    // 上書きのときは、ほかのモデルとの紐づけは残す
    let models = (old?.models || []).filter(r => !(target && refMatches(r, target.name)));
    if(linkCb?.checked) models = [...models, target];
    try{
      const r = await fetch('/api/param-presets', {method: 'PUT', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({name, profile: appState.curProfile, values, models, overwrite: true})});
      const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
      closePop(); lastApplied = name; await loadParamPresets();
      toast(t(old ? 'studio.paramPresets.overwrote' : 'studio.paramPresets.saved', {name}), 1600);
    }catch(e){ toast(t('studio.paramPresets.cantSave') + e.message, 5000); }
  };
  go.onclick = doSave;
  nm.onkeydown = e => { if(e.key === 'Enter'){ e.preventDefault(); doSave(); } if(e.key === 'Escape') closePop(); };
  showPanel(anchor, box, 340); nm.focus(); nm.select();
}

export function initParamPresets(){
  $('ppPick').onclick = () => openPpList($('ppPick'));
  $('ppSave').onclick = () => openPpSave($('ppSave'));
  $('ckRec').onclick = onRecClick;
  // 手で値を変えたら表示を更新（自動適用の「元に戻す」は取り消す）
  for(const k of KEYS){
    const f = () => { if(undoSnap){ undoSnap = null; } updPpUI(); };
    $(k).addEventListener('input', f); $(k).addEventListener('change', f);
  }
  // サイズのボタン・入れ替え・ステッパーは input イベントを出さないので、まとめて拾う
  for(const id of ['sizePresets', 'swap']) $(id).addEventListener('click', () => setTimeout(updPpUI));
  for(const b of document.querySelectorAll('#pane-gen .stepper button')) b.addEventListener('click', () => setTimeout(updPpUI));
  window.addEventListener('formapplied', () => updPpUI());
}
