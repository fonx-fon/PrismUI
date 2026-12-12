// ---------- Danbooru タグ補完：一覧の読み込み・検索・確定時の書き方 ----------
// 一覧は /api/tags/vocab（投稿数の降順）。最初に補完が要るときに1回だけ読む。

const LIMIT = 15;
export const CAT_NAMES = {0: 'general', 3: 'copyright', 4: 'character', 5: 'meta'};

const idx = {state: 'idle', list: [], byKey: new Map(), byName: new Map(), jp: [], promise: null, waiters: new Set()};
// 日本語補完のユーザー設定（hidden: 出さない alias→タグ / added: 自分で登録した 日本語→タグ）
const user = {hidden: [], added: [], hiddenSet: new Set(), loaded: false};

// 日本語 alias の照合キー：NFKC・小文字・カタカナ→ひらがな・空白除去（サーバーの jp_key と同じ）
export function jpKey(s){
  return String(s || '').normalize('NFKC').toLowerCase()
    .replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60)).replace(/\s+/g, '');
}
export const hasJp = s => /[^\x00-\x7f]/.test(s);
const pairKey = (alias, tag) => jpKey(alias) + '\t' + tag;

// 照合用のキー：小文字・エスケープ解除・空白と - は _ に
export function tagKey(s){
  return String(s || '').trim().toLowerCase().replace(/\\([()\[\]])/g, '$1').replace(/[\s\-]+/g, '_');
}

export const tagIndexReady = () => idx.state === 'ready';
export const tagIndexOff = () => idx.state === 'off';

// 読み込み終わったら cb を1回呼ぶ（読み込み済みなら何もしない）
export function loadTagIndex(cb){
  if(idx.state === 'ready' || idx.state === 'off') return;
  if(cb) idx.waiters.add(cb);
  if(idx.promise) return;
  idx.state = 'loading';
  idx.promise = Promise.all([
    fetch('/api/tags/vocab'),
    fetch('/api/tags/user').then(r => r.ok ? r.json() : null).catch(() => null),
  ]).then(async ([r, u]) => {
    if(!r.ok) throw new Error(String(r.status));
    const j = await r.json();
    const list = new Array(j.tags.length);
    const byKey = new Map(), byName = new Map(), jp = [];
    j.tags.forEach(([name, count, cat, aliases], i) => {
      const key = tagKey(name);
      const al = [];
      const t = {name, count, cat, key, al};
      for(const a of aliases ? aliases.split(',') : []){
        if(hasJp(a)) jp.push({k: jpKey(a), a, t});   // 日本語 alias は別の一覧で引く
        else al.push([a, tagKey(a)]);
      }
      list[i] = t;
      if(!byKey.has(key)) byKey.set(key, t);
      byName.set(name, t);
    });
    idx.list = list; idx.byKey = byKey; idx.byName = byName; idx.jp = jp; idx.state = 'ready';
    if(u) setUser(u);   // 読めなかったときは未読込のまま（保存前に ensureUser で読み直す）
  }).catch(() => { idx.state = 'off'; }).finally(() => {
    idx.promise = null;
    const ws = [...idx.waiters]; idx.waiters.clear();
    if(idx.state === 'ready') ws.forEach(f => { try{ f(); }catch{} });
  });
}

// 設定を変えたあとに読み直す
export function resetTagIndex(){
  if(idx.promise) return;
  idx.state = 'idle'; idx.list = []; idx.byKey = new Map(); idx.byName = new Map(); idx.jp = [];
}

export const findTag = s => idx.byName.get(s) || idx.byKey.get(tagKey(s));

