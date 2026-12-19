import { t } from '../core/i18n.js';
import { $, askConfirm, el, toast } from '../core/dom.js';
import { closePop, pick } from '../core/menus.js';
import { appState } from '../core/state.js';
import { syncPromptHl } from './highlight.js';
import { makeEditor } from './prompts-core.js';
import { save } from '../studio/form.js';
import { browsers, renderChips } from '../studio/models.js';
import { buildPmCard, renderPmEditor, renderPmEmpty, renderPmRight, renderPmTree, setMode, pmPromptStatText, trySelect } from '../views/prompts.js';

// ======================================================================
// プリセット
// ======================================================================
export let presets = [], lastAppliedPreset = null;
export async function loadPresets(){ try{ presets = (await (await fetch('/api/presets')).json()).presets || []; }catch{ presets = []; } if(!$('promptsView').hidden){ renderPmTree(); if(!appState.pmSel) renderPmEmpty(); } }
export const prExcerpt = p => {
  const pos = (p.positive || '').trim(), neg = (p.negative || '').trim();
  if(pos && neg) return pos.replace(/\s+/g, ' ').slice(0, 80);
  if(pos) return t('prompt.presets.posOnly') + pos.replace(/\s+/g, ' ').slice(0, 72);
  if(neg) return t('prompt.presets.negOnly') + neg.replace(/\s+/g, ' ').slice(0, 72);
  return t('common.emptyParen');
};
export function applyPreset(p){
  const hasPos = !!(p.positive && p.positive.trim());
  const hasNeg = !!(p.negative && p.negative.trim());
  if(hasPos) $('pos').value = p.positive;
  if(hasNeg) $('neg').value = p.negative;
  lastAppliedPreset = p.name;
  renderChips(); syncPromptHl(); save(); browsers.lora.mark();
  const part = hasPos && hasNeg ? '' : hasPos ? t('prompt.presets.positiveOnly') : hasNeg ? t('prompt.presets.negativeOnly') : '';
  toast(t('prompt.presets.loadedPreset', {name: p.name, part}), 1600);
}

