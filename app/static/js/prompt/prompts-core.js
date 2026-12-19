import { t } from '../core/i18n.js';
import { $, el, toast } from '../core/dom.js';
import { attachPromptCtx } from '../core/menus.js';
import { appState } from '../core/state.js';
import { attachAutocomplete } from './assist.js';
import { DICT_PICK, DICT_TOKEN, WILD_TOKEN, attachWeightKeys, highlight, maskComments, syncPromptHl } from './highlight.js';
import { browsers, findLoraName, renderChips } from '../studio/models.js';
import { renderPmEmpty, renderPmTree } from '../views/prompts.js';

// ======================================================================
// 辞書（$名前）・ワイルドカード（__名前__）・LoRA シート（%名前）
// ======================================================================
export const pm = {dict: [], sheets: [], wildcards: [], loaded: false};
export const dictNames = () => new Set(pm.dict.map(e => e.name));
// LoRA シートの %名前 は、LLM の下書きが使えるか、シートが 1 つでもあるときだけ記法として扱う。
// どちらもないときは % をただの文字にする（記法として扱う理由がないため。色付け・補完・未定義の表示・カーソル位置のヒントを出さない）
// sheetLlm.choices は下書きに使える LLM（空なら下書きは出さず、シートは手で書く）
export const sheetLlm = {choices: []};
fetch('/api/lora-sheet/status').then(r => r.json()).then(j => {
  sheetLlm.choices = j.choices || []; if(sheetLlm.choices.length){ renderChips(); syncPromptHl(); }
  // 保存済みの @シート名 を %シート名 に書き換えたとき（サーバーが最初の 1 回だけ返す）
  if(j.migrated) toast(t('studio.sheet.migrated', {count: j.migrated.count, files: j.migrated.files}), 10000);
}).catch(() => {});
export const sheetSyntaxOn = () => sheetLlm.choices.length > 0 || (pm.sheets || []).length > 0;
export const sheetProfile = s => (s?.profile || 'sdxl');
export const sheetCat = s => String(s?.category || '').trim();
export const sheetsForProfile = (profile = null) => {
  const p = profile || appState.curProfile || 'sdxl';
  return (pm.sheets || []).filter(s => sheetProfile(s) === p);
};
export const sheetCategories = (profile = null) =>
  [...new Set(sheetsForProfile(profile).map(sheetCat).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ja'));
export const sheetNames = (profile = null) => new Set(sheetsForProfile(profile).map(s => s.name));
export const sheetByName = (name, profile = null) => sheetsForProfile(profile).find(s => s.name === name) || null;
export const sheetByStem = (stem, profile = null) => {
  const k = (stem || '').toLowerCase();
  return k ? sheetsForProfile(profile).find(s => (s.lora_stem || '').toLowerCase() === k) || null : null;
};
// LoRA シートの LoRA 特別枠を返す（旧形式 lora 文字列のみでも自動解釈）
export function sheetLoraParts(sheet){
  if(!sheet) return {stem: '', weight: 1, clip_weight: null, common: ''};
  let stem = String(sheet.lora_stem || '').trim();
  if(sheet.weight != null && sheet.weight !== ''){
    const w = parseFloat(sheet.weight);
    const wc = (sheet.clip_weight != null && sheet.clip_weight !== '') ? parseFloat(sheet.clip_weight) : null;
    return {stem, weight: Number.isFinite(w) ? w : 1, clip_weight: Number.isFinite(wc) ? wc : null, common: String(sheet.common || '').trim()};
  }
  const raw = String(sheet.lora || '').trim();
  const re = /<lora:([^:<>]+)(?::\s*([-\d.]+))?(?::\s*([-\d.]+))?\s*>/i;
  const m = raw.match(re);
  let weight = 1, clip_weight = null, rest = raw;
  if(m){
    stem = m[1].trim() || stem;
    const w = m[2] != null ? parseFloat(m[2]) : 1;
    weight = Number.isFinite(w) ? w : 1;
    if(m[3] != null){ const wc = parseFloat(m[3]); clip_weight = Number.isFinite(wc) ? wc : null; }
    rest = raw.replace(re, '');
  } else {
    // 旧形式で <lora:...> が書かれていないシートは LoRA タグを勝手に足さない
    stem = '';
  }
  rest = rest.replace(/\s*,\s*(,\s*)+/g, ', ').replace(/^[\s,]+|[\s,]+$/g, '');
  return {stem, weight, clip_weight, common: String(sheet.common != null ? sheet.common : rest).trim()};
}
// %パスの解決（サーバーの promptexpand.resolve_sheet と同じ）
export function resolveSheet(path, profile = null){
  const parts = (path || '').split('/');
  const s = sheetByName(parts[0], profile);
  if(!s) return {sheet: null, char: null, outfit: null};
  const chars = s.chars || [];
  if(parts.length === 1) return {sheet: s, char: chars.length === 1 ? chars[0] : null, outfit: null};
  if(parts.length === 2){
    if(chars.length === 1){
      const out = (chars[0].outfits || []).find(o => o.name === parts[1]) || null;
      return out ? {sheet: s, char: chars[0], outfit: out} : {sheet: null, char: null, outfit: null};
    }
    const ch = chars.find(c => c.name === parts[1]) || null;
    return ch ? {sheet: s, char: ch, outfit: null} : {sheet: null, char: null, outfit: null};
  }
  if(parts.length === 3 && chars.length > 1){
    const ch = chars.find(c => c.name === parts[1]) || null;
    const out = ch ? (ch.outfits || []).find(o => o.name === parts[2]) || null : null;
    return out ? {sheet: s, char: ch, outfit: out} : {sheet: null, char: null, outfit: null};
  }
  return {sheet: null, char: null, outfit: null};
}
// %親/* で選べるすぐ下の候補（サーバーの promptexpand.sheet_pick_targets と同じ）
export function sheetPickTargets(path, profile = null){
  const parts = (path || '').split('/');
  const s = sheetByName(parts[0], profile);
  if(!s) return [];
  const chars = s.chars || [];
  if(parts.length === 1){
    if(chars.length === 1) return (chars[0].outfits || []).filter(o => o.name).map(o => `${parts[0]}/${o.name}`);
    return chars.filter(c => c.name).map(c => `${parts[0]}/${c.name}`);
  }
  if(parts.length === 2 && chars.length > 1){
    const ch = chars.find(c => c.name === parts[1]);
    return ch ? (ch.outfits || []).filter(o => o.name).map(o => `${parts[0]}/${parts[1]}/${o.name}`) : [];
  }
  return [];
}
// %名前[:重み][/グループ][/パターン](パーツ) の解決結果から、パーツ探索対象の階層（近い順）を返す
export function sheetOptionLayers(target){
  if(!target) return [];
  if('sheet' in target || 'char' in target || 'outfit' in target){
    return [target.outfit, target.char, target.sheet].filter(Boolean);
  }
  return [target];
}
// %名前[/衣装](パーツ) の 1 オプションが有効か（ハイライトの未定義チェック用）
export function sheetOptionValid(target, rawTok){
  const tok = (rawTok || '').trim();
  if(!tok) return true;
  const layers = sheetOptionLayers(target);
  if(!layers.length) return false;
  if(tok === '*') return !!target?.outfit || layers.some(l => (l.choices || []).some(c => c.options?.length));
  if(/^[+\-?]/.test(tok)){
    const nm = tok.slice(1).trim();
    return layers.some(l => (l.toggles || []).some(t => t.name === nm));
  }
  const ci = tok.indexOf(':');
  if(ci >= 0){
    const gn = tok.slice(0, ci).trim(), on = tok.slice(ci + 1).trim();
    for(const l of layers){
      const ch = (l.choices || []).find(c => c.options?.length && c.name === gn);
      if(ch) return on === '*' || ch.options.some(o => o.name === on);
    }
    return false;
  }
  return layers.some(l => (l.choices || []).some(c => c.options?.length && c.options.some(o => o.name === tok)))
    || layers.some(l => (l.toggles || []).some(t => t.name === tok));
}
export function sheetTokenValid(path, rawOpts, isPick, profile = null){
  if(isPick) return sheetPickTargets(path, profile).length > 0;
  const r = resolveSheet(path, profile);
  if(!r.sheet) return false;
  if(rawOpts == null || !rawOpts.trim()) return true;
  return rawOpts.split(',').every(tok => sheetOptionValid(r, tok));
}
// ---- 辞書の親子（$親/子/孫。docs/dict-hierarchy.md）----
export const DICT_MAX_DEPTH = 3;
export const dictDepth = name => name.split('/').length;
export const dictParentOf = name => name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '';
export const dictLeaf = name => name.slice(name.lastIndexOf('/') + 1);
export const dictTop = name => name.split('/')[0];
export const dictAncestors = name => { const p = name.split('/'); return p.slice(0, -1).map((_, i) => p.slice(0, i + 1).join('/')); };
// 直下の子（孫は含まない）
export const dictChildren = name => pm.dict.filter(e => dictParentOf(e.name) === name);
// 分類を持つのは一番上の親だけ。子・孫は一番上の親の分類で並ぶ
export const dictCat = e => {
  if(!e.name.includes('/')) return e.category || '';
  return pm.dict.find(x => x.name === dictTop(e.name))?.category || '';
};
export const wildNames = () => pm.wildcards.map(w => w.name);
export const globRe = g => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
export const wildExists = n => /[*?]/.test(n) ? wildNames().some(x => globRe(n).test(x)) : wildNames().includes(n);
// dict: $名前（$親/* は親の名前で数える）、pick: $親/* の親の名前、wild: __名前__
export const refsOf = tx => { const c = maskComments(tx); return {dict: [...c.matchAll(DICT_TOKEN)].map(m => m[1]), pick: [...c.matchAll(DICT_PICK)].map(m => m[1]), wild: [...c.matchAll(WILD_TOKEN)].map(m => m[1])}; };
export const loraByStem = stem => { const hit = findLoraName(stem); return hit ? browsers.lora.items().find(i => i.name === hit) : undefined; };
export const thumbUrl = (kind, it) => it?.preview ? `/api/thumb/${kind}/` + it.preview.split('/').map(encodeURIComponent).join('/') + '?profile=' + encodeURIComponent(appState.curProfile) : null;

export async function loadPrompts(){
  try{ const j = await (await fetch('/api/prompts')).json(); Object.assign(pm, j, {loaded: true}); }
  catch{ toast(t('prompt.promptsCore.canTLoadDictionaryWildcards')); }
  const cats = [...new Set([t('prompt.promptsCore.character'), t('prompt.promptsCore.outfit'), t('prompt.promptsCore.style'), t('prompt.promptsCore.quality'), t('prompt.promptsCore.pose'), t('prompt.promptsCore.background'), ...pm.dict.map(e => e.category).filter(Boolean)])];
  $('catList').innerHTML = ''; for(const c of cats) $('catList').append(new Option(c));
  renderChips(); syncPromptHl();
  window.dispatchEvent(new CustomEvent('hub:prompts-loaded'));
  if(!$('promptsView').hidden){ renderPmTree(); if(!appState.pmSel) renderPmEmpty(); }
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
