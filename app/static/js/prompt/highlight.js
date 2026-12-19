import { t } from '../core/i18n.js';
import { $ } from '../core/dom.js';
import { dictChildren, dictNames, sheetByName, sheetLoraParts, sheetSyntaxOn, sheetTokenValid, pm, wildExists } from './prompts-core.js';
import { LORA_RE, known, loras } from '../studio/models.js';

// ---------- 構文ハイライト & Ctrl+↑↓ 重み調整 & Ctrl+/ コメント切替（生成画面 & プロンプト管理画面で共通利用） ----------
export const DNAME = 'A-Za-z0-9_\\-\\u3040-\\u30ff\\u3400-\\u9fff\\uff00-\\uffef';
// 辞書の名前。親子は段を / でつなぐ（$親/子/孫）。/ は DNAME に入れず段の間にだけ置く
// （$ミク//メモ や $ミク/*メモ*/ のコメントを名前に取り込まないため。サーバーの promptexpand.py の DICT_NAME と揃える）
export const DICT_NAME = `[${DNAME}]+(?:\\/[${DNAME}]+)*`;
// ワイルドカード名（__ の内側）。サーバー（promptexpand.py の WILD_RE）と揃える：
// 文字は Python の \w と同じく各国の文字と数字（u フラグで使う）。/ で始まらず、// と、/* … */ の形（ブロックコメント）を含まない
// （コメントを名前に取り込まないため）。__chara/*__ や __chara*/*__ のような * の使い方はできる
const WILD_CH = String.raw`[\p{L}\p{M}\p{N}_\-\/*?.]`;
const WILD_NAME = String.raw`(?!\/)(?:(?!\/\/|\/\*${WILD_CH}*?\*\/)${WILD_CH})+?`;
// 辞書の名前の前に来てはいけない文字（Python の \w と同じく各国の文字と数字。u フラグで使う。
// サーバーの DICT_RE・DICT_PICK_RE の (?<![\$\w]) と揃える）
const NOT_AFTER = String.raw`(?<![$\p{L}\p{M}\p{N}_])`;
const NOT_AFTER_PCT = String.raw`(?<![%\p{L}\p{M}\p{N}_])`;
// $親/*・%親/* （すぐ下の子のどれか 1 つ）。* のあとに空白・タブだけを挟んで、決まった記号・次のコメントの書き始め・
// 行末・終わりが来るときだけこう読む。それ以外の /* はコメントの始まり（サーバーの promptexpand.py と揃える）
// PICK_SEP は、$親/*・%親/* のすぐ後ろのコメントを隠したあとにカンマのない語が続くときに置く印（サーバーの PICK_SEP と同じ。maskComments）
const PICK_SEP = '\ue002';
const PICK_END_CH = String.raw`[ \t]*(?:[,|}:)\]]|\/\/|\/\*|\r|\n|$|\ue002)`;
const PICK_END = `(?=${PICK_END_CH})`;
const PICK_SRC = String.raw`${NOT_AFTER}\$${DICT_NAME}\/\*${PICK_END}`;
export const SHEET_SEG = `[${DNAME}]+`;
export const SHEET_W = String.raw`(?::(-?\d+(?:\.\d+)?)(?::(-?\d+(?:\.\d+)?))?)?`;
const SHEET_PATH_SRC = String.raw`${SHEET_SEG}${SHEET_W}(?:\/${SHEET_SEG})*`;
const SHEET_PICK_SRC = String.raw`${NOT_AFTER_PCT}%${SHEET_PATH_SRC}\/\*${PICK_END}`;
const PICK_END_AT = new RegExp(PICK_END_CH, 'uy');
const PICK_TAIL = new RegExp(String.raw`(?:${NOT_AFTER}\$${DICT_NAME}|${NOT_AFTER_PCT}%${SHEET_PATH_SRC})\/\*[ \t]*$`, 'u');
// コメントを探す。__chara/*__・$親/*・%親/* の /* をコメントの始まりと取り違えないよう先に読んで飛ばす
const COMMENT_RE = new RegExp(String.raw`(__${WILD_NAME}__|${PICK_SRC}|${SHEET_PICK_SRC})|\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*`, 'gu');
const COMMENT_RE_NO_SHEET = new RegExp(String.raw`(__${WILD_NAME}__|${PICK_SRC})|\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*`, 'gu');
const DICT_PICK_TAIL = new RegExp(String.raw`${NOT_AFTER}\$${DICT_NAME}\/\*[ \t]*$`, 'u');
// LoRA シートを使っていないとき（sheetSyntaxOn）の % はただの文字。%親/* の /* も今までどおりコメントの始まりにする
const commentRe = () => sheetSyntaxOn() ? COMMENT_RE : COMMENT_RE_NO_SHEET;
const pickTail = () => sheetSyntaxOn() ? PICK_TAIL : DICT_PICK_TAIL;
export const DICT_TOKEN = new RegExp(String.raw`${NOT_AFTER}\$(${DICT_NAME})`, 'gu');
// $親/* （1番目のグループが親の名前）。m.index は DICT_TOKEN と同じく $ の位置
export const DICT_PICK = new RegExp(String.raw`${NOT_AFTER}\$(${DICT_NAME})\/\*${PICK_END}`, 'gu');
// LoRA シート（%名前[:重み[:TE重み]][/衣装][(パーツ)] / %名前[:重み]/*）
// キャプチャ: [1]=シート名, [2]=重み, [3]=TE重み, [4]=/以降のパス, [5]=括弧内オプション
export const SHEET_TOKEN = new RegExp(String.raw`${NOT_AFTER_PCT}%(${SHEET_SEG})${SHEET_W}((?:\/${SHEET_SEG})*)(?:\(([^()\r\n]*)\))?`, 'gu');
export const SHEET_PICK = new RegExp(String.raw`${NOT_AFTER_PCT}%(${SHEET_SEG})${SHEET_W}((?:\/${SHEET_SEG})*)\/\*${PICK_END}`, 'gu');
export const WILD_TOKEN = new RegExp(`__(${WILD_NAME})__`, 'gu');
export const escHtml = tx => tx.replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const replaceComments = (tx, fn) => (tx || '').replace(commentRe(), (m, wild) => wild ? m : fn(m));
const hasComments = tx => [...(tx || '').matchAll(commentRe())].some(m => !m[1]);
// コメントを同じ長さの空白にする（位置はそのまま）。$親/* のすぐ後ろのコメントを隠したあとにカンマのない語が続くときは、
// 先頭の 1 文字を PICK_SEP にして $親/* と読めるままにする（サーバーの strip_comments と同じ）
export function maskComments(tx){
  tx = tx || '';
  let out = '', last = 0;
  for(const m of tx.matchAll(commentRe())){
    if(m[1]) continue;
    out += tx.slice(last, m.index);
    let mask = m[0].replace(/[^\r\n]/g, ' ');
    const end = m.index + m[0].length;
    if(pickNeedsSep(tx, end, out)) mask = PICK_SEP + mask.slice(1);
    out += mask;
    last = end;
  }
  return out + tx.slice(last);
}
// out（ここまでの結果）が $親/* で終わり、tx の end から後ろが $親/* の後ろに来てよいものでないか
function pickNeedsSep(tx, end, out){
  PICK_END_AT.lastIndex = end;
  return !PICK_END_AT.test(tx) && pickTail().test(out.slice(-512));
}
function stripComments(tx){
  return replaceComments(tx, () => '').replace(/\s*,\s*(,\s*)+/g, ', ').replace(/[ \t]{2,}/g, ' ').replace(/^[\s,]+|[\s,]+$/g, '');
}
// コメントを取り除く（行の数はそのまま）。$親/* のすぐ後ろのコメントのあとにカンマのない語が続くときは、
// サーバーに送っても $親/* と読めるよう、空のコメント /**/ を残す（ワイルドカードの展開プレビュー）
export function stripCommentsKeepLines(tx){
  tx = tx || '';
  let out = '', last = 0;
  for(const m of tx.matchAll(commentRe())){
    if(m[1]) continue;
    out += tx.slice(last, m.index);
    const end = m.index + m[0].length;
    out += m[0].includes('\n') ? '\n'.repeat((m[0].match(/\n/g) || []).length) : pickNeedsSep(tx, end, out) ? '/**/' : '';
    last = end;
  }
  return out + tx.slice(last);
}
export function findCommentAt(v, pos){
  for(const m of (v || '').matchAll(commentRe())){
    if(m[1]) continue;
    const start = m.index, end = start + m[0].length;
    const type = m[0].startsWith('/*') ? 'block' : 'line';
    if(pos >= start && pos <= end) return {start, end, type, text: m[0]};
  }
  return null;
}
export function isCursorInComment(v, pos){
  const c = findCommentAt(v, pos);
  if(!c) return false;
  if(c.type === 'line') return pos > c.start;
  const closed = c.text.length >= 4 && c.text.endsWith('*/');
  return pos > c.start && (closed ? pos < c.end : pos <= c.end);
}
function isMissingToken(m){
  if(m[2]){
    const lm = m[2].match(/^<lora:([^:>]+)/i);
    return !!(lm && loras.length && typeof known === 'function' && !known(lm[1]));
  }
  if(m[3]){
    if(typeof pm === 'undefined' || !pm.loaded) return false;
    // $親/* は子があるか、$名前 は辞書にあるか
    return m[3].endsWith('/*') ? !dictChildren(m[3].slice(1, -2)).length : !dictNames().has(m[3].slice(1));
  }
  if(m[4]){
    if(typeof pm === 'undefined' || !pm.loaded) return false;
    const raw = m[4];
    const stripW = p => p.replace(new RegExp(`^(${SHEET_SEG}):-?\\d+(?:\\.\\d+)?(?::-?\\d+(?:\\.\\d+)?)?`, 'u'), '$1');
    if(raw.endsWith('/*')) return !sheetTokenValid(stripW(raw.slice(1, -2)), null, true);
    const p = raw.indexOf('(');
    const path = stripW(p >= 0 ? raw.slice(1, p) : raw.slice(1));
    const opts = p >= 0 ? raw.slice(p + 1, -1) : null;
    return !sheetTokenValid(path, opts, false);
  }
  if(m[5]) return !!(typeof pm !== 'undefined' && pm.loaded && !wildExists(m[5].slice(2, -2)));
  return false;
}
export function highlight(tx){
  // LoRA シートを使っていないときは % の組を何にも当たらない形にする（%名前(…)・%名前/* を 1 つに読んで、
  // 中の記法や後ろのコメントの色を消さないため。組の番号はずらさない）
  const sheetW = String.raw`(?::-?\d+(?:\.\d+)?(?::-?\d+(?:\.\d+)?)?)?`;
  const sheet = sheetSyntaxOn() ? `${NOT_AFTER_PCT}%${SHEET_SEG}${sheetW}(?:\\/${SHEET_SEG})*(?:\\/\\*${PICK_END}|\\([^()\\r\\n]*\\))?` : '(?!)';
  const re = new RegExp(`(\\/\\*[\\s\\S]*?(?:\\*\\/|$)|\\/\\/[^\\r\\n]*)|(<lora:[^>]*>)|(${NOT_AFTER}\\$${DICT_NAME}(?:\\/\\*${PICK_END})?)|(${sheet})|(__${WILD_NAME}__)|([{}|])`, 'gu');
  let out = '', last = 0;
  for(const m of tx.matchAll(re)){
    out += escHtml(tx.slice(last, m.index));
    if(m[1]){
      out += `<span class="tk-c">${escHtml(m[1])}</span>`;
    } else {
      const baseCls = m[2] ? 'tk-l' : m[3] ? 'tk-d' : m[4] ? 'tk-s' : m[5] ? 'tk-w' : 'tk-v';
      const cls = isMissingToken(m) ? baseCls + ' tk-bad' : baseCls;
      out += `<span class="${cls}">${escHtml(m[0])}</span>`;
    }
    last = m.index + m[0].length;
  }
  return out + escHtml(tx.slice(last)) + '\n';
}
export function syncPromptHl(){
  for(const [taId, preId] of [['pos','posHl'], ['neg','negHl']]){
    const ta = $(taId), pre = $(preId);
    if(!ta || !pre) continue;
    pre.innerHTML = highlight(ta.value);
    pre.scrollTop = ta.scrollTop;
  }
  const raw = $('pos').value, len = raw.trim().length;
  if(!len){ $('posStat').textContent = ''; return; }
  if(hasComments(raw)){
    const activeLen = stripComments(raw).length;
    $('posStat').textContent = t('prompt.highlight.charsTotal', {activeLen, len});
  } else {
    $('posStat').textContent = t('prompt.highlight.chars', {len});
  }
}
export function replaceRange(ta, start, end, text, selStart, selEnd){
  ta.focus();
  ta.setSelectionRange(start, end);
  let ok = false;
  try{ ok = document.execCommand('insertText', false, text); }catch{}
  if(!ok) ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
  ta.setSelectionRange(selStart, selEnd);
  ta.dispatchEvent(new Event('input'));
}
const fmtW = n => String(Math.round(n * 100) / 100);
export function adjustWeight(ta, dir, shift){
  const v = ta.value;
  let s = ta.selectionStart, e = ta.selectionEnd;
  // 1) <lora:name:w(:wc)> 内なら LoRA の重みを直接調整（±0.05、Shiftで ±0.1）
  for(const m of v.matchAll(LORA_RE)){
    const ms = m.index, me = ms + m[0].length;
    if(s >= ms && e <= me){
      const step = shift ? 0.1 : 0.05;
      const name = m[1];
      let w = m[2] !== undefined ? parseFloat(m[2]) : 1;
      let wc = m[3] !== undefined ? parseFloat(m[3]) : null;
      const firstColon = ms + 6 + name.length;
      const secondColon = wc !== null ? v.indexOf(':', firstColon + 1) : -1;
      let rep, hiStart, hiEnd;
      if(wc !== null && secondColon >= 0 && s > secondColon){
        wc = Math.round((wc + dir * step) * 100) / 100;
        const wStr = fmtW(w), wcStr = fmtW(wc);
        rep = `<lora:${name}:${wStr}:${wcStr}>`;
        hiStart = ms + `<lora:${name}:${wStr}:`.length;
        hiEnd = hiStart + wcStr.length;
      } else {
        w = Math.round((w + dir * step) * 100) / 100;
        const wStr = fmtW(w);
        rep = `<lora:${name}:${wStr}${wc !== null ? ':' + fmtW(wc) : ''}>`;
        hiStart = ms + `<lora:${name}:`.length;
        hiEnd = hiStart + wStr.length;
      }
      replaceRange(ta, ms, me, rep, hiStart, hiEnd);
      return true;
    }
  }
  // 1.5) %LoRA シート[:w[:wc]][/衣装] 内なら LoRA の重みを直接調整（<lora:...> と同じく ±0.05、Shift で ±0.1）
  if(sheetSyntaxOn()){
    const spicks = new Map([...v.matchAll(SHEET_PICK)].map(m => [m.index, m]));
    for(const sm of v.matchAll(SHEET_TOKEN)){
      const m = spicks.get(sm.index) || sm;
      const ms = m.index, me = ms + m[0].length;
      if(s >= ms && e <= me){
        const step = shift ? 0.1 : 0.05;
        const base = m[1], w1 = m[2], w2 = m[3];
        const wSpan = w1 !== undefined ? 1 + w1.length + (w2 !== undefined ? 1 + w2.length : 0) : 0;
        const tail = m[0].slice(1 + base.length + wSpan);
        const def = sheetLoraParts(sheetByName(base));
        let w = w1 !== undefined ? parseFloat(w1) : def.weight;
        const hasDefClip = def.clip_weight != null && Math.abs(def.clip_weight - def.weight) > 1e-6;
        let wc = w2 !== undefined ? parseFloat(w2) : (w1 === undefined && hasDefClip ? def.clip_weight : null);
        const firstColon = ms + 1 + base.length;
        const secondColon = w2 !== undefined ? v.indexOf(':', firstColon + 1) : -1;
        let rep, hiStart, hiEnd;
        if(wc !== null && secondColon >= 0 && s > secondColon){
          wc = Math.round((wc + dir * step) * 100) / 100;
          const wStr = fmtW(w), wcStr = fmtW(wc);
          rep = `%${base}:${wStr}:${wcStr}${tail}`;
          hiStart = ms + `%${base}:${wStr}:`.length;
          hiEnd = hiStart + wcStr.length;
        } else {
          w = Math.round((w + dir * step) * 100) / 100;
          const wStr = fmtW(w);
          rep = `%${base}:${wStr}${wc !== null ? ':' + fmtW(wc) : ''}${tail}`;
          hiStart = ms + `%${base}:`.length;
          hiEnd = hiStart + wStr.length;
        }
        replaceRange(ta, ms, me, rep, hiStart, hiEnd);
        return true;
      }
    }
  }
  // 2) 通常タグ / 選択範囲の重み調整（±0.1、Shiftで ±0.05、1.0 で括弧解除）
  const step = shift ? 0.05 : 0.1;
  // 中身に \( \) を含んでもよい（yuuki \(sao\) など）
  const weightedRe = /\(((?:\\.|[^()<>\\])+?):([-\d.]+)\)/g;
  for(const m of v.matchAll(weightedRe)){
    const ms = m.index, me = ms + m[0].length;
    if(ms > 0 && v[ms - 1] === '\\') continue;
    if(s >= ms && e <= me && (s === e || (s === ms && e === me) || (s >= ms + 1 && e <= ms + 1 + m[1].length))){
      const body = m[1];
      const next = Math.round((parseFloat(m[2]) + dir * step) * 100) / 100;
      const rep = Math.abs(next - 1) < 1e-6 ? body : `(${body}:${fmtW(next)})`;
      replaceRange(ta, ms, me, rep, ms, ms + rep.length);
      return true;
    }
  }
  // 選択範囲が空なら、カーソル位置のカンマ区切りタグを自動選択
  if(s === e){
    const stop = /[,\n<>{}\[\]()]/;
    const isStop = i => stop.test(v[i]) && !((v[i] === '(' || v[i] === ')') && v[i - 1] === '\\');
    while(s > 0 && !isStop(s - 1)) s--;
    while(e < v.length && !isStop(e)) e++;
  }
  const raw = v.slice(s, e);
  const lead = raw.match(/^\s*/)[0].length, trail = raw.match(/\s*$/)[0].length;
  const ts = s + lead, te = e - trail;
  if(ts >= te) return false;
  const body = v.slice(ts, te);
  const next = Math.round((1 + dir * step) * 100) / 100;
  const rep = Math.abs(next - 1) < 1e-6 ? body : `(${body}:${fmtW(next)})`;
  replaceRange(ta, ts, te, rep, ts, ts + rep.length);
  return true;
}
function unwrapBlockComment(ta, start, end, origS, origE){
  const raw = ta.value.slice(start, end);
  const cutL = raw[2] === ' ' ? 3 : 2;
  let cutR = 0;
  if(raw.length >= cutL + 2 && raw.endsWith('*/')){
    cutR = 2;
    if(raw.length >= cutL + 3 && raw[raw.length - 3] === ' ') cutR = 3;
  }
  const body = raw.slice(cutL, raw.length - cutR);
  if(origS === origE){
    const pos = Math.max(start, Math.min(start + body.length, origS - cutL));
    replaceRange(ta, start, end, body, pos, pos);
  } else {
    replaceRange(ta, start, end, body, start, start + body.length);
  }
}
export function findTagRangeAt(v, pos){
  // カーソル位置の <lora:...> または 同じ行のカンマ区切り1タグを返す
  for(const m of v.matchAll(LORA_RE)){
    const ms = m.index, me = ms + m[0].length;
    if(pos >= ms && pos <= me) return [ms, me];
  }
  const lineStart = v.lastIndexOf('\n', pos - 1) + 1;
  const nextNl = v.indexOf('\n', pos);
  const lineEnd = nextNl === -1 ? v.length : nextNl;
  let segStart = lineStart, segEnd = lineEnd;
  // 行頭から括弧の深さを追い、トップレベルのカンマで区切る
  let depthP = 0, depthB = 0;
  for(let i = lineStart; i < lineEnd; i++){
    const ch = v[i];
    if(ch === '\\'){ i++; continue; }
    if(ch === '(') depthP++;
    else if(ch === ')' && depthP > 0) depthP--;
    else if(ch === '{') depthB++;
    else if(ch === '}' && depthB > 0) depthB--;
    else if(ch === ',' && depthP === 0 && depthB === 0){
      if(i < pos) segStart = i + 1;
      else { segEnd = i; break; }
    }
  }
  const raw = v.slice(segStart, segEnd);
  const lead = raw.match(/^\s*/)[0].length, trail = raw.match(/\s*$/)[0].length;
  return [segStart + lead, segEnd - trail];
}
export function toggleLineComment(ta){
  if(ta.readOnly) return;
  const v = ta.value, s = ta.selectionStart, e = ta.selectionEnd;
  const lineStart = v.lastIndexOf('\n', s - 1) + 1;
  const endsAtNl = e > s && v[e - 1] === '\n';
  const scanEnd = endsAtNl ? e - 1 : e;
  const nextNl = v.indexOf('\n', scanEnd);
  const lineEnd = nextNl === -1 ? v.length : nextNl;
  const lines = v.slice(lineStart, lineEnd).split('\n');
  if(lines.length === 1 && lines[0].trim() === ''){
    const rep = lines[0] + '// ';
    replaceRange(ta, lineStart, lineEnd, rep, lineStart + rep.length, lineStart + rep.length);
    return;
  }
  const nonEmpty = lines.filter(l => l.trim() !== '');
  const allCmt = nonEmpty.length > 0 && nonEmpty.every(l => /^\s*\/\//.test(l));
  let dFirst = 0, dTotal = 0;
  const rep = lines.map((ln, idx) => {
    const out = allCmt ? ln.replace(/^(\s*)\/\/ ?/, '$1') : (ln.trim() === '' ? ln : ln.replace(/^(\s*)/, '$1// '));
    const d = out.length - ln.length;
    if(idx === 0) dFirst = d;
    dTotal += d;
    return out;
  }).join('\n');
  if(s === e){
    const p = Math.max(lineStart, Math.min(lineStart + rep.length, s + dFirst));
    replaceRange(ta, lineStart, lineEnd, rep, p, p);
  } else {
    const ns = Math.max(lineStart, s + dFirst);
    const ne = endsAtNl ? lineStart + rep.length + 1 : Math.max(ns, e + dTotal);
    replaceRange(ta, lineStart, lineEnd, rep, ns, ne);
  }
}
export function toggleBlockComment(ta){
  if(ta.readOnly) return;
  const v = ta.value, s = ta.selectionStart, e = ta.selectionEnd;
  if(s !== e){
    const sel = v.slice(s, e);
    const mSelf = sel.match(/^(\s*)(\/\*[\s\S]*?\*\/)(\s*)$/);
    if(mSelf && mSelf[2].indexOf('*/', 2) === mSelf[2].length - 2){
      unwrapBlockComment(ta, s + mSelf[1].length, e - mSelf[3].length, s, e);
      return;
    }
    const bm = v.slice(Math.max(0, s - 3), s).match(/\/\* ?$/);
    const am = v.slice(e, Math.min(v.length, e + 3)).match(/^ ?\*\//);
    if(bm && am){
      unwrapBlockComment(ta, s - bm[0].length, e + am[0].length, s, e);
      return;
    }
    const c = findCommentAt(v, s);
    if(c && c.type === 'block' && s >= c.start && e <= c.end){
      unwrapBlockComment(ta, c.start, c.end, s, e);
      return;
    }
    const padL = /^\s/.test(sel) ? '' : ' ', padR = /\s$/.test(sel) ? '' : ' ';
    const rep = '/*' + padL + sel + padR + '*/';
    replaceRange(ta, s, e, rep, s, s + rep.length);
    return;
  }
  const c = findCommentAt(v, s);
  if(c && c.type === 'block'){
    const closed = c.text.length >= 4 && c.text.endsWith('*/');
    if(s > c.start && (closed ? s < c.end : s <= c.end)){
      unwrapBlockComment(ta, c.start, c.end, s, e);
      return;
    }
  }
  const [ts, te] = findTagRangeAt(v, s);
  if(ts >= te){
    replaceRange(ta, s, s, '/*  */', s + 3, s + 3);
    return;
  }
  const body = v.slice(ts, te);
  const rep = '/* ' + body + ' */';
  const cur = ts + 3 + Math.max(0, Math.min(body.length, s - ts));
  replaceRange(ta, ts, te, rep, cur, cur);
}
export function toggleSmartComment(ta){
  if(!ta || ta.readOnly) return;
  const v = ta.value, s = ta.selectionStart, e = ta.selectionEnd;
  if(s !== e){
    const sel = v.slice(s, e);
    if(!sel.includes('\n')){
      const lineStart = v.lastIndexOf('\n', s - 1) + 1;
      const nextNl = v.indexOf('\n', e);
      const lineEnd = nextNl === -1 ? v.length : nextNl;
      if(v.slice(lineStart, s).trim() !== '' || v.slice(e, lineEnd).trim() !== ''){
        toggleBlockComment(ta);
        return;
      }
    }
    toggleLineComment(ta);
    return;
  }
  const c = findCommentAt(v, s);
  if(c && c.type === 'block'){
    const closed = c.text.length >= 4 && c.text.endsWith('*/');
    if(s > c.start && (closed ? s < c.end : s <= c.end)){
      unwrapBlockComment(ta, c.start, c.end, s, e);
      return;
    }
  }
  toggleLineComment(ta);
}
export function attachWeightKeys(ta){
  ta.addEventListener('keydown', e => {
    const isSlash = e.code === 'Slash' || e.code === 'NumpadDivide' || e.key === '/' || e.key === '?';
    if((e.ctrlKey || e.metaKey) && !e.altKey && isSlash){
      if(ta.readOnly) return;
      e.preventDefault();
      if(e.shiftKey) toggleBlockComment(ta);
      else toggleSmartComment(ta);
      return;
    }
    if(e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyA'){
      if(ta.readOnly) return;
      e.preventDefault();
      toggleBlockComment(ta);
      return;
    }
    if(!(e.ctrlKey || e.metaKey) || e.altKey) return;
    if(e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    // 補完ポップアップが出ていても重み調整を優先する（ポップアップは assist.js 側で閉じる）
    e.preventDefault();
    adjustWeight(ta, e.key === 'ArrowUp' ? 1 : -1, e.shiftKey);
  });
}

export function initHighlight() {
  for(const [taId, preId] of [['pos','posHl'], ['neg','negHl']]){
    const ta = $(taId), pre = $(preId);
    ta.addEventListener('input', syncPromptHl);
    ta.addEventListener('scroll', () => { pre.scrollTop = ta.scrollTop; });
    attachWeightKeys(ta);
  }
}
