import { t } from '../core/i18n.js';
import { $, askConfirm, el, postJSON, toast } from '../core/dom.js';
import { dl, dlUpdate } from './downloads.js';

const fmtBytes = b => {
  if (!b) return '0 B';
  if (b >= 1e9) return (b / 1e9).toFixed(2) + ' GB';
  if (b >= 1e6) return (b / 1e6).toFixed(b >= 1e8 ? 0 : 1) + ' MB';
  if (b >= 1e3) return (b / 1e3).toFixed(0) + ' KB';
  return b + ' B';
};
const fmtDate = s => {
  const d = new Date(s || '');
  return isNaN(d) ? '' : d.toLocaleDateString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit' });
};
const fmtTime = ts => {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  return isNaN(d) ? '' : d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
};
const fileLbl = f => [f.format, f.size, f.fp].filter(Boolean).join(' · ') || f.type || '';
const dlActive = tx => ['pending', 'downloading', 'verifying'].includes(tx.status);

function buildQuery(target, force) {
  const qs = new URLSearchParams();
  if (target.id) qs.set('id', target.id);
  else {
    if (target.kind) qs.set('kind', target.kind);
    if (target.rel) qs.set('rel', target.rel);
    if (target.profile) qs.set('profile', target.profile);
  }
  if (force) qs.set('force', 'true');
  return '/api/models/update-check?' + qs.toString();
}

function activeReplaceTask(target, localMeta) {
  const eid = target.id || localMeta?.entry_id || null;
  const rel = target.rel || localMeta?.rel || null;
  const kind = target.kind || localMeta?.kind || null;
  return dl.tasks.find(tx => {
    if (!dlActive(tx) || !tx.replace_target) return false;
    const rt = tx.replace_target;
    if (eid && rt.entry_id && rt.entry_id === eid) return true;
    if (rel && kind && rt.old_rel === rel && rt.kind === kind) return true;
    return false;
  }) || null;
}

// アクティブな更新ボックスを管理し、WS ダウンロード進捗でライブ更新する
const activeBoxes = new Set();
// 右ペイン再描画時のチラつき防止用クライアント側メモリキャッシュ（サーバー側の 30 分キャッシュと併用）
const clientCache = new Map();
const CLIENT_CACHE_TTL_MS = 30 * 60 * 1000;
const targetKey = target => target.id ? `id:${target.id}` : `ref:${target.profile || ''}|${target.kind || ''}|${target.rel || ''}`;

/** 情報補完・ベースモデル変更などで判定条件が変わったときにクライアント側キャッシュを破棄する */
export function clearUpdateCache(target = null) {
  if (!target) {
    clientCache.clear();
    return;
  }
  clientCache.delete(targetKey(target));
}

/** 更新チェック結果だけをキャッシュ共有で取得する（ヘッダーの新着バッジ表示用） */
export async function checkModelUpdate(target, { force = false } = {}) {
  const key = targetKey(target);
  const cached = !force ? clientCache.get(key) : null;
  if (cached && Date.now() - cached.at < CLIENT_CACHE_TTL_MS) return cached.data;
  const r = await fetch(buildQuery(target, force));
  const j = await r.json();
  if (!r.ok) throw new Error(j.detail || r.statusText);
  clientCache.set(key, { at: Date.now(), data: j });
  return j;
}

function renderProgressBlock(tx) {
  const wrap = el('div', 'upd-prog');
  const pct = tx.status === 'verifying' ? 100 : (tx.total ? Math.min(100, Math.round((tx.done / tx.total) * 100)) : 0);
  const label = tx.status === 'pending'
    ? t('downloads.waiting')
    : tx.status === 'verifying'
      ? t('downloads.verifying')
      : `${t('downloads.downloading')} ${pct}%`;
  const row = el('div', 'upd-prog-row');
  row.append(el('span', null, `${tx.version_name || tx.name} — ${label}`));
  if (tx.status === 'downloading' && tx.speed) row.append(el('small', null, `${fmtBytes(tx.speed)}/s`));
  const bar = el('div', 'upd-bar');
  const fill = el('i');
  fill.style.width = `${pct}%`;
  bar.append(fill);
  wrap.append(row, bar);
  return wrap;
}

