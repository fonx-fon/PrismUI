import { VALID_LANGS, lang, t } from './i18n.js';
export const $ = id => document.getElementById(id);

// ---------- 画面の状態の保存（store） ----------
// localStorage はブラウザ・URL（localhost / 127.0.0.1・ポート）ごとに別物なので、開き方が変わると「消えた」ように見える。
// 消えると困るもの（SYNC_KEYS）はサーバーの userdata/ui_state.json にも保存し、どのブラウザで開いても同じ状態にする。
// パネル幅・開閉・一覧の絞り込みなど、ブラウザごとに違っても困らない表示の好みは localStorage だけに置く。
const SYNC_KEYS = new Set([
  'lang', 'form', 'genByProfile', 'ckptByProfile', 'hires', 'spectrum', 'adetailer', 'outpaint', 'xyplot', 'saveMode', 'theme', 'lastSeed', 'tagAc', 'civNsfw',
  'llmConvStyle', 'llmOrgMode', 'llmJaMode', 'llmJaLast',
  'maskColor', 'maskOpacity', 'autoMaskMode', 'autoMaskConf', 'autoMaskModel', 'autoMaskSam', 'autoMaskSamModel', 'autoMaskSamThr',
]);
const UI_STATE_URL = '/api/ui-state';
const lsGet = k => { try{ const v = localStorage.getItem('hub:'+k); return v==null ? undefined : JSON.parse(v); }catch{ return undefined; } };
const lsSet = (k, v) => { try{ localStorage.setItem('hub:'+k, JSON.stringify(v)); }catch{} };
const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));

// サーバーに保存済みの状態（null = サーバーに繋がらない → 従来どおり localStorage だけで動く）。
// どのモジュールも読み込み直後に store.get するので、ここ（トップレベル await）で先に取ってくる
let synced = null;
const pending = new Map();
let flushTimer = null;
function flushState(beacon = false){
  clearTimeout(flushTimer); flushTimer = null;
  if(!pending.size) return Promise.resolve();
  const body = JSON.stringify({set: Object.fromEntries(pending), delete: []});
  pending.clear();
  // 画面を閉じる直前は fetch が途中で切られることがあるので sendBeacon で送る
  if(beacon && navigator.sendBeacon && navigator.sendBeacon(UI_STATE_URL, new Blob([body], {type: 'application/json'}))) return Promise.resolve();
  return fetch(UI_STATE_URL, {method: 'POST', headers: {'Content-Type': 'application/json'}, body, keepalive: body.length < 60000}).catch(() => {});
}
try{
  const r = await fetch(UI_STATE_URL, {cache: 'no-store'});
  if(r.ok){
    const j = await r.json();
    synced = j.state || {};
    if(!j.exists){
      // 初回だけ：このブラウザに残っている状態をサーバーへ引き継ぐ
      for(const k of SYNC_KEYS){ const v = lsGet(k); if(v !== undefined) synced[k] = v; }
      await fetch(UI_STATE_URL, {method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({set: synced, delete: []})}).catch(() => {});
    }
    // 次にサーバーへ繋がらなかったときのため、ブラウザ側の控えも揃えておく
    for(const k of SYNC_KEYS) if(k in synced) lsSet(k, synced[k]);
    // 言語はこのブラウザの控えから先に決めているので、サーバー側と違ったら読み込み直して揃える（対応外の値なら無視して無限リロードを防ぐ）
    if(synced.lang && VALID_LANGS.has(synced.lang) && synced.lang !== lang) location.reload();
    // サーバーのメッセージも同じ言語で返すよう、まだ決めていなければ今の言語（ブラウザの言語）を伝える
    else if(!synced.lang || !VALID_LANGS.has(synced.lang)){ synced.lang = lang; pending.set('lang', lang); flushState(); }
  }
}catch{ synced = null; }
addEventListener('pagehide', () => flushState(true));
document.addEventListener('visibilitychange', () => { if(document.visibilityState === 'hidden') flushState(true); });

