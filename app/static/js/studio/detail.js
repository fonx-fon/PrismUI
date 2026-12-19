import { t } from '../core/i18n.js';
import { $, el, store, toast } from '../core/dom.js';
import { renderRichHtml } from '../core/richhtml.js';
import { A1111_SAMPLER, A1111_SAMPLER_REV, A1111_SCHED, A1111_SCHED_REV, appState } from '../core/state.js';
import { syncPromptHl } from '../prompt/highlight.js';
import { sheetByStem } from '../prompt/prompts-core.js';
import { applyForm, save } from './form.js';
import { restoreHiresParams } from './hires.js';
import { restoreSpectrumParams } from './spectrum.js';
import { openPpSave } from './param-presets.js';
import { LORA_RE, browsers, clipSkipUsable, fixLoraNames, parseClipSkip, loraTags, markCkpt, renderChips, setSubPane, stemOf, toggleLora } from './models.js';
import { openLb } from './stage.js';
import { cv, cvRender } from '../views/downloads.js';
import { checkModelUpdate, mountUpdateBox, openReplaceDialog } from '../views/model-update.js';
import { createSheet, sheetDefaultName } from './lorasheet.js';

// ---------- モデル詳細（概要・説明文・サンプル・LoRA シート・学習情報） ----------
const civHost = (host, nsfw) => host === 'civitai.red' ? 'civitai.red' : nsfw ? 'civitai.red' : (host === 'civitai.green' ? 'civitai.green' : 'civitai.com');
export const civModelUrl = (mid, vid, host, nsfw) => `https://${civHost(host, nsfw)}/models/${mid}` + (vid ? `?modelVersionId=${vid}` : '');
const TRIGGER_COLLAPSE_LIMIT = 14;
const TAG_PAGE_SIZE = 120;

let det = null;
let thumbBust = 0;

const fmtBytes = b => !b ? '' : b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(b >= 1e8 ? 0 : 1) + ' MB' : (b / 1e3).toFixed(0) + ' KB';

export function addToPrompt(text){
  const ta = $('pos'), v = ta.value.replace(/\s+$/, '');
  ta.value = v + (v && !/,$/.test(v) ? ', ' : (v ? ' ' : '')) + text; renderChips(); syncPromptHl(); save(); browsers.lora.mark(); toast(t('studio.detail.added') + text, 1200);
}
const canAddPrompt = cur => !cur?.refOnly && (!cur?.profile || cur.profile === appState.curProfile);
const copyDetailText = text => navigator.clipboard.writeText(text).then(() => toast(t('studio.detail.copied'), 1200));
function tagList(words, withCount){
  const box = el('div', 'tags');
  const addOk = canAddPrompt(det);
  for(const w of words){ const [tx, n] = withCount ? w : [w];
    const b = el('span', 'tag', tx); if(n) b.append(el('small', null, String(n)));
    if(!addOk) b.title = t('studio.detail.clickToCopy');
    b.onclick = () => canAddPrompt(det) ? addToPrompt(tx) : copyDetailText(tx); box.append(b); }
  return box;
}
function thumbUrlOf(cur){
  if(!cur?.it?.preview) return '';
  return `/api/thumb/${cur.kind}/` + cur.it.preview.split('/').map(encodeURIComponent).join('/') + '?profile=' + encodeURIComponent(cur.profile) + (thumbBust ? '&v=' + thumbBust : '');
}
function hasDescContent(cur){
  const inf = cur?.info || {};
  return Boolean((cur?.memo || '').trim() || (inf.version_description_html || inf.version_description || '').trim() || (inf.description_html || inf.description || '').trim());
}
function trainingKvRows(cur){
  const tr = cur?.training || {};
  return [
    [t('studio.detail.baseModel'), cur?.info?.base_model],
    [t('studio.detail.trainedOn'), tr.sd_model_name],
    [t('studio.detail.baseFamily'), tr.base_model_version],
    [t('studio.detail.resolution'), tr.resolution],
    [t('studio.detail.epochs'), tr.epochs],
    [t('studio.detail.trainingImages'), tr.images],
    ['dim / alpha', tr.network_dim ? `${tr.network_dim} / ${tr.network_alpha ?? '-'}` : null],
  ].filter(([, v]) => v);
}
function richOpts(nsfw, allowAddPrompt = true){
  return {
    nsfw: !!nsfw,
    blurNsfw: !nsfwOk(),
    copyLabel: t('common.copy'),
    addPromptLabel: t('studio.detail.addPromptShort'),
    onCopy: copyDetailText,
    onAddPrompt: allowAddPrompt ? text => addToPrompt(text) : null,
  };
}

// 説明文ブロック（モデル詳細ダイアログ・Civitai ダウンロード詳細共通）
export function buildModelDescription({ memo = '', versionHtml = '', modelHtml = '', versionName = '', nsfw = false, allowAddPrompt = true } = {}){
  const wrap = el('div', 'det-desc-stack');
  const memoTx = String(memo || '').trim();
  if(memoTx){
    const mc = el('div', 'det-memo-box');
    mc.append(el('span', 'det-memo-lbl', t('studio.detail.myMemo')), el('div', 'det-memo-tx', memoTx));
    wrap.append(mc);
  }
  const vRaw = String(versionHtml || '').trim();
  const mRaw = String(modelHtml || '').trim();
  const opts = richOpts(nsfw, allowAddPrompt);
  // 空の段落（<p></p> など）や除外タグだけの説明文は、描画しても中身がないので枠ごと出さない
  const render = raw => {
    if(!raw) return null;
    const frag = renderRichHtml(raw, opts);
    return frag.textContent.trim() || frag.querySelector('img, hr, table') ? frag : null;
  };
  const vFrag = render(vRaw);
  // バージョン説明とモデル説明が同一文のときは重複表示しない
  const mFrag = mRaw !== vRaw ? render(mRaw) : null;

  if(vFrag){
    const vc = el('section', 'det-vdesc');
    const vh = el('div', 'det-vdesc-h');
    vh.append(el('span', 'det-vdesc-badge', t('studio.detail.versionNotes')));
    if(versionName) vh.append(el('span', 'det-vdesc-ver', versionName));
    const vb = el('div', 'rh');
    vb.append(vFrag);
    vc.append(vh, vb);
    wrap.append(vc);
  }
  if(mFrag){
    const mc = el('section', 'det-mdesc');
    if(vFrag) mc.append(el('h3', 'det-sec-h', t('studio.detail.modelDescription')));
    const mb = el('div', 'rh');
    mb.append(mFrag);
    mc.append(mb);
    wrap.append(mc);
  }
  return wrap;
}

