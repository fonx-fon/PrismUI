import { $, askConfirm, el, toast } from '../core/dom.js';
import { appState } from '../core/state.js';
import { addToPrompt, civModelUrl, isAdult, nsfwOk } from '../studio/detail.js';
import { loadCheckpoints, loadComponents, loadLoras } from '../studio/models.js';
import { openLb } from '../studio/stage.js';
import { setMode } from './sozai.js';

// ---------- ダウンロード（Civitai） ----------
export const cv = {model: null, vid: null, img: 0, fileId: null, profile: null, sub: '', name: '', armed: false, busy: false};
export const dl = {tasks: []};
const fmtBytes = b => !b ? '0 B' : b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(b >= 1e8 ? 0 : 1) + ' MB' : (b / 1e3).toFixed(0) + ' KB';
const fmtDate = s => { const d = new Date(s || ''); return isNaN(d) ? '—' : d.toLocaleDateString('ja-JP', {year:'numeric', month:'2-digit', day:'2-digit'}); };
const cvVer = () => cv.model?.versions.find(v => v.id === cv.vid) || cv.model?.versions[0];
const cvImgs = () => (cvVer()?.images || []).filter(i => i.type === 'image');
const fileLbl = f => [f.format, f.size, f.fp].filter(Boolean).join(' · ') || (f.type || 'ファイル');

