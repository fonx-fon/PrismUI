import { t } from '../core/i18n.js';
import { $, askConfirm, el, store, toast } from '../core/dom.js';
import { appState } from '../core/state.js';
import { addToPrompt, buildModelDescription, civModelUrl, isAdult, nsfwOk } from '../studio/detail.js';
import { loadCheckpoints, loadComponents, loadLoras } from '../studio/models.js';
import { loadParamPresets } from '../studio/param-presets.js';
import { openLb } from '../studio/stage.js';
import { loadPresets } from '../prompt/presets.js';
import { loadPrompts } from '../prompt/prompts-core.js';
import { setMode } from './prompts.js';

// ---------- ダウンロード（Civitai） ----------
// 種別・ベースは複数選べる（配列で保存）。前は 1 つの文字列で、"lora" は LoCon・DoRA も含んでいた
function loadKinds(){
  const v = store.get('cv:kind', []);
  return Array.isArray(v) ? v : v === 'lora' ? ['lora', 'locon', 'dora'] : v ? [v] : [];
}
function loadBases(){
  const v = store.get('cv:base', []);
  return Array.isArray(v) ? v : v ? [v] : [];
}
const CV_TRIGGER_LIMIT = 12;
export const cv = {model: null, vid: null, img: 0, fileId: null, profile: null, sub: '', name: '', armed: false, busy: false, triggersOpen: false};
export const dl = {tasks: []};
const cvSearch = {
  items: [],
  nextCursor: null,
  nextPage: null,
  loading: false,
  loaded: false,
  msDirty: false,   // 種別・ベースモデルのメニューで選び直して、まだ検索していない
  q: '',
  tag: '',
  username: '',
  kind: loadKinds(),
  base: loadBases(),
  sort: store.get('cv:sort', 'Most Downloaded'),
  period: store.get('cv:period', 'Week'),
  nsfw: store.get('cv:nsfw', false),
  reqId: 0,
  scrollTop: 0,
  failed: false,
  autoStop: false,   // 続きを読んでも 1 件も増えなかった → 自動では読まない（ボタンでは読める）
};
// 一覧の下の端が近づいたら続きを読む（「もっと見る」を自動で押す）
let cvMoreObs = null;
const fmtBytes = b => !b ? '0 B' : b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(b >= 1e8 ? 0 : 1) + ' MB' : (b / 1e3).toFixed(0) + ' KB';
const fmtCount = n => n == null ? '' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);
const fmtDate = s => { const d = new Date(s || ''); return isNaN(d) ? '—' : d.toLocaleDateString('ja-JP', {year:'numeric', month:'2-digit', day:'2-digit'}); };
const cvVer = () => cv.model?.versions.find(v => v.id === cv.vid) || cv.model?.versions[0];
const cvImgs = () => (cvVer()?.images || []).filter(i => i.type === 'image');
const fileLbl = f => [f.format, f.size, f.fp].filter(Boolean).join(' · ') || (f.type || t('downloads.file'));
const isDirectRef = s => /^\d+$/.test(s) || /(?:^|\/\/)(?:www\.)?civitai\.(com|red|green)\//i.test(s);