// 説明文ブロック（概要タブ左カラム・LoRA シート参照ドロワー共通）
function buildDescriptionNodes(cur){
  const inf = cur.info || {};
  return buildModelDescription({
    memo: cur.memo,
    versionHtml: inf.version_description_html || inf.version_description,
    modelHtml: inf.description_html || inf.description,
    versionName: inf.version_name,
    nsfw: !!inf.nsfw,
    allowAddPrompt: canAddPrompt(cur),
  });
}

function renderHeaderThumb(cur){
  const btn = $('dThumb');
  const src = thumbUrlOf(cur);
  btn.innerHTML = '';
  btn.hidden = !src;
  btn.classList.remove('blur');
  delete btn.dataset.nsfw;
  if(!src) return;
  const im = el('img');
  im.alt = '';
  im.src = src;
  btn.append(im);
  if(cur.info?.nsfw){
    btn.dataset.nsfw = '1';
    btn.classList.toggle('blur', !nsfwOk());
  }
  btn.onclick = () => {
    if(btn.classList.contains('blur')){ btn.classList.remove('blur'); return; }
    openLb(src);
  };
}

function renderTriggers(cur){
  const bar = $('dTriggers');
  const tw = cur.info?.trained_words || [];
  bar.innerHTML = '';
  bar.hidden = !tw.length;
  if(!tw.length) return;

  bar.append(el('span', 'det-trig-lbl', t('studio.detail.triggerWords')));
  const listWrap = el('div', 'det-trig-tags');
  const collapsed = !cur.triggersOpen && tw.length > TRIGGER_COLLAPSE_LIMIT;
  const shown = collapsed ? tw.slice(0, TRIGGER_COLLAPSE_LIMIT) : tw;
  listWrap.append(tagList(shown));
  if(tw.length > TRIGGER_COLLAPSE_LIMIT){
    const tog = el('button', 'ghost det-trig-more', collapsed
      ? t('studio.detail.showAllTriggers', { n: tw.length - TRIGGER_COLLAPSE_LIMIT })
      : t('studio.detail.collapseTriggers'));
    tog.type = 'button';
    tog.onclick = () => { cur.triggersOpen = !cur.triggersOpen; renderTriggers(cur); };
    listWrap.append(tog);
  }
  bar.append(listWrap);

  if(canAddPrompt(cur)){
    const all = el('button', 'ghost det-trig-all', t('studio.detail.addAll'));
    all.type = 'button';
    all.onclick = () => addToPrompt(tw.join(', '));
    bar.append(all);
  }
}

function updateTabChrome(cur){
  const tabs = $('dTabs');
  for(const b of tabs.querySelectorAll('button[data-g]')){
    const on = b.dataset.g === cur.gtab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  }
  // サンプル件数バッジ
  const sBtn = $('dSamplesTab');
  sBtn.replaceChildren(t('dialogs.authorSSamples'));
  if(cur.samples?.images?.length){
    sBtn.append(el('small', 'det-tcnt', String(cur.samples.images.length)));
  }
  // LoRA シートの保存済み名バッジ
  const shBtn = $('dSheetTab');
  shBtn.replaceChildren(t('dialogs.charaSheet'));
  if(cur.kind === 'lora'){
    const hit = sheetByStem(stemOf(cur.it.name), cur.profile);
    if(hit?.name) shBtn.append(el('small', 'det-tcnt det-tsheet', '%' + hit.name));
  }
  // 学習・詳細のタグ件数バッジ
  const tBtn = $('dTechTab');
  tBtn.replaceChildren(t('dialogs.trainingDetails'));
  if(cur.training?.tags?.length){
    tBtn.append(el('small', 'det-tcnt', String(cur.training.tags.length)));
  }
  // LoRA シートタブ時のみ右端に「説明文を横に開く」ボタンを表示
  tabs.querySelector('.det-sheet-reftog')?.remove();
  if(cur.gtab === 'sheet' && hasDescContent(cur)){
    const rb = el('button', 'det-sheet-reftog' + (cur.sheetShowDesc ? ' on' : ''),
      cur.sheetShowDesc ? t('studio.detail.hideRefDesc') : t('studio.detail.showRefDesc'));
    rb.type = 'button';
    rb.onclick = () => {
      cur.sheetShowDesc = !cur.sheetShowDesc;
      updateTabChrome(cur);
      renderSheet(cur);
    };
    tabs.append(rb);
  }
}

function setTab(cur, nextTab, { user = false } = {}){
  if(det !== cur) return;
  if(nextTab === 'sheet' && (cur.kind !== 'lora' || cur.hideSheet)) nextTab = 'overview';
  if(user) cur.tabPicked = true;
  cur.gtab = nextTab;
  cur.oneImg = null;
  // ギャラリー初回取得に失敗したあと別タブから戻ったときに再試行できるようにする
  if(nextTab === 'gallery' && !cur.galleryLoaded && !cur.galleryPromise) cur.galleryError = null;
  updateTabChrome(cur);
  renderMain(cur);
}

