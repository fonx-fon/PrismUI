import { t } from '../core/i18n.js';
import { $, askConfirm, el, isTempUrl, relFromUrl, store, toast } from '../core/dom.js';
import { appState, applyLlmAdvanced, applyLlmEnabled } from '../core/state.js';
import { allPatternsOn, collect } from './form.js';
import { currentInputKey, ensureActiveInputId, ensureUploadedMask, getActiveTarget, getActiveTargetStatus, hasImportedBytes, hasUnsentStageEdit, invalidateInputCache, isI2iFamilyMode, markStageEditSent, snapshotCurrentMaskBlob, syncUploadedMaskId, uploadMaskBlob } from './i2i-canvas.js';
import { LORA_RE, known, renderBackendProfileUI } from './models.js';
import { batchOf, bGridOn, fmtSec, renderHistory, renderInfo, setProgress, showBatchGrid, showImage, updBatchBar } from './stage.js';
import { isXyActive, isXyJobId, onXyCell, onXyGrid, onXyStart, syncXyBackends, xyTotalCount } from './xyplot.js';
import { setSpectrumProgress } from './spectrum.js';
import { dl, dlRender, dlUpdate } from '../views/downloads.js';
import { startEngine, stopEngine } from '../views/engines.js';
import { HIST_MAX, glSoon } from '../views/gallery.js';

