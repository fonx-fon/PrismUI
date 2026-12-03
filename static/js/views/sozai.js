import { $, askConfirm, el, store, toast } from '../core/dom.js';
import { closePop, dictItems, loraItems, pick, wildItems, wildSampleText } from '../core/menus.js';
import { appState } from '../core/state.js';
import { attachTokenNav, wcPeekCache } from '../prompt/assist.js';
import { escHtml, maskComments, stripCommentsKeepLines, syncPromptHl, toggleSmartComment } from '../prompt/highlight.js';
import { applyPreset, prExcerpt, presets, renderPresetEditor, showPanel } from '../prompt/presets.js';
import { dictNames, globRe, insertAt, loadSozai, loraByStem, makeEditor, refsOf, sz, thumbUrl, wildExists, wildNames } from '../prompt/sozai-core.js';
import { openDetail } from '../studio/detail.js';
import { save } from '../studio/form.js';
import { LORA_RE, browsers, renderChips } from '../studio/models.js';
import { glLoad } from './gallery.js';
import { openModelsView } from './models-mgr.js';

// ---------- モード切り替え ----------
export function setMode(m, opts = null){
  const eff = m === 'dl' ? 'models' : m;
  for(const b of $('modeTabs').querySelectorAll('button[data-mode]')) b.classList.toggle('on', b.dataset.mode === eff);
  document.body.classList.toggle('mode-sozai', eff === 'sozai'); $('sozai').hidden = eff !== 'sozai';
  document.body.classList.toggle('mode-gallery', eff === 'gallery'); $('gallery').hidden = eff !== 'gallery';
  document.body.classList.toggle('mode-models', eff === 'models'); $('modelsView').hidden = eff !== 'models';
  document.body.classList.toggle('mode-llm', eff === 'llm'); $('llmView').hidden = eff !== 'llm';
  window.dispatchEvent(new CustomEvent('modechange', {detail: eff}));
  if(eff === 'models') openModelsView(m === 'dl' ? 'dl' : (opts?.sub ?? null), opts?.target ?? null);
  if(eff === 'sozai'){ renderSzTree(); if(!appState.szSel) renderSzEmpty(); }
  if(eff === 'gallery') glLoad(true);
}

// ---------- 素材タブ ----------
let szFilter = 'all';
let szLeaveWarned = null, szEd = null;
const szClosed = new Set(store.get('szClosed', []));

function szCopyText(text, label){
  navigator.clipboard?.writeText(text).then(
    () => toast(`${label || text} をコピーしました`, 1400),
    () => toast('コピーできませんでした', 2000)
  );
}
function szInsertToStudio(token){
  insertAt($('pos'), token, true);
  renderChips(); syncPromptHl(); save();
  toast(`スタジオのポジティブに ${token} を挿入しました`, 1800);
}
function szCountWildLines(text){
  return stripCommentsKeepLines(text).split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#')).length;
}
export function szPromptStatText(text){
  const body = maskComments(text).trim();
  const chars = text.length;
  const tags = body ? body.split(',').map(s => s.trim()).filter(Boolean).length : 0;
  return `${chars}文字 · ${tags}タグ`;
}
function szShowHelpPop(anchor){
  const box = el('div', 'sz-help-pop');
  box.append(el('b', null, '構文の色分け・ショートカット'));
  const rows = [
    ['tk-l', '<lora:名前:重み>', 'LoRA タグ'],
    ['tk-d', '$名前', '辞書の中身に展開'],
    ['tk-w', '__名前__', 'ワイルドカードから1候補をランダム展開'],
    ['tk-v', '{a|b|c}', '選択肢からランダムに1つ展開'],
    ['tk-c', '// … / /* … */', '一時無効・メモ（Ctrl+/ で切替）'],
  ];
  for(const [cls, code, desc] of rows){
    const r = el('div', 'sz-help-row');
    r.append(el('code', cls, code), el('span', null, desc));
    box.append(r);
  }
  const foot = el('div', 'hint');
  foot.style.marginTop = '4px';
  foot.textContent = 'Ctrl+↑↓ 重み調整 · $ / __ で入力補完 · Ctrl+クリック / F12 で参照先を開く';
  box.append(foot);
  showPanel(anchor, box, 340);
}