async function loadUpdatePill(cur){
  const pill = $('dUpdPill');
  pill.hidden = true;
  pill.className = 'det-upd-pill';
  if(!cur.info?.model_id) return;
  const target = { kind: cur.kind, rel: cur.it.name, profile: cur.profile };
  try{
    const d = await checkModelUpdate(target);
    if(det !== cur || !$('det').open) return;
    if(d.status === 'update_available'){
      pill.textContent = t('modelUpdate.updateAvailable');
      pill.className = 'det-upd-pill acc';
      pill.title = t('modelUpdate.updateReplace');
      pill.onclick = () => openReplaceDialog(d, target);
      pill.hidden = false;
    }else if(d.status === 'file_replaced'){
      pill.textContent = t('modelUpdate.fileReplaced');
      pill.className = 'det-upd-pill warn';
      pill.title = t('modelUpdate.redownloadReplace');
      pill.onclick = () => openReplaceDialog(d, target);
      pill.hidden = false;
    }
  }catch{
    // ヘッダーの自動確認失敗は静かに無視（学習・詳細タブ側で詳細表示＆再試行できる）
  }
}

export async function openDetail(kind, it, opts = {}){
  const info0 = it.info || {};
  const curDet = {
    kind,
    it,
    profile: opts.profile || appState.curProfile,
    hideSheet: !!opts.hideSheet,
    refOnly: !!opts.refOnly,
    gtab: opts.tab || 'overview',
    tabPicked: !!opts.tab,
    info: info0,
    training: {},
    memo: '',
    size: 0,
    totalSize: 0,
    sidecars: [],
    samplesPromise: null,
    samples: null,
    galleryPromise: null,
    galleryError: null,
    galleryImages: [],
    galleryNext: null,
    galleryLoaded: false,
    oneImg: null,
    tagFilter: '',
    tagLimit: TAG_PAGE_SIZE,
    triggersOpen: false,
    sheetShowDesc: false,
    sheet: null,
    detailLoaded: false,
  };
  det = curDet;
  const hasSheet = kind === 'lora' && !curDet.hideSheet;
  $('dSheetTab').hidden = !hasSheet;
  if(curDet.gtab === 'sheet' && !hasSheet) curDet.gtab = 'overview';

  const setHeadText = inf => {
    const title = inf?.model_name || stemOf(it.name);
    const sub = [inf?.version_name, inf?.base_model, it.name].filter(Boolean).join(' · ');
    $('dTitle').textContent = title;
    $('dTitle').title = title;
    $('dSub').textContent = sub;
    $('dSub').title = sub;
  };
  setHeadText(info0);
  const setDLink = inf => {
    $('dLink').hidden = !inf?.model_id;
    if(inf?.model_id) $('dLink').href = civModelUrl(inf.model_id, inf.version_id, inf.host, inf.nsfw);
  };
  setDLink(info0);
  const allowAdd = canAddPrompt(curDet);
  const updUse = () => { $('dUse').textContent = kind === 'lora' ? (loraTags()[stemOf(it.name).toLowerCase()] !== undefined ? t('studio.detail.removePrompt') : t('studio.detail.addPrompt')) : t('studio.detail.useModel'); };
  $('dUse').hidden = !allowAdd;
  $('dUse').onclick = () => { kind === 'lora' ? toggleLora(it.name) : browsers.ckpt.click(it); updUse(); };
  if(allowAdd) updUse();
  $('dRec').hidden = kind !== 'ckpt' || !allowAdd;
  $('dRec').onclick = () => {
    const vid = (det.info || info0).version_id;
    $('det').close();
    openPpSave($('ppSave'), {model: vid ? {name: it.name, version_id: vid} : {name: it.name}});
  };

  renderHeaderThumb(curDet);
  $('dUpdPill').hidden = true;
  renderTriggers(curDet);
  updateTabChrome(curDet);
  const M = $('dMain');
  M.className = 'det-main';
  M.replaceChildren(el('div', 'det-msg', t('common.loading')));
  $('det').showModal();

  let d;
  try{
    d = await (await fetch(`/api/model-detail/${kind}/` + it.name.split('/').map(encodeURIComponent).join('/') + '?profile=' + encodeURIComponent(curDet.profile))).json();
  }catch{
    d = {info: info0, training: {}, memo: ''};
  }
  if(det !== curDet || !$('det').open) return;

  curDet.info = d.info || info0;
  curDet.training = d.training || {};
  curDet.memo = d.memo || '';
  curDet.size = d.size || 0;
  curDet.totalSize = d.total_size || 0;
  curDet.sidecars = d.sidecars || [];
  curDet.detailLoaded = true;

  setHeadText(curDet.info);
  setDLink(curDet.info);
  renderHeaderThumb(curDet);
  renderTriggers(curDet);
  loadUpdatePill(curDet);

  // 初期タブの自動判定（ユーザー指定・クリックが無い場合のみ）
  if(!curDet.tabPicked){
    if(hasDescContent(curDet)) curDet.gtab = 'overview';
    else if(curDet.info?.version_id) curDet.gtab = 'samples';
    else if(curDet.training?.tags?.length || trainingKvRows(curDet).length) curDet.gtab = 'tech';
    else curDet.gtab = 'overview';
  }
  updateTabChrome(curDet);
  renderMain(curDet);
}