// ---------- 日本語補完 ----------
function setUser(u){
  user.hidden = Array.isArray(u.hidden) ? u.hidden : [];
  user.added = Array.isArray(u.added) ? u.added : [];
  user.hiddenSet = new Set(user.hidden.map(p => pairKey(p.alias, p.tag)));
  user.loaded = true;
}
// 一覧を読む前でも使えるように、ユーザー設定は単独でも読み込める（読まずに保存すると消えてしまうため）
export async function ensureUser(){
  if(user.loaded) return;
  const r = await fetch('/api/tags/user');
  if(!r.ok) throw new Error(r.statusText);
  setUser(await r.json());
}
export async function userAliases(){ await ensureUser(); return {hidden: [...user.hidden], added: [...user.added]}; }
async function saveUser(){
  const r = await fetch('/api/tags/user', {method: 'PUT', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({hidden: user.hidden, added: user.added})});
  if(!r.ok) throw new Error(r.statusText);
  setUser(await r.json());
}
export async function hideAlias(alias, tag){
  await ensureUser();
  if(user.hiddenSet.has(pairKey(alias, tag))) return;
  user.hidden.push({alias, tag}); user.hiddenSet.add(pairKey(alias, tag)); await saveUser();
}
export async function unhideAlias(alias, tag){
  await ensureUser();
  user.hidden = user.hidden.filter(p => pairKey(p.alias, p.tag) !== pairKey(alias, tag)); await saveUser();
}
export async function addAlias(alias, tag){
  await ensureUser();
  if(user.added.some(p => pairKey(p.alias, p.tag) === pairKey(alias, tag))) return;
  user.added.push({alias, tag}); await saveUser();
}
export async function removeAlias(alias, tag){
  await ensureUser();
  user.added = user.added.filter(p => pairKey(p.alias, p.tag) !== pairKey(alias, tag)); await saveUser();
}

// 日本語 alias の前方一致。並びは「入力と alias の長さの近さ」→ 投稿数
//（長さで並べないと、大きいタグに付いたネタの alias が上に来る：ダイヤモンドバスト→breasts など）
// 自分で登録したものは先頭。1つのタグは一番近い alias で1回だけ出す
export function searchJp(q, {categories = null, used = null} = {}){
  if(idx.state !== 'ready') return [];
  const qk = jpKey(q);
  if(!qk) return [];
  const catOk = t => !categories || categories.includes(t.cat);
  const best = new Map();
  const consider = (t, alias, k, userAdded) => {
    if(!t || !catOk(t) || !k.startsWith(qk)) return;
    if(!userAdded && user.hiddenSet.has(k + '\t' + t.name)) return;
    const diff = userAdded ? -1 : k.length - qk.length;
    const cur = best.get(t);
    if(!cur || diff < cur.diff) best.set(t, {t, tier: 5, alias, diff, user: userAdded});
  };
  for(const p of user.added) consider(idx.byName.get(p.tag), p.alias, jpKey(p.alias), true);
  for(const e of idx.jp) consider(e.t, e.a, e.k, false);
  const hits = [...best.values()].sort((a, b) => a.diff - b.diff || b.t.count - a.t.count);
  if(!used || !used.size) return hits.slice(0, LIMIT);
  const un = [], us = [];
  for(const h of hits){ h.used = used.has(h.t.key); (h.used ? us : un).push(h); }
  const nUsed = Math.min(us.length, MAX_USED);
  return [...un.slice(0, LIMIT - nUsed), ...us.slice(0, nUsed)];
}

// key の中で q が「語の頭」に現れるか（先頭以外。直前が英字でない位置）
function wordStartHit(key, q){
  let i = key.indexOf(q, 1);
  while(i > 0){
    if(!/[a-z]/.test(key[i - 1])) return true;
    i = key.indexOf(q, i + 1);
  }
  return false;
}

// 一致の種類：1=完全一致（名前・alias） / 2=前方一致 / 3=語の頭で一致（hair→long_hair） / 4=alias の前方一致
// 並び：完全一致が先頭。残りは「投稿数の対数＋一致の種類のボーナス」順
//（段で厳密に分けると、miku で hatsune_miku より miku_day のような小さいタグが上に来てしまう）
// alias の前方一致は外国語の別名などで外れやすい（sch → sword「Schwert」）ので下げる
const BONUS = {2: 1.5, 3: 0.5, 4: -1};
const MAX_BONUS = 1.5;
const MAX_USED = 3;   // 入力済みのタグは下に最大この件数だけ残す

