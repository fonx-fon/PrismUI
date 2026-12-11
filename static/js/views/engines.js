// PrismUI で入れるエンジン（ComfyUI / Forge Neo）：導入・起動・停止・ログ（docs/engine-install.md）
// 状態はサーバーが /ws の "engines" で流す（queue.js が hub:engines として配る）
import { $, askConfirm, el, toast } from '../core/dom.js';
import { t } from '../core/i18n.js';

const IDS = ['comfy', 'forge'];
let snap = null;
let isLocal = null;  // GET /api/engines が返すこの PC からの接続判定（WS 更新では上書きしない）
const listeners = new Set();

export const engineSnap = () => snap;
export function onEngines(fn){ listeners.add(fn); return () => listeners.delete(fn); }
function setSnap(s){
  if(!s || !s.engines) return;
  if('local' in s) isLocal = !!s.local;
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

export const startEngine = eid => call(`/api/engines/${eid}/start`);
export const stopEngine = eid => call(`/api/engines/${eid}/stop`);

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

// ---------- 設定画面内のエンジン管理（ComfyUI / Forge Neo / VRAM・自動起動へ統合） ----------
// 管理エンジンの話（自動起動の欄・data-eng-alt の付いたタブ名と説明）を出すか
function showManagedText(show){
  const card = $('engAutostartBox')?.closest('.cfg-card');
  if(card) card.hidden = !show;
  for(const n of document.querySelectorAll('[data-eng-alt]')){
    n.dataset.engKey ||= n.dataset.i18n;
    const k = show ? n.dataset.engKey : n.dataset.engAlt;
    if(n.dataset.i18n !== k){ n.dataset.i18n = k; n.textContent = t(k); }
  }
}

export function mountEngineSettings({cards, autostartBox, onInstall, onStateChange, onDirty} = {}){
  let timer = null;
  const logs = {};
  const drafts = {};  // { [eid]: { args: string } }（フッター「保存」待ちの編集値）
  let pending = false;

  const isEditing = () => {
    const a = document.activeElement;
    // 読み取り専用の欄（管理中の接続先）は編集ではない。含めると、そこにフォーカスがある間は状態の描き直しが止まる
    if(!a || a.tagName !== 'INPUT' || a.type === 'checkbox' || a.readOnly) return false;
    return Object.values(cards || {}).some(c => c.bodyBox?.contains(a));
  };
  const redraw = () => { if(pending && !isEditing()){ pending = false; draw(); } };
  const onFocusOut = e => {
    const to = e.relatedTarget;
    const insideBtn = to && to.tagName === 'BUTTON' && Object.values(cards || {}).some(c => c.card?.contains(to));
    if(insideBtn) window.addEventListener('pointerup', () => setTimeout(redraw, 0), {once: true});
    else setTimeout(redraw, 0);
  };
  for(const c of Object.values(cards || {})) c.bodyBox?.addEventListener('focusout', onFocusOut);

  const autostartControl = (compact = false) => {
    const canLocal = isLocal !== false;
    const chk = el('input', 'eng-live-ctl'); chk.type = 'checkbox'; chk.checked = snap.autostart !== false;
    chk.disabled = !canLocal;
    if(!canLocal) chk.title = t('engines.localOnly');
    const lab = el('label', 'cfchk');
    lab.append(chk, el('span', '', t(compact ? 'engines.autostartShared' : 'engines.autostart')));
    chk.onchange = async () => {
      try{ await call('/api/engines', {autostart: chk.checked}, 'PUT'); }
      catch(err){ chk.checked = !chk.checked; toast(err.message, 5000); }
    };
    const wrap = el('div', 'cf eng-autostart');
    wrap.append(lab, el('small', '', t(compact ? 'engines.autostartShortNote' : 'engines.autostartNote')));
    return wrap;
  };

  const drawAutostart = () => {
    if(!autostartBox) return;
    autostartBox.replaceChildren();
    // 入れる入口を閉じていて（実験的機能のフラグ）、PrismUI で入れたエンジンもないときは、管理エンジンの話を出さない。
    // 状態を読む前も出さない側にしておく（読めたら出し直す。出していたものが消える見え方を避ける）
    const anyManaged = !!snap && IDS.some(eid => snap.engines[eid]?.managed && snap.engines[eid]?.installed);
    showManagedText(!!snap && (!!snap.install_enabled || anyManaged));
    if(!snap){ autostartBox.append(el('p', 'eng-note', t('engines.loading'))); return; }
    if(anyManaged){
      autostartBox.append(autostartControl(false));
    }else{
      autostartBox.append(el('p', 'eng-note', t('engines.autostartUnused')));
    }
  };

  const drawOne = (eid, slot) => {
    const {headBox, urlWrap, bodyBox} = slot;
    if(!headBox || !bodyBox) return;
    if(!snap){
      headBox.replaceChildren();
      bodyBox.replaceChildren(el('p', 'eng-note', t('engines.loading')));
      return;
    }
    const e = snap.engines[eid];
    if(!e) return;
    const canLocal = isLocal !== false;
    const managed = !!(e.managed && e.installed);
    const busy = snap.install?.running && (snap.install.engines || []).includes(eid);
    const urlLocked = !!(e.managed || busy);

    // --- ヘッダー（方式・状態・起動/停止 or 導入・使う/使わない） ---
    headBox.replaceChildren();
    const h = el('div', 'cfg-card-h');
    h.append(el('b', '', e.label));
    h.append(el('span', 'eng-mode ' + (urlLocked ? 'managed' : 'external'), t(urlLocked ? 'engines.modeManaged' : 'engines.modeExternal')));
    if(managed){
      h.append(el('span', 'eng-state ' + stateCls(e.state), stateText(e)));
      if(e.ref) h.append(el('span', 'eng-ver', t('engines.version', {ref: e.ref.length > 12 ? e.ref.slice(0, 7) : e.ref})));
    }else if(busy){
      h.append(el('span', 'eng-state busy', t('engines.installing')));
    }else if(e.partial){
      h.append(el('span', 'eng-state busy', t('engines.partial')));
    }else if(!e.enabled){
      h.append(el('span', 'eng-state', t('engines.stateDisabled')));
    }
    const right = el('span', 'right');
    if(managed){
      const running = e.state === 'starting' || e.state === 'ready';
      const sb = el('button', running ? 'ghost' : 'go', running ? t('engines.stop') : t('engines.start'));
      sb.type = 'button';
      sb.disabled = !canLocal || busy || e.state === 'stopping';
      if(!canLocal) sb.title = t('engines.localOnly');
      sb.onclick = async () => {
        sb.disabled = true;
        try{ await (running ? stopEngine(eid) : startEngine(eid)); }
        catch(err){ toast(err.message, 6000); sb.disabled = false; }
      };
      right.append(sb);
    }else if(snap.install_enabled){
      // 入れる入口は実験的機能のフラグ（config.json の engine_install）で閉じている
      const ib = el('button', e.partial ? 'go' : 'ghost', e.partial ? t('engines.reinstall') : t('engines.install'));
      ib.type = 'button';
      ib.disabled = !canLocal || busy || !snap.supported;
      if(!canLocal) ib.title = t('engines.localOnly');
      ib.onclick = () => onInstall?.(eid);
      right.append(ib);
    }
    h.append(right);
    headBox.append(h);

    // 使う／使わない（即時反映）
    const chk = el('input', 'eng-live-ctl'); chk.type = 'checkbox'; chk.checked = e.enabled;
    chk.disabled = !canLocal;
    if(!canLocal) chk.title = t('engines.localOnly');
    const lab = el('label', 'cfchk'); lab.append(chk, el('span', '', t('engines.useBackend', {label: e.label})));
    chk.onchange = async () => {
      try{
        const j = await call(`/api/engines/${eid}`, {enabled: chk.checked}, 'PUT');
        window.dispatchEvent(new CustomEvent('hub:backends-changed', {detail: {backend: j.backend}}));
      }
      catch(err){ toast(err.message, 5000); chk.checked = !chk.checked; }
    };
    const f0 = el('div', 'cf'); f0.append(lab);
    headBox.append(f0);

    // --- URL 欄（外部連携のときだけ表示。管理中・導入中はポートから自動決定） ---
    if(urlWrap){
      urlWrap.hidden = urlLocked;
      urlWrap.classList.toggle('off', !e.enabled);
    }

    // --- ボディ（管理設定 / 導入案内 / ログ / アンインストール） ---
    bodyBox.replaceChildren();
    if(snap.install?.running){
      bodyBox.append(el('p', 'eng-msg warn', t('engines.installingNow')));
    }
    if(e.partial && !busy){
      // 入れる入口を閉じているときは「入れ直す」ボタンがないので、消し方だけを案内する
      bodyBox.append(el('p', 'eng-note', t(snap.install_enabled ? 'engines.partialNote' : 'engines.partialNoteNoInstall')));
    }

    if(managed){
      const cfgWrap = el('div', e.enabled ? '' : 'cf off');

      // 接続先：外部連携の URL 欄と同じ位置・見た目で、書き換えられない形で出す。
      // ポートは起動時に空いている番号を PrismUI が選ぶので、画面では変えさせない（docs/engine-install.md）
      const uf = el('div', 'cf eng-url-wrap');
      const urlId = `engUrl_${eid}`;
      const urlLab = el('label', '', t(eid === 'comfy' ? 'settings.comfyuiURL' : 'settings.forgeNeoURL'));
      urlLab.htmlFor = urlId;
      const url = el('input', 'eng-url-ro'); url.id = urlId; url.readOnly = true; url.tabIndex = -1;
      url.value = e.url || `http://127.0.0.1:${e.port}`;
      uf.append(urlLab, url);
      cfgWrap.append(uf);

      const af = el('div', 'cf eng-args');
      const args = el('input'); args.spellcheck = false; args.value = drafts[eid]?.args ?? (e.args || []).join(' ');
      args.dataset.engDraft = '1'; args.disabled = !canLocal;
      args.placeholder = eid === 'comfy' ? '--fast' : '--sage';
      if(!canLocal) args.title = t('engines.localOnly');
      af.append(el('label', '', t('engines.extraArgs')), args);
      args.addEventListener('input', () => {
        if(args.value.trim() === (e.args || []).join(' ').trim()) delete drafts[eid];
        else drafts[eid] = {args: args.value};
        onDirty?.();
      });
      cfgWrap.append(af, el('small', 'eng-sub', t(canLocal ? 'engines.argsNoteSave' : 'engines.localOnly')));
      bodyBox.append(cfgWrap);

      const autoWrap = el('div', 'eng-auto-inline');
      autoWrap.append(autostartControl(true));
      bodyBox.append(autoWrap);
    }else if(!e.partial && !busy){
      const hint = el('div', 'eng-install-hint');
      hint.append(el('p', '', t(!snap.install_enabled ? 'engines.externalHint' : snap.supported ? 'engines.externalInstallHint' : 'engines.unsupported')));
      bodyBox.append(hint);
    }

    if(e.installed || e.partial){
      const lb = logs[eid] ||= logBox(eid);
      const det = el('details', 'eng-det');
      det.open = !!lb.isOpen;
      det.ontoggle = () => { lb.isOpen = det.open; if(det.open) lb.load(); };
      det.append(el('summary', '', t('engines.log')), lb);
      bodyBox.append(det);
      if(det.open) lb.load();
      if(!busy && canLocal){
        const dangerRow = el('div', 'eng-danger-row');
        const ub = el('button', 'ghost danger eng-uninst', t('engines.uninstall')); ub.type = 'button';
        ub.onclick = async () => {
          const ok = await askConfirm({title: t('engines.uninstallTitle', {label: e.label}), message: t('engines.uninstallMsg', {label: e.label}), okLabel: t('engines.uninstall')});
          if(!ok) return;
          ub.disabled = true;
          try{ delete drafts[eid]; await call(`/api/engines/${eid}/uninstall`); toast(t('engines.uninstalled', {label: e.label}), 4000); }
          catch(err){ toast(err.message, 6000); ub.disabled = false; }
        };
        dangerRow.append(ub);
        bodyBox.append(dangerRow);
      }
    }
  };

  const draw = () => {
    if(isEditing()){ pending = true; return; }
    for(const [eid, slot] of Object.entries(cards || {})) drawOne(eid, slot);
    drawAutostart();
    for(const lb of Object.values(logs)) if(lb.isOpen) lb.restore();
    if(snap) onStateChange?.(snap);
  };

  // フッターの「保存」から、変更がある管理エンジンの起動引数をまとめて保存する
  const saveEdits = async () => {
    let needsRestart = false;
    if(isLocal === false) return {needsRestart};
    for(const eid of IDS){
      const d = drafts[eid];
      const e = snap?.engines?.[eid];
      if(!d || !e?.managed || !e.installed) continue;
      const argsList = d.args.split(/\s+/).filter(Boolean);
      if(argsList.join(' ') === (e.args || []).join(' ')){ delete drafts[eid]; continue; }
      try{
        await call(`/api/engines/${eid}`, {args: argsList}, 'PUT');
        delete drafts[eid];
        if(e.state !== 'stopped' && e.state !== 'exited') needsRestart = true;
      }catch(err){
        const ex = new Error(err.message);
        ex.engineId = eid;
        throw ex;
      }
    }
    return {needsRestart};
  };

  const tick = () => {
    for(const [id, lb] of Object.entries(logs)){
      if(lb.isOpen && ['starting', 'ready'].includes(snap?.engines?.[id]?.state)) lb.load();
    }
  };
  const off = onEngines(draw);
  const stop = () => {
    off();
    clearInterval(timer);
    for(const c of Object.values(cards || {})) c.bodyBox?.removeEventListener('focusout', onFocusOut);
    for(const k of Object.keys(drafts)) delete drafts[k];
  };
  timer = setInterval(tick, 4000);
  draw();
  loadEngines();
  return {stop, saveEdits, hasDrafts: () => Object.keys(drafts).length > 0};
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
      message: t('engines.confirmLead', {names}),
      details: [
        {label: t('engines.confirmPlace'), value: pf.path, mono: true, note: t('engines.confirmPlaceNote')},
        {label: t('engines.confirmSize'), value: t('engines.confirmSizeVal', {gb: pf.need_gb})},
        {label: t('engines.confirmTime'), value: t('engines.confirmTimeVal')},
        {label: t('engines.confirmSrc'), value: t('engines.confirmSrcVal')},
      ],
      foot: t('engines.confirmFoot'),
      wide: true,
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