// 保存先の推測はハブ側（organize.py）。プロファイルごとの案が届く
const cvDest = (v, pid) => v?.dest?.by_profile?.[pid];
const KIND_LBL = {ckpt: t('downloads.checkpoints'), lora: 'LoRA', vae: 'VAE', te: 'Text Encoder'};
const KIND_SHORT = {ckpt: 'CKPT', lora: 'LoRA', vae: 'VAE'};
// ファイルごとの入れ先（同梱の VAE・Text Encoder はそれぞれのフォルダへ。フォルダの推測はモデル本体・LoRA だけ）
const cvKind = f => f?.kind || cv.model?.kind;
const cvSubFor = (v, f, pid) => ['ckpt', 'lora'].includes(cvKind(f)) ? (cvDest(v, pid)?.subdir || '') : '';
function cvSetFile(v, f){ cv.fileId = f?.id ?? null; cv.name = f?.name || ''; cv.sub = cvSubFor(v, f, cv.profile); cv.armed = false; }
function cvPick(vid){
  cv.vid = vid; cv.img = 0; cv.triggersOpen = false;
  const v = cvVer(); const f = v?.files.find(x => x.primary) || v?.files.find(x => ['ckpt', 'lora'].includes(x.kind)) || v?.files[0];
  cv.profile = v?.dest?.default || cv.model.profiles[0]?.id || 'sdxl';
  cvSetFile(v, f);
}
function updGoBtn(){
  const btn = $('cvGo'); if(!btn) return;
  if(cv.busy){ btn.disabled = true; btn.textContent = t('downloads.fetching'); return; }
  if(cvSearch.loading && !cv.model){ btn.disabled = true; btn.textContent = t('downloads.searching'); return; }
  btn.disabled = false;
  const val = ($('cvUrl')?.value || '').trim();
  btn.textContent = val && isDirectRef(val) ? t('downloads.fetch') : t('downloads.search');
}
function renderChips(){
  const box = $('cvChips'); if(!box) return;
  box.innerHTML = '';
  const addChip = (label, onClear) => {
    const c = el('span', 'cvchip');
    c.append(el('span', null, label));
    const x = el('button', null, '×'); x.type = 'button'; x.title = t('downloads.clearFilter');
    x.onclick = onClear;
    c.append(x); box.append(c);
  };
  if(cvSearch.username){
    addChip(t('downloads.filterByCreator', {name: cvSearch.username}), () => {
      cvSearch.username = ''; cvRunSearch(true);
    });
  }
  if(cvSearch.tag){
    addChip(t('downloads.filterByTag', {tag: cvSearch.tag}), () => {
      cvSearch.tag = ''; cvRunSearch(true);
    });
  }
}
export function cvEnsureBrowse(){
  if(!cv.model && !cv.busy && !cvSearch.loaded && !cvSearch.loading) cvRunSearch(true);   // モデルを開いている途中なら一覧は後で
}
// 詳細を開くと履歴に 1 つ足しておき、ブラウザの戻る（マウスのサイドボタン・Alt+←）で
// ページを離れずに一覧へ戻す。足した分は戻るで使われるまで残し、次に開くときは足さない。
// 読み込み直したあとも、前に足した分が残っていればそれを使う
let cvHistArmed = !!history.state?.cvDetail;
// 「Civitai から追加」が画面に見えているか（ほかのタブや「手元のモデル」に移っていないか）
const cvVisible = () => !$('modelsView')?.hidden && !$('dlv')?.hidden;
// 見えている詳細にだけ履歴を足す。ほかの画面へ移っていたら、戻ってきて描き直すときに足す
function cvArmBack(){
  if(cvHistArmed || !cv.model || !cvVisible()) return;
  history.pushState({cvDetail: true}, '');
  cvHistArmed = true;
}
function cvOnPopState(){
  if(!cvHistArmed) return;
  cvHistArmed = false;
  // 詳細はもう閉じている・ほかの画面にいる: 戻るを 1 回受け止めるだけで、見えない詳細には触らない
  if(!cv.model || !cvVisible()) return;
  // 詳細の上でダイアログ（拡大・確認・設定など）を開いていたら、詳細は閉じない。拡大だけは戻るで閉じる
  if(document.querySelector('dialog[open]')){
    const lb = $('lb');
    if(lb?.open) lb.close();
    cvArmBack();
    return;
  }
  cvBackToList();
}
function cvBackToList(){
  cv.model = null;
  $('cvErr').hidden = true;
  $('cvUrl').value = cvSearch.q;
  cvRender();
  if(!cvSearch.loaded) cvRunSearch(true);
  else {
    const cvm = $('dlv')?.querySelector('.cvm');
    if(cvm) cvm.scrollTop = cvSearch.scrollTop || 0;
  }
}
function cvSearchByCreator(name){
  if(!name) return;
  cv.model = null;
  cvSearch.q = '';
  cvSearch.tag = '';
  cvSearch.username = name;
  $('cvUrl').value = '';
  cvRunSearch(true);
}
function cvSearchByTag(tag){
  if(!tag) return;
  cv.model = null;
  cvSearch.q = '';
  cvSearch.username = '';
  cvSearch.tag = tag;
  $('cvUrl').value = '';
  cvRunSearch(true);
}
async function cvRunSearch(reset = true){
  if(!reset && cvSearch.loading) return;   // 続きの読み込み中にボタンを押しても二重に取りに行かない
  const reqId = ++cvSearch.reqId;
  cvSearch.loading = true;
  if(reset){
    cvSearch.msDirty = false;   // 絞り込みメニューで選び直した分も、この検索に入る
    cvSearch.items = [];
    cvSearch.nextCursor = null;
    cvSearch.nextPage = null;
    cvSearch.scrollTop = 0;
    cvSearch.autoStop = false;
  } else {
    // 一覧は作り直さないので、下の「もっと見る」だけ読み込み中の表示にする
    const more = $('cvBody').querySelector('.cvmore');
    if(more){ more.disabled = true; more.textContent = t('downloads.loadingMore'); }
  }
  const sentCursor = reset ? null : cvSearch.nextCursor, sentPage = reset ? null : cvSearch.nextPage;
  $('cvErr').hidden = true;
  updGoBtn();
  renderChips();
  if(reset) cvRender();
  const qs = new URLSearchParams({
    sort: cvSearch.sort,
    period: cvSearch.period,
    nsfw: String(!!cvSearch.nsfw),
    limit: '48',
  });
  if(cvSearch.q) qs.set('q', cvSearch.q);
  if(cvSearch.tag) qs.set('tag', cvSearch.tag);
  if(cvSearch.username) qs.set('username', cvSearch.username);
  for(const k of cvSearch.kind) qs.append('kind', k);
  for(const b of cvSearch.base) qs.append('base_model', b);
  if(!reset){
    if(cvSearch.nextCursor) qs.set('cursor', cvSearch.nextCursor);
    else if(cvSearch.nextPage) qs.set('page', String(cvSearch.nextPage));
  }
  try{
    const r = await fetch('/api/civitai/search?' + qs.toString());
    const j = await r.json();
    if(reqId !== cvSearch.reqId) return;
    if(!r.ok) throw new Error(j.detail || r.statusText);
    const got = j.items || [];
    if(reset) cvSearch.items = got;
    else {
      const seen = new Set(cvSearch.items.map(x => x.id));
      const before = cvSearch.items.length;
      for(const it of got) if(!seen.has(it.id)) cvSearch.items.push(it);
      // 空のページや重複だけのページが続くと、一覧が伸びないまま自動で読み続けてしまうので止める
      cvSearch.autoStop = cvSearch.items.length === before;
    }
    cvSearch.nextCursor = j.next_cursor || null;
    cvSearch.nextPage = j.next_page || null;
    // 送ったのと同じカーソル・ページが返ってきたら先はないものとする（同じ要求の繰り返しを防ぐ）
    if(!reset && cvSearch.nextCursor && cvSearch.nextCursor === sentCursor) cvSearch.nextCursor = null;
    if(!reset && !cvSearch.nextCursor && cvSearch.nextPage && cvSearch.nextPage === sentPage) cvSearch.nextPage = null;
    cvSearch.loaded = true;
    cvSearch.failed = false;
  }catch(e){
    if(reqId !== cvSearch.reqId) return;
    cvSearch.failed = true;   // 失敗したら自動では取り直さない（ボタンで取り直す）
    $('cvErr').textContent = e.message; $('cvErr').hidden = false;
  }finally{
    if(reqId === cvSearch.reqId){
      cvSearch.loading = false;
      updGoBtn();
      cvRender();
    }
  }
}
function cvSubmitInput(){
  const val = ($('cvUrl').value || '').trim();
  if(val && isDirectRef(val)){
    cvFetch(val);
    return;
  }
  cv.model = null;
  cvSearch.q = val;
  cvRunSearch(true);
}
// 外から Civitai のモデルを開く（URL か ID）。モデル管理のダウンロード画面を表示してから呼ぶ
export function cvOpen(ref){
  $('cvUrl').value = String(ref);
  return cvFetch(String(ref));
}
async function cvFetch(ref){
  const fromArg = ref !== undefined;
  ref = (ref ?? $('cvUrl').value).trim(); if(!ref || cv.busy) return;
  if(!cv.model){
    const cvm = $('dlv')?.querySelector('.cvm');
    if(cvm) cvSearch.scrollTop = cvm.scrollTop;
  }
  cv.busy = true; updGoBtn(); $('cvErr').hidden = true;
  try{
    const r = await fetch('/api/civitai/model?ref=' + encodeURIComponent(ref)); const j = await r.json();
    if(!r.ok) throw new Error(j.detail || r.statusText);
    cv.model = j;
    const hasVid = j.versions.some(v => v.id === j.version_id);
    const vid = hasVid ? j.version_id : j.versions[0]?.id;
    const isModelUrl = /^(?:https?:\/\/)?(?:www\.)?civitai\.(com|red|green)\/models\/\d+/i.test(ref);
    if(fromArg || !isModelUrl) $('cvUrl').value = civModelUrl(j.id, hasVid ? j.version_id : null, j.host, j.nsfw);
    cvPick(vid);
    const cvm = $('dlv')?.querySelector('.cvm');
    if(cvm) cvm.scrollTop = 0;
  }catch(e){ $('cvErr').textContent = e.message; $('cvErr').hidden = false; }
  finally{ cv.busy = false; updGoBtn(); cvRender(); }
}
function renderBrowse(B){
  if(cvSearch.loading && !cvSearch.items.length){
    const e = el('div', 'cvempty', t('downloads.searching'));
    B.append(e);
    return;
  }
  if(!cvSearch.items.length){
    const e = el('div', 'cvempty');
    e.innerHTML = '<div class="icon"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg></div>';
    e.append(el('div', null, cvSearch.loaded ? t('downloads.noResults') : t('downloads.searchOrUrlPlaceholder')));
    B.append(e);
    return;
  }
  const grid = el('div', 'cvlist');
  for(const it of cvSearch.items){
    const card = el('article', 'cvitem');
    card.onclick = () => cvFetch(String(it.id));
    const th = el('div', 'cvitem-th');
    if(it.thumb){
      const im = el('img'); im.loading = 'lazy'; im.alt = ''; im.src = it.thumb;
      th.classList.toggle('blur', !nsfwOk() && (isAdult(it.thumb_nsfw) || it.nsfw));
      th.append(im);
    } else {
      th.append(el('span', 'ph', t('downloads.noPreviewImages')));
    }
    const top = el('div', 'cvitem-top');
    const badges = el('div', 'cvitem-badges');
    if(it.type) badges.append(el('span', 'cvitem-badge ' + (it.kind || ''), (it.kind === 'lora' && /^(LoCon|DoRA)$/.test(it.type) ? it.type : KIND_SHORT[it.kind] || it.type)));
    if(it.base_model) badges.append(el('span', 'cvitem-badge', it.base_model));
    top.append(badges);
    if(it.installed) top.append(el('span', 'cvitem-inst', '✓ ' + t('downloads.installedBadge')));
    th.append(top);
    card.append(th);

    const body = el('div', 'cvitem-body');
    const nm = el('div', 'cvitem-name', it.name); nm.title = it.name;
    body.append(nm);
    const meta = el('div', 'cvitem-meta');
    if(it.creator){
      const cr = el('button', 'cvlink', it.creator);
      cr.type = 'button'; cr.title = t('downloads.searchByCreator');
      cr.onclick = ev => { ev.stopPropagation(); cvSearchByCreator(it.creator); };
      meta.append(cr);
    }
    const stats = el('span', 'num');
    if(it.stats?.downloadCount != null) stats.append(`↓${fmtCount(it.stats.downloadCount)}`);
    if(it.stats?.thumbsUpCount != null) stats.append(` 👍${fmtCount(it.stats.thumbsUpCount)}`);
    meta.append(stats);
    body.append(meta);
    card.append(body);
    grid.append(card);
  }
  B.append(grid);

  if(cvSearch.nextCursor || cvSearch.nextPage){
    const more = el('button', 'ghost cvmore', cvSearch.loading ? t('downloads.loadingMore') : t('downloads.loadMore'));
    more.type = 'button';
    more.disabled = cvSearch.loading;
    more.onclick = () => cvRunSearch(false);
    B.append(more);
    if(!cvSearch.loading && !cvSearch.failed && !cvSearch.autoStop){
      // 画面がまだ埋まっていなければすぐ反応して続けて読む。表示し直すたびに付け替える
      cvMoreObs = new IntersectionObserver(es => {
        if(es.some(e => e.isIntersecting) && !cvSearch.loading && !cv.model){ cvMoreObs?.disconnect(); cvRunSearch(false); }
      }, {root: $('dlv').querySelector('.cvm'), rootMargin: '0px 0px 800px 0px'});
      cvMoreObs.observe(more);
    }
  }
}
export function cvRender(){
  cvMoreObs?.disconnect(); cvMoreObs = null;
  const B = $('cvBody'); B.innerHTML = '';
  const hasModel = !!cv.model;
  $('cvBack').hidden = !hasModel;
  $('cvFilters').hidden = hasModel;
  $('dlv').classList.toggle('cvdetail', hasModel);
  cvArmBack();
  $('cvClear').hidden = hasModel || !($('cvUrl').value.trim() || cvSearch.q);
  // キーワード検索ではサーバーが全期間に固定するので、欄もそう見せて理由を出す（選んだ期間は覚えたまま）
  const lockPeriod = !!cvSearch.q;
  $('cvPeriod').disabled = lockPeriod;
  $('cvPeriod').value = lockPeriod ? 'AllTime' : cvSearch.period;
  $('cvPeriodWrap').title = lockPeriod ? t('downloads.periodLockedByQuery') : '';
  updGoBtn();
  renderChips();
  if(!hasModel){
    renderBrowse(B);
    return;
  }
  const m = cv.model, v = cvVer();
  // 見出し
  const head = el('div', 'cvhead'), ht = el('div');
  ht.append(el('h2', null, m.name));
  const sub = el('div', 'sub');
  sub.append(el('span', 'tbadge2 ' + (m.kind || 'none'), m.type || '?'));
  if(m.creator){
    const cr = el('button', 'cvlink', 'by ' + m.creator);
    cr.type = 'button'; cr.title = t('downloads.searchByCreator');
    cr.onclick = () => cvSearchByCreator(m.creator);
    sub.append(cr);
  }
  if(m.stats?.downloadCount != null) sub.append(el('span', 'num', `↓ ${m.stats.downloadCount.toLocaleString()}`));
  if(m.stats?.thumbsUpCount != null) sub.append(el('span', 'num', `👍 ${m.stats.thumbsUpCount.toLocaleString()}`));
  if(m.tags?.length){
    const tg = el('div', 'cvtags');
    for(const tag of m.tags.slice(0, 10)){
      const tb = el('button', 'cvtag', '#' + tag);
      tb.type = 'button'; tb.title = t('downloads.searchByTag');
      tb.onclick = () => cvSearchByTag(tag);
      tg.append(tb);
    }
    sub.append(tg);
  }
  ht.append(sub);
  const act = el('div', 'act'); const a = el('a'); a.target = '_blank'; a.rel = 'noopener'; a.href = civModelUrl(m.id, v?.id, m.host, m.nsfw);
  const ab = el('button', null, t('downloads.openCivitai')); ab.type = 'button'; a.append(ab); act.append(a);
  head.append(ht, act); B.append(head);
  // バージョン
  if(m.versions.length > 1){
    const vt = el('div', 'vtabs');
    for(const x of m.versions){ const b = el('button', x.id === v.id ? 'on' : '', x.name); b.type = 'button'; b.title = [x.base_model, fmtDate(x.published)].join(' · ');
      if(m.installed[x.id]) b.append(el('span', 'ok', '✓'));
      b.onclick = () => { cvPick(x.id); cvRender(); }; vt.append(b); }
    B.append(vt);
  }
  const grid = el('div', 'cvgrid');
  // 左：プレビュー＋説明（右カラムのトリガーワード量に押し出されないよう同じ左列に積む）
  const mainCol = el('div', 'cvmain');
  const pv = el('div', 'cvpv'), imgs = cvImgs(), big = el('div', 'big');
  const cur = imgs[cv.img];
  if(cur){
    const im = el('img'); im.src = cur.thumb.replace('/width=450/', '/width=1024/'); im.alt = '';
    big.classList.toggle('blur', !nsfwOk() && isAdult(cur.nsfw));
    im.onclick = () => { if(big.classList.contains('blur')){ big.classList.remove('blur'); return; }
      openLb(cur.url, {list: () => cvImgs().map(i => ({url: i.url})), move: (_h, i) => { cv.img = i; cvRender(); }}); };
    big.append(im);
    if(imgs.length > 1){
      big.append(el('span', 'cnt', `${cv.img + 1} / ${imgs.length}`));
      // 下のサムネイルや拡大を使わずに切り替えられるよう、左右に送りボタンを出す（端は反対側へ回る）
      for(const [cls, d, key] of [['l', -1, 'downloads.prevImage'], ['r', 1, 'downloads.nextImage']]){
        const nb = el('button', 'nav ' + cls, d < 0 ? '‹' : '›'); nb.type = 'button'; nb.title = t(key);
        nb.onclick = () => { cv.img = (cv.img + d + imgs.length) % imgs.length; cvRender(); };
        big.append(nb);
      }
    }
  } else big.append(el('span', 'ph', t('downloads.noPreviewImages')));
  pv.append(big);
  if(imgs.length > 1){
    const th = el('div', 'cvthumbs');
    imgs.forEach((x, i) => { const b = el('button', (i === cv.img ? 'on ' : '') + (!nsfwOk() && isAdult(x.nsfw) ? 'blur' : '')); b.type = 'button';
      const ti = el('img'); ti.loading = 'lazy'; ti.src = x.thumb.replace('/width=450/', '/width=120/'); b.append(ti); b.onclick = () => { cv.img = i; cvRender(); }; th.append(b); });
    pv.append(th);
  }
  mainCol.append(pv);
  const vDesc = (v?.description_html || v?.description || '').trim();
  const mDesc = (m.description_html || m.description || '').trim();
  if(vDesc || mDesc){
    const body = buildModelDescription({
      versionHtml: vDesc,
      modelHtml: mDesc,
      versionName: v?.name || '',
      nsfw: !!m.nsfw,
    });
    // 空の HTML だけの説明文では、見出しだけのカードを出さない
    if(body.childElementCount){
      const dd = el('div', 'cvcard cvdesc');
      dd.append(el('h3', null, t('downloads.description')), body);
      mainCol.append(dd);
    }
  }
  grid.append(mainCol);
  // 右：情報＋ダウンロード
  const side = el('div', 'cvside');
  const f = v?.files.find(x => x.id === cv.fileId) || v?.files[0];
  const info = el('div', 'cvcard'); info.append(el('h3', null, t('downloads.info')));
  const kv = el('dl', 'kv');
  for(const [k, val] of [[t('downloads.baseModel'), v?.base_model], [t('downloads.version'), v?.name], [t('downloads.published'), fmtDate(v?.published)], [t('downloads.size'), f ? fmtBytes(f.size_kb * 1024) : null],
                         [t('downloads.format'), f ? fileLbl(f) : null], ['SHA256', f?.sha256 ? f.sha256.slice(0, 16) + '…' : null]])
    if(val) kv.append(el('dt', null, k), el('dd', null, val));
  info.append(kv); side.append(info);

  const dc = el('div', 'cvcard'); dc.append(el('h3', null, t('downloads.downloads')));
  const inst = m.installed[v?.id];
  if(inst){ const ok = el('div', 'cvok'); ok.append('✓ ', el('span', null, t('downloads.installed') + inst.join(' / '))); dc.append(ok); }
  if(v?.early_access) dc.append(el('div', 'cvwarn', t('downloads.versionEarlyAccessCanT')));
  if(!m.kind){
    dc.append(el('div', 'cvwarn', t('downloads.hasNoDestinationFolderSo', {type: m.type})));
  } else if(v?.files.length){
    if(v.files.length > 1){
      const fs = el('div', 'f'); fs.append(el('label', null, t('downloads.file')));
      const sel = el('select'); for(const x of v.files) sel.add(new Option(`${['vae', 'te'].includes(x.kind) ? '[' + KIND_LBL[x.kind] + '] ' : ''}${x.name} (${fileLbl(x)} · ${fmtBytes(x.size_kb * 1024)})${x.primary ? ' ★' : ''}`, x.id));
      sel.value = cv.fileId; sel.onchange = () => { cvSetFile(v, v.files.find(x => x.id === +sel.value)); cvRender(); };
      fs.append(sel); dc.append(fs);
    }
    if(f && !f.scan_ok) dc.append(el('div', 'cvwarn', t('downloads.fileHasnTPassedCivitai')));
    // 保存先
    const pf = el('div', 'f'); pf.append(el('label', null, t('downloads.destination')));
    const seg = el('div', 'seg');
    for(const p of m.profiles){ const b = el('button', p.id === cv.profile ? 'on' : '', t('downloads.text', {label: p.label, kind_label: KIND_LBL[cvKind(f)] || m.kind_label})); b.type = 'button';
      b.onclick = () => { cv.profile = p.id; cv.sub = cvSubFor(v, f, p.id); cv.armed = false; cvRender(); }; seg.append(b); }
    pf.append(seg); dc.append(pf);
    const fk = cvKind(f), d = m.dirs[cv.profile]?.[fk] || {};
    if(fk === 'vae' || fk === 'te') dc.append(el('div', 'hint', t('downloads.bundledModelYouDonT', {fk: KIND_LBL[fk]})));
    const sf = el('div', 'f'); sf.append(el('label', null, t('common.folder')));
    const si = el('input'); si.value = cv.sub; si.placeholder = t('downloads.eGIllustriousCharacters'); si.spellcheck = false; si.setAttribute('list', 'cvSubs');
    const dlst = el('datalist'); dlst.id = 'cvSubs'; for(const s of d.subdirs || []) dlst.append(new Option(s, s));
    sf.append(si, dlst); dc.append(sf);
    const sg = ['ckpt', 'lora'].includes(fk) ? cvDest(v, cv.profile) : null;
    if(sg){
      const cands = Object.entries(sg.candidates || {});
      if(cands.length > 1){
        const cb = el('div', 'cvcands'); cb.append(el('span', null, t('downloads.category')));
        for(const [c, dir] of cands){ const b = el('button', si.value === dir ? 'on' : '', c); b.type = 'button'; b.title = dir;
          b.onclick = () => { cv.sub = dir; cv.armed = false; cvRender(); }; cb.append(b); }
        const nb = el('button', si.value === sg.subdir ? 'on' : '', t('common.noneParen')); nb.type = 'button'; nb.title = sg.subdir || t('downloads.topLevel');
        nb.onclick = () => { cv.sub = sg.subdir; cv.armed = false; cvRender(); }; cb.append(nb);
        dc.append(cb);
      }
      for(const n of sg.notes || []) dc.append(el('div', 'cvwarn', '⚠ ' + n));
      const why = [sg.base && t('downloads.base', {base: sg.base + (sg.sub ? ' / ' + sg.sub : '')}), sg.category && t('downloads.category2', {category: sg.category})].filter(Boolean).join(' · ');
      if(why) dc.append(el('div', 'hint', t('downloads.basedOn') + why));
    }
    const nf = el('div', 'f'); nf.append(el('label', null, t('downloads.fileName')));
    const ni = el('input'); ni.value = cv.name; ni.spellcheck = false; nf.append(ni); dc.append(nf);
    const dest = el('div', 'cvdest');
    // まだないフォルダなら、新しく作ることと近い既存のフォルダを出す（フォルダの一覧は 3 階層まで）
    const newBox = el('div', 'cvnew'); newBox.hidden = true;
    const segNorm = x => x.toLowerCase().replace(/s$/, '');
    const updNew = sub => {
      newBox.replaceChildren(); newBox.hidden = true;
      const segs = sub ? sub.split('\\') : [];
      if(!segs.length || segs.length > 3 || !d.ok || !['ckpt', 'lora'].includes(fk)) return;
      const have = d.subdirs || [];
      if(have.some(x => x.toLowerCase() === segs.join('/').toLowerCase())) return;
      newBox.hidden = false;
      newBox.append(el('div', 'cvwarn', '⚠ ' + t('downloads.newFolder')));
      const want = segs.map(segNorm);
      const near = have.map(x => { const ps = x.split('/').map(segNorm); return [x, want.filter(w => ps.includes(w)).length, Math.abs(ps.length - want.length)]; })
        .filter(x => x[1] > 0).sort((a, b) => b[1] - a[1] || a[2] - b[2]).slice(0, 4);
      if(!near.length) return;
      const cb = el('div', 'cvcands'); cb.append(el('span', null, t('downloads.nearFolders')));
      for(const [x] of near){ const b = el('button', '', x.replace(/\//g, '\\')); b.type = 'button';
        b.onclick = () => { cv.sub = x; cv.armed = false; cvRender(); }; cb.append(b); }
      newBox.append(cb);
    };
    const updDest = () => { const sub = si.value.trim().replace(/[\\/]+/g, '\\').replace(/^\\|\\$/g, ''); dest.innerHTML = '';
      dest.append((d.root || t('downloads.folderNotSet')).replace(/[\\/]+/g, '\\').replace(/\\$/, '') + '\\' + (sub ? sub + '\\' : ''), el('b', null, ni.value.trim() || '?'));
      updNew(sub); };
    si.oninput = () => { cv.sub = si.value; cv.armed = false; btn.classList.remove('armed'); btn.textContent = btnText(); updDest(); };
    ni.oninput = () => { cv.name = ni.value; cv.armed = false; btn.classList.remove('armed'); btn.textContent = btnText(); updDest(); };
    dc.append(dest, newBox);
    if(!d.root || !d.ok) dc.append(el('div', 'cvwarn', d.root ? t('downloads.folderNotFound', {root: d.root}) : t('downloads.setFolderSettingsModelsFolders')));
    if(!m.key_set) dc.append(el('div', 'hint', t('downloads.modelsRequireLoginNeedCivitai')));
    const btnText = () => cv.armed ? t('downloads.overwriteDownload') : inst ? t('downloads.downloadAgain') : t('downloads.downloads');
    const btn = el('button', 'go' + (cv.armed ? ' armed' : ''), btnText()); btn.type = 'button'; btn.disabled = !d.root || !f;
    btn.onclick = () => cvDownload(v, f, btn);
    updDest(); dc.append(btn);
  } else dc.append(el('div', 'cvwarn', t('downloads.versionHasNoFiles')));
  side.append(dc);
  if(v?.trained_words?.length){
    const twList = v.trained_words;
    const tw = el('div', 'cvcard cvtrig');
    const all = el('button', 'ghost', t('downloads.addAll')); all.type = 'button';
    all.onclick = () => addToPrompt(twList.join(', '));
    const h = el('h3', null, t('downloads.triggerWords')); h.append(all); tw.append(h);
    const twBody = el('div', 'cvtrig-body');
    const drawTriggers = () => {
      twBody.innerHTML = '';
      const canCollapse = twList.length > CV_TRIGGER_LIMIT;
      const collapsed = canCollapse && !cv.triggersOpen;
      tw.classList.toggle('open', !collapsed);
      const tags = el('div', 'tags');
      for(const w of (collapsed ? twList.slice(0, CV_TRIGGER_LIMIT) : twList)){
        const tx = el('span', 'tag', w);
        tx.title = t('downloads.clickAddPrompt');
        tx.onclick = () => addToPrompt(w);
        tags.append(tx);
      }
      twBody.append(tags);
      if(canCollapse){
        const tog = el('button', 'ghost cvtrig-more', collapsed
          ? t('studio.detail.showAllTriggers', { n: twList.length - CV_TRIGGER_LIMIT })
          : t('studio.detail.collapseTriggers'));
        tog.type = 'button';
        tog.onclick = () => { cv.triggersOpen = !cv.triggersOpen; drawTriggers(); };
        twBody.append(tog);
      }
    };
    drawTriggers();
    tw.append(twBody);
    side.append(tw);
  }
  grid.append(side); B.append(grid);
}
async function cvDownload(v, f, btn, forceOverwrite = false){
  btn.disabled = true;
  try{
    const r = await fetch('/api/downloads', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({
      version_id: v.id, file_id: f.id, profile: cv.profile, kind: cvKind(f), subdir: cv.sub.trim(), filename: cv.name.trim(), overwrite: forceOverwrite || cv.armed, host: cv.model?.host || null})});
    const j = await r.json();
    if(r.status === 409 && /もうあります/.test(j.detail || '') && !forceOverwrite){
      btn.disabled = false;
      const ok = await askConfirm({
        title: t('downloads.overwriteExistingFile'),
        message: t('downloads.overwriteExistingModelFileDownload', {detail: j.detail}),
        okLabel: t('downloads.overwriteDownload'),
      });
      if(ok) await cvDownload(v, f, btn, true);
      return;
    }
    if(!r.ok) throw new Error(j.detail || r.statusText);
    cv.armed = false; dlUpdate(j); toast(t('downloads.downloadStarted') + j.name, 2000);
  }catch(e){ toast(t('downloads.canTDownload') + e.message, 6000); }
  finally{ btn.disabled = false; }
}

// ダウンロード一覧（ハブから WebSocket で進捗が届く）
const DL_ST = {pending: [t('downloads.waiting'), 'run'], downloading: [t('downloads.downloading'), 'run'], verifying: [t('downloads.verifying'), 'run'], completed: [t('downloads.done'), 'ok'], failed: [t('downloads.failed'), 'ng'], cancelled: [t('downloads.cancel'), 'ng']};
const dlActive = tx => ['pending', 'downloading', 'verifying'].includes(tx.status);
export function dlUpdate(tx){
  const old = dl.tasks.find(x => x.id === tx.id);
  const justFinished = !!(old && old.status !== 'completed' && tx.status === 'completed');
  if(old) Object.assign(old, tx);
  else dl.tasks.unshift(tx);
  dlRender();
  if(justFinished) dlFinished(tx);
  else window.dispatchEvent(new CustomEvent('hub:dl-progress', { detail: tx }));
}
async function dlFinished(tx){
  const rr = tx.replace_result;
  if(rr){
    const parts = [];
    if(rr.old_deleted) parts.push(t('modelUpdate.toastOldDeleted'));
    const refCnt = (rr.refs_updated?.dict?.length || 0) + (rr.refs_updated?.presets?.length || 0) + (rr.refs_updated?.param_presets?.length || 0);
    if(refCnt > 0) parts.push(t('modelUpdate.toastRefsUpdated', { n: refCnt }));
    const isAddOnly = tx.replace_target?.delete_old === false && !rr.same_path;
    let msg = isAddOnly
      ? (parts.length
        ? t('modelUpdate.toastAddedDetail', { name: tx.name, detail: parts.join(' · ') })
        : t('modelUpdate.toastAdded', { name: tx.name }))
      : (parts.length
        ? t('modelUpdate.toastReplacedDetail', { name: tx.name, detail: parts.join(' · ') })
        : t('modelUpdate.toastReplaced', { name: tx.name }));
    if(rr.warnings?.length) msg = t('modelUpdate.toastWithWarning', { msg, warn: rr.warnings[0] });
    toast(msg, rr.warnings?.length ? 7000 : 4000);
    if(rr.refs_updated?.dict?.length) loadPrompts();
    if(rr.refs_updated?.presets?.length) loadPresets();
    if(rr.refs_updated?.param_presets?.length) loadParamPresets();
  } else {
    toast(t('downloads.downloaded') + tx.name, 3500);
  }
  if(tx.model_id){
    const hit = cvSearch.items.find(x => x.id === tx.model_id);
    if(hit) hit.installed = true;
  }
  if(cv.model && tx.version_id){ (cv.model.installed[tx.version_id] ||= []).push(tx.name); }
  if(!$('dlv').hidden) cvRender();
  if(tx.profile === appState.curProfile){
    if(tx.kind === 'ckpt') await loadCheckpoints();
    else if(tx.kind === 'lora') await loadLoras();
    else await loadComponents();
  }
  window.dispatchEvent(new CustomEvent('hub:models-changed', { detail: tx }));
  window.dispatchEvent(new CustomEvent('hub:dl-progress', { detail: tx }));
}
export function dlRender(){
  const n = dl.tasks.filter(dlActive).length;
  $('dlBadge').hidden = !n; $('dlBadge').textContent = n;
  const mb = $('mmDlBadge'); if(mb){ mb.hidden = !n; mb.textContent = n; }
  $('cvqCnt').textContent = dl.tasks.length ? (n ? t('downloads.active', {n}) : '') + t('downloads.text2', {n: dl.tasks.length}) : '';
  $('cvqClear').hidden = !dl.tasks.some(tx => !dlActive(tx));
  const L = $('cvqList'); L.innerHTML = '';
  if(!dl.tasks.length){ return; }
  for(const tx of dl.tasks){
    const [stTxt, stCls] = DL_ST[tx.status] || [tx.status, ''];
    const row = el('div', 'dli' + (tx.status === 'downloading' ? ' run' : tx.status === 'completed' ? ' done' : stCls === 'ng' ? ' fail' : '') + (tx.status === 'verifying' ? ' verifying' : ''));
    const th = el('img', 'th'); th.alt = ''; if(tx.preview){ th.src = tx.preview.replace(/\/width=\d+\//, '/width=120/'); th.loading = 'lazy'; }
    if(tx.nsfw){ th.dataset.nsfw = '1'; th.classList.toggle('blur', !nsfwOk()); }
    row.append(th);
    const body = el('div');
    const top = el('div', 't'); const nm = el('b', null, tx.model_name || tx.name); nm.title = t('downloads.openModel'); nm.onclick = () => { setMode('dl'); cvFetch(civModelUrl(tx.model_id, tx.version_id, tx.host, tx.nsfw)); };
    top.append(nm);
    if(tx.status === 'completed'){ const o = el('button', 'ghost', '📂'); o.type = 'button'; o.title = t('downloads.showExplorer'); o.onclick = () => fetch(`/api/downloads/${tx.id}/reveal`, {method: 'POST'}).then(r => { if(!r.ok) toast(t('downloads.fileNotFound')); }); top.append(o); }
    if(['failed', 'cancelled'].includes(tx.status)){ const rt = el('button', 'ghost', '↻'); rt.type = 'button'; rt.title = t('downloads.retry'); rt.onclick = () => fetch(`/api/downloads/${tx.id}/retry`, {method: 'POST'}).then(r => { if(!r.ok) toast(t('downloads.canTRetryOpenModel'), 4000); }); top.append(rt); }
    const x = el('button', 'ghost', '×'); x.type = 'button'; x.title = dlActive(tx) ? t('downloads.cancel') : t('downloads.removeListFileKept');
    x.onclick = () => fetch(`/api/downloads/${tx.id}`, {method: 'DELETE'}); top.append(x);
    body.append(top);
    const s = el('div', 's'); s.append(`${tx.version_name || ''} · ${(tx.profile || '').toUpperCase()} ${tx.kind === 'ckpt' ? t('downloads.checkpoints') : tx.kind === 'lora' ? 'LoRA' : 'VAE'} · `, el('code', null, tx.name)); s.title = tx.dest; body.append(s);
    const pct = tx.status === 'completed' ? 100 : tx.total ? Math.min(100, Math.round(tx.done / tx.total * 100)) : 0;
    const bar = el('div', 'bar2'), bi = el('i'); bi.style.width = (tx.status === 'verifying' ? 100 : pct) + '%'; bar.append(bi); body.append(bar);
    const p = el('div', 'p');
    p.append(el('span', null, tx.status === 'downloading' ? `${fmtBytes(tx.done)} / ${fmtBytes(tx.total)}` : fmtBytes(tx.total)));
    if(tx.status === 'downloading' && tx.speed){ p.append(el('span', null, `${fmtBytes(tx.speed)}/s`)); if(tx.total) p.append(el('span', null, t('downloads.sLeft', {s: Math.max(0, Math.round((tx.total - tx.done) / tx.speed))}))); }
    p.append(el('span', 'st ' + stCls, tx.status === 'downloading' ? `${pct}%` : stTxt)); body.append(p);
    if(tx.error) body.append(el('div', 'err', tx.error));
    if(tx.warning) body.append(el('div', 'cvwarn', '⚠ ' + tx.warning));
    row.append(body); L.append(row);
  }
}

// チェックで複数選ぶメニュー（<details class="cvms">）。何も選ばなければ「すべて」。
// いくつも続けてチェックできるよう、検索はチェックのたびではなく、メニューを閉じたときに 1 回だけする（選び直していなければしない）
function msInit(id, key){
  const d = $(id), sum = d.querySelector('summary');
  const boxes = [...d.querySelectorAll('input[type=checkbox]')];
  for(const b of boxes) b.checked = cvSearch[key].includes(b.value);
  const sync = () => {
    const on = boxes.filter(b => b.checked);
    const names = on.map(b => b.parentElement.textContent.trim()).join(', ');
    sum.querySelector('.all').hidden = on.length > 0;
    sum.querySelector('.sel').textContent = names;
    sum.title = names;
    d.classList.toggle('on', on.length > 0);
  };
  sync();
  d.addEventListener('change', () => {
    cvSearch[key] = boxes.filter(b => b.checked).map(b => b.value);
    store.set('cv:' + key, cvSearch[key]);
    sync();
    cvSearch.msDirty = true;
  });
  d.addEventListener('toggle', () => {
    if(d.open || !cvSearch.msDirty) return;   // 閉じる前にほかの操作で検索していれば、もう検索しない
    if(cv.model || cv.busy){ cvSearch.msDirty = false; cvSearch.loaded = false; return; }   // モデルの詳細を開いた・開いている途中なら、一覧に戻ったときに検索する
    cvRunSearch(true);
  });
}

export function initDownloads() {
  msInit('cvKind', 'kind');
  msInit('cvBase', 'base');
  // 開いたメニューは外を押すか Esc で閉じる
  document.addEventListener('click', e => { for(const d of document.querySelectorAll('.cvms[open]')) if(!d.contains(e.target)) d.open = false; });
  document.addEventListener('keydown', e => { if(e.key === 'Escape') for(const d of document.querySelectorAll('.cvms[open]')) d.open = false; });
  $('cvSort').value = cvSearch.sort;
  $('cvPeriod').value = cvSearch.period;
  $('cvNsfw').checked = !!cvSearch.nsfw;

  $('cvGo').onclick = () => cvSubmitInput();
  $('cvBack').onclick = () => cvBackToList();
  window.addEventListener('popstate', cvOnPopState);
  $('cvUrl').addEventListener('input', () => {
    updGoBtn();
    $('cvClear').hidden = !!cv.model || !($('cvUrl').value.trim() || cvSearch.q);
  });
  $('cvUrl').addEventListener('keydown', e => { if(e.key === 'Enter'){ e.preventDefault(); cvSubmitInput(); } });
  $('cvUrl').addEventListener('paste', () => setTimeout(() => { if(/civitai\.(com|red|green)\/models\/\d+/i.test($('cvUrl').value)) cvFetch(); }, 0));
  $('cvClear').onclick = () => {
    cv.model = null;
    cvSearch.q = '';
    $('cvUrl').value = '';
    $('cvErr').hidden = true;
    cvRunSearch(true);
    $('cvUrl').focus();
  };
  $('cvSort').onchange = () => { cvSearch.sort = $('cvSort').value; store.set('cv:sort', cvSearch.sort); cvRunSearch(true); };
  $('cvPeriod').onchange = () => { cvSearch.period = $('cvPeriod').value; store.set('cv:period', cvSearch.period); cvRunSearch(true); };
  $('cvNsfw').onchange = () => { cvSearch.nsfw = $('cvNsfw').checked; store.set('cv:nsfw', cvSearch.nsfw); cvRunSearch(true); };
  $('cvRefresh').onclick = () => cvRunSearch(true);
  $('cvqClear').onclick = () => fetch('/api/downloads/clear', {method: 'POST'});
  fetch('/api/downloads').then(r => r.json()).then(j => { dl.tasks = j.tasks || []; dlRender(); window.dispatchEvent(new CustomEvent('hub:dl-progress')); }).catch(() => {});
}
