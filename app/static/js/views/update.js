// 新しい版の知らせ：画面下のステータスバーに小さく出す。押すとリリースページ、× でその版は知らせない
// 問い合わせ自体はサーバーが1日1回までにまとめるので、ここでは気軽に聞いてよい
// アプリ内アップデート（docs/self-update.md 6 章）：「更新する」でサーバーがダウンロード・照合・展開し、
// 起動し直す。画面はサーバーが戻るのを待って自分で読み込み直す（新しいタブは開かない）
// リリースノート：サーバーが GitHub のリリース本文を覚えておき（notes = 今より新しい版・current_notes = 今の版）、
// 「更新する」の確認と設定の「変更点を見る」で画面の中に出す。
// 更新のあとの最初の起動では、ステータスバーに「vX に更新しました · 変更点」を出し、押すと今の版のノートを開く
// （トーストは押せないので、× で閉じるまでステータスバーに残す。同じタブで読み込み直しても残す）
import { $, store, toast, askConfirm } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { renderNotes } from '../core/mdlite.js';

const RECHECK_MS = 6 * 3600 * 1000;
const DONE_KEY = 'prismUpdateTarget';   // 読み込み直したあとに「更新しました」を出すため（sessionStorage）
const UPDATED_KEY = 'prismUpdatedTo';   // 更新した版。ステータスバーの「変更点」を × で閉じるまで出す（sessionStorage）
let last = null;
let waiting = false;                    // 起動し直しを待っている
let sending = false;                    // 「更新する」を送っている（連打を止める）
let badgeMode = '';                     // ステータスバーに出しているもの（'busy' / 'newer' / 'updated' / ''）
let wsSeen = false;                     // 送ったあとに WebSocket で進み具合が届いた（POST の応答で戻さないため）
const BUSY = ['prepare', 'download', 'verify', 'extract', 'restart'];

function progressText(p){
  if(!p) return '';
  if(p.phase === 'download'){
    const pct = p.total ? `${Math.floor(p.done * 100 / p.total)}%` : `${(p.done / 1048576).toFixed(1)} MB`;
    return t('update.phaseDownload', {p: pct});
  }
  if(p.phase === 'prepare') return t('update.phasePrepare');
  if(p.phase === 'verify') return t('update.phaseVerify');
  if(p.phase === 'extract') return t('update.phaseExtract');
  if(p.phase === 'restart') return t('update.phaseRestart');
  return '';
}

function render(){
  const b = $('updBadge');
  const p = last?.progress;
  const busy = sending || waiting || BUSY.includes(p?.phase);
  // 設定画面の「バージョン」欄（ステータスバーの知らせを × で閉じていても出す）
  const cfgBtn = $('c_updApply');
  if(cfgBtn){
    cfgBtn.hidden = !(last?.enabled && last?.can_apply) && !busy;
    cfgBtn.disabled = busy;
  }
  const notesBtn = $('c_updNotes');
  if(notesBtn) notesBtn.hidden = !notesToShow(last);
  const cfgState = $('c_updState');
  // 送っているあいだ（サーバーはまだ idle）は「準備しています」、起動し直しを待つあいだは「起動し直しています」
  const label = progressText(p) || (waiting ? t('update.phaseRestart') : t('update.phasePrepare'));
  if(cfgState && busy) cfgState.textContent = label;
  const newer = !!(last?.enabled && last.newer && store.get('updDismissed', '') !== last.latest);
  // 更新したばかり（新しい版の知らせがあればそちらを先に出す）
  const ju = justUpdated();
  const updated = !busy && !newer && !!ju && ju === last?.current;
  const show = busy || newer || updated;
  badgeMode = busy ? 'busy' : newer ? 'newer' : updated ? 'updated' : '';
  b.hidden = !show;
  if(!show) return;
  const a = $('updLink');
  const x = $('updX');
  const btn = $('updApply');
  if(updated){
    a.href = last.current_notes?.url || last.url || '#';
    a.textContent = t('update.doneBadge', {v: last.current});
    a.title = t('update.doneBadgeTitle', {v: last.current});
    btn.hidden = true;
    x.hidden = false;
    x.title = t('common.close');
    x.setAttribute('aria-label', x.title);
    return;
  }
  a.href = last?.url || '#';
  a.textContent = busy ? label : t('update.badge', {v: last.latest});
  a.title = busy ? '' : t('update.badgeTitle', {cur: last.current, v: last.latest});
  btn.hidden = busy || !last?.can_apply;
  btn.title = last?.latest ? t('update.applyTitle', {v: last.latest}) : '';
  x.hidden = busy;
  x.title = t('update.dismiss');
  x.setAttribute('aria-label', x.title);
}

function justUpdated(){
  return sessionStorage.getItem(UPDATED_KEY) || '';
}