/**
 * モデル詳細モーダル / モデル管理右ペインの両方で使う更新チェックボックスを描画・自動チェックする
 */
export function mountUpdateBox(container, target, { isCurrent = () => true, compact = false } = {}) {
  const box = el('div', 'upd-box' + (compact ? ' compact' : ''));
  container.replaceChildren(box);

  const state = {
    target,
    data: null,
    loading: false,
    error: null,
  };

  const render = () => {
    if (!box.isConnected) {
      activeBoxes.delete(entry);
      return;
    }
    box.innerHTML = '';
    box.className = 'upd-box' + (compact ? ' compact' : '');

    const activeTask = activeReplaceTask(target, state.data?.local);
    if (activeTask) {
      box.classList.add('busy');
      const head = el('div', 'upd-head-row');
      head.append(el('b', null, t('modelUpdate.updatingNow')));
      box.append(head, renderProgressBlock(activeTask));
      return;
    }

    if (state.loading) {
      box.classList.add('loading');
      const head = el('div', 'upd-head-row');
      head.append(el('span', 'upd-msg', t('modelUpdate.checking')));
      box.append(head);
      return;
    }

    if (state.error) {
      box.classList.add('err');
      const head = el('div', 'upd-head-row');
      head.append(el('span', 'upd-msg', t('modelUpdate.checkFailed', { msg: state.error })));
      const retry = el('button', 'ghost upd-ref', '↻');
      retry.type = 'button';
      retry.title = t('modelUpdate.recheck');
      retry.onclick = () => runCheck(true);
      head.append(retry);
      box.append(head);
      return;
    }

    const d = state.data;
    if (!d) return;

    if (d.status === 'no_civitai_id') {
      box.classList.add('none');
      box.append(el('span', 'upd-msg', t('modelUpdate.noCivitaiId')));
      return;
    }

    const status = d.status;
    const rec = (d.versions || []).find(v => v.id === d.recommended_version_id) || d.versions?.[0] || null;
    const head = el('div', 'upd-head-row');

    const titleWrap = el('div', 'upd-title-wrap');
    let badgeText = '';
    let badgeCls = '';
    let subText = '';
    let primaryLabel = '';
    let primaryGo = false;

    if (status === 'update_available') {
      box.classList.add('has-update');
      badgeText = t('modelUpdate.updateAvailable');
      badgeCls = 'acc';
      const extraCnt = Math.max(0, (d.newer_same_base?.filter(v => !v.early_access && !v.installed).length || 1) - 1);
      const pub = fmtDate(rec?.published);
      subText = [rec?.name, pub, extraCnt > 0 ? t('modelUpdate.moreVersions', { n: extraCnt }) : ''].filter(Boolean).join(' · ');
      primaryLabel = t('modelUpdate.updateReplace');
      primaryGo = true;
    } else if (status === 'file_replaced') {
      box.classList.add('warn');
      badgeText = t('modelUpdate.fileReplaced');
      badgeCls = 'warn';
      subText = t('modelUpdate.fileReplacedHint');
      primaryLabel = t('modelUpdate.redownloadReplace');
      primaryGo = true;
    } else if (status === 'early_access') {
      box.classList.add('warn');
      badgeText = t('modelUpdate.earlyAccessOnly');
      badgeCls = 'warn';
      subText = [rec?.name, fmtDate(rec?.published)].filter(Boolean).join(' · ');
      primaryLabel = t('modelUpdate.viewVersions');
    } else if (status === 'installed_newer') {
      box.classList.add('ok');
      badgeText = t('modelUpdate.installedNewer');
      badgeCls = 'ok';
      subText = rec ? t('modelUpdate.installedNewerDetail', { name: rec.name }) : '';
      primaryLabel = t('modelUpdate.viewVersions');
    } else if (status === 'other_base_available') {
      box.classList.add('ok');
      badgeText = t('modelUpdate.upToDateSameBase');
      badgeCls = 'ok';
      const bases = [...new Set((d.newer_other_base || []).map(v => v.base_norm || v.base_model).filter(Boolean))].slice(0, 3);
      subText = t('modelUpdate.otherBaseAvailable', { bases: bases.join(', ') });
      primaryLabel = t('modelUpdate.viewVersions');
    } else {
      box.classList.add('ok');
      badgeText = t('modelUpdate.upToDate');
      badgeCls = 'ok';
      const tm = fmtTime(d.checked_at);
      subText = tm ? (d.cached ? t('modelUpdate.checkedCached', { time: tm }) : t('modelUpdate.checkedAt', { time: tm })) : '';
      if ((d.versions?.length || 0) > 1) primaryLabel = t('modelUpdate.switchVersion');
    }

    titleWrap.append(el('span', 'upd-badge ' + badgeCls, badgeText));
    if (subText) titleWrap.append(el('span', 'upd-sub', subText));
    head.append(titleWrap);

    const refBtn = el('button', 'ghost upd-ref', '↻');
    refBtn.type = 'button';
    refBtn.title = t('modelUpdate.recheck');
    refBtn.onclick = () => runCheck(true);
    head.append(refBtn);
    box.append(head);

    if (primaryLabel && d.versions?.length) {
      const acts = el('div', 'upd-acts');
      const goBtn = el('button', primaryGo ? 'go' : '', primaryLabel);
      goBtn.type = 'button';
      goBtn.onclick = () => openReplaceDialog(d, target);
      acts.append(goBtn);
      if (d.checked_at && status !== 'up_to_date') {
        const tm = fmtTime(d.checked_at);
        if (tm) acts.append(el('span', 'upd-time', d.cached ? t('modelUpdate.checkedCached', { time: tm }) : t('modelUpdate.checkedAt', { time: tm })));
      }
      box.append(acts);
    }
  };

  const key = targetKey(target);
  let reqGen = 0;
  const runCheck = async (force = false) => {
    const myGen = ++reqGen;
    const cached = !force ? clientCache.get(key) : null;
    if (cached && Date.now() - cached.at < CLIENT_CACHE_TTL_MS) {
      state.data = cached.data;
      state.loading = false;
      state.error = null;
      render();
      return;
    }
    state.loading = true;
    state.error = null;
    render();
    try {
      const r = await fetch(buildQuery(target, force));
      const j = await r.json();
      if (myGen !== reqGen || !isCurrent() || !box.isConnected) return;
      if (!r.ok) throw new Error(j.detail || r.statusText);
      state.data = j;
      clientCache.set(key, { at: Date.now(), data: j });
    } catch (e) {
      if (myGen !== reqGen || !isCurrent() || !box.isConnected) return;
      state.error = e.message;
    } finally {
      if (myGen === reqGen && isCurrent() && box.isConnected) {
        state.loading = false;
        render();
      }
    }
  };

  for (const old of [...activeBoxes]) {
    if (!old.box.isConnected) activeBoxes.delete(old);
  }
  const entry = { render, runCheck, box };
  activeBoxes.add(entry);
  runCheck(false);
  return entry;
}