let jobs = [], runningId = null, runningHasSpectrum = false, previewUrl = null;
const NON_BASE_STAGE = /Hires|ADetailer|拡大中|Upscal/i;
// I2I 系ジョブ ID → 入力スナップショット（結果画像への派生元紐づけ。候補の並びに使う）
const JOB_ORIGIN_MAX = 200;
const jobOriginMap = new Map();
function recordJobOrigins(jobList, origin){
  if(!origin || !Array.isArray(jobList)) return;
  for(const jb of jobList){
    if(!jb?.id) continue;
    jobOriginMap.delete(jb.id);
    jobOriginMap.set(jb.id, origin);
  }
  if(jobOriginMap.size > JOB_ORIGIN_MAX){
    const activeIds = new Set(jobs.map(x => x.id));
    for(const k of jobOriginMap.keys()){
      if(jobOriginMap.size <= JOB_ORIGIN_MAX) break;
      if(!activeIds.has(k)) jobOriginMap.delete(k);
    }
  }
}
export function migrateJobOriginKey(oldKey, newKey, info){
  if(!oldKey || !newKey || oldKey === newKey) return;
  const newUrl = info?.url || null;
  const newRel = info?.rel || null;
  const newName = newRel ? (newRel.split('/').pop() || '') : '';
  for(const orig of jobOriginMap.values()){
    if(orig && orig.targetKey === oldKey){
      orig.targetKey = newKey;
      if(newRel) orig.rel = newRel;
      orig.temp = false;
      if(newUrl) orig.url = newUrl;
      if(newName) orig.name = newName;
    }
  }
}
// ---------- 生成中の経過時間 ----------
// runStart は実行を始めた時刻（performance.now 基準。開き直したときはサーバーの経過秒から逆算）
let runStart = 0, runBase = null, runPainted = '', runTimer = null, doneTimer = null;
function runClock(){
  if(!runStart) return '';
  const s = Math.max(0, Math.floor((performance.now() - runStart) / 1000));
  return `  ⏱ ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function paintRun(){
  if(!runBase) return;
  setProgress(runBase.frac, runBase.text + runClock());
  runPainted = $('counter').textContent;
}
function runProgress(frac, text){ runBase = {frac, text}; paintRun(); }
function syncRunTimer(){
  if(runningId && !runTimer){
    // ほかの表示（エラーなど）で書き換わっていたら上書きしない
    runTimer = setInterval(() => { if(runningId && $('counter').textContent === runPainted) paintRun(); }, 1000);
  }else if(!runningId && runTimer){ clearInterval(runTimer); runTimer = null; }
}
// ---------- システム / キューポップオーバー ----------
export function setSysPop(open){
  if(open) setQueuePop(false);
  $('sysPop').hidden = !open;
  $('vramBtn')?.setAttribute('aria-expanded', String(open));
  if(open) poll(); else schedulePoll();
}
export function setQueuePop(open){
  const show = Boolean(open && jobs.length);
  if(show) setSysPop(false);
  $('queue').hidden = !show;
  $('qBtn')?.setAttribute('aria-expanded', String(show));
}

// ---------- WebSocket（進捗・プレビュー・キュー） ----------
// localhost で開いているときは 127.0.0.1 へつなぐ。サーバーは既定で 127.0.0.1（IPv4）だけで待つので、localhost だと
// Windows が先に ::1 を試して毎回 2 秒ほど遅れる。また Firefox は同じホストへの WebSocket を 1 本ずつしかつながず、
// 1 本が「つなぎ中」で固まると読み込み直しても後が全部待たされる。127.0.0.1 でつながらなければ location.host に戻す
const WS_OPEN_TIMEOUT = 5000;   // これだけ待ってもつながらなければ捨ててつなぎ直す
let ws = null, wsHostIdx = 0, wsRetryTimer = null;
// WebSocket がつながっていない（知らせが届かない）あいだは true。その間は /api/queue を問い合わせて表示を進める
let wsBlind = true, reconcileOnSnapshot = false;
const pendingIds = new Set();   // 知らせが届かないあいだに送ったジョブのうち、まだキューで姿を見ていないもの
const doneIds = new Set();      // 完了の知らせ（hub_done）を受け取ったジョブ。送信の返事より先に終わった分を見分ける
let blindSince = performance.timeOrigin;   // 知らせが届かなくなった時刻（取りこぼした画像を拾う範囲の起点）
let wsEpoch = 0;                // WebSocket がつながるたびに増やす（問い合わせ中につながったら、古い返事を捨てる）
function wsHosts(){
  // https では証明書に 127.0.0.1 が入っていないことが多いので、http のときだけ
  if(location.protocol !== 'http:' || location.hostname !== 'localhost') return [location.host];
  return ['127.0.0.1' + (location.port ? ':' + location.port : ''), location.host];
}
export function connect(){
  clearTimeout(wsRetryTimer); wsRetryTimer = null;
  const hosts = wsHosts();
  let sock;
  try{
    sock = new WebSocket(`${location.protocol==='https:'?'wss':'ws'}://${hosts[wsHostIdx % hosts.length]}/ws`);
  }catch{
    wsHostIdx++; ws = null; setBlind(true);
    wsRetryTimer = setTimeout(connect, 2000);
    return;
  }
  ws = sock;
  sock.binaryType = 'arraybuffer';
  let opened = false;
  const retry = () => {
    if(ws !== sock) return;   // もう別の接続に替わっている
    clearTimeout(openTimer);
    sock.onopen = sock.onclose = sock.onmessage = null;
    try{ sock.close(); }catch{}
    if(!opened) wsHostIdx++;   // つながらなかったら次の候補へ
    ws = null;
    setBlind(true);
    wsRetryTimer = setTimeout(connect, 2000);
  };
  // つなぎ中のまま固まっても close の知らせが来ないことがあるので、自分で見切る
  const openTimer = setTimeout(() => { if(!opened) retry(); }, WS_OPEN_TIMEOUT);
  sock.onopen = () => {
    opened = true; clearTimeout(openTimer);
    wsEpoch++;
    // つながっていない間に送った・動いていたジョブがあれば、最初に届くキューの知らせで取りこぼしを拾う
    reconcileOnSnapshot = wsBlind && (jobs.length > 0 || pendingIds.size > 0);
    setBlind(false);
  };
  sock.onmessage = e => typeof e.data === 'string' ? onMsg(JSON.parse(e.data)) : onBinary(e.data);
  sock.onclose = retry;
}
// ---------- WebSocket がつながっていないあいだの代わり ----------
let blindTimer = null, blindBusy = false;
function setBlind(on){
  if(on && !wsBlind) blindSince = Date.now();
  wsBlind = on;
  if(on && !blindTimer) blindTimer = setInterval(blindPoll, 2000);
  else if(!on && blindTimer){ clearInterval(blindTimer); blindTimer = null; }
}
async function blindPoll(){
  if(blindBusy || !wsBlind || document.hidden) return;
  if(!jobs.length && !pendingIds.size) return;   // 見守るジョブがなければ問い合わせない
  blindBusy = true;
  // 問い合わせを始めた時点で知っていたジョブだけを、返事にないとき終わったとみなす（待つ間に送ったジョブは含めない）
  const prev = knownIds(), epoch = wsEpoch;
  try{
    const r = await fetch('/api/queue');
    if(!r.ok) return;
    const list = (await r.json()).jobs || [];
    if(!wsBlind || epoch !== wsEpoch) return;   // 待つ間につながった：知らせのほうが新しい
    onQueue(list);
    reconcileBlind(prev);
  }catch{}
  finally{ blindBusy = false; }
}
function knownIds(){ return new Set([...jobs.map(j => j.id), ...pendingIds]); }
// 知らせが届かないあいだに終わったジョブがあれば、進み具合の表示を片付けて、保存された画像を履歴から拾う
function reconcileBlind(prevIds){
  const now = new Set(jobs.map(j => j.id));
  for(const id of [...pendingIds]) if(now.has(id) || doneIds.has(id)) pendingIds.delete(id);   // キューに出た・完了を受け取った分は以後ふつうに追える
  const finished = [...prevIds].filter(id => !now.has(id) && !doneIds.has(id));
  if(!finished.length) return;
  for(const id of finished) pendingIds.delete(id);
  // エラーの表示は消さない（送信の失敗など、ほかの知らせを出している）
  if(!jobs.length && !$('counter').classList.contains('err')){ runBase = null; setProgress(0, ''); }
  catchUpHistory({show: !finished.some(id => isXyJob(id))});
  pollSoon(500);
}
// 知らせが届かなくなってから保存された画像をサーバーから取って履歴に足す（保存の知らせを取りこぼした分）
async function catchUpHistory({show = true} = {}){
  const since = blindSince - 10000;   // 時計の小さなずれの分だけ前から見る
  try{
    const r = await (await fetch('/api/gallery?scope=all&limit=' + HIST_MAX)).json();
    const seen = new Set(appState.history.map(h => h.url));
    const fresh = (r.items || [])
      .filter(x => x.t >= since && !seen.has(x.url))
      .map(x => ({url:x.url, rel:x.rel, temp:!!x.temp, params:x.params, t:x.t}));
    if(!fresh.length) return;
    // 待つ間に知らせで届いた新しい画像があっても並びが崩れないよう、時刻で並べ直す
    appState.history = [...fresh, ...appState.history].sort((a, b) => (b.t || 0) - (a.t || 0)).slice(0, HIST_MAX);
    if(!$('gallery').hidden) glSoon();
    // いちばん新しいのが拾った画像のときだけ表示する（XYZ の表を開いているとき・I2I 系・編集中は切り替えない）
    const top = appState.history[0];
    if(show && fresh.includes(top) && $('xyStage')?.hidden !== false && !isI2iFamilyMode() && !hasUnsentStageEdit()){
      showImage(top.url, top.params, {fromGeneration: true, rel: top.rel, temp: top.temp});
    }
    renderHistory();
  }catch{}
}
function onBinary(buf){
  if(!runningId) return;
  if(isXyJob(runningId)) return;  // XYZ の途中経過は出さない（結果は表に並ぶ）
  if(hasUnsentStageEdit()) return;  // 次のジョブ用にマスクや枠を編集中なら上書きしない
  if(isI2iFamilyMode() && !isCurrentInputJob(runningId)) return;  // 別の入力から出ているジョブの途中経過は出さない
  if(isI2iFamilyMode() && bGridOn) return;  // 候補を並べて見ている間は並べ表示のまま（届いた結果を並びに足す）
  if(previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = URL.createObjectURL(new Blob([buf]));
  showImage(previewUrl, null, {fromGeneration: true});   // 生成中は途中経過を1枚で大きく（バッチは終わったら並べて表示）
}
// I2I 系: このジョブが今の入力から出ているか（候補として見せてよいか）
function isCurrentInputJob(id){
  const key = currentInputKey();
  return !!key && jobOriginMap.get(id)?.targetKey === key;
}
function restTag(){ const n = jobs.length - 1; return n > 0 ? t('studio.queue.more', {n}) : ''; }
function onMsg(m){
  const d = m.data || {};
  if(m.type==='hub_queue'){
    const prev = reconcileOnSnapshot ? knownIds() : null;
    onQueue(d.jobs || []);
    if(prev){ reconcileOnSnapshot = false; reconcileBlind(prev); }
  }
  else if(m.type==='hub_saved') onSaved(d);
  else if(m.type==='hub_done') onDone(d);
  else if(m.type==='hub_notice' && d.message){ toast(d.message, 4500); pollSoon(700); }
  else if(m.type==='engines'){ window.dispatchEvent(new CustomEvent('hub:engines', {detail: d})); noteEngineStates(d); pollSoon(700); }
  else if(m.type==='xy_start') onXyStart(d);
  else if(m.type==='xy_cell') onXyCell(d);
  else if(m.type==='xy_grid') onXyGrid(d);
  else if(m.type==='update') window.dispatchEvent(new CustomEvent('hub:update', {detail: d}));
  else if(m.type==='dl') dlUpdate(d);
  else if(m.type==='dl_removed'){ dl.tasks = dl.tasks.filter(tx => tx.id !== d.id); dlRender(); window.dispatchEvent(new CustomEvent('hub:dl-progress')); }
  else if(m.type==='dl_list'){ dl.tasks = m.data || []; dlRender(); window.dispatchEvent(new CustomEvent('hub:dl-progress')); }
  else if(m.type==='progress' && runningId && (!d.prompt_id || d.prompt_id===runningId)){
    const st = d.stage ? `${d.stage} ` : '';
    runProgress(d.value/d.max, restTag() + st + `${d.value} / ${d.max}`);
    if(runningHasSpectrum && !NON_BASE_STAGE.test(d.stage || '')) setSpectrumProgress(d.value, d.max);
    else setSpectrumProgress(null);
  }
}
// XYZ のジョブの ID（キューの params.xy_plot で覚える）。表を「×」で閉じた後やリロードの後も XYZ のジョブと分かるように
const xyJobIds = new Set();
function isXyJob(id){ return id != null && (xyJobIds.has(id) || isXyJobId(id)); }
function onQueue(list){
  const hadJobs = jobs.length > 0;
  jobs = list;
  for(const j of jobs) if(j.params?.xy_plot) xyJobIds.add(j.id);
  const run = jobs.find(j => j.status === 'running');
  const wait = jobs.find(j => j.status === 'waiting');
  if(run && run.id !== runningId){
    runStart = performance.now() - (run.elapsed || 0) * 1000;
    // I2I 系で別の入力から出たジョブなら、今見ている入力の情報欄は書き換えない
    if(!isI2iFamilyMode() || isCurrentInputJob(run.id)) renderInfo(run.params);
    runProgress(0.02, restTag() + (run.stage_msg || t('studio.queue.starting')));
  }
  else if(run && run.stage_msg && $('counter').classList.contains('on') === false){ runProgress(0.02, restTag() + run.stage_msg); }
  if(!run){ runStart = 0; runBase = null; }
  const nextId = run ? run.id : null;
  if(nextId !== runningId) setSpectrumProgress(null);
  runningId = nextId;
  syncRunTimer();
  const sp = run?.params?.spectrum;
  runningHasSpectrum = !!(sp && typeof sp === 'object' && sp.enabled !== false);
  if(!runningHasSpectrum || NON_BASE_STAGE.test(run?.stage_msg || '')) setSpectrumProgress(null);
  document.body.classList.toggle('busy', !!runningId);
  if(!run && wait) setProgress(0.01, restTag() + (wait.wait_msg || t('studio.queue.waiting')));
  else if(!run && jobs.length) setProgress(0.01, restTag() + (jobs[0].wait_msg || t('studio.queue.waiting')));
  $('stop').disabled = !runningId;
  renderQueue();
  if(hadJobs !== (jobs.length > 0)) schedulePoll();
}
function onSaved(d){
  if(appState.history.some(h => h.url === d.url)) return;
  // XYZ 自身の画像か。ADetailer の処理前画像には xy_cell が付かないので、ジョブの ID でも見る
  const xyImg = !!(d.xy_grid || d.xy_cell || isXyJob(d.id));
  // 生成したら、何を見ていても新しい結果を出す。XYZ の画像は表に並ぶので 1 枚ずつは出さない。
  // I2I 系では、今の入力から出た結果（候補）だけ表示を切り替える。入力は変わらない
  const followed = isI2iFamilyMode()
    ? (!d.is_before && !xyImg && isCurrentInputJob(d.id))
    : !xyImg;
  const temp = !!d.temp || isTempUrl(d.url);
  const rel = d.rel || relFromUrl(d.url);
  // XYZ の画像（表全体・各セル）は候補にしない。XYZ は表で見比べ、気に入った 1 枚を「編集」して次の入力にする
  const origin = (!d.is_before && !d.xy_grid && !d.xy_cell) ? (jobOriginMap.get(d.id) || null) : null;
  appState.history.unshift({
    url:d.url, rel, temp, params:d.params, t:Date.now(),
    g: d.params?.batch_size > 1 ? 'job:' + d.id : undefined,
    beforeUrl: d.before_url || null,
    maskUrl: d.mask_url || null,
    maskLayers: Array.isArray(d.mask_layers) ? d.mask_layers : null,
    isBefore: !!d.is_before,
    adApplied: !!d.adetailer_applied,
    hiresApplied: !!d.hires_applied,
    origin,
  });
  appState.history = appState.history.slice(0, HIST_MAX);
  if(!$('gallery').hidden) glSoon();
  // バッチは届いた順に並べて表示（全部そろうまで残りは「生成中…」）
  // 1 枚目はまだ並べられないので 1 枚で出す。次のジョブ向けにマスク・枠を編集中は画面を切り替えない
  if(followed && !hasUnsentStageEdit()){
    if(isI2iFamilyMode() && bGridOn) showBatchGrid();   // 候補を並べて見ているなら並べ表示のまま足す
    else (d.params?.batch_size > 1 && !d.is_before && !isI2iFamilyMode() && batchOf(d.url).length >= 2 ? showBatchGrid(d.url) : showImage(d.url, d.params, {fromGeneration: true, rel, temp}));
  } else if(isI2iFamilyMode()) updBatchBar();   // 表示は変えなくても候補の並びには足す
  renderHistory();
}
function onDone(d){
  if(d.id){
    doneIds.add(d.id);
    if(doneIds.size > 200) doneIds.delete(doneIds.values().next().value);
  }
  setSpectrumProgress(null);
  const msg = d.error || (d.status === 'interrupted' ? t('studio.queue.interrupted') : '');
  if(msg){ setProgress(0, msg, true); if(d.status !== 'interrupted') toast(msg, 6000); }
  else if(!jobs.some(j => j.id !== d.id)){
    // 最後の1件が終わったら、かかった時間をしばらく出しておく
    const done = d.status === 'done' && d.elapsed != null ? t('studio.queue.doneIn', {time: fmtSec(d.elapsed)}) : '';
    runBase = null;
    setProgress(1, '');
    clearTimeout(doneTimer);
    doneTimer = setTimeout(() => {
      if(jobs.length) return;
      setProgress(0, done);
      if(done) doneTimer = setTimeout(() => { if(!jobs.length && $('counter').textContent === done) setProgress(0, ''); }, 6000);
    }, 400);
  }
  pollSoon(500);
}
function renderQueue(){
  const hasJobs = jobs.length > 0;
  $('qWrap').hidden = !hasJobs;
  if(!hasJobs) setQueuePop(false);
  const waitJob = jobs.find(j => j.status === 'waiting');
  $('qBtnTxt').textContent = t('studio.queue.queue', {n: jobs.length});
  $('qBtn').classList.toggle('run', !!runningId);
  $('qBtn').classList.toggle('wait', !!waitJob && !runningId);
  $('qBtn').title = waitJob?.wait_msg || '';
  $('qCount').textContent = waitJob ? t('studio.queue.queueWaiting', {n: jobs.length}) : t('studio.queue.queue', {n: jobs.length});
  const ol = $('qList'); ol.innerHTML = '';
  for(const j of jobs){
    const cls = j.status === 'running' ? 'run' : (j.status === 'waiting' ? 'wait' : '');
    const li = el('li', cls);
    const txt = el('span', 'qt', j.positive.replace(LORA_RE, '').replace(/\s*,\s*(,\s*)+/g, ', ').replace(/^[\s,]+|[\s,]+$/g, '') || t('common.emptyParen'));
    txt.title = j.positive;
    const btag = j.backend === 'forge' ? 'Forge · ' : (j.backend === 'comfy' ? 'Comfy · ' : '');
    const modeTag = j.mode && j.mode !== 'txt2img' ? `${j.mode} · ` : '';
    const mtag = j.save_mode === 'temp' ? t('studio.queue.temp') : '';
    const stTag = j.status === 'running' ? ((j.stage_msg || t('studio.queue.generating')) + ' · ') : (j.status === 'waiting' ? '' : (j.wait_msg ? `${j.wait_msg} · ` : t('studio.queue.waiting2')));
    const meta = el('small', null, `${stTag}${modeTag}${mtag}${btag}${j.width}×${j.height}${j.batch_size > 1 ? ' ×' + j.batch_size : ''} · ${j.seed}`);
    const x = el('button', 'ghost', '×'); x.type = 'button'; x.title = j.status === 'running' ? t('studio.queue.interrupt') : t('studio.queue.cancel');
    x.onclick = e => { e.stopPropagation(); fetch('/api/queue/' + encodeURIComponent(j.id), {method:'DELETE'}).catch(() => {}); };
    const body = el('div');
    body.append(txt);
    if(j.status === 'waiting' && j.wait_msg){
      const w = el('span', 'qw', j.wait_msg);
      w.title = j.wait_msg;
      body.append(w);
    }
    body.append(meta);
    if(j.input_thumb){
      const im = document.createElement('img');
      im.className = 'q-thumb';
      im.src = j.input_thumb;
      im.loading = 'lazy';
      im.alt = '';
      im.onerror = () => im.remove();
      li.append(im);
    }
    li.append(body, x); ol.append(li);
  }
}

// ---------- 生成・中断 ----------
let sending = false;
let preparing = false;   // 送る前の確かめ（接続・何通りか・確認ダイアログ）の途中。もう一度押されても進めない
export async function generate(overridePayload){
  if(sending || preparing) return;
  preparing = true;
  try{ await generateOnce(overridePayload); }
  finally{ preparing = false; }
}
async function generateOnce(overridePayload){
  if(sending) return;
  const cleanOverride = overridePayload || null;
  // サーバーと同じく 1〜100 に収める（全パターン生成の確認に出す枚数を、実際に積む枚数と合わせる）
  const count = Math.min(100, Math.max(1, cleanOverride?.count ?? (+$('bcount').value || 1)));
  const collected = collect(cleanOverride?.mode || null);
  const prePayload = cleanOverride
    ? {
        ...collected,
        ...cleanOverride,
        ...(cleanOverride.i2i ? {i2i: {...(collected.i2i || {}), ...cleanOverride.i2i}} : {}),
        count,
      }
    : {...collected, count};
  // collect() と同じ瞬間に表示中の対象も確定させる（後段の await poll() や確認ダイアログ中に別画像へ切り替わってもズレない）
  const isI2iReq = prePayload.mode === 'img2img' || prePayload.mode === 'inpaint' || prePayload.mode === 'outpaint' || prePayload.mode === 'adetailer' || prePayload.mode === 'upscale';
  const hasExplicitInput = !!cleanOverride?.i2i?.image_id;
  const targetStatus = (isI2iReq && !hasExplicitInput) ? getActiveTargetStatus() : null;
  const targetSnap = targetStatus?.target ? {...targetStatus.target} : null;
  const activeAdUnits = (prePayload.adetailer?.units || []).filter(u => u.enabled && u.model);
  const needsDiffusion = !(prePayload.mode === 'upscale' && !prePayload.hires?.refine && !(prePayload.adetailer?.enabled && activeAdUnits.length));
  if(needsDiffusion && !$('ckpt').value){ toast(t('studio.queue.chooseCheckpoint')); return; }
  // 左下が赤（未接続）なら送らない。表示が古いこともあるので、送る前に一度だけ確かめ直す。
  // PrismUI で管理しているエンジンは、止まっていても起動中でも送る（サーバーが起動して、使えるようになってから流す）
  const bid = prePayload.backend || appState.curBackend;
  const xyRun = isXyActive();
  if(needsDiffusion && !xyRun && svcOk[bid] === false && !engWillStart(bid)){
    await poll();
    if(svcOk[bid] === false && !engWillStart(bid)){
      const label = bid === 'forge' ? 'Forge Neo' : 'ComfyUI';
      toast(t('studio.queue.backendOffline', {label}), 6000);
      return;
    }
  }
  if(xyRun){
    const total = xyTotalCount();
    if(total <= 0){ toast(t('studio.queue.setValuesXYZPlotAxes')); return; }
    if(total > 25){
      const ok = await askConfirm({
        title: t('studio.queue.runXYZPlotImages', {total}),
        message: t('studio.queue.willGenerateImagesRowContinue', {total}),
        okLabel: t('studio.queue.start'),
      });
      if(!ok) return;
    }
  } else if(allPatternsOn() && needsDiffusion){   // プロンプトを使わない Upscale では使わない（サーバーも同じ）
    // 全パターン生成: 何通りになるかをサーバーで数えて、多ければ確かめてから送る
    let pc;
    try{
      const r = await fetch('/api/expand/patterns', {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({positive: prePayload.positive, negative: prePayload.negative, count, profile: appState.curProfile})});
      pc = await r.json().catch(() => ({}));
      if(!r.ok) throw new Error(pc.detail || r.statusText);
    }catch(e){ toast(e.message, 6000); return; }
    if(pc.over){ toast(t('server.generate.tooManyPatterns', {n: pc.count, count, max: pc.max}), 6000); return; }
    const total = pc.count * count;
    if(total > 25){
      const ok = await askConfirm({
        title: t('studio.queue.runAllPatterns', {total}),
        message: t('studio.queue.allPatternsMessage', {n: pc.count, count, total}),
        okLabel: t('studio.queue.start'),
      });
      if(!ok) return;
    }
    prePayload.all_patterns = true;
  }
  sending = true; $('gen').disabled = true;
  const sentBlind = wsBlind;   // 送る時点で知らせが届かなかったか
  if(!jobs.length) setProgress(0.01, t('studio.queue.sending'));
  try{
    const payload = prePayload;
    if(isI2iReq && !hasExplicitInput && !targetSnap){
      throw new Error(payload.mode === 'adetailer' ? t('studio.queue.chooseTargetImageADetailer') : (payload.mode === 'upscale' ? t('studio.queue.chooseTargetImageUpscale') : t('studio.queue.chooseInputImage')));
    }
    if(payload.mode === 'adetailer'){
      const activeAd = (payload.adetailer?.units || []).filter(u => u.enabled && u.model);
      if(!activeAd.length) throw new Error(t('studio.queue.enableUnitDetectionModelADetailer'));
    }
    if(payload.mode === 'outpaint'){
      const pads = payload.i2i?.outpaint || {};
      if(!['left', 'top', 'right', 'bottom'].some(k => (+pads[k] || 0) > 0)) throw new Error(t('server.pipeline.outpaintNoArea'));
    }
    let maskSnap = null;
    if(payload.mode === 'inpaint'){
      if(!cleanOverride?.i2i?.mask_id){
        // 接続確認や確認ダイアログの待ち中に別画像へ切り替わっていたら、別画像のマスクと混ざるのを防ぐ
        if(targetSnap && getActiveTarget()?.key !== targetSnap.key){
          throw new Error(t('studio.queue.targetChangedAborted'));
        }
        maskSnap = await snapshotCurrentMaskBlob();
        if(!maskSnap) throw new Error(t('studio.queue.noMaskPaintedPaintArea'));
        if(targetSnap && maskSnap.targetKey !== targetSnap.key){
          throw new Error(t('studio.queue.targetChangedAborted'));
        }
        const maskId = await ensureUploadedMask(false, maskSnap, targetSnap?.key || maskSnap.targetKey);
        if(!maskId) throw new Error(t('studio.queue.noMaskPaintedPaintArea'));
        payload.i2i.mask_id = maskId;
      }
    }
    const postGenerate = async forceRefresh => {
      if(targetSnap){
        let info;
        if(forceRefresh && targetSnap.imported && !hasImportedBytes(targetSnap.importHash) && targetSnap.inputId){
          // 外部画像の元バイト列はメモリにないがマスクだけ切れたケースでは既存 ID のまま再試行
          info = {id: targetSnap.inputId, url: targetSnap.url, width: targetSnap.width, height: targetSnap.height, cached: false};
        } else {
          info = await ensureActiveInputId(targetSnap, {forceRefresh});
        }
        if(!info?.id){
          throw new Error(targetSnap.imported ? t('studio.queue.externalInputExpired') : t('studio.queue.chooseInputImage'));
        }
        targetSnap.inputId = info.id;
        if(info.url && targetSnap.imported) targetSnap.url = info.url;
        payload.i2i = {...(payload.i2i || {}), image_id: info.id, source_url: targetSnap.url};
        const r = await fetch('/api/generate', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload)});
        if(r.status === 404 && !forceRefresh){
          // キャッシュ掃除による欠損時は入力画像・マスクを退避済みスナップショットから再登録して1回だけリトライ
          let retried = false;
          if(!targetSnap.imported && targetSnap.rel){
            invalidateInputCache(targetSnap.key);
            retried = true;
          } else if(targetSnap.imported && hasImportedBytes(targetSnap.importHash)){
            retried = true;
          }
          if(payload.mode === 'inpaint' && maskSnap){
            const retryMaskId = await uploadMaskBlob(maskSnap);
            if(retryMaskId){
              payload.i2i.mask_id = retryMaskId;
              syncUploadedMaskId(targetSnap.key, retryMaskId, maskSnap.maskRev);
              retried = true;
            }
          }
          if(retried) return postGenerate(true);
          if(targetSnap.imported) throw new Error(t('studio.queue.externalInputExpired'));
        }
        if(r.status === 404 && forceRefresh && targetSnap.imported){
          throw new Error(t('studio.queue.externalInputExpired'));
        }
        return r;
      }
      return fetch('/api/generate', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload)});
    };
    const r = await postGenerate(false);
    const j = await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(j.detail || r.statusText);
    // WebSocket がつながっていないと、キューの知らせが来ず「送信中…」のまま残る。待機中にして、キューを問い合わせて追う。
    // 送る時点でつながっていなかったなら、返事を待つ間につながっても同じように確かめる（つながる前に終わった分は知らせが来ない）
    if((wsBlind || sentBlind) && Array.isArray(j.jobs) && j.jobs.length){
      const added = new Set();   // この送信で見守りに足したジョブ
      for(const jb of j.jobs){
        if(jb?.id && !jobs.some(x => x.id === jb.id) && !doneIds.has(jb.id)){ pendingIds.add(jb.id); added.add(jb.id); }
      }
      if(wsBlind){
        if(!jobs.length) setProgress(0.01, t('studio.queue.waiting'));
        setBlind(true);   // 開いた直後でまだ一度もつながっていないときは、問い合わせのタイマーが動いていない
        setTimeout(blindPoll, 300);
      } else if(added.size){
        // もうつながっていて、今のキューは知らせで分かっている。キューにないジョブは、つながる前に終わっている。
        // サーバーはキューの知らせを返事より先に送るが、届く順は前後しうるので少し待ってから確かめる。
        // 待つ間にまた切れたら、問い合わせのほうで追うので何もしない
        const epoch = wsEpoch;
        setTimeout(() => { if(!wsBlind && epoch === wsEpoch) reconcileBlind(added); }, 500);
      }
    }
    // 送信が確定したので、この対象での未送信フラグを落とす（そのまま待っていれば結果表示へ切り替わる）
    if(targetSnap) markStageEditSent(targetSnap.key);
    if(isI2iReq && targetSnap && Array.isArray(j.jobs)){
      const runRecord = {
        mode: payload.mode,
        targetKey: targetSnap.key,
        url: targetSnap.url,
        rel: targetSnap.rel || null,
        temp: !!targetSnap.temp,
        imported: !!targetSnap.imported,
        inputId: payload.i2i?.image_id || targetSnap.inputId || null,
        importHash: targetSnap.importHash || null,
        importNo: targetSnap.importNo || null,
        name: targetSnap.name || '',
        width: targetSnap.width || 0,
        height: targetSnap.height || 0,
        pngMeta: targetSnap.pngMeta || null,
        maskId: payload.mode === 'inpaint' ? (payload.i2i?.mask_id || null) : null,
        outpaint: payload.mode === 'outpaint' ? {...(payload.i2i?.outpaint || {})} : null,
      };
      recordJobOrigins(j.jobs, runRecord);
    }
    if(j.seed != null) store.set('lastSeed', j.seed);
    const notes = [...(j.warnings || [])];
    if(j.missing?.length) notes.push(t('studio.queue.skippedMissingLoRAs') + j.missing.join(', '));
    if(notes.length) toast(notes.join(' / '), 6000);
    else if(jobs.length > j.jobs.length) toast(t('studio.queue.addedQueue', {n: j.jobs.length}), 1500);
  }catch(e){
    if(!jobs.length) setProgress(0, e.message, true);
    toast(e.message, 6000);
  }finally{ sending = false; $('gen').disabled = false; }
}