function openSzNewMenu(anchor){
  closePop();
  const menu = el('div', 'sz-newmenu');
  menu.setAttribute('role', 'menu');
  const items = [
    {type: 'preset', ico: 'P', cls: 'p', title: 'プリセット', desc: 'ポジティブ／ネガティブをセットで保存（現在のスタジオ内容を初期入力）'},
    {type: 'dict', ico: '$', cls: 'd', title: '辞書の項目（$名前）', desc: 'よく使うキャラや品質タグを短い名前で呼び出し'},
    {type: 'wild', ico: '__', cls: 'w', title: 'ワイルドカード（__名前__）', desc: '1行1候補。生成のたびにランダムで1つ選ばれる'},
  ];
  for(const it of items){
    const btn = el('button', 'sz-nm-item'); btn.type = 'button'; btn.setAttribute('role', 'menuitem');
    const ico = el('span', 'sz-nm-ico ' + it.cls, it.ico);
    const tx = el('span', 'sz-nm-txt');
    tx.append(el('b', null, it.title), el('small', null, it.desc));
    btn.append(ico, tx);
    btn.onclick = () => { closePop(); trySelect({type: it.type, name: '', isNew: true}); };
    menu.append(btn);
  }
  document.body.append(menu);
  appState.popEl = menu;
  const r = anchor.getBoundingClientRect();
  const mr = menu.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(r.left, innerWidth - mr.width - 8)) + 'px';
  const top = r.bottom + 6;
  menu.style.top = (top + mr.height > innerHeight - 8 ? Math.max(8, r.top - mr.height - 6) : top) + 'px';
  const onEsc = e => {
    if(!appState.popEl || appState.popEl !== menu){ document.removeEventListener('keydown', onEsc); return; }
    if(e.key === 'Escape'){ closePop(); document.removeEventListener('keydown', onEsc); }
  };
  document.addEventListener('keydown', onEsc);
}

export function renderSzEmpty(){
  $('sozai').classList.add('is-empty');
  const M = $('szMain'); M.innerHTML = '';
  $('szRight').innerHTML = '';
  const dash = el('div', 'sz-dash');

  const head = el('div', 'sz-dash-head');
  const hLeft = el('div');
  hLeft.append(el('h2', null, 'プロンプト管理'));
  const sub = el('p');
  sub.innerHTML = '左のリストから選ぶか、下のカードから新しく作成します。辞書は <code class="tk-d">$名前</code>、ワイルドカードは <code class="tk-w">__名前__</code> で展開されます。';
  hLeft.append(sub);
  const stats = el('div', 'sz-dash-stats');
  for(const [lbl, cnt] of [['プリセット', presets.length], ['辞書', sz.dict.length], ['ワイルドカード', sz.wildcards.length]]){
    const p = el('div', 'sz-stat-pill');
    p.append(el('b', 'num', String(cnt)), document.createTextNode(lbl));
    stats.append(p);
  }
  head.append(hLeft, stats);
  dash.append(head);

  const secNew = el('div', 'sz-dash-sec');
  secNew.append(el('h3', null, '新しく作る'));
  const cg = el('div', 'sz-create-grid');
  const cards = [
    {type: 'preset', ico: 'P', cls: 'p', title: 'プリセットを作成', desc: '今のスタジオのプロンプトを丸ごと保存して、いつでも1クリックで呼び出せます。'},
    {type: 'dict', ico: '$', cls: 'd', title: '辞書を追加', desc: 'キャラ・服装・画風・品質タグなどを $名前 にまとめて使い回せます。'},
    {type: 'wild', ico: '__', cls: 'w', title: 'ワイルドカードを追加', desc: '1行1候補のリストを作り、__名前__ で毎回ランダムにバリエーションを出せます。'},
  ];
  for(const c of cards){
    const btn = el('button', 'sz-ccard ' + c.cls); btn.type = 'button';
    const top = el('div', 'sz-ccard-top');
    top.append(el('span', 'sz-nm-ico ' + c.cls, c.ico), el('b', null, c.title));
    btn.append(top, el('p', null, c.desc));
    btn.onclick = () => trySelect({type: c.type, name: '', isNew: true});
    cg.append(btn);
  }
  secNew.append(cg);
  dash.append(secNew);

  if(presets.length){
    const secPr = el('div', 'sz-dash-sec');
    secPr.append(el('h3', null, `プリセット（${presets.length}）`));
    const pg = el('div', 'sz-pr-grid');
    for(const pr of presets.slice(0, 8)){
      const card = el('div', 'sz-pr-card');
      if(pr.thumb){
        const im = el('img'); im.src = pr.thumb; im.loading = 'lazy';
        im.onerror = () => im.replaceWith(el('div', 'ph', 'なし'));
        card.append(im);
      } else {
        card.append(el('div', 'ph', 'P'));
      }
      const meta = el('div', 'sz-pr-meta');
      meta.append(el('b', null, pr.name), el('small', null, prExcerpt(pr)));
      const acts = el('div', 'sz-pr-acts');
      const bUse = el('button', null, 'スタジオで使う'); bUse.type = 'button';
      bUse.onclick = e => { e.stopPropagation(); applyPreset(pr); setMode('gen'); };
      acts.append(bUse);
      meta.append(acts);
      card.append(meta);
      card.onclick = () => trySelect({type: 'preset', name: pr.name});
      pg.append(card);
    }
    secPr.append(pg);
    dash.append(secPr);
  }

  if(sz.dict.length || sz.wildcards.length){
    const secQ = el('div', 'sz-dash-sec');
    secQ.append(el('h3', null, '登録済みの辞書・ワイルドカード'));
    const chips = el('div', 'sz-quick-chips');
    for(const e of sz.dict.slice(0, 12)){
      const b = el('button', 'sz-qchip d'); b.type = 'button';
      b.append(document.createTextNode('$' + e.name));
      if(e.memo || e.category) b.append(el('small', null, e.memo || e.category));
      b.onclick = () => trySelect({type: 'dict', name: e.name});
      chips.append(b);
    }
    for(const w of sz.wildcards.slice(0, 12)){
      const b = el('button', 'sz-qchip w'); b.type = 'button';
      b.append(document.createTextNode(`__${w.name}__`));
      const smp = wildSampleText(w, 2);
      if(smp) b.append(el('small', null, smp));
      b.onclick = () => trySelect({type: 'wild', name: w.name});
      chips.append(b);
    }
    secQ.append(chips);
    dash.append(secQ);
  }

  M.append(dash);
}