// 成人向けの画像をぼかすか（設定画面で一律に切り替え）
export const nsfwOk = () => store.get('civNsfw', false);
export function applyNsfw(){
  const main = $('dMain');
  if(main){
    for(const g of main.querySelectorAll('.gi')) g.classList.toggle('blur', !nsfwOk() && g.dataset.adult === '1');
  }
  for(const e of document.querySelectorAll('[data-nsfw="1"]')) e.classList.toggle('blur', !nsfwOk());
  if(typeof cv !== 'undefined') cvRender();
}
export const isAdult = n => typeof n === 'number' ? n >= 4 : /mature|x/i.test(String(n || ''));
const civThumb = u => (u || '').replace(/\/(width=\d+|original=true)\//, '/width=400/');

function makeSampleCard(im, cur){
  const g = el('div', 'gi');
  g.dataset.adult = isAdult(im.nsfw) ? '1' : '';
  g.classList.toggle('blur', !nsfwOk() && g.dataset.adult === '1');
  const i = el('img');
  i.loading = 'lazy';
  i.src = civThumb(im.url);
  g.append(i);
  if(!Object.keys(im.meta || {}).length) g.append(el('span', 'nm', t('studio.detail.noParameters')));
  g.onclick = () => showOne(im, cur);
  return g;
}

function ensureSamples(cur){
  const vid = cur.info?.version_id;
  if(!vid) return Promise.resolve({ images: [], noVid: true });
  if(cur.samples) return Promise.resolve(cur.samples);
  if(cur.samplesPromise) return cur.samplesPromise;
  cur.samplesPromise = (async () => {
    try{
      const r = await fetch(`/api/civitai/samples/${vid}`);
      const j = await r.json();
      if(!r.ok) throw new Error(j.detail || r.statusText);
      cur.samples = { images: j.images || [], error: null };
    }catch(e){
      cur.samples = { images: [], error: e.message };
    }
    if(det === cur && $('det').open) updateTabChrome(cur);
    return cur.samples;
  })();
  return cur.samplesPromise;
}

function renderMain(cur){
  if(!cur.detailLoaded && cur.gtab !== 'sheet'){
    const M = $('dMain');
    M.className = 'det-main';
    M.replaceChildren(el('div', 'det-msg', t('common.loading')));
    return;
  }
  if(cur.oneImg){
    showOne(cur.oneImg, cur);
    return;
  }
  if(cur.gtab === 'overview') renderOverview(cur);
  else if(cur.gtab === 'samples') renderSamplesTab(cur);
  else if(cur.gtab === 'gallery') renderGalleryTab(cur);
  else if(cur.gtab === 'sheet') renderSheet(cur);
  else renderTech(cur);
}

// ---------- 概要タブ（左: 説明文 58% / 右: サンプル 42%） ----------
async function renderOverview(cur){
  const M = $('dMain');
  M.className = 'det-main det-ov';
  M.innerHTML = '';

  const left = el('div', 'det-ov-desc');
  if(hasDescContent(cur)){
    left.append(buildDescriptionNodes(cur));
  }else{
    const noInfo = !(cur.info?.trained_words?.length) && !(cur.training?.tags?.length) && !trainingKvRows(cur).length && !cur.info?.model_id;
    left.append(el('div', 'det-empty', noInfo ? t('studio.detail.noInfoFileCmInfo') : t('studio.detail.noDescription')));
  }
  // 学習タグ・学習時情報があるときは奥タブへの控えめな導線を添える
  const hasTech = !!(cur.training?.tags?.length || trainingKvRows(cur).length || cur.info?.tags?.length);
  if(hasTech){
    const foot = el('div', 'det-ov-foot');
    const goTech = el('button', 'ghost', t('studio.detail.openTrainingDetails'));
    goTech.type = 'button';
    goTech.onclick = () => setTab(cur, 'tech', { user: true });
    foot.append(goTech);
    left.append(foot);
  }

  const right = el('aside', 'det-ov-side');
  const vid = cur.info?.version_id;
  if(vid){
    const sh = el('div', 'det-ov-sh');
    sh.append(el('h3', null, t('dialogs.authorSSamples')));
    const allBtn = el('button', 'ghost', t('studio.detail.viewAllSamples'));
    allBtn.type = 'button';
    allBtn.onclick = () => setTab(cur, 'samples', { user: true });
    sh.append(allBtn);
    right.append(sh);
    const body = el('div', 'det-ov-sbody');
    body.append(el('div', 'det-msg', t('common.loading')));
    right.append(body);
    M.append(left, right);

    const res = await ensureSamples(cur);
    if(det !== cur || cur.gtab !== 'overview' || cur.oneImg || !$('det').open) return;
    body.innerHTML = '';
    if(res.error){
      body.append(el('div', 'det-msg', t('studio.detail.couldnTFetch') + res.error));
    }else if(!res.images.length){
      body.append(el('div', 'det-msg', t('studio.detail.noImages')));
    }else{
      const grid = el('div', 'det-ov-grid');
      for(const im of res.images.slice(0, 8)) grid.append(makeSampleCard(im, cur));
      body.append(grid);
      if(res.images.length > 8){
        const more = el('button', 'ghost det-ov-more', t('studio.detail.viewAllSamplesCount', { n: res.images.length }));
        more.type = 'button';
        more.onclick = () => setTab(cur, 'samples', { user: true });
        body.append(more);
      }
    }
  }else{
    // Civitai ID がないローカルモデルはプレビュー画像を右ペインに出す
    const src = thumbUrlOf(cur);
    if(src){
      const sh = el('div', 'det-ov-sh');
      sh.append(el('h3', null, t('studio.detail.localPreview')));
      right.append(sh);
      const pv = el('img', 'det-ov-pv');
      pv.src = src;
      pv.alt = '';
      if(cur.info?.nsfw){ pv.dataset.nsfw = '1'; pv.classList.toggle('blur', !nsfwOk()); }
      pv.onclick = () => { if(pv.classList.contains('blur')){ pv.classList.remove('blur'); return; } openLb(src); };
      right.append(pv);
    }else{
      right.append(el('div', 'det-msg', t('studio.detail.cannotFetchSampleImagesBecause')));
    }
    M.append(left, right);
  }
}

// ---------- 作者のサンプルタブ（全幅） ----------
async function renderSamplesTab(cur){
  const M = $('dMain');
  const vid = cur.info?.version_id;
  M.className = 'det-main gal';
  if(!vid){
    M.replaceChildren(el('div', 'msg', t('studio.detail.cannotFetchSampleImagesBecause')));
    return;
  }
  M.replaceChildren(el('div', 'msg', t('common.loading')));
  const res = await ensureSamples(cur);
  if(det !== cur || cur.gtab !== 'samples' || cur.oneImg || !$('det').open) return;
  M.innerHTML = '';
  if(res.error){ M.append(el('div', 'msg', t('studio.detail.couldnTFetch') + res.error)); return; }
  if(!res.images.length){ M.append(el('div', 'msg', t('studio.detail.noImages'))); return; }
  for(const im of res.images) M.append(makeSampleCard(im, cur));
}

// ---------- ギャラリータブ（全幅・Promise 共有＆キャッシュ再描画） ----------
function fetchGalleryPage(cur){
  const vid = cur.info?.version_id;
  if(!vid) return Promise.resolve();
  if(cur.galleryPromise) return cur.galleryPromise;
  cur.galleryError = null;
  const cursor = cur.galleryNext;
  cur.galleryPromise = (async () => {
    try{
      const url = `/api/civitai/gallery/${vid}` + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : '');
      const r = await fetch(url);
      const j = await r.json();
      if(!r.ok) throw new Error(j.detail || r.statusText);
      cur.galleryLoaded = true;
      cur.galleryImages.push(...(j.images || []));
      cur.galleryNext = j.next || null;
    }catch(e){
      cur.galleryError = e.message;
    }finally{
      cur.galleryPromise = null;
      if(det === cur && cur.gtab === 'gallery' && !cur.oneImg && $('det').open){
        renderGalleryTab(cur);
      }
    }
  })();
  return cur.galleryPromise;
}