// ---------- ステータス・解放 ----------
const gb = b => (b/1024**3).toFixed(1);
const fmtSelf = b => (b != null && b >= 50 * 1024 * 1024) ? `${gb(b)}G` : '';
function setStack(prefix, pcts){
  $(prefix + 'C').style.width = pcts.c.toFixed(2) + '%';
  $(prefix + 'F').style.width = pcts.f.toFixed(2) + '%';
  $(prefix + 'O').style.width = pcts.o.toFixed(2) + '%';
  $(prefix + 'X').style.width = pcts.x.toFixed(2) + '%';
}
// PrismUI で管理しているエンジンが「準備完了」になったら知らせる（起動中に取れなかった選択肢・一覧を読み直すため。14 章）
const engStates = {};
function noteEngineStates(snap){
  for(const [eid, e] of Object.entries(snap?.engines || {})){
    const prev = engStates[eid];
    engStates[eid] = e.state;
    if(engInfo[eid]) engInfo[eid].state = e.state;  // 次の状態確認を待たずに engWillStart へ反映する
    // 管理エンジンが止まった「瞬間」だけ未接続にする。PrismUI で管理していない（外で起動した）エンジンは
    // state がずっと stopped のままなので、毎回 false にすると左下が緑なのに生成を止めてしまう
    if(prev && prev !== e.state && (e.state === 'stopped' || e.state === 'exited' || e.state === 'stopping')) svcOk[eid] = false;
    if(prev && prev !== 'ready' && e.state === 'ready') window.dispatchEvent(new CustomEvent('hub:engine-ready', {detail: {backend: eid}}));
  }
  syncSysEngineBtns();
}
// 止まっていても、生成を押せば起動して待つエンジンか（/api/status の engines。この PC からのときだけ）
let engInfo = {};
const engWillStart = bid => !!engInfo[bid]?.startable && engInfo[bid].state !== 'stopping';