export function trySelect(sel){
  if(appState.szDirty && szLeaveWarned !== JSON.stringify(sel)){
    szLeaveWarned = JSON.stringify(sel);
    toast('保存していない変更があります。もう一度押すと破棄して移動します', 3500);
    return false;
  }
  szLeaveWarned = null; appState.szDirty = false; appState.szSel = sel;
  renderSzTree();
  if(!sel) renderSzEmpty();
  else renderSzEditor();
  return true;
}
export function openSozai(type, name){ setMode('sozai'); trySelect({type, name}); }

export function renderSzTree(){
  const T = $('szTree'), w = $('szQ').value.trim().toLowerCase();
  T.innerHTML = '';
  const hitP = presets.filter(p => !w || (p.name + ' ' + p.positive + ' ' + p.negative).toLowerCase().includes(w));
  const hitD = sz.dict.filter(e => !w || (e.name + ' ' + e.content + ' ' + (e.memo || '') + ' ' + (e.category || '')).toLowerCase().includes(w));
  const hitW = sz.wildcards.filter(x => !w || (x.name + ' ' + (x.samples || []).join(' ')).toLowerCase().includes(w));

  $('szCntPr').textContent = hitP.length;
  $('szCntDict').textContent = hitD.length;
  $('szCntWild').textContent = hitW.length;
  $('szCntAll').textContent = hitP.length + hitD.length + hitW.length;
  for(const b of $('szFilter').querySelectorAll('button[data-flt]')){
    b.setAttribute('aria-pressed', String(b.dataset.flt === szFilter));
  }

  const addSecHead = (title, dotCls, count, type) => {
    const row = el('div', 'szg-row');
    const g = el('div', 'szg');
    g.append(el('span', 'szg-dot ' + dotCls), document.createTextNode(title), el('span', 'szg-cnt', String(count)));
    const add = el('button', 'szg-add', '＋'); add.type = 'button'; add.title = `${title}を新規作成`;
    add.onclick = () => trySelect({type, name: '', isNew: true});
    row.append(g, add);
    T.append(row);
  };

  const addGroupNode = (label, count, closed, onclick) => {
    const n = el('div', 'szn is-grp');
    n.style.paddingLeft = '8px';
    n.append(el('span', 'tw', closed ? '▸' : '▾'));
    const body = el('div', 'szn-body');
    const top = el('div', 'szn-top');
    top.append(el('span', 'k', label), el('span', 'n', String(count)));
    body.append(top);
    n.append(body);
    n.onclick = onclick;
    T.append(n);
    return n;
  };

  if(szFilter === 'all' || szFilter === 'preset'){
    addSecHead('プリセット', 'p', hitP.length, 'preset');
    for(const pr of hitP){
      const isSel = appState.szSel?.type === 'preset' && appState.szSel.name === pr.name;
      const n = el('div', 'szn t-preset' + (isSel ? ' sel' : ''));
      if(pr.thumb){
        const im = el('img', 'sz-th'); im.src = pr.thumb; im.loading = 'lazy';
        im.onerror = () => im.replaceWith(el('div', 'sz-th ph', 'P'));
        n.append(im);
      } else {
        n.append(el('div', 'sz-th ph', 'P'));
      }
      const body = el('div', 'szn-body');
      const top = el('div', 'szn-top');
      top.append(el('span', 'k', pr.name));
      body.append(top, el('span', 'sub', prExcerpt(pr)));
      n.append(body);
      n.onclick = () => trySelect({type: 'preset', name: pr.name});
      T.append(n);
    }
    if(!hitP.length) T.append(el('div', 'szn-hint', w ? '該当なし' : 'まだありません（スタジオで Ctrl+S から保存）'));
  }

  if(szFilter === 'all' || szFilter === 'dict'){
    addSecHead('辞書', 'd', hitD.length, 'dict');
    const cats = {}; for(const e of hitD) (cats[e.category || '未分類'] ??= []).push(e);
    for(const c of Object.keys(cats).sort((a, b) => a.localeCompare(b, 'ja'))){
      const key = 'd:' + c, closed = szClosed.has(key) && !w;
      addGroupNode(c, cats[c].length, closed, () => { closed ? szClosed.delete(key) : szClosed.add(key); store.set('szClosed', [...szClosed]); renderSzTree(); });
      if(!closed){
        for(const e of cats[c]){
          const isSel = appState.szSel?.type === 'dict' && appState.szSel.name === e.name;
          const n = el('div', 'szn t-dict' + (isSel ? ' sel' : ''));
          n.style.paddingLeft = '22px';
          const body = el('div', 'szn-body');
          const top = el('div', 'szn-top');
          const k = el('span', 'k');
          k.append(el('span', 'sym-d', '$'), document.createTextNode(e.name));
          top.append(k);
          body.append(top);
          const subTxt = (e.memo || e.content || '').replace(/\s+/g, ' ').trim();
          if(subTxt) body.append(el('span', 'sub', subTxt));
          n.append(body);
          n.title = `$${e.name}\n${e.memo ? e.memo + '\n' : ''}${e.content || ''}`;
          n.onclick = () => trySelect({type: 'dict', name: e.name});
          T.append(n);
        }
      }
    }
    if(!hitD.length) T.append(el('div', 'szn-hint', w ? '該当なし' : 'まだありません'));
  }

  if(szFilter === 'all' || szFilter === 'wild'){
    addSecHead('ワイルドカード', 'w', hitW.length, 'wild');
    const folders = {}; for(const x of hitW){ const parts = x.name.split('/'); const f = parts.slice(0, -1).join('/'); (folders[f] ??= []).push(x); }
    for(const f of Object.keys(folders).sort()){
      let pad = 10;
      if(f){
        const key = 'w:' + f, closed = szClosed.has(key) && !w; pad = 22;
        addGroupNode(f + '/', folders[f].length, closed, () => { closed ? szClosed.delete(key) : szClosed.add(key); store.set('szClosed', [...szClosed]); renderSzTree(); });
        if(closed) continue;
      }
      for(const x of folders[f]){
        const isSel = appState.szSel?.type === 'wild' && appState.szSel.name === x.name;
        const n = el('div', 'szn t-wild' + (isSel ? ' sel' : ''));
        n.style.paddingLeft = pad + 'px';
        const body = el('div', 'szn-body');
        const top = el('div', 'szn-top');
        const k = el('span', 'k');
        k.append(el('span', 'sym-w', '__'), document.createTextNode(x.name.split('/').pop()), el('span', 'sym-w', '__'));
        top.append(k, el('span', 'n', String(x.count)));
        body.append(top);
        const smp = wildSampleText(x, 3);
        if(smp) body.append(el('span', 'sub', smp));
        n.append(body);
        n.title = `__${x.name}__（${x.count}候補）` + (smp ? '\n' + (x.samples || []).join(' / ') : '');
        n.onclick = () => trySelect({type: 'wild', name: x.name});
        T.append(n);
      }
    }
    if(!hitW.length) T.append(el('div', 'szn-hint', w ? '該当なし' : (sz.dir_ok === false ? 'フォルダが見つかりません（設定）' : 'まだありません')));
  }
}