// cls: 小窓に足すクラス（高さを測る前に付けるため引数で受け取る）
export function showPanel(anchor, content, width = 396, cls = ''){
  closePop();
  const pop = el('div', cls ? 'pop ' + cls : 'pop'); pop.style.width = `min(${width / 16}rem, calc(100vw - 1rem))`; pop.append(content); document.body.append(pop); appState.popEl = pop;
  const r = typeof anchor.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : anchor;
  const pr = pop.getBoundingClientRect();
  const left = r.right != null ? r.right - pr.width : r.left;
  const rawTop = (r.bottom ?? r.top ?? 60) + 6;
  const top = rawTop + pr.height > innerHeight - 8 ? Math.max(8, (r.top ?? rawTop) - pr.height - 6) : rawTop;
  pop.style.left = Math.max(8, Math.min(left, innerWidth - pr.width - 8)) + 'px';
  pop.style.top = Math.max(8, Math.min(top, innerHeight - pr.height - 8)) + 'px';
  return pop;
}
export function openPrSave(anchor){
  const box = el('div', 'prsave');
  box.append(el('b', null, t('prompt.presets.savePreset')));
  const nm = el('input'); nm.value = ''; nm.placeholder = t('prompt.presets.newNameEGDesert');
  const dlId = 'prNameList';
  let dl = $(dlId); if(!dl){ dl = document.createElement('datalist'); dl.id = dlId; document.body.append(dl); }
  dl.innerHTML = ''; for(const p of presets) dl.append(new Option(p.name));
  nm.setAttribute('list', dlId);
  box.append(nm);
  let ovSel = null;
  if(presets.length){
    const row = el('div', 'prov');
    ovSel = document.createElement('select');
    ovSel.add(new Option(t('prompt.presets.pickOneOverwrite'), ''));
    const ordered = lastAppliedPreset && presets.some(p => p.name === lastAppliedPreset)
      ? [presets.find(p => p.name === lastAppliedPreset), ...presets.filter(p => p.name !== lastAppliedPreset)]
      : presets;
    for(const p of ordered){
      ovSel.add(new Option(p.name === lastAppliedPreset ? t('prompt.presets.lastLoaded', {name: p.name}) : p.name, p.name));
    }
    ovSel.onchange = () => { if(ovSel.value){ nm.value = ovSel.value; updEx(); nm.focus(); } };
    row.append(ovSel);
    box.append(row);
  }
  const ex = el('div', 'hint'); box.append(ex);
  const posVal = $('pos').value, negVal = $('neg').value;
  const chkRow = el('div', 'prchk');
  const mkChk = (label, hasVal) => {
    const lb = el('label', hasVal ? null : 'dim');
    const c = el('input'); c.type = 'checkbox'; c.checked = hasVal; c.disabled = !hasVal;
    lb.append(c, document.createTextNode(label));
    chkRow.append(lb);
    return c;
  };
  const chkPos = mkChk(t('prompt.presets.includePositive'), !!posVal.trim());
  const chkNeg = mkChk(t('prompt.presets.includeNegative'), !!negVal.trim());
  box.append(chkRow);
  const pt = el('div', 'pt'); box.append(pt);
  const go = el('button', 'go', t('common.save')); go.type = 'button'; go.style.alignSelf = 'flex-end'; go.style.minHeight = '34px';
  const updPreview = () => {
    const p = chkPos.checked ? posVal : '', n = chkNeg.checked ? negVal : '';
    pt.innerHTML = '';
    if(!p && !n){
      pt.append(document.createTextNode(t('prompt.presets.nothingSelectedSave')));
    } else {
      if(p) pt.append(document.createTextNode(p));
      if(p && n) pt.append(document.createElement('br'));
      if(n) pt.append(el('i', null, 'Negative: '), document.createTextNode(n));
    }
    go.disabled = !p.trim() && !n.trim();
  };
  chkPos.onchange = updPreview; chkNeg.onchange = updPreview;
  const updEx = () => {
    const v = nm.value.trim();
    const hit = presets.some(p => p.name === v);
    ex.textContent = hit ? t('prompt.presets.presetNameExistsWillOverwritten') : '';
    go.textContent = hit ? t('prompt.presets.overwrite') : t('common.save');
    if(ovSel) ovSel.value = hit ? v : '';
  };
  nm.oninput = updEx; updEx(); updPreview();
  let cb = null;
  if(appState.shown?.src?.startsWith('/api/out/')){
    const lb = el('label'); cb = el('input'); cb.type = 'checkbox'; const im = el('img', 'th'); im.src = appState.shown.src;
    lb.append(cb, im, document.createTextNode(t('prompt.presets.useCurrentImageAsThumbnail'))); box.append(lb);
  }
  box.append(go);
  const doSave = async () => {
    const name = nm.value.trim(); if(!name){ nm.focus(); return; }
    const savePos = chkPos.checked ? posVal : '', saveNeg = chkNeg.checked ? negVal : '';
    if(!savePos.trim() && !saveNeg.trim()){ toast(t('prompt.presets.chooseWhichPromptsSave'), 2000); return; }
    const old = presets.find(p => p.name === name);
    try{ const r = await fetch('/api/presets', {method: 'PUT', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({name, positive: savePos, negative: saveNeg, thumb: cb?.checked ? appState.shown.src : (old?.thumb || null), overwrite: true})});
      const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
      closePop(); lastAppliedPreset = name; await loadPresets(); toast(old ? t('prompt.presets.overwrotePreset', {name}) : t('prompt.presets.savedPreset', {name}), 1500);
    }catch(e){ toast(t('prompt.presets.canTSave') + e.message, 5000); }
  };
  go.onclick = doSave; nm.onkeydown = e => { if(e.key === 'Enter'){ e.preventDefault(); doSave(); } if(e.key === 'Escape') closePop(); };
  showPanel(anchor || $('prLoad'), box); nm.focus();
}