// 保存先の推測はハブ側（organize.py）。プロファイルごとの案が届く
const cvDest = (v, pid) => v?.dest?.by_profile?.[pid];
const KIND_LBL = {ckpt: 'チェックポイント', lora: 'LoRA', vae: 'VAE', te: 'Text Encoder'};
// ファイルごとの入れ先（同梱の VAE・Text Encoder はそれぞれのフォルダへ。フォルダの推測はモデル本体・LoRA だけ）
const cvKind = f => f?.kind || cv.model?.kind;
const cvSubFor = (v, f, pid) => ['ckpt', 'lora'].includes(cvKind(f)) ? (cvDest(v, pid)?.subdir || '') : '';
function cvSetFile(v, f){ cv.fileId = f?.id ?? null; cv.name = f?.name || ''; cv.sub = cvSubFor(v, f, cv.profile); cv.armed = false; }
function cvPick(vid){
  cv.vid = vid; cv.img = 0;
  const v = cvVer(); const f = v?.files.find(x => x.primary) || v?.files.find(x => ['ckpt', 'lora'].includes(x.kind)) || v?.files[0];
  cv.profile = v?.dest?.default || cv.model.profiles[0]?.id || 'sdxl';
  cvSetFile(v, f);
}
async function cvFetch(ref){
  const fromArg = ref !== undefined;
  ref = (ref ?? $('cvUrl').value).trim(); if(!ref || cv.busy) return;
  cv.busy = true; $('cvGo').disabled = true; $('cvGo').textContent = '取得中…'; $('cvErr').hidden = true;
  try{
    const r = await fetch('/api/civitai/model?ref=' + encodeURIComponent(ref)); const j = await r.json();
    if(!r.ok) throw new Error(j.detail || r.statusText);
    cv.model = j;
    const hasVid = j.versions.some(v => v.id === j.version_id);
    const vid = hasVid ? j.version_id : j.versions[0]?.id;
    const isModelUrl = /^(?:https?:\/\/)?(?:www\.)?civitai\.(com|red|green)\/models\/\d+/i.test(ref);
    if(fromArg || !isModelUrl) $('cvUrl').value = civModelUrl(j.id, hasVid ? j.version_id : null, j.host, j.nsfw);
    cvPick(vid);
  }catch(e){ $('cvErr').textContent = e.message; $('cvErr').hidden = false; }
  finally{ cv.busy = false; $('cvGo').disabled = false; $('cvGo').textContent = '取得'; cvRender(); }
}
export function cvRender(){
  const B = $('cvBody'); B.innerHTML = ''; $('cvClear').hidden = !cv.model;
  if(!cv.model){
    const e = el('div', 'cvempty');
    e.innerHTML = '<div class="icon"><svg viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg></div>'
      + 'Civitai のモデルのページの URL を上に貼り付けて「取得」。<br><small>例: <code>https://civitai.com/models/12345?modelVersionId=67890</code>（バージョン付きのURLならそのバージョンを選びます。civitai.red / civitai.green にも対応）</small>';
    B.append(e); return;
  }
  const m = cv.model, v = cvVer();
  // 見出し
  const head = el('div', 'cvhead'), ht = el('div');
  ht.append(el('h2', null, m.name));
  const sub = el('div', 'sub');
  sub.append(el('span', 'tbadge2 ' + (m.kind || 'none'), m.type || '?'));
  if(m.creator) sub.append(el('span', null, 'by ' + m.creator));
  if(m.stats?.downloadCount != null) sub.append(el('span', 'num', `↓ ${m.stats.downloadCount.toLocaleString()}`));
  if(m.stats?.thumbsUpCount != null) sub.append(el('span', 'num', `👍 ${m.stats.thumbsUpCount.toLocaleString()}`));
  if(m.tags?.length) sub.append(el('span', null, m.tags.slice(0, 6).join(', ')));
  ht.append(sub);
  const act = el('div', 'act'); const a = el('a'); a.target = '_blank'; a.rel = 'noopener'; a.href = civModelUrl(m.id, v?.id, m.host, m.nsfw);
  const ab = el('button', null, 'Civitaiで開く'); ab.type = 'button'; a.append(ab); act.append(a);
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
  // 左：プレビュー
  const pv = el('div', 'cvpv'), imgs = cvImgs(), big = el('div', 'big');
  const cur = imgs[cv.img];
  if(cur){
    const im = el('img'); im.src = cur.thumb.replace('/width=450/', '/width=1024/'); im.alt = '';
    big.classList.toggle('blur', !nsfwOk() && isAdult(cur.nsfw));
    im.onclick = () => { if(big.classList.contains('blur')){ big.classList.remove('blur'); return; }
      openLb(cur.url, {list: () => cvImgs().map(i => ({url: i.url})), move: (_h, i) => { cv.img = i; cvRender(); }}); };
    big.append(im); if(imgs.length > 1) big.append(el('span', 'cnt', `${cv.img + 1} / ${imgs.length}`));
  } else big.append(el('span', 'ph', 'プレビュー画像がありません'));
  pv.append(big);
  if(imgs.length > 1){
    const th = el('div', 'cvthumbs');
    imgs.forEach((x, i) => { const b = el('button', (i === cv.img ? 'on ' : '') + (!nsfwOk() && isAdult(x.nsfw) ? 'blur' : '')); b.type = 'button';
      const ti = el('img'); ti.loading = 'lazy'; ti.src = x.thumb.replace('/width=450/', '/width=120/'); b.append(ti); b.onclick = () => { cv.img = i; cvRender(); }; th.append(b); });
    pv.append(th);
  }
  grid.append(pv);
  // 右：情報＋ダウンロード
  const side = el('div', 'cvside');
  const f = v?.files.find(x => x.id === cv.fileId) || v?.files[0];
  const info = el('div', 'cvcard'); info.append(el('h3', null, '情報'));
  const kv = el('dl', 'kv');
  for(const [k, val] of [['ベースモデル', v?.base_model], ['バージョン', v?.name], ['公開日', fmtDate(v?.published)], ['サイズ', f ? fmtBytes(f.size_kb * 1024) : null],
                         ['形式', f ? fileLbl(f) : null], ['SHA256', f?.sha256 ? f.sha256.slice(0, 16) + '…' : null]])
    if(val) kv.append(el('dt', null, k), el('dd', null, val));
  info.append(kv); side.append(info);

  const dc = el('div', 'cvcard'); dc.append(el('h3', null, 'ダウンロード'));
  const inst = m.installed[v?.id];
  if(inst){ const ok = el('div', 'cvok'); ok.append('✓ ', el('span', null, '導入済み: ' + inst.join(' / '))); dc.append(ok); }
  if(v?.early_access) dc.append(el('div', 'cvwarn', '早期アクセス中のバージョンです（購入していないとダウンロードできません）'));
  if(!m.kind){
    dc.append(el('div', 'cvwarn', `「${m.type}」は保存先のフォルダがないため、ここからはダウンロードできません（チェックポイント・LoRA・VAE に対応）`));
  } else if(v?.files.length){
    if(v.files.length > 1){
      const fs = el('div', 'f'); fs.append(el('label', null, 'ファイル'));
      const sel = el('select'); for(const x of v.files) sel.add(new Option(`${['vae', 'te'].includes(x.kind) ? '[' + KIND_LBL[x.kind] + '] ' : ''}${x.name}（${fileLbl(x)} · ${fmtBytes(x.size_kb * 1024)}）${x.primary ? ' ★' : ''}`, x.id));
      sel.value = cv.fileId; sel.onchange = () => { cvSetFile(v, v.files.find(x => x.id === +sel.value)); cvRender(); };
      fs.append(sel); dc.append(fs);
    }
    if(f && !f.scan_ok) dc.append(el('div', 'cvwarn', '⚠ Civitai のウイルス／ピクルススキャンを通っていないファイルです'));
    // 保存先
    const pf = el('div', 'f'); pf.append(el('label', null, '保存先'));
    const seg = el('div', 'seg');
    for(const p of m.profiles){ const b = el('button', p.id === cv.profile ? 'on' : '', `${p.label}の${KIND_LBL[cvKind(f)] || m.kind_label}`); b.type = 'button';
      b.onclick = () => { cv.profile = p.id; cv.sub = cvSubFor(v, f, p.id); cv.armed = false; cvRender(); }; seg.append(b); }
    pf.append(seg); dc.append(pf);
    const fk = cvKind(f), d = m.dirs[cv.profile]?.[fk] || {};
    if(fk === 'vae' || fk === 'te') dc.append(el('div', 'hint', `この${KIND_LBL[fk]}はモデルに同梱されているものです。同じものを持っていればダウンロードは要りません`));
    const sf = el('div', 'f'); sf.append(el('label', null, 'フォルダ（保存先からの相対・空欄で直下）'));
    const si = el('input'); si.value = cv.sub; si.placeholder = '例: Illustrious/Characters'; si.spellcheck = false; si.setAttribute('list', 'cvSubs');
    const dlst = el('datalist'); dlst.id = 'cvSubs'; for(const s of d.subdirs || []) dlst.append(new Option(s, s));
    sf.append(si, dlst); dc.append(sf);
    const sg = ['ckpt', 'lora'].includes(fk) ? cvDest(v, cv.profile) : null;
    if(sg){
      const cands = Object.entries(sg.candidates || {});
      if(cands.length > 1){
        const cb = el('div', 'cvcands'); cb.append(el('span', null, 'カテゴリ:'));
        for(const [c, dir] of cands){ const b = el('button', si.value === dir ? 'on' : '', c); b.type = 'button'; b.title = dir;
          b.onclick = () => { cv.sub = dir; cv.armed = false; cvRender(); }; cb.append(b); }
        const nb = el('button', si.value === sg.subdir ? 'on' : '', '（なし）'); nb.type = 'button'; nb.title = sg.subdir || '（直下）';
        nb.onclick = () => { cv.sub = sg.subdir; cv.armed = false; cvRender(); }; cb.append(nb);
        dc.append(cb);
      }
      for(const n of sg.notes || []) dc.append(el('div', 'cvwarn', '⚠ ' + n));
      const why = [sg.base && `ベース ${sg.base}${sg.sub ? ' / ' + sg.sub : ''}`, sg.category && `カテゴリ ${sg.category}`].filter(Boolean).join(' · ');
      if(why) dc.append(el('div', 'hint', '推測の根拠: ' + why));
    }
    const nf = el('div', 'f'); nf.append(el('label', null, 'ファイル名'));
    const ni = el('input'); ni.value = cv.name; ni.spellcheck = false; nf.append(ni); dc.append(nf);
    const dest = el('div', 'cvdest');
    const updDest = () => { const sub = si.value.trim().replace(/[\\/]+/g, '\\').replace(/^\\|\\$/g, ''); dest.innerHTML = '';
      dest.append((d.root || '（フォルダ未設定）').replace(/[\\/]+/g, '\\').replace(/\\$/, '') + '\\' + (sub ? sub + '\\' : ''), el('b', null, ni.value.trim() || '?')); };
    si.oninput = () => { cv.sub = si.value; cv.armed = false; btn.classList.remove('armed'); btn.textContent = btnText(); updDest(); };
    ni.oninput = () => { cv.name = ni.value; cv.armed = false; btn.classList.remove('armed'); btn.textContent = btnText(); updDest(); };
    dc.append(dest);
    if(!d.root || !d.ok) dc.append(el('div', 'cvwarn', d.root ? `フォルダが見つかりません: ${d.root}` : '⚙ 設定 → モデル・フォルダ でこのフォルダを設定してください'));
    if(!m.key_set) dc.append(el('div', 'hint', 'ログインが必要なモデルは ⚙ 設定 → 全般 の Civitai APIキーが要ります'));
    const btnText = () => cv.armed ? '上書きしてダウンロード' : inst ? 'もう一度ダウンロード' : 'ダウンロード';
    const btn = el('button', 'go' + (cv.armed ? ' armed' : ''), btnText()); btn.type = 'button'; btn.disabled = !d.root || !f;
    btn.onclick = () => cvDownload(v, f, btn);
    updDest(); dc.append(btn);
  } else dc.append(el('div', 'cvwarn', 'このバージョンにはファイルがありません'));
  side.append(dc);
  if(v?.trained_words?.length){
    const tw = el('div', 'cvcard'); const all = el('button', 'ghost', 'まとめて追加'); all.type = 'button';
    all.onclick = () => { addToPrompt(v.trained_words.join(', ')); toast('プロンプトに追加しました', 1500); };
    const h = el('h3', null, 'トリガーワード'); h.append(all); tw.append(h);
    const tags = el('div', 'tags'); for(const w of v.trained_words){ const t = el('span', 'tag', w); t.title = 'クリックでプロンプトに追加'; t.onclick = () => { addToPrompt(w); toast('プロンプトに追加しました', 1200); }; tags.append(t); }
    tw.append(tags); side.append(tw);
  }
  grid.append(side); B.append(grid);
  const desc = [v?.description && v.description.trim() ? '【このバージョン】\n' + v.description.trim() : '', m.description?.trim()].filter(Boolean).join('\n\n');
  if(desc){ const dd = el('div', 'cvcard'); dd.append(el('h3', null, '説明')); const t = el('div', 'desc', desc); t.style.maxHeight = '420px'; dd.append(t); B.append(dd); }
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
        title: '既存ファイルを上書き',
        message: `${j.detail}\n\n既存のモデルファイルを上書きしてダウンロードしますか？\nこの操作は元に戻せません。`,
        okLabel: '上書きしてダウンロード',
      });
      if(ok) await cvDownload(v, f, btn, true);
      return;
    }
    if(!r.ok) throw new Error(j.detail || r.statusText);
    cv.armed = false; dlUpdate(j); toast('ダウンロードを始めました: ' + j.name, 2000);
  }catch(e){ toast('ダウンロードできません: ' + e.message, 6000); }
  finally{ btn.disabled = false; }
}