// ステータスバーのシステムポップアップ：管理エンジンの「起動／停止」ボタンと「モデルを解放」の表示を合わせる
function syncSysEngineBtns(){
  for(const [eid, btnId, freeId] of [['comfy', 'engToggleC', 'freeC'], ['forge', 'engToggleF', 'freeF']]){
    const btn = $(btnId), freeBtn = $(freeId);
    if(!btn || !freeBtn) continue;
    const eng = engInfo[eid];
    if(!eng?.startable){
      btn.hidden = true;
      freeBtn.hidden = false;
      continue;
    }
    const st = eng.state;
    const running = st === 'starting' || st === 'ready';
    const stopping = st === 'stopping';
    btn.hidden = false;
    btn.disabled = stopping;
    btn.className = 'sys-eng-btn ' + (running ? 'stop' : 'start');
    btn.textContent = stopping ? t('engines.state.stopping') : running ? t('engines.stop') : t('engines.start');
    freeBtn.hidden = !svcOk[eid];
  }
}

function applySvcInfo(st, dot1, dot2, infoEl, eng){
  const starting = !st?.ok && eng?.state === 'starting';
  const stopping = !st?.ok && eng?.state === 'stopping';
  const cls = 'dot ' + (st?.ok ? 'ok' : (starting || stopping) ? 'wait' : 'ng');
  dot1.className = dot2.className = cls;
  infoEl.title = st?.ok ? '' : (st?.error || '');
  // ステータスバー側（常に見えている所）にも原因の手がかりを出す
  const sb = dot1.parentElement, label = sb?.lastElementChild;
  if(sb && label){
    sb.dataset.name ??= sb.title;
    sb.dataset.label ??= label.textContent;
    label.textContent = st?.hint ? t('studio.queue.text', {label: sb.dataset.label, hint: st.hint}) : sb.dataset.label;
    sb.title = st?.ok || !st?.error ? sb.dataset.name : `${sb.dataset.name}: ${st.error}`;
  }
  if(starting){
    // 起動中は接続エラーの文言を出さない（つながらないのは起動が終わっていないため）
    infoEl.title = '';
    if(sb) sb.title = sb.dataset.name;
    infoEl.textContent = t('studio.queue.engineStarting');
    if(sb && label) label.textContent = t('studio.queue.text', {label: sb.dataset.label, hint: t('studio.queue.engineStarting')});
    return;
  }
  if(stopping){
    infoEl.title = '';
    if(sb) sb.title = sb.dataset.name;
    infoEl.textContent = t('engines.state.stopping');
    return;
  }
  if(!st?.ok){
    if(eng?.startable){
      infoEl.textContent = eng.state === 'exited' ? t('studio.queue.engineExited') : t('studio.queue.engineStopped');
      return;
    }
    infoEl.textContent = st?.hint ? t('studio.queue.notConnected', {hint: st.hint}) : t('studio.queue.notConnected2');
    return;
  }
  const u = st.vram_used_self;
  if(u != null){
    if(u >= 512 * 1024 * 1024) infoEl.textContent = t('studio.queue.holdingGB', {u: gb(u)});
    else if(u >= 50 * 1024 * 1024) infoEl.textContent = t('studio.queue.idleGB', {u: gb(u)});
    else infoEl.textContent = t('studio.queue.connectedNoModelLoaded');
  } else {
    infoEl.textContent = t('studio.queue.connected');
  }
}
let pollTimer = null, pollBusy = false, pollSoonTimer = null;
const svcOk = {};  // 最後の状態確認での接続可否（左下の丸と同じ）
function schedulePoll(){
  clearTimeout(pollTimer); pollTimer = null;
  if(document.hidden) return;
  const active = jobs.length > 0 || !$('sysPop').hidden;
  pollTimer = setTimeout(poll, active ? 15000 : 60000);
}
function pollSoon(ms = 600){
  clearTimeout(pollSoonTimer);
  pollSoonTimer = setTimeout(() => { if(!document.hidden) poll(); }, ms);
}
export async function poll(){
  if(pollBusy) return;
  pollBusy = true;
  clearTimeout(pollTimer); pollTimer = null;
  try{
    const s = await (await fetch('/api/status')).json();
    if(s.backend) appState.curBackend = s.backend;
    if(s.profile) appState.curProfile = s.profile;
    if(s.profiles) appState.profList = s.profiles;
    if(s.tag_categories) appState.tagCategories = s.tag_categories;
    if(s.backends_enabled) appState.backendsEnabled = s.backends_enabled;
    renderBackendProfileUI();
    syncXyBackends();

    // 「使わない」にしたバックエンドは状態の表示も出さない
    const en = appState.backendsEnabled || {};
    $('sbComfy').hidden = $('sysComfy').hidden = en.comfy === false;
    $('sbForge').hidden = $('sysForge').hidden = en.forge === false;
    $('sbComfy').classList.toggle('active', appState.curBackend === 'comfy');
    $('sbForge').classList.toggle('active', appState.curBackend === 'forge');
    $('sysComfy').classList.toggle('active', appState.curBackend === 'comfy');
    $('sysForge').classList.toggle('active', appState.curBackend === 'forge');

    svcOk.comfy = !!s.comfy?.ok; svcOk.forge = !!s.forge?.ok;
    engInfo = s.engines || {};
    // WebSocket の知らせを取りこぼしても、状態確認で「準備完了」になったのに気づけるようにする
    noteEngineStates(s);
    applySvcInfo(s.comfy, $('cDot'), $('cDot2'), $('cInfo2'), engInfo.comfy);
    applySvcInfo(s.forge, $('fDot'), $('fDot2'), $('fInfo2'), engInfo.forge);

    const oCls = 'dot ' + (s.ollama.ok ? 'ok' : 'ng');
    $('oDot').className = $('oDot2').className = oCls;
    const uO = s.ollama?.ok ? (s.ollama.vram_used_self || 0) : 0;
    $('oInfo2').textContent = s.ollama.ok
      ? (s.ollama.models.length ? `${s.ollama.models.join(', ')}${uO >= 50*1024*1024 ? ` (${gb(uO)} GB)` : ''}` : t('studio.queue.nothingLoaded'))
      : t('studio.queue.notConnected2');

    // GPU VRAM 合算表示（Comfy + Forge + Ollama + その他）
    const gpu = s.gpu || null;
    const total = (gpu && gpu.total) || (s.comfy?.ok && s.comfy.vram_total) || (s.forge?.ok && s.forge.vram_total) || null;
    let free = (gpu && gpu.free != null) ? gpu.free : null;
    if(free == null){
      const cFree = (s.comfy?.ok && s.comfy.vram_free != null) ? s.comfy.vram_free : null;
      const fFree = (s.forge?.ok && s.forge.vram_free != null) ? s.forge.vram_free : null;
      if(cFree != null && fFree != null) free = Math.min(cFree, fFree);
      else free = cFree ?? fFree;
    }
    const uC = (s.comfy?.ok && s.comfy.vram_used_self) ? s.comfy.vram_used_self : 0;
    const uF = (s.forge?.ok && s.forge.vram_used_self) ? s.forge.vram_used_self : 0;

    if(total && free != null){
      const used = (gpu && gpu.used != null) ? Math.max(0, gpu.used) : Math.max(0, total - free);
      const pct = Math.min(100, Math.max(0, (used / total) * 100));
      const known = uC + uF + uO;
      const uX = Math.max(0, used - known);
      const scale = known > used && known > 0 ? used / known : 1;
      const pcts = {
        c: (uC * scale / total) * 100,
        f: (uF * scale / total) * 100,
        o: (uO * scale / total) * 100,
        x: (uX / total) * 100,
      };
      setStack('vSeg', pcts);
      $('vSegC2').style.width = pcts.c.toFixed(2) + '%';
      $('vSegF2').style.width = pcts.f.toFixed(2) + '%';
      $('vSegO2').style.width = pcts.o.toFixed(2) + '%';
      $('vSegX2').style.width = pcts.x.toFixed(2) + '%';
      $('vramTotalTxt').textContent = `${gb(used)}/${gb(total)}G`;
      $('vramFreeTxt').textContent = t('studio.queue.gFree', {free: gb(free)});
      $('vramSumTxt').textContent = t('studio.queue.gbGFree', {used: gb(used), total: gb(total), pct: pct.toFixed(0), free: gb(free)});
      $('vLegC').textContent = `${gb(uC)}G`;
      $('vLegF').textContent = `${gb(uF)}G`;
      $('vLegO').textContent = `${gb(uO)}G`;
      $('vLegX').textContent = `${gb(uX)}G`;
    } else {
      const zero = {c:0, f:0, o:0, x:0};
      setStack('vSeg', zero);
      $('vSegC2').style.width = $('vSegF2').style.width = $('vSegO2').style.width = $('vSegX2').style.width = '0%';
      const anyOk = !!(s.comfy?.ok || s.forge?.ok || s.gpu);
      $('vramTotalTxt').textContent = anyOk ? t('studio.queue.unavailable') : t('studio.queue.notConnected2');
      $('vramFreeTxt').textContent = '';
      $('vramSumTxt').textContent = anyOk ? t('studio.queue.canTGetVramInfo') : t('studio.queue.backendNotConnected');
      $('vLegC').textContent = $('vLegF').textContent = $('vLegO').textContent = $('vLegX').textContent = '—';
    }

    applyLlmEnabled(s.llm_enabled);
    applyLlmAdvanced(s.llm_advanced);
    const on = !!s.auto_vram;
    for(const id of ['sysAutoVram', 'sbAutoState']){
      const el2 = $(id);
      if(el2){ el2.textContent = on ? 'ON' : 'OFF'; el2.classList.toggle('on', on); }
    }
    window.dispatchEvent(new CustomEvent('hub:status-updated'));
  }catch{
    for(const id of ['cDot', 'fDot', 'oDot', 'cDot2', 'fDot2', 'oDot2']) $(id).className = 'dot ng';
    $('vramTotalTxt').textContent = t('studio.queue.offline');
    $('vramFreeTxt').textContent = '';
    $('vramSumTxt').textContent = t('studio.queue.serverNotConnected');
    $('cInfo2').textContent = $('fInfo2').textContent = $('oInfo2').textContent = t('studio.queue.serverNotConnected');
    engInfo = {}; syncSysEngineBtns();
  }finally{
    pollBusy = false;
    schedulePoll();
  }
}