function renderGalleryTab(cur, loadMore = false){
  const M = $('dMain');
  const vid = cur.info?.version_id;
  M.className = 'det-main gal';
  if(!vid){
    M.replaceChildren(el('div', 'msg', t('studio.detail.cannotFetchSampleImagesBecause')));
    return;
  }
  if(loadMore && cur.galleryNext && !cur.galleryPromise){
    fetchGalleryPage(cur);
  }else if(!cur.galleryLoaded && !cur.galleryPromise && !cur.galleryError){
    fetchGalleryPage(cur);
  }
  M.innerHTML = '';
  for(const im of cur.galleryImages) M.append(makeSampleCard(im, cur));
  if(cur.galleryPromise){
    M.append(el('div', 'msg', t('common.loading')));
    return;
  }
  if(cur.galleryError){
    M.append(el('div', 'msg', t('studio.detail.couldnTFetch') + cur.galleryError));
    const retry = el('button', 'more', t('downloads.retry'));
    retry.type = 'button';
    retry.onclick = () => { fetchGalleryPage(cur); renderGalleryTab(cur); };
    M.append(retry);
    return;
  }
  if(!cur.galleryImages.length){
    M.append(el('div', 'msg', t('studio.detail.noImages')));
    return;
  }
  if(cur.galleryNext){
    const m = el('button', 'more', t('studio.detail.loadMore'));
    m.type = 'button';
    m.onclick = () => renderGalleryTab(cur, true);
    M.append(m);
  }
}

// ---------- LoRA シートタブ（全幅＋説明文参照ドロワー） ----------
function renderSheet(cur){
  const M = $('dMain');
  const vid = cur.info?.version_id;
  cur.sheet ??= createSheet({
    stem: stemOf(cur.it.name),
    profile: cur.profile || 'sdxl',
    versionId: vid || null,
    trainedWords: cur.info?.trained_words || [],
    defaultName: sheetDefaultName(cur.it),
  });
  const showRef = cur.sheetShowDesc && hasDescContent(cur);
  M.className = 'det-main det-sheet-host' + (showRef ? ' with-ref' : '');
  M.innerHTML = '';
  const edWrap = el('div', 'det-sheet-ed');
  edWrap.append(cur.sheet);
  M.append(edWrap);
  if(showRef){
    const refPane = el('aside', 'det-sheet-ref');
    refPane.append(el('h3', 'det-sec-h', t('studio.detail.refDescTitle')), buildDescriptionNodes(cur));
    M.append(refPane);
  }
}