export function buildSzCard({kind, title, ed, ro = false, sepComma = true, gutter = false, statFn, onCleanWild}){
  const card = el('div', 'sz-card ' + kind);
  const head = el('div', 'sz-card-head');
  const ttl = el('span', 'sz-card-title');
  ttl.append(el('span', 'sz-dot'), document.createTextNode(title));
  const stat = el('span', 'sz-card-stat');
  const updStat = () => { stat.textContent = statFn ? statFn(ed.value) : ''; };
  head.append(ttl, stat);

  const tools = el('div', 'sz-card-tools');
  if(!ro){
    const mk = (t, f) => { const b = el('button', 'ghost', t); b.type = 'button'; b.dataset.popbtn = '1'; b.onclick = () => f(b); tools.append(b); };
    mk('＋ LoRA', b => pick(b, loraItems(), it => insertAt(ed.ta, it.value, sepComma), {placeholder: 'LoRAを選ぶ（タグとトリガーワードが入ります）', empty: 'LoRAがありません'}));
    mk('＋ 辞書', b => pick(b, dictItems(), it => insertAt(ed.ta, it.value, sepComma)));
    mk('＋ WC', b => pick(b, wildItems(), it => insertAt(ed.ta, it.value, sepComma)));
    const bCmt = el('button', 'ghost', '// 無効'); bCmt.type = 'button'; bCmt.title = '行や選択範囲を一時無効 / コメント切替（Ctrl+/・Ctrl+Shift+/）';
    bCmt.onmousedown = e => e.preventDefault(); bCmt.onclick = () => toggleSmartComment(ed.ta); tools.append(bCmt);
    if(onCleanWild){
      const bCln = el('button', 'ghost', '整理'); bCln.type = 'button'; bCln.title = '空行と重複する候補を整理します';
      bCln.onclick = onCleanWild; tools.append(bCln);
    }
  }
  const bHelp = el('button', 'ghost sz-help-btn', '?'); bHelp.type = 'button'; bHelp.dataset.popbtn = '1'; bHelp.title = '構文の色分けとショートカット';
  bHelp.onclick = () => szShowHelpPop(bHelp);
  tools.append(bHelp);
  head.append(tools);
  card.append(head);

  const body = el('div', 'sz-card-body');
  let gut = null;
  if(gutter){
    gut = el('div', 'sz-gutter'); gut.setAttribute('aria-hidden', 'true');
    body.append(gut);
  }
  body.append(ed.el);
  card.append(body);

  const updGutter = () => {
    if(!gut) return;
    const n = Math.max(1, ed.ta.value.split('\n').length);
    const arr = [];
    for(let i = 1; i <= n; i++) arr.push(i);
    gut.textContent = arr.join('\n') + '\n';
    gut.scrollTop = ed.ta.scrollTop;
  };
  if(gut){
    ed.ta.addEventListener('scroll', () => { gut.scrollTop = ed.ta.scrollTop; });
  }
  ed.ta.addEventListener('input', () => { updStat(); updGutter(); });

  const foot = el('div', 'sz-card-foot');
  const th = el('div', 'tokhint'); th.hidden = true;
  const keys = el('div', 'sz-foot-keys');
  keys.innerHTML = gutter
    ? '<span>1行 = 1候補</span><span><kbd>Ctrl+/</kbd> 無効化</span><span><kbd>$</kbd> <kbd>__</kbd> 補完</span><span><kbd>Ctrl+S</kbd> 保存</span>'
    : '<span><kbd>Ctrl+↑↓</kbd> 重み</span><span><kbd>Ctrl+/</kbd> 無効化</span><span><kbd>$</kbd> <kbd>__</kbd> 補完</span><span><kbd>Ctrl+S</kbd> 保存</span>';
  foot.append(th, keys);
  card.append(foot);
  attachTokenNav(ed.ta, th);

  return {card, updStat, updGutter};
}