export async function renderPresetEditor(){
  const M = $('pmMain'); M.innerHTML = '';
  const data = appState.pmSel.isNew ? (appState.pmSel.seed || {name: '', positive: $('pos').value, negative: $('neg').value, thumb: null}) : presets.find(p => p.name === appState.pmSel.name);
  if(!data){ M.append(el('div', 'pmempty', t('prompt.presets.notFound'))); return; }
  let thumb = data.thumb || null;

  const head = el('div', 'pmhead');
  const bBack = el('button', 'pm-back', '←'); bBack.type = 'button'; bBack.title = t('prompt.presets.backOverview');
  bBack.onclick = () => trySelect(null);
  head.append(bBack, el('span', 'pill', t('prompt.presets.presets')));

  const nwrap = el('div', 'pm-namewrap t-preset');
  const nm = el('input', 'nmin'); nm.value = data.name || ''; nm.placeholder = t('prompt.presets.presetNameEGJapanese');
  nwrap.append(nm);
  head.append(nwrap);

  const dirtyPill = el('span', 'pm-dirty', t('prompt.presets.unsaved')); dirtyPill.hidden = true;
  head.append(dirtyPill);

  const acts = el('div', 'pm-acts');
  const bUse = el('button', null, t('prompt.presets.useStudio')); bUse.type = 'button';
  const bDup = el('button', null, t('common.duplicate')); bDup.type = 'button';
  const bDel = el('button', 'danger', t('common.delete')); bDel.type = 'button';
  const bSave = el('button', 'go'); bSave.type = 'button'; bSave.append(t('common.save'), ' ', el('kbd', null, 'Ctrl+S'));
  if(appState.pmSel.isNew){ bDup.disabled = bDel.disabled = true; }
  acts.append(bUse, bDup, bDel, bSave);
  head.append(acts);
  M.append(head);

  const prBar = el('div', 'pm-pr-bar');
  M.append(prBar);
  const drawThumb = () => {
    prBar.innerHTML = '';
    if(thumb){
      const im = el('img'); im.src = thumb;
      im.onerror = () => im.replaceWith(el('div', 'none', t('prompt.presets.noImage')));
      prBar.append(im);
    } else {
      prBar.append(el('div', 'none', t('prompt.presets.noThumb')));
    }
    const info = el('div', 'pm-pr-bar-info');
    info.append(
      el('b', null, thumb ? t('prompt.presets.thumbnailSet') : t('prompt.presets.thumbnail'))
    );
    const btns = el('div', 'pm-pr-bar-btns');
    const ch = el('button', null, thumb ? t('prompt.presets.changeImage') : t('prompt.presets.pickHistory')); ch.type = 'button'; ch.dataset.popbtn = '1';
    ch.onclick = () => pick(ch, appState.history.filter(h => h.url.startsWith('/api/out/')).map(h => ({label: (h.params.positive || '').slice(0, 40) || t('prompt.presets.noPrompt'), sub: new Date(h.t).toLocaleString(), thumb: h.url, url: h.url})),
      it => { thumb = it.url; markDirty(); drawThumb(); }, {placeholder: t('prompt.presets.pickHistoryImages'), empty: t('prompt.presets.noSavedImagesYet')});
    btns.append(ch);
    if(thumb){
      const rm = el('button', 'ghost', t('prompt.presets.remove')); rm.type = 'button';
      rm.onclick = () => { thumb = null; markDirty(); drawThumb(); };
      btns.append(rm);
    }
    prBar.append(info, btns);
  };

  const stack = el('div', 'pm-edstack');
  const posEd = makeEditor(false, {sepComma: true}), negEd = makeEditor(false, {sepComma: true});
  const posCard = buildPmCard({kind: 't-pos', title: t('prompt.presets.positive'), ed: posEd, sepComma: true, statFn: pmPromptStatText});
  const negCard = buildPmCard({kind: 't-neg', title: t('prompt.presets.negative'), ed: negEd, sepComma: true, statFn: pmPromptStatText});
  stack.append(posCard.card, negCard.card);
  M.append(stack);

  posEd.value = data.positive || ''; negEd.value = data.negative || '';
  posEd.ta.placeholder = '1girl, $quality, __hair_color__, {smile|grin}, <lora:name:0.8>';
  posCard.updStat(); negCard.updStat();

  const markDirty = () => { appState.pmDirty = true; dirtyPill.hidden = false; };
  drawThumb();

  const refresh = () => renderPmRight('preset', appState.pmSel.name, posEd.value + '\n' + negEd.value, posEd.value);
  nm.addEventListener('input', markDirty);
  for(const ed of [posEd, negEd]) ed.ta.addEventListener('input', () => { markDirty(); refresh(); });

  bSave.onclick = async () => {
    const name = nm.value.trim(); if(!name){ toast(t('prompt.presets.enterName')); nm.focus(); return; }
    try{
      const r = await fetch('/api/presets', {method: 'PUT', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({name, positive: posEd.value, negative: negEd.value, thumb, old_name: appState.pmSel.isNew ? null : appState.pmSel.name})});
      const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
      if(lastAppliedPreset === appState.pmSel.name && !appState.pmSel.isNew){ lastAppliedPreset = name; }
      appState.pmDirty = false; await loadPresets(); appState.pmSel = {type: 'preset', name}; renderPmTree(); renderPmEditor(); toast(t('common.saved'), 1200);
    }catch(e){ toast(t('prompt.presets.canTSave') + e.message, 5000); }
  };
  bUse.onclick = () => {
    if(appState.pmDirty){ toast(t('prompt.presets.saveFirst')); return; }
    applyPreset({...data, name: data.name});
    setMode('gen');
  };
  bDup.onclick = () => {
    appState.pmDirty = false;
    appState.pmSel = {type: 'preset', name: '', isNew: true, seed: {name: nm.value.trim() + t('prompt.presets.copy'), positive: posEd.value, negative: negEd.value, thumb}};
    renderPmTree(); renderPmEditor();
  };
  bDel.onclick = async () => {
    const ok = await askConfirm({
      title: t('prompt.presets.deletePreset'),
      message: t('prompt.presets.deletePresetCanTUndone', {name: appState.pmSel.name}),
      okLabel: t('common.deleteAction'),
    });
    if(!ok) return;
    await fetch('/api/presets/' + encodeURIComponent(appState.pmSel.name), {method: 'DELETE'});
    appState.pmDirty = false; appState.pmSel = null; await loadPresets(); renderPmTree(); renderPmEmpty(); toast(t('prompt.presets.deleted'), 1200);
  };
  if(appState.pmSel.isNew || appState.pmSel.seed){ markDirty(); }
  refresh();
  if(appState.pmSel.isNew) nm.focus();
}

