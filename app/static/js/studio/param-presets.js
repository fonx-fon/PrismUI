import { t } from '../core/i18n.js';
import { $, askConfirm, el, toast } from '../core/dom.js';
import { closePop } from '../core/menus.js';
import { appState } from '../core/state.js';
import { showPanel } from '../prompt/presets.js';
import { applyForm, save } from './form.js';
import { browsers, clipSkipUsable, markCkpt, rememberCkpt, rememberGen, stemOf } from './models.js';

// ======================================================================
// パラメータプリセット（モデル・サンプラー・スケジューラー・ステップ・CFG・画像サイズ・Clip skip）
//   プロファイルごと。保存した項目だけを適用時に切り替える
// ======================================================================
const KEYS = ['ckpt', 'sampler', 'scheduler', 'steps', 'cfg', 'w', 'h', 'clipSkip'];
// 保存するかを選ぶ単位（サイズは幅と高さをまとめて1つ）
const PARTS = [
  {id: 'ckpt', keys: ['ckpt'], label: () => t('studio.model')},
  {id: 'sampler', keys: ['sampler'], label: () => t('studio.sampler')},
  {id: 'scheduler', keys: ['scheduler'], label: () => t('studio.scheduler')},
  {id: 'steps', keys: ['steps'], label: () => t('studio.steps')},
  {id: 'cfg', keys: ['cfg'], label: () => 'CFG'},
  {id: 'size', keys: ['w', 'h'], label: () => t('studio.paramPresets.size')},
  {id: 'clipSkip', keys: ['clipSkip'], label: () => 'Clip skip'},
];

let items = [], lastApplied = null;

const profItems = () => items.filter(p => p.profile === appState.curProfile);
const formVals = () => Object.fromEntries(KEYS.map(k => [k, $(k).value]));
const findCkptOption = name => {
  if(!name) return null;
  const opts = [...$('ckpt').options].map(o => o.value).filter(Boolean);
  if(opts.includes(name)) return name;
  const low = stemOf(name).toLowerCase();
  return opts.find(v => stemOf(v).toLowerCase() === low) || null;
};
const same = (k, a, b) => {
  if(k === 'ckpt') return stemOf(String(a)).toLowerCase() === stemOf(String(b)).toLowerCase();
  return ['sampler', 'scheduler'].includes(k) ? String(a) === String(b) : +a === +b;
};
const matchesForm = p => {
  // 使えないプロファイルでは Clip skip を見ない（隠れた欄の値で一致・不一致が変わらないように）
  const entries = Object.entries(p.values || {}).filter(([k]) => k !== 'clipSkip' || clipSkipUsable());
  return entries.length > 0 && entries.every(([k, v]) => $(k) && same(k, v, $(k).value));
};

export function ppSummary(v){
  const out = [];
  if(v.sampler) out.push(v.sampler);
  if(v.scheduler) out.push(v.scheduler);
  if(v.steps) out.push(t('studio.paramPresets.stepsN', {n: v.steps}));
  if(v.cfg) out.push('CFG ' + v.cfg);
  if(v.w && v.h) out.push(`${v.w}×${v.h}`);
  if(v.clipSkip) out.push('Clip skip ' + v.clipSkip);
  return out.join(' · ');
}

export async function loadParamPresets(){
  try{ items = (await (await fetch('/api/param-presets')).json()).presets || []; }catch{ items = []; }
  updPpUI();
}

export function applyParamPreset(p){
  const vals = p.values || {};
  const {ckpt, ...rest} = vals;
  if(!clipSkipUsable()) delete rest.clipSkip;
  let missingCkpt = false;
  if(ckpt){
    const hit = findCkptOption(ckpt);
    if(hit){
      $('ckpt').value = hit;
      markCkpt(); rememberCkpt(); browsers.ckpt?.mark();
    } else {
      missingCkpt = true;
    }
  }
  applyForm(rest); save(); rememberGen();
  lastApplied = p.name;
  updPpUI();
  const sum = ppSummary(vals);
  if(missingCkpt){
    toast(t('studio.paramPresets.appliedMissingModel', {name: p.name, model: stemOf(ckpt)}), 3500);
  } else {
    toast(t('studio.paramPresets.applied', {name: p.name, summary: sum || (ckpt ? stemOf(ckpt) : '')}), 1800);
  }
}

