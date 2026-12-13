import { t } from '../core/i18n.js';
import { $, el, toast } from '../core/dom.js';
import { attachPromptCtx } from '../core/menus.js';
import { appState } from '../core/state.js';
import { attachAutocomplete } from './assist.js';
import { DICT_PICK, DICT_TOKEN, WILD_TOKEN, attachWeightKeys, highlight, maskComments, syncPromptHl } from './highlight.js';
import { browsers, findLoraName, renderChips } from '../studio/models.js';
import { renderSzEmpty, renderSzTree } from '../views/sozai.js';

// ======================================================================
// 辞書（$名前）・ワイルドカード（__名前__）
// ======================================================================
export const sz = {dict: [], wildcards: [], loaded: false};
export const dictNames = () => new Set(sz.dict.map(e => e.name));
// ---- 辞書の親子（$親/子/孫。docs/dict-hierarchy.md）----
export const DICT_MAX_DEPTH = 3;
export const dictDepth = name => name.split('/').length;
export const dictParentOf = name => name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '';
export const dictLeaf = name => name.slice(name.lastIndexOf('/') + 1);
export const dictTop = name => name.split('/')[0];
export const dictAncestors = name => { const p = name.split('/'); return p.slice(0, -1).map((_, i) => p.slice(0, i + 1).join('/')); };
// 直下の子（孫は含まない）
export const dictChildren = name => sz.dict.filter(e => dictParentOf(e.name) === name);
// 分類を持つのは一番上の親だけ。子・孫は一番上の親の分類で並ぶ
export const dictCat = e => {
  if(!e.name.includes('/')) return e.category || '';
  return sz.dict.find(x => x.name === dictTop(e.name))?.category || '';
};
export const wildNames = () => sz.wildcards.map(w => w.name);
export const globRe = g => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
export const wildExists = n => /[*?]/.test(n) ? wildNames().some(x => globRe(n).test(x)) : wildNames().includes(n);
// dict: $名前（$親/* は親の名前で数える）、pick: $親/* の親の名前、wild: __名前__
export const refsOf = tx => { const c = maskComments(tx); return {dict: [...c.matchAll(DICT_TOKEN)].map(m => m[1]), pick: [...c.matchAll(DICT_PICK)].map(m => m[1]), wild: [...c.matchAll(WILD_TOKEN)].map(m => m[1])}; };
export const loraByStem = stem => { const hit = findLoraName(stem); return hit ? browsers.lora.items().find(i => i.name === hit) : undefined; };
export const thumbUrl = (kind, it) => it?.preview ? `/api/thumb/${kind}/` + it.preview.split('/').map(encodeURIComponent).join('/') + '?profile=' + encodeURIComponent(appState.curProfile) : null;

export async function loadSozai(){
  try{ const j = await (await fetch('/api/sozai')).json(); Object.assign(sz, j, {loaded: true}); }
  catch{ toast(t('prompt.sozai.canTLoadDictionaryWildcards')); }
  const cats = [...new Set([t('prompt.sozai.character'), t('prompt.sozai.outfit'), t('prompt.sozai.style'), t('prompt.sozai.quality'), t('prompt.sozai.pose'), t('prompt.sozai.background'), ...sz.dict.map(e => e.category).filter(Boolean)])];
  $('catList').innerHTML = ''; for(const c of cats) $('catList').append(new Option(c));
  renderChips(); syncPromptHl();
  if(!$('sozai').hidden){ renderSzTree(); if(!appState.szSel) renderSzEmpty(); }
}

export function makeEditor(small, opts = {}){
  const w = el('div', 'hlw' + (small ? ' sm' : '')), pre = el('pre'), ta = el('textarea');
  ta.spellcheck = false; w.append(pre, ta);
  const syncScroll = () => { pre.scrollTop = ta.scrollTop; pre.scrollLeft = ta.scrollLeft; };
  const sync = () => { pre.innerHTML = highlight(ta.value); syncScroll(); };
  ta.addEventListener('input', sync); ta.addEventListener('scroll', syncScroll);
  attachWeightKeys(ta);
  attachPromptCtx(ta, {canExpand: false, sepComma: opts.sepComma !== false});
  // ワイルドカード（1行1候補）では確定時に ", " を足さない
  if(typeof attachAutocomplete === 'function') attachAutocomplete(ta, {sepComma: opts.sepComma !== false});
  new ResizeObserver(sync).observe(ta);
  return {el: w, ta, get value(){ return ta.value; }, set value(v){ ta.value = v; sync(); }, sync};
}
export function insertAt(ta, text, sepComma = true){
  const s = ta.selectionStart ?? ta.value.length, e = ta.selectionEnd ?? s;
  const before = ta.value.slice(0, s), after = ta.value.slice(e);
  const pre = sepComma && before.trim() && !/[,\n]\s*$/.test(before) ? ', ' : '';
  ta.value = before + pre + text + after; const p = (before + pre + text).length;
  ta.focus(); ta.setSelectionRange(p, p); ta.dispatchEvent(new Event('input'));
}
