// PrismUI で入れるエンジン（ComfyUI / Forge Neo）：導入・起動・停止・ログ（docs/engine-install.md）
// 状態はサーバーが /ws の "engines" で流す（queue.js が hub:engines として配る）
import { $, askConfirm, el, toast } from '../core/dom.js';
import { t } from '../core/i18n.js';

const IDS = ['comfy', 'forge'];
let snap = null;
const listeners = new Set();

export const engineSnap = () => snap;
export function onEngines(fn){ listeners.add(fn); return () => listeners.delete(fn); }
function setSnap(s){
  if(!s || !s.engines) return;
  snap = s;
  for(const fn of listeners){ try{ fn(s); }catch(e){ console.error(e); } }
}
export async function loadEngines(){
  try{ setSnap(await fetch('/api/engines').then(r => r.json())); }catch{ /* サーバーにつながらない */ }
  return snap;
}
window.addEventListener('hub:engines', e => setSnap(e.detail));

async function call(url, body, method = 'POST'){
  const r = await fetch(url, {method, headers: {'Content-Type': 'application/json'}, body: body === undefined ? undefined : JSON.stringify(body)});
  const j = await r.json().catch(() => ({}));
  if(!r.ok) throw new Error(j.detail || r.statusText);
  setSnap(j);
  return j;
}

const label = eid => snap?.engines?.[eid]?.label || eid;
const stateText = e => e.state === 'exited' ? t('engines.state.exited', {code: e.exit_code ?? '?'}) : t('engines.state.' + e.state);
const stateCls = s => s === 'ready' ? 'ok' : s === 'exited' ? 'ng' : s === 'stopped' ? '' : 'busy';

async function fetchLog(id, lines = 80){
  try{ return await fetch(`/api/engines/${id}/log?lines=${lines}`).then(r => r.json()); }catch{ return {name: '', text: ''}; }
}

// ログの欄（末尾を出す。動いている間は数秒ごとに読み直す）
function logBox(id){
  const wrap = el('div', 'eng-log');
  const head = el('div', 'eng-log-h');
  const name = el('span', 'eng-log-name');
  const refresh = el('button', 'ghost', t('engines.refreshLog')); refresh.type = 'button';
  const open = el('button', 'ghost', t('engines.openLogs')); open.type = 'button';
  head.append(name, refresh, open);
  const pre = el('pre', 'eng-log-text');
  wrap.append(head, pre);
  // 末尾を追うか・どこまで読んだか。画面を描き直すと pre が付け直されて先頭に戻るので、表示中のスクロールだけで覚える
  let stick = true, top = 0;
  pre.addEventListener('scroll', () => {
    if(!pre.isConnected || !pre.clientHeight) return;
    stick = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
    top = pre.scrollTop;
  });
  const restore = () => { pre.scrollTop = stick ? pre.scrollHeight : top; };
  const load = async () => {
    const j = await fetchLog(id);
    name.textContent = j.name || t('engines.noLog');
    pre.textContent = j.text || '';
    restore();
  };
  refresh.onclick = load;
  open.onclick = () => call('/api/engines/open-logs').catch(err => toast(err.message, 5000));
  wrap.load = load;
  wrap.restore = restore;
  return wrap;
}