export function searchTags(q, {categories = null, used = null} = {}){
  if(idx.state !== 'ready') return [];
  const qk = tagKey(q);
  if(!qk) return [];
  const catOk = t => !categories || categories.includes(t.cat);
  const hits = [];
  // 自分で登録した別名（言語を問わない）：完全一致は先頭、前方一致もタグの一致より上
  const mine = new Set();
  for(const p of user.added){
    const t = idx.byName.get(p.tag), ak = tagKey(p.alias);
    if(!t || !catOk(t) || mine.has(t) || !ak.startsWith(qk)) continue;
    mine.add(t);
    hits.push({t, tier: 1, alias: p.alias, user: true, score: ak === qk ? Infinity : 2e9 + t.count});
  }
  const exact = idx.byKey.get(qk);
  if(exact && catOk(exact) && !mine.has(exact)) hits.push({t: exact, tier: 1, score: Infinity});
  const list = idx.list;
  for(let i = 0; i < list.length; i++){        // 投稿数の降順
    const t = list[i];
    // 打ち切り：これ以降のタグはボーナスを足しても上位に届かない（判定は 512 件ごと）
    if((i & 511) === 0 && hits.length >= LIMIT * 2){
      const floor = hits.map(h => h.score).sort((a, b) => b - a)[LIMIT * 2 - 1];
      if(floor >= Math.log(t.count + 1) + MAX_BONUS) break;
    }
    if(t === exact || mine.has(t) || !catOk(t)) continue;
    let tier = 0, alias = '';
    if(t.key.startsWith(qk)) tier = 2;
    else if(wordStartHit(t.key, qk)) tier = 3;
    else if(qk.length >= 4 || t.al.some(([, k]) => k === qk)){   // 短い入力で alias の前方一致は拾わない
      const a = t.al.find(([, k]) => k.startsWith(qk));
      if(a){ alias = a[0]; tier = a[1] === qk ? 1 : 4; }
    }
    if(!tier) continue;
    hits.push({t, tier, alias, score: tier === 1 ? 1e9 + t.count : Math.log(t.count + 1) + BONUS[tier]});
  }
  hits.sort((a, b) => b.score - a.score);
  if(!used || !used.size) return hits.slice(0, LIMIT);
  // 入力済みのタグは薄く表示して下に回す（消すと「辞書に無いのか」と紛らわしいので数件は残す）
  const un = [], us = [];
  for(const h of hits){ h.used = used.has(h.t.key); (h.used ? us : un).push(h); }
  const nUsed = Math.min(us.length, MAX_USED);
  return [...un.slice(0, LIMIT - nUsed), ...us.slice(0, nUsed)];
}

// 顔文字系（^_^ >_< o_o 0_0 など）：7文字以下で英字が2文字以上続かないタグは _ を残す
export const isKaomoji = name => name.length <= 7 && name.includes('_') && !/[a-z]{2}/i.test(name);

export function formatTag(name, style = {}){
  let s = name;
  if(!style.underscore && !isKaomoji(name)) s = s.replace(/_/g, ' ');
  if(style.escape !== false) s = s.replace(/([()])/g, '\\$1');
  return s;
}

export const displayName = name => isKaomoji(name) ? name : name.replace(/_/g, ' ');

export function fmtCount(n){
  if(n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
  if(n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'k';
  return String(n);
}

// プロンプトに書かれているタグのキー（コメントは除いた本文を渡す）
export function tagKeysIn(text){
  const keys = new Set();
  for(const seg of segments(text)) keys.add(seg.key);
  return keys;
}

// テキストをタグ単位に区切り、[{s, e, key}] を返す。重み (x:1.2) の括弧と数値は除く
export function segments(text){
  const out = [];
  const re = /[^,、，\n{}|\[\]<>]+/g;
  for(const m of text.matchAll(re)){
    let s = m.index, e = s + m[0].length;
    const raw = m[0];
    // 先頭の空白と（エスケープされていない）開き括弧
    let i = 0;
    while(i < raw.length && (/\s/.test(raw[i]) || (raw[i] === '(' && raw[i - 1] !== '\\'))) i++;
    let j = raw.length;
    // 末尾の空白・閉じ括弧・:数値
    for(;;){
      const before = j;
      while(j > i && /\s/.test(raw[j - 1])) j--;
      while(j > i && raw[j - 1] === ')' && raw[j - 2] !== '\\') j--;
      const w = raw.slice(i, j).match(/:\s*-?[\d.]*$/);
      if(w) j -= w[0].length;
      if(j === before) break;
    }
    if(j <= i) continue;
    const key = tagKey(raw.slice(i, j));
    if(key) out.push({s: s + i, e: s + j, key});
  }
  return out;
}