// ---------- 置き換え確認ダイアログ ----------
let dlgState = null;

function pickedVersion() {
  if (!dlgState) return null;
  const vs = dlgState.data.versions || [];
  const hit = vs.find(v => v.id === dlgState.vid && v.has_files);
  return hit || vs.find(v => v.has_files) || vs[0] || null;
}

function finalSaveFilename(inputName, origFileName) {
  const orig = (origFileName || '').trim();
  const dot = orig.lastIndexOf('.');
  const ext = dot > 0 ? orig.slice(dot) : '.safetensors';
  let name = (inputName || orig).trim();
  if (!name) return '';
  if (!name.toLowerCase().endsWith(ext.toLowerCase())) name += ext;
  return name;
}

function pickedFile(v) {
  const fs = v?.files || [];
  return fs.find(f => f.id === dlgState.fileId) || fs[0] || null;
}

function totalRefCount(refs) {
  return (refs?.dict?.length || 0) + (refs?.presets?.length || 0) + (refs?.param_presets?.length || 0);
}

function renderReplaceDialog() {
  if (!dlgState) return;
  const d = dlgState.data;
  const local = d.local || {};
  const v = pickedVersion();
  const f = pickedFile(v);
  const B = $('updBody');
  B.innerHTML = '';

  $('updSub').textContent = [d.model_name || local.filename, local.folder ? `${local.folder}/${local.filename}` : local.filename].filter(Boolean).join(' · ');

  // バージョン選択
  const vRow = el('div', 'upd-field');
  vRow.append(el('label', null, t('modelUpdate.selectVersion')));
  const vSel = el('select');
  const groups = [
    { label: t('modelUpdate.groupNewerSameBase'), list: (d.versions || []).filter(x => x.is_newer && x.same_base && x.has_files) },
    { label: t('modelUpdate.groupNewerOtherBase'), list: (d.versions || []).filter(x => x.is_newer && !x.same_base && x.has_files) },
    { label: t('modelUpdate.groupOther'), list: (d.versions || []).filter(x => !x.is_newer && x.has_files) },
  ];
  for (const grp of groups) {
    if (!grp.list.length) continue;
    const og = document.createElement('optgroup');
    og.label = grp.label;
    for (const x of grp.list) {
      const tags = [];
      if (x.base_model) tags.push(x.base_model);
      if (x.published) tags.push(fmtDate(x.published));
      if (x.is_current) tags.push(t('modelUpdate.tagCurrent'));
      else if (x.installed) tags.push(t('modelUpdate.tagInstalled'));
      if (x.early_access) tags.push('Early Access');
      const opt = new Option(`${x.name}${tags.length ? ' (' + tags.join(' · ') + ')' : ''}`, String(x.id));
      og.append(opt);
    }
    vSel.append(og);
  }
  if (v) vSel.value = String(v.id);
  vSel.onchange = () => {
    dlgState.vid = Number(vSel.value);
    const nv = pickedVersion();
    const nf = nv?.files?.[0] || null;
    dlgState.fileId = nf?.id ?? null;
    dlgState.filename = nf?.name || '';
    renderReplaceDialog();
  };
  vRow.append(vSel);
  B.append(vRow);

  // 注意バナー
  if (v?.early_access) {
    B.append(el('div', 'upd-warn', t('downloads.versionEarlyAccessCanT')));
  }
  if (v && !v.same_base && d.current?.base_model) {
    B.append(el('div', 'upd-warn', t('modelUpdate.differentBaseWarn', { oldBase: d.current.base_model, newBase: v.base_model || '?' })));
  }
  if (v && !v.is_current && v.installed && v.installed_paths?.length) {
    B.append(el('div', 'upd-info', t('modelUpdate.alreadyInstalledAt', { paths: v.installed_paths.join(' / ') })));
  }

  // ファイル選択（複数ある場合）
  if (v && v.files.length > 1) {
    const fRow = el('div', 'upd-field');
    fRow.append(el('label', null, t('downloads.file')));
    const fSel = el('select');
    for (const x of v.files) {
      const lbl = `${x.name} (${[fileLbl(x), fmtBytes(x.size_kb * 1024)].filter(Boolean).join(' · ')})${x.primary ? ' ★' : ''}`;
      fSel.add(new Option(lbl, String(x.id)));
    }
    if (f) fSel.value = String(f.id);
    fSel.onchange = () => {
      dlgState.fileId = Number(fSel.value);
      const nf = pickedFile(v);
      dlgState.filename = nf?.name || '';
      renderReplaceDialog();
    };
    fRow.append(fSel);
    B.append(fRow);
  }

  if (f && !f.scan_ok) {
    B.append(el('div', 'upd-warn', t('downloads.fileHasnTPassedCivitai')));
  }

  // 保存ファイル名（同じフォルダに保存）
  const nameRow = el('div', 'upd-field');
  nameRow.append(el('label', null, t('modelUpdate.saveFilename')));
  const nameIn = el('input');
  nameIn.type = 'text';
  nameIn.spellcheck = false;
  nameIn.value = dlgState.filename;
  nameIn.oninput = () => {
    dlgState.filename = nameIn.value;
    updateSummaryAndButton();
  };
  nameRow.append(nameIn);
  B.append(nameRow);

  // 変更サマリー
  const sum = el('dl', 'upd-summary');
  const oldVerName = d.current?.version_name || (d.current?.version_id ? `#${d.current.version_id}` : '—');
  sum.append(el('dt', null, t('downloads.version')), el('dd', null, `${oldVerName}  →  ${v?.name || '—'}`));
  sum.append(el('dt', null, t('downloads.size')), el('dd', null, f ? fmtBytes(f.size_kb * 1024) : '—'));
  const destDd = el('dd', 'mono');
  sum.append(el('dt', null, t('modelUpdate.saveFolder')), destDd);
  B.append(sum);

  // トリガーワード差分
  const diff = v?.word_diff;
  if (diff && (diff.added?.length || diff.removed?.length)) {
    const dBox = el('div', 'upd-diff');
    dBox.append(el('div', 'upd-sec-h', t('modelUpdate.triggerDiff')));
    const chips = el('div', 'upd-diff-chips');
    for (const w of diff.added || []) chips.append(el('span', 'upd-chip add', `+ ${w}`));
    for (const w of diff.removed || []) chips.append(el('span', 'upd-chip del', `- ${w}`));
    dBox.append(chips);
    B.append(dBox);
  }

  // 更新内容（バージョン説明）
  if (v?.description?.trim()) {
    const dets = el('details', 'upd-notes');
    dets.append(el('summary', null, t('modelUpdate.versionNotes')));
    dets.append(el('div', 'desc', v.description.trim()));
    B.append(dets);
  }

  // オプション（旧版削除・参照書き換え）
  const opts = el('div', 'upd-opts');
  const delWrap = el('label', 'upd-chk');
  const delChk = el('input');
  delChk.type = 'checkbox';
  delChk.checked = dlgState.deleteOld;
  delChk.onchange = () => {
    dlgState.deleteOld = delChk.checked;
    updateSummaryAndButton();
  };
  const delSpan = el('span');
  delWrap.append(delChk, delSpan);
  const sameNote = el('div', 'upd-info', t('modelUpdate.sameFilenameOverwrite'));
  opts.append(delWrap, sameNote);

  const refs = d.refs || {};
  const refCnt = totalRefCount(refs);
  const refWrap = el('div', 'upd-ref-opt');
  if (refCnt > 0) {
    const rLbl = el('label', 'upd-chk');
    const rChk = el('input');
    rChk.type = 'checkbox';
    rChk.checked = dlgState.updateRefs;
    rChk.onchange = () => { dlgState.updateRefs = rChk.checked; };
    rLbl.append(rChk, el('span', null, t('modelUpdate.updateRefsOption', { n: refCnt })));
    refWrap.append(rLbl);
    const rChips = el('div', 'upd-ref-chips');
    for (const dn of refs.dict || []) rChips.append(el('span', 'mmr-refchip', dn));
    for (const pn of refs.presets || []) rChips.append(el('span', 'mmr-refchip pr', t('modelsMgr.preset') + pn));
    for (const pp of refs.param_presets || []) rChips.append(el('span', 'mmr-refchip pr', t('modelUpdate.paramPresetItem', { name: pp })));
    refWrap.append(rChips);
    opts.append(refWrap);
  }

  if (local.has_memo || local.has_manual_base) {
    opts.append(el('div', 'hint', t('modelUpdate.metaCarryNote')));
  }
  if (!d.key_set) {
    opts.append(el('div', 'hint', t('downloads.modelsRequireLoginNeedCivitai')));
  }
  B.append(opts);

  const updateSummaryAndButton = () => {
    const finalName = finalSaveFilename(dlgState.filename, f?.name);
    const sameFile = !!finalName && finalName.toLowerCase() === (local.filename || '').toLowerCase();
    destDd.textContent = (local.folder ? `${local.folder}/` : '') + (finalName || '?');
    delWrap.hidden = sameFile;
    sameNote.hidden = !sameFile;
    delSpan.textContent = t('modelUpdate.deleteOldOption', {
      filename: local.filename || '',
      size: fmtBytes(local.total_size || 0),
    });
    if (refCnt > 0) {
      // LoRA の同名上書き時は stem が変わらないため参照書き換え不要（ckpt は version_id 更新があるので表示維持）
      refWrap.hidden = local.kind === 'lora' && sameFile;
    }
    const goBtn = $('updGo');
    goBtn.disabled = dlgState.busy || !v || !f;
    goBtn.textContent = dlgState.busy
      ? t('modelUpdate.starting')
      : (sameFile || dlgState.deleteOld ? t('modelUpdate.startReplace') : t('modelUpdate.startAddNew'));
  };
  updateSummaryAndButton();
}

