import { $, askConfirm, el, toast } from '../core/dom.js';
import { closePop, pick } from '../core/menus.js';
import { appState } from '../core/state.js';
import { syncPromptHl } from './highlight.js';
import { makeEditor } from './sozai-core.js';
import { save } from '../studio/form.js';
import { browsers, renderChips } from '../studio/models.js';
import { buildSzCard, renderSzEditor, renderSzEmpty, renderSzRight, renderSzTree, setMode, szPromptStatText, trySelect } from '../views/sozai.js';

// ======================================================================
// プリセット
// ======================================================================
export let presets = [], lastAppliedPreset = null;
export async function loadPresets(){ try{ presets = (await (await fetch('/api/presets')).json()).presets || []; }catch{ presets = []; } if(!$('sozai').hidden){ renderSzTree(); if(!appState.szSel) renderSzEmpty(); } }
export const prExcerpt = p => {
  const pos = (p.positive || '').trim(), neg = (p.negative || '').trim();
  if(pos && neg) return pos.replace(/\s+/g, ' ').slice(0, 80);
  if(pos) return '[ポジのみ] ' + pos.replace(/\s+/g, ' ').slice(0, 72);
  if(neg) return '[ネガのみ] ' + neg.replace(/\s+/g, ' ').slice(0, 72);
  return '（空）';
};
export function applyPreset(p){
  const hasPos = !!(p.positive && p.positive.trim());
  const hasNeg = !!(p.negative && p.negative.trim());
  if(hasPos) $('pos').value = p.positive;
  if(hasNeg) $('neg').value = p.negative;
  lastAppliedPreset = p.name;
  renderChips(); syncPromptHl(); save(); browsers.lora.mark();
  const part = hasPos && hasNeg ? '' : hasPos ? '（ポジティブのみ）' : hasNeg ? '（ネガティブのみ）' : '';
  toast(`プリセット「${p.name}」を呼び出しました${part}`, 1600);
}