// モデル切替時は表示だけ更新（勝手にパラメータを上書きしない）
export function onModelPicked(){
  updPpUI();
}

// ---------- パラメータ欄のプリセット名表示を更新 ----------
export function updPpUI(){
  const cur = $('ppCur');
  if(cur){
    const list = profItems();
    const hit = list.find(p => p.name === lastApplied && matchesForm(p)) || list.find(matchesForm);
    cur.textContent = hit ? hit.name : (list.length ? t('studio.paramPresets.none') : t('studio.paramPresets.empty'));
    cur.classList.toggle('dim', !hit);
  }
}

// ---------- 一覧（呼び出し・削除のみ） ----------
function openPpList(anchor){
  const box = el('div', 'pplist');
  const body = el('div', 'pl');
  const draw = () => {
    body.innerHTML = '';
    const rows = profItems();
    if(!rows.length){ body.append(el('div', 'none', t('studio.paramPresets.noneYet'))); return; }
    for(const p of rows){
      const row = el('div', 'pi' + (matchesForm(p) ? ' cur' : ''));
      const tx = el('div', 'tx');
      tx.append(el('b', null, p.name));
      const sum = ppSummary(p.values || {});
      if(sum) tx.append(el('small', null, sum));
      if(p.values?.ckpt) tx.append(el('small', 'mdl', stemOf(p.values.ckpt)));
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
  };
  draw();
  box.append(el('b', null, t('studio.paramPresets.title')), body);
  showPanel(anchor, box, 340);
}

// ---------- 保存（model を渡すとそのモデル名で開く） ----------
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
  const vals = formVals();
  if(model?.name) vals.ckpt = model.name;
  const chks = {};
  const grid = el('div', 'ppchk');
  for(const part of PARTS){
    if(part.id === 'ckpt' && !vals.ckpt) continue;
    if(part.id === 'clipSkip' && !clipSkipUsable()) continue;
    const lb = el('label', part.id === 'ckpt' ? 'full' : null), c = el('input'); c.type = 'checkbox'; c.checked = true;
    const shown = part.id === 'size' ? `${vals.w}×${vals.h}` : (part.id === 'ckpt' ? stemOf(vals.ckpt) : vals[part.keys[0]]);
    lb.append(c, document.createTextNode(part.label() + ' '), el('code', null, shown));
    grid.append(lb); chks[part.id] = c;
  }
  box.append(grid);

  const go = el('button', 'go', t('common.save')); go.type = 'button'; go.style.alignSelf = 'flex-end'; go.style.minHeight = '34px';
  box.append(go);
  const updEx = () => {
    const old = list.find(p => p.name === nm.value.trim());
    ex.textContent = old ? t('studio.paramPresets.willOverwrite') : '';
    go.textContent = old ? t('studio.paramPresets.overwrite') : t('common.save');
  };
  const updGo = () => { go.disabled = !Object.values(chks).some(c => c.checked); };
  Object.values(chks).forEach(c => c.onchange = updGo);
  nm.oninput = updEx; updEx(); updGo();

  const doSave = async () => {
    const name = nm.value.trim(); if(!name){ nm.focus(); return; }
    const values = {};
    for(const part of PARTS) if(chks[part.id]?.checked) for(const k of part.keys) values[k] = vals[k];
    if(!Object.keys(values).length){ toast(t('studio.paramPresets.pickSomething'), 2000); return; }
    const old = list.find(p => p.name === name);
    try{
      const r = await fetch('/api/param-presets', {method: 'PUT', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({name, profile: appState.curProfile, values, models: [], overwrite: true})});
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
  for(const k of KEYS){
    const f = () => updPpUI();
    $(k).addEventListener('input', f); $(k).addEventListener('change', f);
  }
  for(const id of ['sizePresets', 'swap']) $(id).addEventListener('click', () => setTimeout(updPpUI));
  for(const b of document.querySelectorAll('#pane-gen .stepper button')) b.addEventListener('click', () => setTimeout(updPpUI));
  window.addEventListener('formapplied', () => updPpUI());
}