export function initQueue() {
  $('vramBtn').onclick = e => {
    e.stopPropagation();
    setSysPop($('sysPop').hidden);
  };
  $('qBtn').onclick = e => {
    e.stopPropagation();
    setQueuePop($('queue').hidden);
  };
  document.addEventListener('click', e => {
    if(!$('sysPop').hidden && !$('sysWrap').contains(e.target)) setSysPop(false);
    if(!$('queue').hidden && !$('qWrap').contains(e.target)) setQueuePop(false);
  });
  document.addEventListener('keydown', e => {
    if(e.key === 'Escape'){
      if(!$('queue').hidden) setQueuePop(false);
      if(!$('sysPop').hidden) setSysPop(false);
    }
  });
  $('qClear').onclick = () => fetch('/api/queue', {method:'DELETE'}).catch(() => {});
  $('gen').onclick = () => generate();
  $('stop').onclick = async () => { if(runningId) await fetch('/api/queue/' + encodeURIComponent(runningId), {method:'DELETE'}).catch(()=>{}); };
  document.addEventListener('keydown', e => { if(e.key==='Enter' && (e.ctrlKey||e.metaKey)){ e.preventDefault(); generate(); } });
  document.addEventListener('visibilitychange', () => {
    if(document.hidden){ clearTimeout(pollTimer); pollTimer = null; }
    else poll();
  });
  $('freeC').onclick = async () => { await fetch('/api/free/comfy', {method:'POST'}).catch(()=>{}); toast(t('studio.queue.unloadedComfyUIModels')); pollSoon(800); };
  $('freeF').onclick = async () => { await fetch('/api/free/forge', {method:'POST'}).catch(()=>{}); toast(t('studio.queue.unloadedForgeNeoModels')); pollSoon(800); };
  for(const [eid, btnId] of [['comfy', 'engToggleC'], ['forge', 'engToggleF']]){
    const btn = $(btnId);
    if(!btn) continue;
    btn.onclick = async () => {
      const running = ['starting', 'ready'].includes(engInfo[eid]?.state);
      btn.disabled = true;
      try{
        await (running ? stopEngine(eid) : startEngine(eid));
        pollSoon(500);
      }catch(err){
        toast(err.message, 6000);
        syncSysEngineBtns();
      }
    };
  }
  $('freeO').onclick = async () => {
    try{ const j = await (await fetch('/api/free/ollama', {method:'POST'})).json(); toast(j.remaining?.length ? t('studio.queue.stillUnloading', {models: j.remaining.join(', ')}) : j.unloaded?.length ? t('studio.queue.unloaded')+j.unloaded.join(', ') : t('studio.queue.noLLMLoaded'), j.remaining?.length ? 6000 : undefined); }catch{ toast(t('studio.queue.canTConnectOllama')); }
    pollSoon(800);
  };
}