export function showPanel(anchor, content, width = 396){
  closePop();
  const pop = el('div', 'pop'); pop.style.width = width + 'px'; pop.append(content); document.body.append(pop); appState.popEl = pop;
  const r = typeof anchor.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : anchor;
  const left = r.right != null ? r.right - width : r.left;
  const pr = pop.getBoundingClientRect();
  const rawTop = (r.bottom ?? r.top ?? 60) + 6;
  const top = rawTop + pr.height > innerHeight - 8 ? Math.max(8, (r.top ?? rawTop) - pr.height - 6) : rawTop;
  pop.style.left = Math.max(8, Math.min(left, innerWidth - width - 8)) + 'px';
  pop.style.top = Math.max(8, Math.min(top, innerHeight - pr.height - 8)) + 'px';
  return pop;
}
export function openPrSave(anchor){
  const box = el('div', 'prsave');
  box.append(el('b', null, 'プリセットを保存'));
  const nm = el('input'); nm.value = ''; nm.placeholder = '新しい名前（例: 砂漠のシバ）';
  const dlId = 'prNameList';
  let dl = $(dlId); if(!dl){ dl = document.createElement('datalist'); dl.id = dlId; document.body.append(dl); }
  dl.innerHTML = ''; for(const p of presets) dl.append(new Option(p.name));
  nm.setAttribute('list', dlId);
  box.append(nm);
  let ovSel = null;
  if(presets.length){
    const row = el('div', 'prov');
    ovSel = document.createElement('select');
    ovSel.add(new Option('既存を上書きする場合は選択…', ''));
    const ordered = lastAppliedPreset && presets.some(p => p.name === lastAppliedPreset)
      ? [presets.find(p => p.name === lastAppliedPreset), ...presets.filter(p => p.name !== lastAppliedPreset)]
      : presets;
    for(const p of ordered){
      ovSel.add(new Option(p.name === lastAppliedPreset ? `${p.name}（直前に呼出）` : p.name, p.name));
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
  const chkPos = mkChk('ポジティブを含める', !!posVal.trim());
  const chkNeg = mkChk('ネガティブを含める', !!negVal.trim());
  box.append(chkRow);
  const pt = el('div', 'pt'); box.append(pt);
  const go = el('button', 'go', '保存'); go.type = 'button'; go.style.alignSelf = 'flex-end'; go.style.minHeight = '34px';
  const updPreview = () => {
    const p = chkPos.checked ? posVal : '', n = chkNeg.checked ? negVal : '';
    pt.innerHTML = '';
    if(!p && !n){
      pt.append(document.createTextNode('（保存対象が選択されていません）'));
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
    ex.textContent = hit ? '同じ名前があるので上書きします' : '';
    go.textContent = hit ? '上書き保存' : '保存';
    if(ovSel) ovSel.value = hit ? v : '';
  };
  nm.oninput = updEx; updEx(); updPreview();
  let cb = null;
  if(appState.shown?.src?.startsWith('/api/out/')){
    const lb = el('label'); cb = el('input'); cb.type = 'checkbox'; const im = el('img', 'th'); im.src = appState.shown.src;
    lb.append(cb, im, document.createTextNode('いま表示している画像をサムネイルにする')); box.append(lb);
  }
  box.append(go);
  const doSave = async () => {
    const name = nm.value.trim(); if(!name){ nm.focus(); return; }
    const savePos = chkPos.checked ? posVal : '', saveNeg = chkNeg.checked ? negVal : '';
    if(!savePos.trim() && !saveNeg.trim()){ toast('保存するプロンプトを選んでください', 2000); return; }
    const old = presets.find(p => p.name === name);
    try{ const r = await fetch('/api/presets', {method: 'PUT', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({name, positive: savePos, negative: saveNeg, thumb: cb?.checked ? appState.shown.src : (old?.thumb || null), overwrite: true})});
      const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
      closePop(); lastAppliedPreset = name; await loadPresets(); toast(`プリセット「${name}」を${old ? '上書き' : ''}保存しました`, 1500);
    }catch(e){ toast('保存できません: ' + e.message, 5000); }
  };
  go.onclick = doSave; nm.onkeydown = e => { if(e.key === 'Enter'){ e.preventDefault(); doSave(); } if(e.key === 'Escape') closePop(); };
  showPanel(anchor || $('prLoad'), box); nm.focus();
}

export async function renderPresetEditor(){
  const M = $('szMain'); M.innerHTML = '';
  const data = appState.szSel.isNew ? (appState.szSel.seed || {name: '', positive: $('pos').value, negative: $('neg').value, thumb: null}) : presets.find(p => p.name === appState.szSel.name);
  if(!data){ M.append(el('div', 'szempty', '見つかりませんでした')); return; }
  let thumb = data.thumb || null;

  const head = el('div', 'szhead');
  const bBack = el('button', 'sz-back', '←'); bBack.type = 'button'; bBack.title = '概要へ戻る';
  bBack.onclick = () => trySelect(null);
  head.append(bBack, el('span', 'pill', 'プリセット'));

  const nwrap = el('div', 'sz-namewrap t-preset');
  const nm = el('input', 'nmin'); nm.value = data.name || ''; nm.placeholder = 'プリセット名（例: 和風ポートレート）';
  nwrap.append(nm);
  head.append(nwrap);

  const dirtyPill = el('span', 'sz-dirty', '● 未保存'); dirtyPill.hidden = true;
  head.append(dirtyPill);

  const acts = el('div', 'sz-acts');
  const bUse = el('button', null, 'スタジオで使う'); bUse.type = 'button';
  const bDup = el('button', null, '複製'); bDup.type = 'button';
  const bDel = el('button', 'danger', '削除'); bDel.type = 'button';
  const bSave = el('button', 'go'); bSave.type = 'button'; bSave.innerHTML = '保存 <kbd>Ctrl+S</kbd>';
  if(appState.szSel.isNew){ bDup.disabled = bDel.disabled = true; }
  acts.append(bUse, bDup, bDel, bSave);
  head.append(acts);
  M.append(head);

  const prBar = el('div', 'sz-pr-bar');
  M.append(prBar);
  const drawThumb = () => {
    prBar.innerHTML = '';
    if(thumb){
      const im = el('img'); im.src = thumb;
      im.onerror = () => im.replaceWith(el('div', 'none', '画像なし'));
      prBar.append(im);
    } else {
      prBar.append(el('div', 'none', 'サムネ\nなし'));
    }
    const info = el('div', 'sz-pr-bar-info');
    info.append(
      el('b', null, thumb ? 'サムネイル設定済み' : 'サムネイル（任意）'),
      el('small', null, '片方を空にして保存すると、呼び出し時にその欄は上書きせず元のまま残ります。')
    );
    const btns = el('div', 'sz-pr-bar-btns');
    const ch = el('button', null, thumb ? '画像を変更' : '履歴から選ぶ'); ch.type = 'button'; ch.dataset.popbtn = '1';
    ch.onclick = () => pick(ch, appState.history.filter(h => h.url.startsWith('/api/out/')).map(h => ({label: (h.params.positive || '').slice(0, 40) || '（プロンプトなし）', sub: new Date(h.t).toLocaleString(), thumb: h.url, url: h.url})),
      it => { thumb = it.url; markDirty(); drawThumb(); }, {placeholder: '履歴の画像から選ぶ', empty: '保存された生成画像がまだありません'});
    btns.append(ch);
    if(thumb){
      const rm = el('button', 'ghost', '外す'); rm.type = 'button';
      rm.onclick = () => { thumb = null; markDirty(); drawThumb(); };
      btns.append(rm);
    }
    prBar.append(info, btns);
  };

  const stack = el('div', 'sz-edstack');
  const posEd = makeEditor(false, {sepComma: true}), negEd = makeEditor(false, {sepComma: true});
  const posCard = buildSzCard({kind: 't-pos', title: 'ポジティブ', ed: posEd, sepComma: true, statFn: szPromptStatText});
  const negCard = buildSzCard({kind: 't-neg', title: 'ネガティブ', ed: negEd, sepComma: true, statFn: szPromptStatText});
  stack.append(posCard.card, negCard.card);
  M.append(stack);

  posEd.value = data.positive || ''; negEd.value = data.negative || '';
  posEd.ta.placeholder = '1girl, $quality, __hair_color__, {smile|grin}, <lora:name:0.8>';
  negEd.ta.placeholder = '除外したい要素を入力（空のままなら呼出時にネガティブを上書きしません）';
  posCard.updStat(); negCard.updStat();

  const markDirty = () => { appState.szDirty = true; dirtyPill.hidden = false; };
  drawThumb();

  const refresh = () => renderSzRight('preset', appState.szSel.name, posEd.value + '\n' + negEd.value, posEd.value);
  nm.addEventListener('input', markDirty);
  for(const ed of [posEd, negEd]) ed.ta.addEventListener('input', () => { markDirty(); refresh(); });

  bSave.onclick = async () => {
    const name = nm.value.trim(); if(!name){ toast('名前を入れてください'); nm.focus(); return; }
    try{
      const r = await fetch('/api/presets', {method: 'PUT', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({name, positive: posEd.value, negative: negEd.value, thumb, old_name: appState.szSel.isNew ? null : appState.szSel.name})});
      const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
      if(lastAppliedPreset === appState.szSel.name && !appState.szSel.isNew){ lastAppliedPreset = name; }
      appState.szDirty = false; await loadPresets(); appState.szSel = {type: 'preset', name}; renderSzTree(); renderSzEditor(); toast('保存しました', 1200);
    }catch(e){ toast('保存できません: ' + e.message, 5000); }
  };
  bUse.onclick = () => {
    if(appState.szDirty){ toast('先に保存してください'); return; }
    applyPreset({...data, name: data.name});
    setMode('gen');
  };
  bDup.onclick = () => {
    appState.szDirty = false;
    appState.szSel = {type: 'preset', name: '', isNew: true, seed: {name: nm.value.trim() + 'のコピー', positive: posEd.value, negative: negEd.value, thumb}};
    renderSzTree(); renderSzEditor();
  };
  bDel.onclick = async () => {
    const ok = await askConfirm({
      title: 'プリセットを削除',
      message: `プリセット「${appState.szSel.name}」を削除しますか？\nこの操作は元に戻せません。`,
      okLabel: '削除する',
    });
    if(!ok) return;
    await fetch('/api/presets/' + encodeURIComponent(appState.szSel.name), {method: 'DELETE'});
    appState.szDirty = false; appState.szSel = null; await loadPresets(); renderSzTree(); renderSzEmpty(); toast('削除しました', 1200);
  };
  if(appState.szSel.isNew || appState.szSel.seed){ markDirty(); }
  refresh();
  if(appState.szSel.isNew) nm.focus();
}

export function initPresets() {
  $('prLoad').onclick = () => pick($('prLoad'), presets.map(p => ({label: p.name, sub: prExcerpt(p), thumb: p.thumb || undefined, p})),
    it => applyPreset(it.p), {placeholder: 'プリセットを検索', empty: 'まだプリセットがありません。プロンプト欄の右クリックや Ctrl+S で登録できます'});
  document.addEventListener('keydown', e => {
    if(!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    if(e.code !== 'KeyS' && e.key.toLowerCase() !== 's') return;
    e.preventDefault();
    if(document.querySelector('dialog[open]')) return;
    if(!$('sozai').hidden){
      const btn = $('szMain').querySelector('.szhead button.go:not(:disabled)');
      if(btn) btn.click();
      return;
    }
    if($('gallery').hidden && $('dlv').hidden){
      openPrSave($('prLoad'));
    }
  });
}