// ---------- 設定の「エンジン」欄 ----------
export function renderEnginesPane(box, {onInstall} = {}){
  let timer = null;
  const logs = {};
  let pending = false;
  // ポート・引数を打っている途中で状態が届いても、書き換えずに欄を離れてから描き直す。
  // 欄から「保存」などのボタンへ移ったときは、押し終わる（click が届く）まで待つ（先に描き直すとボタンが消えて押せない）
  const redraw = () => { if(pending && !typing()){ pending = false; draw(); } };
  const onFocusOut = e => {
    const to = e.relatedTarget;
    if(to && box.contains(to) && to.tagName === 'BUTTON') window.addEventListener('pointerup', () => setTimeout(redraw, 0), {once: true});
    else setTimeout(redraw, 0);
  };
  box.addEventListener('focusout', onFocusOut);
  const typing = () => box.contains(document.activeElement) && document.activeElement.tagName === 'INPUT' && document.activeElement.type !== 'checkbox';
  const draw = () => {
    if(!box.isConnected){ stop(); return; }
    if(typing()){ pending = true; return; }
    box.replaceChildren();
    if(!snap) { box.append(el('p', 'eng-note', t('engines.loading'))); return; }
    if(!snap.supported){ box.append(el('p', 'eng-note', t('engines.unsupported'))); }
    box.append(el('p', 'eng-note', t('engines.paneLead')));
    if(IDS.some(eid => snap.engines[eid]?.installed)) box.append(autostartRow());
    for(const eid of IDS) box.append(engineCard(snap.engines[eid]));
    const inst = snap.install || {};
    if(inst.running) box.append(el('p', 'eng-msg warn', t('engines.installingNow')));
    for(const lb of Object.values(logs)) if(lb.isOpen) lb.restore();
  };
  // PrismUI と一緒に起動する（今のバックエンドだけ。切り替えたら切り替えた先も。docs/engine-install.md 14・15 章）
  const autostartRow = () => {
    const chk = el('input'); chk.type = 'checkbox'; chk.checked = snap.autostart !== false;
    const lab = el('label', 'cfchk'); lab.append(chk, el('span', '', t('engines.autostart')));
    chk.onchange = async () => {
      try{ await call('/api/engines', {autostart: chk.checked}, 'PUT'); }
      catch(err){ chk.checked = !chk.checked; toast(err.message, 5000); }
    };
    const wrap = el('div', 'cf eng-autostart');
    wrap.append(lab, el('small', 'eng-sub', t('engines.autostartNote')));
    return wrap;
  };
  const engineCard = e => {
    const c = el('div', 'cfg-card eng-card');
    const h = el('div', 'cfg-card-h');
    const st = el('span', 'eng-state ' + (e.installed ? stateCls(e.state) : ''), e.installed ? stateText(e) : (e.partial ? t('engines.partial') : t('engines.notInstalled')));
    h.append(el('b', '', e.label), st);
    const right = el('span', 'right');
    h.append(right);
    c.append(h);
    const busy = snap.install?.running && (snap.install.engines || []).includes(e.id);

    if(e.installed){
      const running = e.state === 'starting' || e.state === 'ready';
      const sb = el('button', running ? 'ghost' : 'go', running ? t('engines.stop') : t('engines.start')); sb.type = 'button';
      sb.disabled = busy || e.state === 'stopping';
      sb.onclick = async () => {
        sb.disabled = true;
        try{ await call(`/api/engines/${e.id}/${running ? 'stop' : 'start'}`); }
        catch(err){ toast(err.message, 6000); sb.disabled = false; }
      };
      right.append(sb);
      if(e.ref) c.append(el('div', 'eng-sub', t('engines.version', {ref: e.ref.length > 12 ? e.ref.slice(0, 7) : e.ref})));
    }else{
      const ib = el('button', 'go', e.partial ? t('engines.reinstall') : t('engines.install')); ib.type = 'button';
      ib.disabled = busy || !snap.supported;
      ib.onclick = () => onInstall?.(e.id);
      right.append(ib);
      if(e.partial) c.append(el('p', 'eng-note', t('engines.partialNote')));
    }

    // 使う／使わない（URL で外のものにつないでいる場合も同じ）
    const chk = el('input'); chk.type = 'checkbox'; chk.checked = e.enabled;
    const lab = el('label', 'cfchk'); lab.append(chk, el('span', '', t('engines.useBackend', {label: e.label})));
    chk.onchange = async () => {
      try{
        const j = await call(`/api/engines/${e.id}`, {enabled: chk.checked}, 'PUT');
        window.dispatchEvent(new CustomEvent('hub:backends-changed', {detail: {backend: j.backend}}));
      }
      catch(err){ toast(err.message, 5000); chk.checked = !chk.checked; }
    };
    const f0 = el('div', 'cf'); f0.append(lab);
    c.append(f0);

    if(e.managed && e.installed){
      const row = el('div', 'eng-cfg');
      const pf = el('div', 'cf eng-port'); const port = el('input'); port.type = 'number'; port.min = 1024; port.max = 65535; port.value = e.port;
      pf.append(el('label', '', t('engines.port')), port);
      const af = el('div', 'cf eng-args'); const args = el('input'); args.spellcheck = false; args.value = (e.args || []).join(' ');
      args.placeholder = e.id === 'comfy' ? '--fast' : '--sage';
      af.append(el('label', '', t('engines.extraArgs')), args);
      const save = el('button', 'ghost', t('common.save')); save.type = 'button';
      save.onclick = async () => {
        try{
          await call(`/api/engines/${e.id}`, {port: +port.value, args: args.value.split(/\s+/).filter(Boolean)}, 'PUT');
          toast(t(e.state === 'stopped' || e.state === 'exited' ? 'engines.saved' : 'engines.savedRestart'), 4000);
        }catch(err){ toast(err.message, 5000); }
      };
      row.append(pf, af, save);
      c.append(row, el('small', 'eng-sub', t('engines.argsNote')));
    }

    if(e.installed || e.partial){
      const lb = logs[e.id] ||= logBox(e.id);
      const det = el('details', 'eng-det');
      det.open = !!lb.isOpen;
      det.ontoggle = () => { lb.isOpen = det.open; if(det.open) lb.load(); };
      det.append(el('summary', '', t('engines.log')), lb);
      c.append(det);
      if(det.open) lb.load();
      if(!busy){
        const ub = el('button', 'ghost danger eng-uninst', t('engines.uninstall')); ub.type = 'button';
        ub.onclick = async () => {
          const ok = await askConfirm({title: t('engines.uninstallTitle', {label: e.label}), message: t('engines.uninstallMsg', {label: e.label}), okLabel: t('engines.uninstall')});
          if(!ok) return;
          ub.disabled = true;
          try{ await call(`/api/engines/${e.id}/uninstall`); toast(t('engines.uninstalled', {label: e.label}), 4000); }
          catch(err){ toast(err.message, 6000); ub.disabled = false; }
        };
        c.append(ub);
      }
    }
    return c;
  };
  // 動いている間はログを読み直す
  const tick = () => { for(const [id, lb] of Object.entries(logs)) if(lb.isOpen && ['starting', 'ready'].includes(snap?.engines?.[id]?.state)) lb.load(); };
  const off = onEngines(draw);
  const stop = () => { off(); clearInterval(timer); box.removeEventListener('focusout', onFocusOut); };
  timer = setInterval(() => { if(!box.isConnected) stop(); else tick(); }, 4000);
  draw();
  loadEngines();
  return stop;
}