// リリースノートの表示。版が 2 つ以上なら版ごとに見出しを付ける（新しい順）
function notesView(list){
  const box = document.createElement('div');
  for(const n of list){
    if(list.length > 1){
      const h = document.createElement('div');
      h.className = 'md-ver';
      const a = document.createElement('a');
      a.textContent = 'v' + n.version;
      if(/^https?:\/\//.test(n.url || '')){ a.href = n.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; }
      h.append(a);
      box.append(h);
    }
    if(n.body) box.append(renderNotes(n.body));
    else{
      const p = document.createElement('p');
      p.className = 'md-empty';
      p.textContent = t('update.noNotes');
      box.append(p);
    }
  }
  return box;
}

// 設定の「変更点を見る」で出すもの：新しい版があればその分、なければ今の版の分
function notesToShow(j){
  // 1 つだけならその版の番号を題に出す（本文には版の見出しを付けないので）
  if(j?.newer && j.notes?.length === 1) return {list: j.notes, title: t('update.notesTitle', {v: j.notes[0].version})};
  if(j?.newer && j.notes?.length) return {list: j.notes, title: t('update.notesSince', {cur: j.current})};
  if(j?.current_notes) return {list: [j.current_notes], title: t('update.notesTitle', {v: j.current})};
  return null;
}

// which: 'current' なら今の版のノート（更新のあとの知らせから）。省くと notesToShow のとおり
export function showNotes(which){
  const n = which === 'current'
    ? (last?.current_notes ? {list: [last.current_notes], title: t('update.notesTitle', {v: last.current})} : null)
    : notesToShow(last);
  if(!n) return;
  const url = n.list[0]?.url || last?.url;
  askConfirm({
    title: n.title,
    body: notesView(n.list),
    details: url ? [{label: t('update.notes'), value: url, mono: true}] : null,
    okLabel: t('common.close'),
    cancel: false,
    wide: true,
  });
}

export async function checkUpdate(force = false){
  try{ last = await fetch('/api/update' + (force ? '?force=1' : '')).then(r => r.json()); }
  catch{ return null; }
  // 覚えた「更新しました」の版が今の版と違う（そのあと別の版にした）なら、もう出さないので片付ける
  if(last?.current && justUpdated() && justUpdated() !== last.current) sessionStorage.removeItem(UPDATED_KEY);
  render();
  return last;
}

// 設定画面の「バージョン」欄
export function describeUpdate(j){
  if(!j) return t('update.cantCheck');
  if(BUSY.includes(j.progress?.phase)) return progressText(j.progress);   // 更新中は進み具合のまま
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
  if(!last?.can_apply || sending) return;
  const notes = last.notes?.length ? last.notes : null;
  const ok = await askConfirm({
    title: t('update.confirmTitle', {v: last.latest}),
    message: t('update.confirm', {v: last.latest}),
    body: notes ? notesView(notes) : null,
    details: last.url ? [{label: t('update.notes'), value: last.url, mono: true}] : null,
    okLabel: t('update.apply'),
    wide: !!notes,
  });
  if(!ok) return;
  sending = true;
  wsSeen = false;
  sessionStorage.setItem(DONE_KEY, last.latest);
  sessionStorage.removeItem(UPDATED_KEY);   // 次の更新を始めたので、前の「更新しました」はもう出さない
  render();
  const r = await fetch('/api/update/apply', {method: 'POST'}).catch(() => null);
  const j = r ? await r.json().catch(() => ({})) : {};
  sending = false;
  if(!r || !r.ok){
    sessionStorage.removeItem(DONE_KEY);
    showFailure(j.detail || r?.statusText || t('update.networkError'));
    render();
    return;
  }
  // 応答より先に WebSocket で進み具合（失敗・起動し直しを含む）が届いていたら、それを応答の「ダウンロード 0%」で戻さない
  if(!wsSeen) onProgress(j);
  else render();
}

// 失敗の理由。設定画面を開いているとトーストがその裏に隠れるので、「バージョン」欄にも出す
function showFailure(e){
  toast(t('update.failed', {e}), 8000);
  const cfgState = $('c_updState');
  if(cfgState) cfgState.textContent = t('update.failed', {e});
}

function onProgress(p){
  if(!last) last = {};
  last.progress = p;
  if(p.phase === 'error'){
    sessionStorage.removeItem(DONE_KEY);
    showFailure(p.error);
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
  const started = Date.now();
  // 部品のそろえ直しで数分かかることがあるので、長めに待つ
  while(Date.now() - started < 30 * 60 * 1000){
    await new Promise(res => setTimeout(res, 2000));
    let j = null;
    try{ j = await fetch('/api/update', {cache: 'no-store'}).then(r => r.ok ? r.json() : null); }
    catch{ continue; }
    if(!j) continue;
    // 新しい版で戻った・前の版で戻った（入れ替えに失敗した）。同じサーバーの中では restart から idle に戻らないので、
    // idle なら起動し直したあと（止まったのを見逃すほど速く戻っても分かる）
    if((target && j.current === target) || j.progress?.phase === 'idle'){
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
    if(badgeMode === 'updated') sessionStorage.removeItem(UPDATED_KEY);   // 「更新しました」を閉じる
    else if(last?.latest) store.set('updDismissed', last.latest);
    render();
  };
  // 「更新しました · 変更点」：今の版のノートがあれば画面の中で開く（なければリリースページへ）
  $('updLink').addEventListener('click', e => {
    if(badgeMode === 'updated' && last?.current_notes){
      e.preventDefault();
      showNotes('current');
    }
  });
  $('updApply').onclick = e => { e.preventDefault(); applyUpdate(); };
  window.addEventListener('hub:update', e => { wsSeen = true; onProgress(e.detail || {}); });
  const target = sessionStorage.getItem(DONE_KEY);
  checkUpdate().then(j => {
    // 更新の途中で読み込み直したときは、結果はまだ分からないので覚えたまま待つ
    if(target && j && !BUSY.includes(j.progress?.phase)){
      sessionStorage.removeItem(DONE_KEY);
      if(j.current === target){
        toast(t('update.done', {v: target}), 5000);
        sessionStorage.setItem(UPDATED_KEY, target);
        render();
      }
      else{
        sessionStorage.removeItem(UPDATED_KEY);   // 失敗の直後に前の「更新しました」を出さない
        render();
        if(j.progress?.phase === 'error') showFailure(j.progress.error);   // ダウンロード・照合などで失敗した
        else showFailure(t('update.notApplied', {v: target}));   // 入れ替えに失敗して前の版のまま起動し直した
      }
    }
    if(j?.progress?.phase === 'restart') waitForRestart();
  });
  setInterval(checkUpdate, RECHECK_MS);
}
