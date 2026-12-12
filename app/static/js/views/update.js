// 新しい版の知らせ：画面下のステータスバーに小さく出す。押すとリリースページ、× でその版は知らせない
// 問い合わせ自体はサーバーが1日1回までにまとめるので、ここでは気軽に聞いてよい
// アプリ内アップデート（docs/self-update.md 6 章）：「更新する」でサーバーがダウンロード・照合・展開し、
// 起動し直す。画面はサーバーが戻るのを待って自分で読み込み直す（新しいタブは開かない）
import { $, store, toast, askConfirm } from '../core/dom.js';
import { t } from '../core/i18n.js';

const RECHECK_MS = 6 * 3600 * 1000;
const DONE_KEY = 'prismUpdateTarget';   // 読み込み直したあとに「更新しました」を出すため（sessionStorage）
let last = null;
let waiting = false;                    // 起動し直しを待っている

function progressText(p){
  if(!p) return '';
  if(p.phase === 'download'){
    const pct = p.total ? `${Math.floor(p.done * 100 / p.total)}%` : `${(p.done / 1048576).toFixed(1)} MB`;
    return t('update.phaseDownload', {p: pct});
  }
  if(p.phase === 'verify') return t('update.phaseVerify');
  if(p.phase === 'extract') return t('update.phaseExtract');
  if(p.phase === 'restart') return t('update.phaseRestart');
  return '';
}

function render(){
  const b = $('updBadge');
  const p = last?.progress;
  const busy = waiting || ['download', 'verify', 'extract', 'restart'].includes(p?.phase);
  const show = busy || !!(last?.enabled && last.newer && store.get('updDismissed', '') !== last.latest);
  b.hidden = !show;
  if(!show) return;
  const a = $('updLink');
  a.href = last?.url || '#';
  a.textContent = busy ? (progressText(p) || t('update.phaseRestart')) : t('update.badge', {v: last.latest});
  a.title = busy ? '' : t('update.badgeTitle', {cur: last.current, v: last.latest});
  const btn = $('updApply');
  btn.hidden = busy || !last?.can_apply;
  btn.title = last?.latest ? t('update.applyTitle', {v: last.latest}) : '';
  $('updX').hidden = busy;
  const cfgBtn = $('c_updApply');
  if(cfgBtn){
    cfgBtn.hidden = !last?.can_apply && !busy;
    cfgBtn.disabled = busy;
  }
}

export async function checkUpdate(force = false){
  try{ last = await fetch('/api/update' + (force ? '?force=1' : '')).then(r => r.json()); }
  catch{ return null; }
  render();
  return last;
}

// 設定画面の「バージョン」欄
export function describeUpdate(j){
  if(!j) return t('update.cantCheck');
  if(!j.enabled) return t('update.off');
  if(j.newer){
    if(j.can_apply) return t('update.availableApply', {v: j.latest});
    if(j.apply_block) return t('update.availableNoApply', {v: j.latest, why: j.apply_block});
    return t('update.available', {v: j.latest});
  }
  return t('update.upToDate');
}

// 「更新する」：確認してからサーバーに頼む。進み具合は WebSocket（hub:update）で届く
export async function applyUpdate(){
  if(!last?.can_apply) return;
  const ok = await askConfirm({
    title: t('update.confirmTitle', {v: last.latest}),
    message: t('update.confirm', {v: last.latest}),
    details: last.url ? [{label: t('update.notes'), value: last.url, mono: true}] : null,
    okLabel: t('update.apply'),
  });
  if(!ok) return;
  const r = await fetch('/api/update/apply', {method: 'POST'}).catch(() => null);
  if(!r || !r.ok){
    const j = r ? await r.json().catch(() => ({})) : {};
    toast(t('update.failed', {e: j.detail || r?.statusText || 'network error'}), 6000);
    return;
  }
  sessionStorage.setItem(DONE_KEY, last.latest);
  onProgress(await r.json());
}

function onProgress(p){
  if(!last) last = {};
  last.progress = p;
  if(p.phase === 'error'){
    sessionStorage.removeItem(DONE_KEY);
    toast(t('update.failed', {e: p.error}), 8000);
  }
  if(p.phase === 'restart') waitForRestart();
  render();
}

// サーバーが止まって新しい版で戻ってくるまで待ち、戻ったら読み込み直す
async function waitForRestart(){
  if(waiting) return;
  waiting = true;
  render();
  const target = sessionStorage.getItem(DONE_KEY) || last?.progress?.version || '';
  let wentDown = false;
  const started = Date.now();
  // 部品のそろえ直しで数分かかることがあるので、長めに待つ
  while(Date.now() - started < 30 * 60 * 1000){
    await new Promise(res => setTimeout(res, 2000));
    let j = null;
    try{ j = await fetch('/api/update', {cache: 'no-store'}).then(r => r.ok ? r.json() : null); }
    catch{ wentDown = true; continue; }
    if(!j) continue;
    // 新しい版で戻った・止まったあと前の版で戻った（入れ替えに失敗した）
    if((target && j.current === target) || (wentDown && j.progress?.phase === 'idle')){
      location.reload();
      return;
    }
  }
  waiting = false;
  render();
}

export function initUpdate(){
  $('updX').onclick = e => {
    e.preventDefault();
    if(last?.latest) store.set('updDismissed', last.latest);
    render();
  };
  $('updApply').onclick = e => { e.preventDefault(); applyUpdate(); };
  window.addEventListener('hub:update', e => onProgress(e.detail || {}));
  const target = sessionStorage.getItem(DONE_KEY);
  checkUpdate().then(j => {
    if(target && j){
      sessionStorage.removeItem(DONE_KEY);
      if(j.current === target) toast(t('update.done', {v: target}), 5000);
    }
    if(j?.progress?.phase === 'restart') waitForRestart();
  });
  setInterval(checkUpdate, RECHECK_MS);
}