export async function renderSzEditor(){
  const M = $('szMain'); M.innerHTML = '';
  if(!appState.szSel){ renderSzEmpty(); return; }
  $('sozai').classList.remove('is-empty');
  if(appState.szSel.type === 'preset') return renderPresetEditor();
  const isD = appState.szSel.type === 'dict';
  let data;
  if(isD) data = appState.szSel.isNew ? (appState.szSel.seed || {name: appState.szSel.newName || '', category: '', content: '', memo: ''}) : sz.dict.find(e => e.name === appState.szSel.name);
  else if(appState.szSel.isNew) data = appState.szSel.seed || {name: appState.szSel.newName || '', lines: [], raw: '', editable: true};
  else { try{ data = await (await fetch('/api/wildcards/' + appState.szSel.name.split('/').map(encodeURIComponent).join('/'))).json(); }catch{ data = null; } }
  if(!data){ M.append(el('div', 'szempty', '見つかりませんでした')); return; }
  const ro = !isD && data.editable === false;

  const head = el('div', 'szhead');
  const bBack = el('button', 'sz-back', '←'); bBack.type = 'button'; bBack.title = '概要へ戻る';
  bBack.onclick = () => trySelect(null);
  head.append(bBack, el('span', 'pill ' + (isD ? 'd' : 'w'), isD ? '辞書' : 'ワイルドカード'));

  const nwrap = el('div', 'sz-namewrap ' + (isD ? 't-dict' : 't-wild') + (ro ? ' ro' : ''));
  nwrap.append(el('span', 'sz-affix', isD ? '$' : '__'));
  const nm = el('input', 'nmin');
  nm.value = data.name || '';
  nm.placeholder = isD ? '名前（例: quality）' : '名前（フォルダは / で区切る）';
  nm.disabled = ro;
  nwrap.append(nm);
  if(!isD) nwrap.append(el('span', 'sz-affix', '__'));
  head.append(nwrap);

  const dirtyPill = el('span', 'sz-dirty', '● 未保存'); dirtyPill.hidden = true;
  head.append(dirtyPill);

  const acts = el('div', 'sz-acts');
  const clean = v => v.trim().replace(isD ? /^\$/ : /^__|__$/g, '').replace(/^__|__$/g, '');
  const curToken = () => { const n = clean(nm.value); return n ? (isD ? '$' + n : `__${n}__`) : ''; };

  const bIns = el('button', null, 'スタジオに挿入'); bIns.type = 'button'; bIns.title = 'スタジオのポジティブ末尾に挿入します';
  const bCp = el('button', null, 'コピー'); bCp.type = 'button'; bCp.title = '呼び出しトークンをコピー';
  const bDup = el('button', null, '複製'); bDup.type = 'button';
  const bDel = el('button', 'danger', '削除'); bDel.type = 'button';
  const bSave = el('button', 'go'); bSave.type = 'button'; bSave.innerHTML = '保存 <kbd>Ctrl+S</kbd>';
  if(appState.szSel.isNew){ bDup.disabled = bDel.disabled = bIns.disabled = bCp.disabled = true; }
  if(ro) bSave.disabled = bDel.disabled = true;
  acts.append(bIns, bCp, bDup, bDel, bSave);
  head.append(acts);
  M.append(head);

  let cat = null, memo = null;
  if(isD){
    const mbar = el('div', 'sz-meta-bar');
    const fCat = el('div', 'sz-field');
    cat = el('input'); cat.value = data.category || ''; cat.placeholder = 'キャラ・服装…'; cat.setAttribute('list', 'catList');
    fCat.append(el('label', null, '分類'), cat);
    const fMemo = el('div', 'sz-field');
    memo = el('input'); memo.value = data.memo || ''; memo.placeholder = '使い方のメモ（任意）';
    fMemo.append(el('label', null, 'メモ'), memo);
    mbar.append(fCat, fMemo);
    M.append(mbar);
  } else if(ro){
    const ban = el('div', 'sz-ro-banner');
    ban.innerHTML = `<span>YAML（<code>${escHtml(data.file || '')}</code>）から読んだワイルドカードのため閲覧専用です。</span>`;
    const bRoDup = el('button', null, '.txt として複製して編集'); bRoDup.type = 'button';
    bRoDup.onclick = () => bDup.click();
    ban.append(bRoDup);
    M.append(ban);
  }

  szEd = makeEditor(false, {sepComma: isD});
  const stack = el('div', 'sz-edstack');
  const cleanWild = () => {
    const rawLines = szEd.value.split('\n');
    const seen = new Set(), out = [];
    let removed = 0;
    for(const ln of rawLines){
      const t = ln.trim();
      if(!t){ removed++; continue; }
      if(t.startsWith('//') || t.startsWith('#')){ out.push(ln.trimEnd()); continue; }
      if(seen.has(t)){ removed++; continue; }
      seen.add(t);
      out.push(ln.trimEnd());
    }
    if(!removed){ toast('空行・重複はありませんでした', 1400); return; }
    szEd.value = out.join('\n');
    szEd.ta.dispatchEvent(new Event('input'));
    toast(`${removed}件の空行・重複を整理しました`, 1600);
  };
  const {card, updStat, updGutter} = buildSzCard({
    kind: isD ? 't-dict' : 't-wild',
    title: isD ? '中身' : '候補（1行に1つ）',
    ed: szEd,
    ro,
    sepComma: isD,
    gutter: !isD,
    statFn: isD ? szPromptStatText : (v => `${szCountWildLines(v)}候補`),
    onCleanWild: isD ? null : cleanWild,
  });
  stack.append(card);
  M.append(stack);

  szEd.value = isD ? (data.content || '') : (data.raw ?? (data.lines || []).join('\n'));
  szEd.ta.readOnly = ro;
  szEd.ta.placeholder = isD
    ? '1girl, masterpiece, <lora:name:0.8>, __hair_color__'
    : '1行に1候補ずつ入力…\nlong hair\nshort hair\ntwintails';
  updStat(); updGutter();

  const markDirty = () => { appState.szDirty = true; dirtyPill.hidden = false; };
  for(const x of [nm, cat, memo].filter(Boolean)) x.addEventListener('input', markDirty);
  szEd.ta.addEventListener('input', () => {
    markDirty();
    renderSzRight(isD ? 'dict' : 'wild', appState.szSel.name, szEd.value);
  });

  bIns.onclick = () => { const tk = curToken(); if(tk) szInsertToStudio(tk); };
  bCp.onclick = () => { const tk = curToken(); if(tk) szCopyText(tk); };
  bSave.onclick = async () => {
    const name = clean(nm.value); if(!name){ toast('名前を入れてください'); nm.focus(); return; }
    try{
      let r;
      if(isD) r = await fetch('/api/dict', {method: 'PUT', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({name, category: cat.value, content: szEd.value, memo: memo.value, old_name: appState.szSel.isNew ? null : appState.szSel.name})});
      else r = await fetch('/api/wildcards/' + name.split('/').map(encodeURIComponent).join('/'), {method: 'PUT', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({text: szEd.value, old_name: appState.szSel.isNew ? null : appState.szSel.name})});
      const j = await r.json(); if(!r.ok) throw new Error(j.detail || r.statusText);
      appState.szDirty = false; wcPeekCache.clear(); await loadSozai(); appState.szSel = {type: appState.szSel.type, name: isD ? j.name : name}; renderSzTree(); renderSzEditor(); toast('保存しました', 1200);
    }catch(e){ toast('保存できません: ' + e.message, 5000); }
  };
  bDup.onclick = () => {
    const n = clean(nm.value) + '_copy';
    appState.szDirty = false;
    if(isD){
      appState.szSel = {type: 'dict', name: '', isNew: true, seed: {name: n, category: cat.value, content: szEd.value, memo: memo.value}};
    } else {
      appState.szSel = {type: 'wild', name: '', isNew: true, seed: {name: n, raw: szEd.value, editable: true}};
    }
    renderSzTree(); renderSzEditor();
  };
  bDel.onclick = async () => {
    const label = isD ? '$' + appState.szSel.name : `__${appState.szSel.name}__`;
    const ok = await askConfirm({
      title: `${isD ? '辞書' : 'ワイルドカード'}を削除`,
      message: `「${label}」を削除しますか？\nこの操作は元に戻せません。`,
      okLabel: '削除する',
    });
    if(!ok) return;
    const url = isD ? '/api/dict/' + encodeURIComponent(appState.szSel.name) : '/api/wildcards/' + appState.szSel.name.split('/').map(encodeURIComponent).join('/');
    await fetch(url, {method: 'DELETE'});
    appState.szDirty = false; appState.szSel = null; await loadSozai(); renderSzTree(); renderSzEmpty(); toast('削除しました', 1200);
  };
  if(appState.szSel.seed){ markDirty(); }
  renderSzRight(isD ? 'dict' : 'wild', appState.szSel.name, szEd.value);
  if(appState.szSel.isNew) nm.focus();
}