async function submitReplace(forceOverwrite = false) {
  if (!dlgState || dlgState.busy) return;
  const v = pickedVersion();
  const f = pickedFile(v);
  if (!v || !f) return;

  const curState = dlgState;
  curState.busy = true;
  renderReplaceDialog();
  try {
    const payload = {
      entry_id: curState.target.id || curState.data.local?.entry_id || null,
      kind: curState.target.kind || curState.data.local?.kind || null,
      rel: curState.target.rel || curState.data.local?.rel || null,
      profile: curState.target.profile || curState.data.local?.profile || null,
      version_id: v.id,
      file_id: f.id,
      delete_old: curState.deleteOld,
      update_refs: curState.updateRefs,
      overwrite: forceOverwrite,
      filename: (curState.filename || '').trim(),
    };
    const r = await postJSON('/api/models/replace', payload);
    const j = await r.json();
    if (dlgState !== curState) return;
    if (r.status === 409 && j.detail?.code === 'file_exists' && !forceOverwrite) {
      curState.busy = false;
      renderReplaceDialog();
      const ok = await askConfirm({
        title: t('downloads.overwriteExistingFile'),
        message: t('downloads.overwriteExistingModelFileDownload', { detail: j.detail.message }),
        okLabel: t('downloads.overwriteDownload'),
      });
      if (ok && dlgState === curState) await submitReplace(true);
      return;
    }
    if (!r.ok) {
      const msg = typeof j.detail === 'string' ? j.detail : (j.detail?.message || r.statusText);
      throw new Error(msg);
    }
    dlUpdate(j);
    toast(t('downloads.downloadStarted') + j.name, 2200);
    curState.busy = false;
    if ($('updDlg').open) $('updDlg').close();
    for (const b of activeBoxes) b.render();
  } catch (e) {
    toast(t('downloads.canTDownload') + e.message, 6000);
  } finally {
    curState.busy = false;
    if (dlgState === curState && $('updDlg').open) renderReplaceDialog();
  }
}