export const store = {
  get(k, d){
    if(synced && SYNC_KEYS.has(k)) return k in synced ? clone(synced[k]) : d;
    const v = lsGet(k); return v === undefined ? d : v;
  },
  set(k, v){
    lsSet(k, v);  // サーバーに繋がらないとき・次に繋がらなかったときの控え
    if(synced && SYNC_KEYS.has(k) && v !== undefined){
      synced[k] = clone(v);
      pending.set(k, synced[k]);
      clearTimeout(flushTimer); flushTimer = setTimeout(flushState, 800);  // 入力のたびには送らずまとめる
    }
  },
  flush: () => flushState(),  // 読み込み直す前など、サーバーへの保存を待ちたいとき
};
export function toast(msg, ms=3000){ const tx=$('toast'); tx.textContent=msg; tx.classList.add('on'); clearTimeout(tx._h); tx._h=setTimeout(()=>tx.classList.remove('on'), ms); }
export function el(tag, cls, text){ const e = document.createElement(tag); if(cls) e.className = cls; if(text != null) e.textContent = text; return e; }
export const isTempUrl = u => typeof u === 'string' && u.startsWith('/api/temp/');
export const relFromUrl = u => {
  if(typeof u !== 'string') return null;
  if(u.startsWith('/api/out/')) return decodeURIComponent(u.slice('/api/out/'.length));
  if(u.startsWith('/api/temp/')) return decodeURIComponent(u.slice('/api/temp/'.length));
  return null;
};

// 確認ダイアログ（Promise<boolean>）
// details: [{label, value, note?, mono?}] を渡すと、message の下に項目名と値の表で並べる。note は値の下に小さく添える。
// foot は表の下に添える一文。wide なら幅を広げる（長い場所などを折り返しにくくする）
// body: 本文として入れる要素（リリースノートなど。スクロールする枠に入る）
// cancel: false にするとキャンセルを出さない（読むだけの知らせ。閉じても true を返す）
export function askConfirm({title=t('common.confirm'), message='', okLabel=t('common.deleteAction'), details=null, foot='', wide=false, body=null, cancel=true}){
  return new Promise(resolve => {
    const dlg = $('cfmDlg');
    $('cfmTitle').textContent = title;
    $('cfmMsg').textContent = message;
    $('cfmMsg').hidden = !message;
    $('cfmOk').textContent = okLabel;
    $('cfmCancel').hidden = !cancel;
    $('cfmOk').classList.toggle('danger', cancel);   // 読むだけの「閉じる」は赤くしない
    const bd = $('cfmBody');
    bd.replaceChildren();
    if(body) bd.append(body);
    bd.hidden = !body;
    dlg.classList.toggle('wide', !!wide);
    const dl = $('cfmDetails');
    dl.replaceChildren();
    for(const d of details || []){
      const dt = document.createElement('dt');
      dt.textContent = d.label;
      const dd = document.createElement('dd');
      const v = document.createElement('span');
      v.textContent = d.value;
      if(d.mono) v.className = 'mono';
      dd.append(v);
      if(d.note){
        const n = document.createElement('small');
        n.textContent = d.note;
        dd.append(n);
      }
      dl.append(dt, dd);
    }
    dl.hidden = !details?.length;
    $('cfmFoot').textContent = foot;
    $('cfmFoot').hidden = !foot;
    let settled = false;
    const finish = val => {
      if(settled) return;
      settled = true;
      $('cfmOk').onclick = null;
      $('cfmCancel').onclick = null;
      dlg.oncancel = null;
      dlg.onclick = null;
      if(dlg.open) dlg.close();
      resolve(val);
    };
    $('cfmOk').onclick = () => finish(true);
    $('cfmCancel').onclick = () => finish(false);
    dlg.oncancel = e => { e.preventDefault(); finish(!cancel); };
    dlg.onclick = e => { if(e.target === dlg) finish(!cancel); };
    dlg.showModal();
    bd.scrollTop = 0;   // 閉じているあいだは効かないので、開いてから先頭に戻す
    (cancel ? $('cfmCancel') : $('cfmOk')).focus();
  });
}

// 保存モード（"save" = 通常保存 / "temp" = 一時保存）
export let saveMode = store.get('saveMode', 'save') === 'temp' ? 'temp' : 'save';
function applySaveMode(mode){
  saveMode = mode === 'temp' ? 'temp' : 'save';
  store.set('saveMode', saveMode);
  const isTemp = saveMode === 'temp';
  document.body.classList.toggle('temp-mode', isTemp);
  for(const b of $('saveModeSw').querySelectorAll('button[data-save]')){
    b.classList.toggle('on', b.dataset.save === saveMode);
  }
  const lbl = $('saveModeLbl')?.querySelector('span:last-child');
  if(lbl) lbl.textContent = isTemp ? t('core.dom.savingTempFolderDeletedStartup') : t('core.dom.saveOutputFolder');
  const glbl = $('genLbl');
  if(glbl) glbl.textContent = isTemp ? t('core.dom.generateTemp') : t('core.dom.generate');
  window.dispatchEvent(new Event('savemodechange'));
}