let szPrevTimer = null;
export function renderSzRight(type, name, text, previewText){
  const R = $('szRight'); R.innerHTML = '';

  const rf = refsOf(text);
  const dn = dictNames();
  const probs = [];
  for(const d of new Set(rf.dict)) if(!dn.has(d)) probs.push({msg: `辞書に「$${d}」がありません`, create: {type: 'dict', name: d}});
  for(const w of new Set(rf.wild)) if(!wildExists(w)) probs.push({msg: `ワイルドカード「__${w}__」がありません`, create: /[*?]/.test(w) ? null : {type: 'wild', name: w}});
  const loraStems = [...new Set([...maskComments(text).matchAll(LORA_RE)].map(m => m[1].split(/[\\/]/).pop()))];
  for(const m of loraStems) if(browsers.lora.items().length && !loraByStem(m)) probs.push({msg: `LoRA「${m}」が手元にありません`});
  if(name && type !== 'preset'){
    const self = (type === 'dict' ? 'd:' : 'w:') + name;
    const next = id => { const [t, n] = [id.slice(0, 1), id.slice(2)];
      if(t === 'd'){ const e = id === self && type === 'dict' ? {content: text} : sz.dict.find(x => x.name === n); if(!e) return []; const r = refsOf(e.content); return [...r.dict.map(x => 'd:' + x), ...r.wild.map(x => 'w:' + x)]; }
      const w = id === self && type === 'wild' ? {uses_dict: refsOf(text).dict, uses_wild: refsOf(text).wild} : sz.wildcards.find(x => x.name === n); if(!w) return [];
      return [...w.uses_dict.map(x => 'd:' + x), ...w.uses_wild.flatMap(x => /[*?]/.test(x) ? wildNames().filter(y => globRe(x).test(y)).map(y => 'w:' + y) : ['w:' + x])]; };
    const seen = new Set(), stack = [[self, [self]]]; let loop = null;
    while(stack.length && !loop){ const [id, path] = stack.pop(); for(const nx of next(id)){ if(nx === self){ loop = [...path, nx]; break; } if(!seen.has(nx)){ seen.add(nx); stack.push([nx, [...path, nx]]); } } }
    if(loop) probs.push({msg: '堂々巡りになっています: ' + loop.map(x => x[0] === 'd' ? '$' + x.slice(2) : `__${x.slice(2)}__`).join(' → ')});
  }

  // 1. 健全性ステータス（最上部）
  if(!probs.length){
    R.append(el('div', 'sz-status ok', '✓ 参照・構文に問題なし'));
  } else {
    const st = el('div', 'sz-status ng');
    st.append(el('div', 'sz-status-hd', `⚠ 要確認（${probs.length}件）`));
    for(const p of probs){
      const row = el('div', 'sz-prob-row');
      row.append(el('span', null, p.msg));
      if(p.create){
        const a = el('a', null, '作成');
        a.onclick = () => trySelect({type: p.create.type, name: '', isNew: true, newName: p.create.name});
        row.append(a);
      }
      st.append(row);
    }
    R.append(st);
  }

  // 2. 展開プレビューカード
  const pvCard = el('div', 'sz-icard');
  const pvHead = el('div', 'sz-icard-head');
  pvHead.append(el('span', null, type === 'preset' ? '展開プレビュー（ポジティブ）' : '展開プレビュー'));
  const re = el('button', 'ghost', '↻ 引き直す'); re.type = 'button';
  pvHead.append(re);
  const pvl = el('div');
  pvCard.append(pvHead, pvl);
  R.append(pvCard);

  const doPrev = async () => {
    let body = previewText != null ? previewText : text;
    if(type === 'wild'){
      const lines = stripCommentsKeepLines(text).split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#'));
      if(!lines.length){ pvl.innerHTML = '<div class="hint">候補がありません</div>'; return; }
      body = '{' + lines.map(l => l.replace(/\|/g, '｜')).join('|') + '}';
    } else if(!body.trim()){
      pvl.innerHTML = '<div class="hint">まだ中身がありません</div>';
      return;
    }
    try{
      const j = await (await fetch('/api/expand', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({text: body, n: 3})})).json();
      pvl.innerHTML = '';
      for(const r of j.results){
        const box = el('div', 'pv2');
        box.append(document.createTextNode(r || '（空）'));
        if(r){
          const cp = el('button', 'pv2-cp', '⎘'); cp.type = 'button'; cp.title = 'この展開結果をコピー';
          cp.onclick = () => szCopyText(r, '展開結果');
          box.append(cp);
        }
        pvl.append(box);
      }
      for(const w of j.warnings || []) pvl.append(el('div', 'ngc', '⚠ ' + w));
    }catch{ pvl.innerHTML = '<div class="hint">展開できませんでした</div>'; }
  };
  re.onclick = doPrev; clearTimeout(szPrevTimer); szPrevTimer = setTimeout(doPrev, 220);

  // 3. 使っているLoRAカード（該当があるときのみ）
  if(loraStems.length){
    const lrCard = el('div', 'sz-icard');
    const lrHead = el('div', 'sz-icard-head');
    lrHead.append(el('span', null, `使っているLoRA（${loraStems.length}）`));
    lrCard.append(lrHead);
    const list = el('div');
    for(const st of loraStems){
      const it = loraByStem(st);
      const c = el('div', 'lrc');
      if(thumbUrl('lora', it)){ const im = el('img'); im.src = thumbUrl('lora', it); c.append(im); } else c.append(el('div', 'ph2'));
      const tx = el('div', 'lrc-tx');
      tx.append(el('b', null, it?.info?.model_name || st), el('div', 'hint', it ? [it.info?.version_name, it.info?.base_model].filter(Boolean).join(' · ') || it.name : '手元に見つかりません'));
      c.append(tx);
      if(it){ const d = el('button', 'ghost', '詳細'); d.type = 'button'; d.onclick = () => openDetail('lora', it); c.append(d); }
      list.append(c);
    }
    lrCard.append(list);
    R.append(lrCard);
  }

  // 4. 参照カード
  const usedBy = [
    ...sz.dict.filter(e => !(type === 'dict' && e.name === name) && (type === 'dict' ? refsOf(e.content).dict.includes(name) : refsOf(e.content).wild.some(w => w === name || (/[*?]/.test(w) && globRe(w).test(name))))).map(e => ({type: 'dict', name: e.name})),
    ...sz.wildcards.filter(w => !(type === 'wild' && w.name === name) && (type === 'dict' ? w.uses_dict.includes(name) : w.uses_wild.some(x => x === name || (/[*?]/.test(x) && globRe(x).test(name))))).map(w => ({type: 'wild', name: w.name})),
  ];
  const refCard = el('div', 'sz-icard');
  const refHead = el('div', 'sz-icard-head');
  refHead.append(el('span', null, '参照関係'));
  refCard.append(refHead);

  const mkRefLink = r => {
    const exists = r.type === 'dict' ? dn.has(r.name) : wildExists(r.name);
    const a = el('a', exists ? (r.type === 'dict' ? 'd' : 'w') : 'miss', r.type === 'dict' ? '$' + r.name : `__${r.name}__`);
    a.title = exists ? 'クリックで開く' : 'まだ存在しません（クリックで新規作成）';
    a.onclick = () => {
      if(exists) trySelect({type: r.type, name: r.name});
      else if(!/[*?]/.test(r.name)) trySelect({type: r.type, name: '', isNew: true, newName: r.name});
      else toast('フォルダ指定（* ?）のワイルドカードはツリーから開いてください');
    };
    return a;
  };
  const uses = [...new Set(rf.dict)].map(n => ({type: 'dict', name: n})).concat([...new Set(rf.wild)].map(n => ({type: 'wild', name: n})));
  const g1 = el('div', 'sz-ref-grp');
  g1.append(el('div', 'hint', 'この中で使っている'));
  const u1 = el('div', 'refl');
  uses.length ? uses.forEach(r => u1.append(mkRefLink(r))) : u1.append(el('span', 'hint', 'なし'));
  g1.append(u1);
  refCard.append(g1);

  if(type !== 'preset'){
    const g2 = el('div', 'sz-ref-grp');
    g2.append(el('div', 'hint', 'これを使っている'));
    const u2 = el('div', 'refl');
    name ? (usedBy.length ? usedBy.forEach(r => u2.append(mkRefLink(r))) : u2.append(el('span', 'hint', 'なし'))) : u2.append(el('span', 'hint', '保存すると表示されます'));
    g2.append(u2);
    refCard.append(g2);
  }
  R.append(refCard);
}

export function initSozaiView() {
  for(const b of $('modeTabs').querySelectorAll('button[data-mode]')) b.onclick = () => setMode(b.dataset.mode);
  window.addEventListener('hub:open-model-mgr', e => setMode('models', { sub: 'list', target: e.detail || null }));

  $('szQ').addEventListener('input', renderSzTree);
  for(const b of $('szFilter').querySelectorAll('button[data-flt]')){
    b.onclick = () => { szFilter = b.dataset.flt; renderSzTree(); };
  }
  $('szNew').onclick = () => openSzNewMenu($('szNew'));
}