// ---------- 学習・詳細タブ（学習タグ検索・学習時情報・Civitai タグ・更新チェック） ----------
function renderTech(cur){
  const M = $('dMain');
  const tr = cur.training || {};
  const hasTags = !!(tr.tags?.length);
  M.className = 'det-main det-tech' + (hasTags ? '' : ' no-tags');
  M.innerHTML = '';

  if(hasTags){
    const tagCard = el('section', 'det-card det-tech-tags');
    const head = el('div', 'det-tech-head');
    const titleBox = el('div');
    titleBox.append(el('h3', null, t('studio.detail.trainingTags')), el('div', 'hint', t(canAddPrompt(cur) ? 'studio.detail.trainingTagsHint' : 'studio.detail.trainingTagsCopyHint', { n: tr.tags.length })));
    const search = el('input', 'det-tag-search');
    search.type = 'search';
    search.placeholder = t('studio.detail.filterTrainingTags');
    search.value = cur.tagFilter;
    head.append(titleBox, search);

    const listBox = el('div', 'det-tech-taglist');
    const drawTags = () => {
      listBox.innerHTML = '';
      const q = cur.tagFilter.trim().toLowerCase();
      const matched = q ? tr.tags.filter(([tx]) => tx.toLowerCase().includes(q)) : tr.tags;
      if(!matched.length){
        listBox.append(el('div', 'hint', t('studio.detail.noMatchingTags')));
        return;
      }
      const slice = q ? matched : matched.slice(0, cur.tagLimit);
      listBox.append(tagList(slice, true));
      if(!q && matched.length > cur.tagLimit){
        const more = el('button', 'ghost det-tag-more', t('studio.detail.showMore', { n: matched.length - cur.tagLimit }));
        more.type = 'button';
        more.onclick = () => { cur.tagLimit = matched.length; drawTags(); };
        listBox.append(more);
      }
    };
    search.oninput = () => { cur.tagFilter = search.value; drawTags(); };
    drawTags();
    tagCard.append(head, listBox);
    M.append(tagCard);
  }

  const side = el('div', 'det-tech-side');

  const kv = trainingKvRows(cur);
  if(kv.length){
    const c = el('section', 'det-card');
    c.append(el('h3', null, t('studio.detail.trainingInfo')));
    const dl = el('dl', 'kv');
    for(const [k, v] of kv) dl.append(el('dt', null, k), el('dd', null, String(v)));
    c.append(dl);
    side.append(c);
  }

  if(cur.info?.tags?.length){
    const c = el('section', 'det-card');
    c.append(el('h3', null, t('studio.detail.civitaiTags')));
    const chips = el('div', 'det-ctags');
    for(const tag of cur.info.tags) chips.append(el('span', 'det-ctag', '#' + tag));
    c.append(chips);
    side.append(c);
  }

  if(cur.info?.model_id){
    const c = el('section', 'det-card');
    c.append(el('h3', null, t('studio.detail.updateSection')));
    const updSlot = el('div');
    c.append(updSlot);
    side.append(c);
    mountUpdateBox(updSlot, { kind: cur.kind, rel: cur.it.name, profile: cur.profile }, {
      isCurrent: () => $('det').open && det === cur && cur.gtab === 'tech',
      compact: true,
    });
  }

  const fileRows = [
    [t('studio.detail.filePath'), cur.it.name],
    [t('downloads.size'), fmtBytes(cur.totalSize || cur.size)],
  ].filter(([, v]) => v);
  if(fileRows.length){
    const c = el('section', 'det-card');
    c.append(el('h3', null, t('studio.detail.fileInfo')));
    const dl = el('dl', 'kv');
    for(const [k, v] of fileRows) dl.append(el('dt', null, k), el('dd', null, String(v)));
    c.append(dl);
    side.append(c);
  }

  if(!hasTags && !side.childNodes.length){
    M.append(el('div', 'det-empty', t('studio.detail.noInfoFileCmInfo')));
    return;
  }
  M.append(side);
}