// ---------- テーマ切替（Slate Dark / Warm Stone Light） ----------
function applyTheme(tx){
  document.documentElement.dataset.theme = tx;
  store.set('theme', tx);
  $('themeIcon').innerHTML = tx === 'light'
    ? '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>'
    : '<circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"></path>';
}

// ---------- 文字・UIサイズ（モニタ解像度など端末依存のため localStorage のみ） ----------
export const UI_SCALES = [90, 100, 110, 120, 130, 140, 150];
const VALID_UI_SCALES = new Set(UI_SCALES);
export function getUiScale(){
  const v = Number(store.get('uiScale', 100));
  return VALID_UI_SCALES.has(v) ? v : 100;
}
export function applyUiScale(pct, persist = true){
  const v = VALID_UI_SCALES.has(Number(pct)) ? Number(pct) : 100;
  document.documentElement.style.setProperty('--ui-scale', String(v / 100));
  if(persist) store.set('uiScale', v);
  window.dispatchEvent(new CustomEvent('hub:ui-scale', {detail: {scale: v / 100, pct: v}}));
  return v;
}

function setFilmstrip(collapsed){
  $('filmstrip').classList.toggle('collapsed', collapsed);
  $('fsTog').textContent = collapsed ? '›' : '‹';
  store.set('fsCollapsed', collapsed);
}

export const postJSON = (url, body) => fetch(url, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});

// ---------- クリップボード & 画像コピー ----------
export async function copyText(text, label = t('core.dom.text')){
  if(text == null || text === '') return;
  try{
    await navigator.clipboard.writeText(String(text));
    toast(t('core.dom.copied', {label}), 1400);
  }catch{
    toast(t('core.dom.couldnTCopyUseCtrl'), 2400);
  }
}
export async function copyImageToClipboard(url){
  if(!url) return;
  try{
    const res = await fetch(url);
    let blob = await res.blob();
    if(blob.type !== 'image/png'){
      const bmp = await createImageBitmap(blob);
      const cv2 = document.createElement('canvas');
      cv2.width = bmp.width; cv2.height = bmp.height;
      cv2.getContext('2d').drawImage(bmp, 0, 0);
      blob = await new Promise(ok => cv2.toBlob(ok, 'image/png'));
      bmp.close?.();
    }
    await navigator.clipboard.write([new ClipboardItem({'image/png': blob})]);
    toast(t('core.dom.imageCopied'), 1500);
  }catch{
    toast(t('core.dom.couldnTCopyImage'), 2500);
  }
}

export function initDom() {
  for(const b of $('saveModeSw').querySelectorAll('button[data-save]')){
    b.onclick = () => applySaveMode(b.dataset.save);
  }
  applySaveMode(saveMode);
  applyTheme(store.get('theme', 'dark'));
  applyUiScale(getUiScale(), false);
  $('themeBtn').onclick = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  setFilmstrip(store.get('fsCollapsed', false));
  $('fsTog').onclick = () => setFilmstrip(!$('filmstrip').classList.contains('collapsed'));

  // パラメータ詳細シートの開閉（HUDの生成情報をクリック）
  const toggleSheet = () => {
    if(!$('infoText').textContent) return;
    const open = $('infoSheet').hidden;
    $('infoSheet').hidden = !open;
    $('toggleInfo').classList.toggle('on', open);
  };
  $('hudSummary').onclick = toggleSheet;
  $('toggleInfo').onclick = toggleSheet;
  $('infoClose').onclick = () => { $('infoSheet').hidden = true; $('toggleInfo').classList.remove('on'); };
}

// 今の画面を URL の # に書いておく（例: #gallery、#models/dl）。読み込み直しても同じ画面に戻すため。
// 履歴は足さない（戻るの動きは変えない）。history.state は Civitai の詳細が戻る操作に使っているのでそのまま残す。
// スタジオ（空文字）のときは # を付けない
export function setViewHash(h){
  const url = location.pathname + location.search + (h ? '#' + h : '');
  if(url !== location.pathname + location.search + location.hash) history.replaceState(history.state, '', url);
}