// ダウンロード一覧（ハブから WebSocket で進捗が届く）
const DL_ST = {pending: ['待機中', 'run'], downloading: ['ダウンロード中', 'run'], verifying: ['確認中', 'run'], completed: ['完了', 'ok'], failed: ['失敗', 'ng'], cancelled: ['取り消し', 'ng']};
const dlActive = t => ['pending', 'downloading', 'verifying'].includes(t.status);
export function dlUpdate(t){
  const old = dl.tasks.find(x => x.id === t.id);
  if(old){ if(old.status !== 'completed' && t.status === 'completed') dlFinished(t); Object.assign(old, t); }
  else dl.tasks.unshift(t);
  dlRender();
}
function dlFinished(t){
  toast('ダウンロードしました: ' + t.name, 3500);
  if(cv.model && t.version_id){ (cv.model.installed[t.version_id] ||= []).push(t.name); if(!$('dlv').hidden) cvRender(); }
  if(t.profile === appState.curProfile){ if(t.kind === 'ckpt') loadCheckpoints(); else if(t.kind === 'lora') loadLoras(); else loadComponents(); }
  window.dispatchEvent(new CustomEvent('hub:models-changed', { detail: t }));
}
export function dlRender(){
  const n = dl.tasks.filter(dlActive).length;
  $('dlBadge').hidden = !n; $('dlBadge').textContent = n;
  const mb = $('mmDlBadge'); if(mb){ mb.hidden = !n; mb.textContent = n; }
  $('cvqCnt').textContent = dl.tasks.length ? `${n ? n + '件進行中 · ' : ''}${dl.tasks.length}件` : '';
  $('cvqClear').hidden = !dl.tasks.some(t => !dlActive(t));
  const L = $('cvqList'); L.innerHTML = '';
  if(!dl.tasks.length){ L.append(el('div', 'none', 'ダウンロードしたものがここに並びます。\n同時に落とすのは1件ずつで、残りは順番待ちになります。')); L.firstChild.style.whiteSpace = 'pre-line'; return; }
  for(const t of dl.tasks){
    const [stTxt, stCls] = DL_ST[t.status] || [t.status, ''];
    const row = el('div', 'dli' + (t.status === 'downloading' ? ' run' : t.status === 'completed' ? ' done' : stCls === 'ng' ? ' fail' : '') + (t.status === 'verifying' ? ' verifying' : ''));
    const th = el('img', 'th'); th.alt = ''; if(t.preview){ th.src = t.preview.replace(/\/width=\d+\//, '/width=120/'); th.loading = 'lazy'; } row.append(th);
    const body = el('div');
    const top = el('div', 't'); const nm = el('b', null, t.model_name || t.name); nm.title = 'このモデルを開く'; nm.onclick = () => { setMode('dl'); cvFetch(civModelUrl(t.model_id, t.version_id, t.host, t.nsfw)); };
    top.append(nm);
    if(t.status === 'completed'){ const o = el('button', 'ghost', '📂'); o.type = 'button'; o.title = 'エクスプローラーで表示'; o.onclick = () => fetch(`/api/downloads/${t.id}/reveal`, {method: 'POST'}).then(r => { if(!r.ok) toast('ファイルが見つかりません'); }); top.append(o); }
    if(['failed', 'cancelled'].includes(t.status)){ const rt = el('button', 'ghost', '↻'); rt.type = 'button'; rt.title = 'もう一度'; rt.onclick = () => fetch(`/api/downloads/${t.id}/retry`, {method: 'POST'}).then(r => { if(!r.ok) toast('再試行できません。モデルを開き直してください', 4000); }); top.append(rt); }
    const x = el('button', 'ghost', '×'); x.type = 'button'; x.title = dlActive(t) ? '取り消し' : '一覧から消す（ファイルは残ります）';
    x.onclick = () => fetch(`/api/downloads/${t.id}`, {method: 'DELETE'}); top.append(x);
    body.append(top);
    const s = el('div', 's'); s.append(`${t.version_name || ''} · ${(t.profile || '').toUpperCase()} ${t.kind === 'ckpt' ? 'チェックポイント' : t.kind === 'lora' ? 'LoRA' : 'VAE'} · `, el('code', null, t.name)); s.title = t.dest; body.append(s);
    const pct = t.status === 'completed' ? 100 : t.total ? Math.min(100, Math.round(t.done / t.total * 100)) : 0;
    const bar = el('div', 'bar2'), bi = el('i'); bi.style.width = (t.status === 'verifying' ? 100 : pct) + '%'; bar.append(bi); body.append(bar);
    const p = el('div', 'p');
    p.append(el('span', null, t.status === 'downloading' ? `${fmtBytes(t.done)} / ${fmtBytes(t.total)}` : fmtBytes(t.total)));
    if(t.status === 'downloading' && t.speed){ p.append(el('span', null, `${fmtBytes(t.speed)}/s`)); if(t.total) p.append(el('span', null, `残り ${Math.max(0, Math.round((t.total - t.done) / t.speed))}秒`)); }
    p.append(el('span', 'st ' + stCls, t.status === 'downloading' ? `${pct}%` : stTxt)); body.append(p);
    if(t.error) body.append(el('div', 'err', t.error));
    if(t.warning) body.append(el('div', 'cvwarn', '⚠ ' + t.warning));
    row.append(body); L.append(row);
  }
}

export function initDownloads() {
  $('cvGo').onclick = () => cvFetch();
  $('cvUrl').addEventListener('keydown', e => { if(e.key === 'Enter'){ e.preventDefault(); cvFetch(); } });
  $('cvUrl').addEventListener('paste', () => setTimeout(() => { if(/civitai\.(com|red|green)\/models\/\d+/i.test($('cvUrl').value)) cvFetch(); }, 0));
  $('cvClear').onclick = () => { cv.model = null; $('cvUrl').value = ''; $('cvErr').hidden = true; cvRender(); $('cvUrl').focus(); };
  $('cvqClear').onclick = () => fetch('/api/downloads/clear', {method: 'POST'});
  fetch('/api/downloads').then(r => r.json()).then(j => { dl.tasks = j.tasks || []; dlRender(); }).catch(() => {});
}