// ---------- サンプル 1 枚詳細＆プロンプト/パラメータ適用 ----------
function metaText(m){
  const skip = new Set(['prompt', 'negativePrompt', 'resources', 'hashes', 'civitaiResources', 'comfy', 'workflow', 'additionalResources', 'TI hashes', 'Lora hashes']);
  const lines = [m.prompt || ''];
  if(m.negativePrompt) lines.push('Negative prompt: ' + m.negativePrompt);
  lines.push(Object.entries(m).filter(([k, v]) => !skip.has(k) && (typeof v !== 'object' || v === null)).map(([k, v]) => `${k}: ${v}`).join(', '));
  return lines.filter(Boolean).join('\n');
}
const detCtx = () => det.kind === 'lora' ? {lora: det.it.name} : {ckpt: det.it.name};
function showOne(im, cur = det){
  cur.oneImg = im;
  const M = $('dMain'), m = im.meta || {};
  M.className = 'det-main one';
  M.innerHTML = '';
  const big = el('img');
  big.src = im.url;
  if(isAdult(im.nsfw)){
    big.dataset.nsfw = '1';
    big.classList.toggle('blur', !nsfwOk());
    big.onclick = () => { if(big.classList.contains('blur')) big.classList.remove('blur'); };
  }
  const side = el('div', 'meta');
  const back = el('button', null, t('studio.detail.backList'));
  back.type = 'button';
  back.onclick = () => { cur.oneImg = null; renderMain(cur); };
  side.append(back);
  if(!Object.keys(m).length){
    side.append(el('div', 'hint', t('studio.detail.imageHasNoGenerationParameters')));
    M.append(big, side);
    return;
  }
  const btns = el('div', 'btns');
  if(canAddPrompt(cur)){
    const pr = el('button', 'go', t('studio.detail.usePrompt')); pr.type = 'button'; pr.onclick = () => applyMeta(m, false, detCtx());
    const all = el('button', null, t('studio.detail.useAllSettings')); all.type = 'button'; all.title = t('studio.detail.alsoApplyStepsCFGSeed'); all.onclick = () => applyMeta(m, true, detCtx());
    btns.append(pr, all);
  }
  const cp = el('button', null, t('common.copy')); cp.type = 'button'; cp.onclick = () => copyDetailText(metaText(m));
  btns.append(cp);
  side.append(btns, metaView(m, detCtx()));
  M.append(big, side);
}
// 生成情報を「ポジティブ / ネガティブ / パラメータ表 / その他」に分けて見せる
function metaView(m, ctx){
  const box = el('div', 'mv');
  const promptBlock = (label, text, emptyKey) => {
    const s = el('section', 'mv-p');
    s.append(el('h4', null, label));
    s.append(text?.trim() ? el('pre', null, text) : el('div', 'mv-none', t(emptyKey)));
    return s;
  };
  box.append(promptBlock(t('studio.detail.meta.positive'), m.prompt, 'studio.detail.meta.noPositive'),
             promptBlock(t('studio.detail.meta.negative'), m.negativePrompt, 'studio.detail.meta.noNegative'));
  const plan = planMeta(m, ctx);
  if(plan.rows.length){
    const s = el('section', 'mv-p');
    s.append(el('h4', null, t('studio.detail.meta.params')), el('div', 'hint', t('studio.detail.meta.legend')));
    const tb = el('table', 'mv-t');
    for(const r of plan.rows){
      const tr = el('tr', r.ok ? 'ok' : 'no');
      const mark = el('td', 'mk', r.ok ? '✓' : '–'); mark.title = r.ok ? t('studio.detail.meta.applied') : t('studio.detail.meta.notApplied');
      const val = el('td', 'v', String(r.v));
      if(!r.ok && r.why) val.append(el('small', null, r.why));
      if(r.note) val.append(el('small', null, r.note));
      tr.append(mark, el('th', null, r.label), val); tb.append(tr);
    }
    s.append(tb); box.append(s);
  }
  if(plan.rest.length){
    const d = el('details', 'mv-rest');
    d.append(el('summary', null, t('studio.detail.meta.others', {n: plan.rest.length})));
    const tb = el('table', 'mv-t');
    for(const [k, v] of plan.rest){ const tr = el('tr'); tr.append(el('td', 'mk'), el('th', null, k), el('td', 'v', String(v))); tb.append(tr); }
    d.append(tb); box.append(d);
  }
  return box;
}
// Civitai のサイト上で生成した画像の形（width / height / scheduler / clipSkip）を A1111 の形にそろえる
function normMeta(m0){
  const m = {...m0};
  if(m.Size == null && m.width && m.height){ m.Size = `${m.width}x${m.height}`; delete m.width; delete m.height; }
  if(m['Schedule type'] == null && m.scheduler){ m['Schedule type'] = m.scheduler; delete m.scheduler; }
  if(m['Clip skip'] == null && m.clipSkip != null){ m['Clip skip'] = m.clipSkip; delete m.clipSkip; }
  return m;
}
const META_SKIP = ['prompt', 'negativePrompt', 'resources', 'hashes', 'civitaiResources', 'comfy', 'workflow', 'additionalResources', 'TI hashes', 'Lora hashes', 'Template', 'Negative Template'];
const SPEC_KEYS = {w:'spec_w', m:'spec_m', lam:'spec_lam', window_size:'spec_window_size', flex_window:'spec_flex_window', warmup_steps:'spec_warmup_steps', stop:'spec_stop_caching_step'};
// 「設定もすべて合わせる」で何をどう反映するかを決める。表示（rows / rest）と反映（f / hr / sp / notes）の両方に使う
function planMeta(m0, ctx = {}){
  const m = normMeta(m0), f = {}, rows = [], notes = [], used = new Set(META_SKIP);
  const L = k => t('studio.detail.meta.' + k);
  const row = (key, label, ok, why) => { used.add(key); const v = m[key]; if(v == null || v === '') return; rows.push({label, v, ok, why}); };
  if(m.Size != null){ const sz = String(m.Size).match(/(\d+)\s*x\s*(\d+)/); if(sz){ f.w = sz[1]; f.h = sz[2]; } row('Size', L('size'), !!sz); }
  if(m.seed != null) f.seed = m.seed; row('seed', L('seed'), true);
  if(m.steps) f.steps = m.steps; row('steps', L('steps'), !!m.steps);
  if(m.cfgScale) f.cfg = m.cfgScale; row('cfgScale', L('cfg'), !!m.cfgScale);
  // サンプラー名に付いたスケジューラ（例: DPM++ 2M Karras）は切り離す
  let smp = String(m.sampler || '').trim(), sch = String(m['Schedule type'] || '').trim();
  if(A1111_SAMPLER[smp]) smp = A1111_SAMPLER[smp];
  if(A1111_SCHED[sch]) sch = A1111_SCHED[sch];
  let schFromSampler = false;
  if(smp && !A1111_SAMPLER_REV[smp.toLowerCase()]){
    for(const suf of ['Karras', 'Exponential', 'SGM Uniform', 'Simple', 'Normal', 'Beta']) if(smp.endsWith(' ' + suf)){ if(!sch){ sch = suf; schFromSampler = true; } smp = smp.slice(0, -suf.length - 1); break; }
  }
  const smpV = smp && A1111_SAMPLER_REV[smp.toLowerCase()];
  if(smpV) f.sampler = smpV; else if(smp) notes.push(t('studio.detail.samplerCanTUsedAs', {smp}));
  row('sampler', L('sampler'), !!smpV, L('whyCannotUse'));
  // スケジューラ: 名前があれば変換、Automatic・記載なしはサンプラーがあるときだけ normal にする
  const isAuto = sch.toLowerCase() === 'automatic';
  let schWhy = L('whyNotTarget'), schNote = null;
  if(sch && !isAuto){ const v = A1111_SCHED_REV[sch.toLowerCase()]; if(v) f.scheduler = v; else schWhy = L('whyCannotUse'); }
  else if(smp){ f.scheduler = 'normal'; schNote = sch ? L('schedAuto') : L('schedMissing'); }
  if(schFromSampler){ if(f.scheduler) rows.push({label: L('scheduler'), v: sch, ok: true}); }
  else if(sch){ used.add('Schedule type'); rows.push({label: L('scheduler'), v: sch, ok: !!f.scheduler, why: schWhy, note: schNote}); }
  else if(f.scheduler) rows.push({label: L('scheduler'), v: 'Normal', ok: true, note: schNote});
  // チェックポイントの詳細では、画像に書かれたモデルではなく開いているモデルにする（画像のモデル名は「その他」に出す）
  if(ctx.ckpt){ f.ckpt = ctx.ckpt; rows.push({label: L('model'), v: stemOf(ctx.ckpt), ok: true}); }
  else if(m.Model){
    const want = String(m.Model).toLowerCase();
    const hit = [...$('ckpt').options].find(o => stemOf(o.value).toLowerCase() === want) || [...$('ckpt').options].find(o => o.value && stemOf(o.value).toLowerCase().includes(want));
    if(hit) f.ckpt = hit.value; else notes.push(t('studio.detail.modelIsnTAvailableLocally', {Model: m.Model}));
    row('Model', L('model'), !!hit, L('whyNotLocal'));
  }
  row('VAE', L('vae'), false, L('whyNotTarget'));
  // 書かれていなければ 1（A1111 と同じ）。使えないプロファイル（Anima）では合わせない。
  // 0 は 1 として合わせる（Forge はモデルごとの下限に引き上げるので 1 と同じ絵。表には書かれた 0 のまま出す）。ほかの 1〜12 でない値は合わせない
  const csRaw = m['Clip skip'], csNone = csRaw == null || csRaw === '';
  const cs = /^\s*0+\s*$/.test(String(csRaw ?? '')) ? 1 : parseClipSkip(csRaw);
  if(clipSkipUsable() && (csNone || cs)) f.clipSkip = cs || 1;
  row('Clip skip', L('clipSkip'), clipSkipUsable() && (csNone || !!cs), clipSkipUsable() ? L('whyClipSkipRange') : L('whyNotProfile'));
  let hr = null;
  if(m['Hires upscaler'] || m['Hires upscale'] != null){
    hr = {upscaler: m['Hires upscaler'] || 'Lanczos', scale: m['Hires upscale'], steps: m['Hires steps'],
          denoise: m['Hires denoising strength'] ?? m['Denoising strength'], cfg: m['Hires CFG Scale']};
    const hs = m['Hires sampler'] && A1111_SAMPLER_REV[String(m['Hires sampler']).trim().toLowerCase()];
    if(hs) hr.sampler_name = hs;
    const hsch = m['Hires schedule type'] && A1111_SCHED_REV[String(m['Hires schedule type']).trim().toLowerCase()];
    if(hsch) hr.scheduler = hsch;
    row('Hires upscaler', L('hrUpscaler'), true); row('Hires upscale', L('hrScale'), true); row('Hires steps', L('hrSteps'), true);
    if(m['Hires denoising strength'] != null) row('Hires denoising strength', L('hrDenoise'), true);
    else row('Denoising strength', L('hrDenoise'), true);
    row('Hires CFG Scale', L('hrCfg'), true);
    row('Hires sampler', L('hrSampler'), !!hs, L('whyCannotUse')); row('Hires schedule type', L('hrSched'), !!hsch, L('whyCannotUse'));
  }
  // Spectrum（Forge の Spectrum Integrated と同じキー）。無い画像なら OFF に戻す
  const sp = Object.values(SPEC_KEYS).some(k => m[k] != null) ? Object.fromEntries(Object.entries(SPEC_KEYS).map(([k, n]) => [k, m[n]])) : null;
  if(sp){ for(const n of Object.values(SPEC_KEYS)) used.add(n); rows.push({label: 'Spectrum', v: 'ON', ok: true}); }
  const rest = Object.entries(m).filter(([k, v]) => k && !used.has(k) && v != null && v !== '' && typeof v !== 'object');
  return {f, hr, sp, notes, rows, rest};
}
export function applyMeta(m, all, ctx = {}){
  const fx = fixLoraNames(m.prompt || '');
  const f = {pos: fx.text, neg: m.negativePrompt || ''};
  if(ctx.lora){ const stem = stemOf(ctx.lora), has = [...f.pos.matchAll(LORA_RE)].some(x => x[1].split(/[\\/]/).pop().toLowerCase() === stem.toLowerCase());
    if(!has) f.pos = f.pos.replace(/\s+$/, '') + (f.pos.trim() ? ', ' : '') + `<lora:${stem}:1>`; }
  const notes = [];
  if(all){
    const p = planMeta(m, ctx);
    Object.assign(f, p.f); notes.push(...p.notes);
    if(p.hr) restoreHiresParams(p.hr);
    if(restoreSpectrumParams(p.sp)) notes.push(t('studio.stage.spectrumRestoredToo'));
  }
  applyForm(f); save(); markCkpt(); browsers.ckpt.mark(); browsers.lora.mark();
  if($('det').open) $('det').close();
  setSubPane('gen');
  if(fx.fixed.length) notes.push(t('studio.detail.matchedLoRANamesLocalFiles') + fx.fixed.join(', '));
  toast((all ? t('studio.detail.settingsApplied') : t('studio.detail.promptApplied')) + (notes.length ? t('studio.detail.text') + notes.join(' / ') + t('studio.detail.text2') : ''), notes.length ? 7000 : 2000);
}

export function initDetail() {
  for(const b of document.querySelectorAll('#dTabs button[data-g]')) b.onclick = () => {
    if(!det) return;
    setTab(det, b.dataset.g, { user: true });
  };
  $('dClose').onclick = () => $('det').close();
  window.addEventListener('hub:models-changed', e => {
    const rr = e.detail?.replace_result;
    if(rr) thumbBust = Date.now();
    if(!rr || !$('det').open || !det) return;
    if(e.detail.kind !== det.kind || rr.old_rel !== det.it?.name) return;
    if(e.detail.profile && e.detail.profile !== det.profile) return;
    const targetKind = det.kind;
    const optsKeep = { profile: det.profile, hideSheet: det.hideSheet, refOnly: det.refOnly };
    const list = det.profile === appState.curProfile ? (browsers[targetKind]?.items?.() || []) : [];
    const hit = list.find(x => x.name === rr.new_rel);
    if(hit) openDetail(targetKind, hit, optsKeep);
    else $('det').close();
  });
}