// ---------- 導入（かんたん設定の「PrismUI で入れる」） ----------

export function renderInstall(box, {preselect = null, onFinished, outputDir = ''} = {}){
  let sel = new Set(preselect ? [preselect] : IDS);
  let pf = null;
  let pfSeq = 0;
  let logTimer = null;
  let logOpen = true;   // 導入のログを閉じたら、描き直しても閉じたまま
  const logEl = logBox('install');
  const stop = () => { off(); clearInterval(logTimer); };

  const checkPreflight = async () => {
    const seq = ++pfSeq;
    pf = null; draw();
    try{ const j = await fetch('/api/engines/preflight?engines=' + [...sel].join(',')).then(r => r.json()); if(seq === pfSeq){ pf = j; draw(); } }
    catch{ if(seq === pfSeq){ pf = {ok: false, checks: [], error: true}; draw(); } }
  };

  const chooser = () => {
    const frag = el('div');
    const inst = snap.install || {};
    if(inst.interrupted) frag.append(el('p', 'eng-msg warn', t('engines.interrupted')));
    if(inst.error) frag.append(el('p', 'eng-msg err', t('engines.lastError', {msg: inst.error})));
    const c = el('div', 'su-card');
    c.append(el('div', 'su-card-h', t('engines.chooseTitle')));
    for(const eid of IDS){
      const e = snap.engines[eid];
      const chk = el('input'); chk.type = 'checkbox'; chk.checked = sel.has(eid) && !e.installed; chk.disabled = e.installed;
      if(e.installed) sel.delete(eid);
      chk.onchange = () => { chk.checked ? sel.add(eid) : sel.delete(eid); checkPreflight(); };
      const lab = el('label', 'su-chk'); lab.append(chk, el('span', '', e.installed ? t('engines.alreadyInstalled', {label: e.label}) : t('engines.choose.' + eid)));
      c.append(lab);
    }
    c.append(el('p', 'su-note', t('engines.chooseNote')));
    frag.append(c);

    const pc = el('div', 'su-card');
    pc.append(el('div', 'su-card-h', t('engines.checkTitle')));
    if(!pf) pc.append(el('p', 'su-note', t('engines.checking')));
    else if(pf.error) pc.append(el('p', 'su-msg err', t('engines.cantCheck')));
    else for(const ck of pf.checks){
      const r = el('div', 'su-row ' + (ck.ok ? 'ok' : 'ng'));
      r.append(el('span', 'mark', ck.ok ? '✓' : '✕'));
      const body = el('div', 'body');
      body.append(el('div', 'ttl', t(`engines.check.${ck.id}.${ck.ok ? 'ok' : 'ng'}`, ck.detail || {})));
      if(!ck.ok) body.append(el('div', 'det', t(`engines.check.${ck.id}.hint`, ck.detail || {})));
      r.append(body);
      pc.append(r);
    }
    frag.append(pc);

    const oc = el('div', 'su-card');
    oc.append(el('div', 'su-card-h', t('engines.outTitle')));
    const f = el('div', 'su-f');
    const out = el('input'); out.id = 'engOut'; out.spellcheck = false; out.value = outputDir || '';
    f.append(el('label', '', t('setup.outLabel')), out);
    oc.append(f, el('p', 'su-note', t('engines.outNote')));
    frag.append(oc);
    frag.append(el('p', 'su-note', t('engines.whereNote', {path: pf?.path || ''})));
    return frag;
  };

  const progress = () => {
    const inst = snap.install || {};
    const frag = el('div');
    if(inst.running) frag.append(el('p', 'eng-msg warn', t('engines.dontStop')));
    const c = el('div', 'su-card');
    c.append(el('div', 'su-card-h', inst.running ? t('engines.installing') : inst.error ? t('engines.failed') : t('engines.finished')));
    if(inst.step === 'tools' && inst.running) c.append(row('busy', t('engines.step.tools')));
    for(const eid of inst.engines || []){
      const done = (inst.done || []).includes(eid);
      const cur = inst.current === eid;
      const mark = done ? 'ok' : cur ? (inst.error ? 'ng' : 'busy') : 'wait';
      const detail = cur && !done ? t('engines.step.' + inst.step) : '';
      c.append(row(mark, label(eid), detail));
    }
    if(inst.error) c.append(el('p', 'su-msg err', inst.error));
    frag.append(c);
    if(inst.running || inst.error){
      const det = el('details', 'eng-det'); det.open = logOpen;
      det.ontoggle = () => { logOpen = det.open; if(det.open) logEl.restore(); };
      det.append(el('summary', '', t('engines.installLog')), logEl);
      frag.append(det);
    }
    return frag;
  };

  const row = (mark, title, detail = '') => {
    const r = el('div', 'su-row ' + (mark === 'busy' ? 'warn' : mark));
    r.append(el('span', 'mark', {ok: '✓', ng: '✕', busy: '…', wait: '·'}[mark]));
    const body = el('div', 'body'); body.append(el('div', 'ttl', title));
    if(detail) body.append(el('div', 'det', detail));
    r.append(body);
    return r;
  };

  let shown = '';
  let finishedCalled = false;
  const draw = () => {
    if(!box.isConnected){ stop(); return; }
    if(!snap){ box.replaceChildren(el('p', 'su-note', t('engines.loading'))); return; }
    const inst = snap.install || {};
    const mode = inst.running || (inst.step === 'finished' && shown === 'progress') || (inst.error && shown === 'progress') ? 'progress' : 'choose';
    const keepOut = $('engOut')?.value;
    box.replaceChildren(mode === 'progress' ? progress() : chooser());
    if(keepOut !== undefined && $('engOut')) $('engOut').value = keepOut;
    if(mode === 'progress' && shown !== 'progress'){ clearInterval(logTimer); logTimer = setInterval(() => { if(snap?.install?.running) logEl.load(); }, 3000); }
    if(mode === 'progress'){ logEl.restore(); logEl.load(); }
    if(shown === 'progress' && inst.step === 'finished' && !inst.running && !finishedCalled){
      finishedCalled = true; onFinished?.(snap);
      // 画面を閉じたあとも終わりを待っていた場合は、ここで見張りをやめる
      if(!box.closest('dialog')?.open){ stop(); return; }
    }
    shown = mode;
    box.dispatchEvent(new CustomEvent('eng:mode', {detail: {mode, canStart: mode === 'choose' && !!pf?.ok && sel.size > 0, running: !!inst.running, finished: inst.step === 'finished' && !inst.running && !inst.error}}));
  };

  // 「入れる」を押したとき：確認してから始める
  box.startInstall = async () => {
    if(!pf?.ok || !sel.size) return false;
    const names = [...sel].map(label).join(' / ');
    const ok = await askConfirm({
      title: t('engines.confirmTitle'),
      message: t('engines.confirmMsg', {names, path: pf.path, gb: pf.need_gb}),
      okLabel: t('engines.installBtn'),
    });
    if(!ok) return false;
    const out = $('engOut')?.value.trim();
    try{
      if(out) await call('/api/setup/apply', {output_dir: out}).catch(() => {});
      shown = 'progress'; finishedCalled = false;
      await call('/api/engines/install', {engines: [...sel]});
    }catch(err){ shown = 'choose'; toast(err.message, 6000); draw(); return false; }
    return true;
  };

  const off = onEngines(draw);
  loadEngines().then(() => {
    if(snap?.install?.running){ shown = 'progress'; draw(); }
    else checkPreflight();   // 中で描く
  });
  return stop;
}