export function openReplaceDialog(checkData, target) {
  const vs = checkData.versions || [];
  const rec = vs.find(v => v.id === checkData.recommended_version_id && v.has_files)
    || vs.find(v => v.has_files)
    || vs[0]
    || null;
  const f0 = rec?.files?.[0] || null;
  dlgState = {
    data: checkData,
    target,
    vid: rec?.id ?? null,
    fileId: f0?.id ?? null,
    filename: f0?.name || '',
    deleteOld: true,
    updateRefs: true,
    busy: false,
  };
  renderReplaceDialog();
  const dlg = $('updDlg');
  if (!dlg.open) dlg.showModal();
}

export function initModelUpdate() {
  const dlg = $('updDlg');
  if (!dlg) return;
  const close = () => {
    if (dlgState?.busy) return;
    if (dlg.open) dlg.close();
  };
  $('updClose').onclick = close;
  $('updCancel').onclick = close;
  $('updGo').onclick = () => submitReplace(false);
  dlg.oncancel = e => { if (dlgState?.busy) e.preventDefault(); };
  dlg.onclick = e => { if (e.target === dlg) close(); };
  dlg.addEventListener('close', () => { dlgState = null; });

  window.addEventListener('hub:dl-progress', () => {
    for (const b of activeBoxes) b.render();
  });
  window.addEventListener('hub:models-changed', () => {
    clientCache.clear();
  });
}