export function initPresets() {
  $('prLoad').onclick = () => pick($('prLoad'), presets.map(p => ({label: p.name, sub: prExcerpt(p), thumb: p.thumb || undefined, p})),
    it => applyPreset(it.p), {placeholder: t('prompt.presets.searchPresets'), empty: t('prompt.presets.noPresetsYetSaveOne')});
  document.addEventListener('keydown', e => {
    if(!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    if(e.code !== 'KeyS' && e.key.toLowerCase() !== 's') return;
    e.preventDefault();
    const openDlgs = document.querySelectorAll('dialog[open]');
    if(openDlgs.length){
      // 開いているダイアログがモデル詳細（#det）だけのとき、LoRA シートタブが開いていれば保存する
      if(openDlgs.length === 1 && openDlgs[0] === $('det')){
        const detSave = $('det').querySelector('.lsheet .ls-headbar button.go:not(:disabled)');
        if(detSave) detSave.click();
      }
      return;
    }
    if(!$('promptsView').hidden){
      const btn = $('pmMain').querySelector('.pmhead button.go:not(:disabled)');
      if(btn) btn.click();
      return;
    }
    if(!$('sheetsView')?.hidden){
      const btn = $('sheetsView').querySelector('.lsheet .ls-headbar button.go:not(:disabled)');
      if(btn) btn.click();
      return;
    }
    if($('gallery').hidden && $('modelsView')?.hidden && $('llmView')?.hidden){
      openPrSave($('prLoad'));
    }
  });
}
