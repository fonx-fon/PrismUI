// 新しい版の知らせ：画面下のステータスバーに小さく出す。押すとリリースページ、× でその版は知らせない
// 問い合わせ自体はサーバーが1日1回までにまとめるので、ここでは気軽に聞いてよい
import { $, store } from '../core/dom.js';
import { t } from '../core/i18n.js';

const RECHECK_MS = 6 * 3600 * 1000;
let last = null;

function render(){
  const b = $('updBadge');
  const show = !!(last?.enabled && last.newer && store.get('updDismissed', '') !== last.latest);
  b.hidden = !show;
  if(!show) return;
  const a = $('updLink');
  a.href = last.url;
  a.textContent = t('update.badge', {v: last.latest});
  a.title = t('update.badgeTitle', {cur: last.current, v: last.latest});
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
  if(j.newer) return t('update.available', {v: j.latest});
  return t('update.upToDate');
}

export function initUpdate(){
  $('updX').onclick = e => {
    e.preventDefault();
    if(last?.latest) store.set('updDismissed', last.latest);
    render();
  };
  checkUpdate();
  setInterval(checkUpdate, RECHECK_MS);
}
