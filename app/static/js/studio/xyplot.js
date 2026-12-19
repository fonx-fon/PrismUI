import { t } from '../core/i18n.js';
import { $, askConfirm, el, saveMode, store, toast } from '../core/dom.js';
import { openStageCtx } from '../core/menus.js';
import { A1111_SAMPLER, A1111_SCHED, appState } from '../core/state.js';
import { isInpaintActive, syncInpaintStageUI, syncTargetFromStage } from './i2i-canvas.js';
import { LORA_RE, browsers, clipSkipUsable, getVaeList, loras } from './models.js';
import { pm, wildNames } from '../prompt/prompts-core.js';
import { onOutpaintResultShown } from './outpaint.js';
import { closeBatchGrid, openLb, showImage } from './stage.js';

const MAX_CELLS = 100;

const AXIS_OPTIONS = [
  ['none', t('common.none')],
  ['prompt_sr', t('studio.xyplot.promptSRSearchReplace')],
  ['prompt_add', t('studio.xyplot.promptAppend')],
  ['cfg', 'CFG'],
  ['steps', 'Steps'],
  ['seed', 'Seed'],
  ['sampler', 'Sampler'],
  ['scheduler', 'Scheduler'],
  ['checkpoint', t('studio.xyplot.checkpointModel')],
  ['vae', 'VAE'],
  ['denoise', t('studio.xyplot.denoisingI2iInpaint')],
  ['lora_weight', t('studio.xyplot.loraWeight')],
  ['backend', t('studio.xyplot.backendComfyForge')],
  ['clip_skip', 'Clip skip'],
  ['wildcard', t('studio.xyplot.wildcard')],
];

const PICK_TYPES = new Set(['sampler', 'scheduler', 'checkpoint', 'vae']);
const NUM_TYPES = new Set(['cfg', 'steps', 'seed', 'denoise', 'lora_weight', 'clip_skip']);
const TEXT_TYPES = new Set(['prompt_sr', 'prompt_add']);

const HINTS = {
  cfg: t('studio.xyplot.eG468'),
  steps: t('studio.xyplot.eG152025'),
  seed: t('studio.xyplot.eG100101102'),
  denoise: t('studio.xyplot.eG030'),
  lora_weight: t('studio.xyplot.eG040'),
  clip_skip: t('studio.xyplot.clipSkipHint'),
  wildcard: t('studio.xyplot.wildcardHint'),
  prompt_sr: t('studio.xyplot.firstSearchTermRestReplacements'),
  prompt_add: t('studio.xyplot.textAppendedEndPositivePrompt'),
};

const PLACEHOLDERS = {
  cfg: '4, 6, 8',
  steps: '15, 20, 25, 30',
  seed: '+4',
  denoise: '0.3, 0.5, 0.7',
  lora_weight: '0.4, 0.6, 0.8, 1.0',
  clip_skip: '1, 2',
  prompt_sr: 'red hair, blue hair, silver hair',
  prompt_add: 'sunset, night, morning light',
};

const defAxis = (type = 'none', values = '', target = '') => ({ type, values, target });

// 「バックエンド」軸は、両方のバックエンドを使うときだけ使える（設定で片方を「使わない」にしたら選べない）。
// 選んであった軸の設定は消さずに残し、使わないあいだは無い軸として扱う（両方を使うようにすると戻る）
function backendAxisUsable() {
  const en = appState.backendsEnabled || {};
  return en.comfy !== false && en.forge !== false;
}
// Clip skip の軸も同じ。Clip skip を使わないプロファイル（Anima）では無い軸として扱う
const axisUsable = type => type === 'backend' ? backendAxisUsable() : (type === 'clip_skip' ? clipSkipUsable() : true);
const axisOff = ax => ax.type === 'none' || !axisUsable(ax.type);

function loadInitialState() {
  const saved = store.get('xyplot', null);
  const base = {
    enabled: false, // リロード時は誤爆防止で常に OFF から開始（軸設定は保持）
    x: defAxis('cfg', '4, 6, 8'),
    y: defAxis('steps', '15, 20, 30'),
    z: defAxis('none', ''),
    save_grid: true,
    draw_legend: true,
    cell_save_mode: 'temp',
    expand_per_cell: false,
    wrap_single: true,  // 1 軸だけのとき折り返して並べる（画面の表・結合画像とも）
  };
  if (saved && typeof saved === 'object') {
    for (const k of ['x', 'y', 'z']) {
      if (saved[k] && typeof saved[k] === 'object') {
        base[k] = {
          type: String(saved[k].type || 'none'),
          values: saved[k].values ?? '',
          target: String(saved[k].target || ''),
        };
      }
    }
    if (saved.save_grid !== undefined) base.save_grid = !!saved.save_grid;
    if (saved.draw_legend !== undefined) base.draw_legend = !!saved.draw_legend;
    if (saved.cell_save_mode) base.cell_save_mode = String(saved.cell_save_mode);
    if (saved.expand_per_cell !== undefined) base.expand_per_cell = !!saved.expand_per_cell;
    if (saved.wrap_single !== undefined) base.wrap_single = !!saved.wrap_single;
  }
  return base;
}

const xyState = loadInitialState();

function persistXy() {
  store.set('xyplot', {
    x: xyState.x,
    y: xyState.y,
    z: xyState.z,
    save_grid: xyState.save_grid,
    draw_legend: xyState.draw_legend,
    cell_save_mode: xyState.cell_save_mode,
    expand_per_cell: xyState.expand_per_cell,
    wrap_single: xyState.wrap_single,
  });
}

// ---------- 値の展開数見積もり（フロント表示用） ----------
const RE_STEP = /^\s*([+-]?\d+(?:\.\d+)?)\s*-\s*([+-]?\d+(?:\.\d+)?)\s*\(\s*\+?([0-9]+(?:\.[0-9]+)?)\s*\)\s*$/;
const RE_CNT = /^\s*([+-]?\d+(?:\.\d+)?)\s*-\s*([+-]?\d+(?:\.\d+)?)\s*\[\s*(\d+)\s*\]\s*$/;
const RE_PLUS = /^\s*\+(\d+)\s*$/;

function splitRawTokens(type, values) {
  // ワイルドカードの行はカンマを含むことが多いので、改行だけで区切る
  if (type === 'wildcard') return (Array.isArray(values) ? values : String(values || '').split(/\r?\n/)).map(v => String(v).trim()).filter(Boolean);
  if (Array.isArray(values)) return values.map(v => String(v).trim()).filter(v => v !== '' || type === 'vae');
  const text = String(values || '').trim();
  if (!text) return [];
  const raw = text.includes('\n') ? text.split(/\r?\n/) : text.split(',');
  return raw.map(s => s.trim()).filter(s => s !== '' || TEXT_TYPES.has(type));
}

function countAxisValues(ax) {
  if (!ax || ax.type === 'none') return 0;
  if (!axisUsable(ax.type)) return 0;
  if (ax.type === 'backend') return 2;
  const toks = splitRawTokens(ax.type, ax.values);
  if (!toks.length) return 0;
  if (!NUM_TYPES.has(ax.type)) return toks.length;
  let cnt = 0;
  for (const tok of toks) {
    if (!tok) continue;
    if (ax.type === 'seed') {
      const mp = tok.match(RE_PLUS);
      if (mp) { cnt += Math.max(1, Math.min(MAX_CELLS, parseInt(mp[1], 10) || 1)); continue; }
    }
    const ms = tok.match(RE_STEP);
    if (ms) {
      const a = parseFloat(ms[1]), b = parseFloat(ms[2]), step = parseFloat(ms[3]);
      if (step > 0) cnt += Math.min(MAX_CELLS + 1, Math.floor(Math.abs(b - a) / step + 1e-9) + 1);
      continue;
    }
    const mc = tok.match(RE_CNT);
    if (mc) { cnt += Math.max(1, Math.min(MAX_CELLS, parseInt(mc[3], 10) || 1)); continue; }
    cnt += 1;
  }
  return cnt;
}

export function isXyActive() {
  return !!xyState.enabled;
}

export function xyTotalCount() {
  const counts = ['x', 'y', 'z'].map(k => countAxisValues(xyState[k]));
  const active = counts.filter(n => n > 0);
  if (!active.length) return 0;
  return active.reduce((a, b) => a * b, 1);
}

export function collectXy() {
  if (!xyState.enabled) return null;
  const pack = ax => !axisUsable(ax.type) ? defAxis('none', '') : ({
    type: ax.type,
    values: ax.type === 'backend'
      ? (Array.isArray(ax.values) && ax.values.length === 2 ? ax.values : ['comfy', 'forge'])
      : (PICK_TYPES.has(ax.type) ? (Array.isArray(ax.values) ? ax.values : splitRawTokens(ax.type, ax.values)) : String(ax.values || '')),
    target: ax.target || '',
  });
  return {
    enabled: true,
    x: pack(xyState.x),
    y: pack(xyState.y),
    z: pack(xyState.z),
    save_grid: xyState.save_grid,
    draw_legend: xyState.draw_legend,
    cell_save_mode: xyState.cell_save_mode,
    expand_per_cell: xyState.expand_per_cell,
    wrap_single: xyState.wrap_single,
  };
}

// ---------- 選択肢の取得 ----------
const shortStem = s => (s || '').replace(/\\/g, '/').split('/').pop().replace(/\.(safetensors|ckpt|pt|bin|gguf)$/i, '');

function labelOfPick(type, val) {
  if (type === 'backend') return val === 'forge' ? 'Forge Neo' : (val === 'comfy' ? 'ComfyUI' : val);
  if (type === 'sampler') return A1111_SAMPLER[val] || val;
  if (type === 'scheduler') return A1111_SCHED[val] || val;
  if (type === 'checkpoint') return shortStem(val);
  if (type === 'vae') return val ? shortStem(val) : t('common.auto');
  return val;
}

function getPickCandidates(type) {
  if (type === 'backend') {
    return [
      { value: 'comfy', label: 'ComfyUI' },
      { value: 'forge', label: 'Forge Neo' },
    ];
  }
  if (type === 'sampler') {
    return [...($('sampler')?.options || [])].map(o => ({ value: o.value, label: A1111_SAMPLER[o.value] || o.textContent }));
  }
  if (type === 'scheduler') {
    return [...($('scheduler')?.options || [])].map(o => ({ value: o.value, label: A1111_SCHED[o.value] || o.textContent }));
  }
  if (type === 'checkpoint') {
    const items = browsers.ckpt?.items?.() || [];
    if (items.length) return items.map(it => ({ value: it.name, label: shortStem(it.name) }));
    return [...($('ckpt')?.options || [])].filter(o => o.value).map(o => ({ value: o.value, label: shortStem(o.value) }));
  }
  if (type === 'vae') {
    const list = getVaeList ? getVaeList() : [];
    return [{ value: '', label: t('studio.xyplot.autoDefault') }, ...list.map(v => ({ value: v, label: shortStem(v) }))];
  }
  return [];
}

function getLoraCandidates() {
  const inPos = [];
  const seen = new Set();
  const pos = $('pos')?.value || '';
  for (const m of pos.matchAll(new RegExp(LORA_RE.source, 'gi'))) {
    const nm = m[1].trim();
    if (nm && !seen.has(nm.toLowerCase())) {
      seen.add(nm.toLowerCase());
      inPos.push({ value: nm, label: t('studio.xyplot.current', {nm: shortStem(nm)}) });
    }
  }
  const rest = (loras || [])
    .filter(l => !seen.has(shortStem(l).toLowerCase()) && !seen.has(l.toLowerCase()))
    .map(l => ({ value: l, label: shortStem(l) }));
  return [...inPos, ...rest];
}

function currentValOf(type) {
  if (type === 'cfg') return $('cfg')?.value || '6';
  if (type === 'steps') return $('steps')?.value || '25';
  if (type === 'seed') {
    const s = $('seed')?.value;
    return s && +s >= 0 ? s : String(store.get('lastSeed', 0) || Math.floor(Math.random() * 100000));
  }
  if (type === 'denoise') return $('i2iDenoiseNum')?.value || '0.55';
  if (type === 'lora_weight') return '0.8';
  if (type === 'clip_skip') return clipSkipUsable() ? ($('clipSkip')?.value || '1') : '';
  return '';
}

// ---------- 右ペイン UI 描画 ----------
export function syncXySummaryUI() {
  const total = xyTotalCount();
  const over = total > MAX_CELLS;
  const cntEl = $('xyCount');
  if (cntEl) {
    cntEl.textContent = total > 0 ? t('studio.xyplot.images', {total}) : t('studio.xyplot.n0Images');
    cntEl.classList.toggle('on', xyState.enabled && total > 0 && !over);
    cntEl.classList.toggle('over', over);
  }
  const badge = $('xyBadge');
  if (badge) {
    badge.hidden = !xyState.enabled;
    badge.textContent = total > 0 ? String(total) : 'ON';
  }
  // 生成ボタンのラベル＆枚数表示を更新
  const glbl = $('genLbl');
  const gmeta = $('genMeta');
  if (glbl) {
    if (xyState.enabled) glbl.textContent = saveMode === 'temp' ? t('studio.xyplot.xyzTemp') : t('studio.xyplot.xyzGenerate');
    else glbl.textContent = saveMode === 'temp' ? t('studio.xyplot.generateTemp') : t('studio.xyplot.generate');
  }
  if (gmeta && xyState.enabled) {
    gmeta.textContent = total > 0 ? t('studio.xyplot.images2', {total}) : t('studio.xyplot.noAxesSet');
  }
  // 各軸カードの件数ラベル更新
  for (const k of ['x', 'y', 'z']) {
    const cEl = document.getElementById(`xyCnt_${k}`);
    if (cEl) {
      const n = countAxisValues(xyState[k]);
      cEl.textContent = xyState[k].type === 'none' ? '' : t('studio.xyplot.text', {n});
    }
  }
}

function renderAxisCard(axisKey) {
  const ax = xyState[axisKey];
  const card = el('div', 'xy-card' + (axisOff(ax) ? ' inactive' : ''));
  const head = el('div', 'xy-card-h');
  head.append(el('span', 'xy-axis-tag', axisKey.toUpperCase()));

  const sel = el('select', 'xy-type');
  for (const [val, lbl] of AXIS_OPTIONS) {
    const o = new Option(lbl, val);
    if (!axisUsable(val)) o.disabled = true;
    sel.add(o);
  }
  sel.value = ax.type;
  sel.onchange = () => {
    const prevType = ax.type;
    const nextType = sel.value;
    ax.type = nextType;
    ax.target = '';
    if (nextType === 'backend') {
      ax.values = ['comfy', 'forge'];
    } else if (PICK_TYPES.has(nextType)) {
      ax.values = [];
    } else if (PICK_TYPES.has(prevType) || prevType === 'backend' || prevType === 'none' || prevType === 'wildcard') {
      ax.values = PLACEHOLDERS[nextType] || '';
    }
    if (nextType === 'lora_weight') {
      const cands = getLoraCandidates();
      if (cands.length) ax.target = cands[0].value;
    } else if (nextType === 'prompt_sr') {
      ax.target = 'positive';
    } else if (nextType === 'wildcard') {
      ax.values = '';
    }
    persistXy();
    renderAxes();
    syncXySummaryUI();
  };
  head.append(sel);

  const cnt = el('span', 'xy-card-cnt', ax.type === 'none' ? '' : t('studio.xyplot.text', {n: countAxisValues(ax)}));
  cnt.id = `xyCnt_${axisKey}`;
  head.append(cnt);
  card.append(head);

  if (ax.type === 'none') return card;

  const body = el('div', 'xy-body');

  // 対象セレクタ（LoRA 重み / Prompt S/R）
  if (ax.type === 'lora_weight') {
    const row = el('div', 'xy-target-row');
    row.append(el('label', null, t('studio.xyplot.targetLoRA')));
    const tsel = el('select');
    const cands = getLoraCandidates();
    if (!cands.length) tsel.add(new Option(t('studio.xyplot.noLoRAs'), ''));
    for (const c of cands) tsel.add(new Option(c.label, c.value));
    if (ax.target && ![...tsel.options].some(o => o.value === ax.target)) {
      tsel.add(new Option(shortStem(ax.target), ax.target));
    }
    tsel.value = ax.target || (cands[0]?.value || '');
    ax.target = tsel.value;
    tsel.onchange = () => { ax.target = tsel.value; persistXy(); };
    row.append(tsel);
    body.append(row);
  } else if (ax.type === 'prompt_sr') {
    const row = el('div', 'xy-target-row');
    row.append(el('label', null, t('studio.xyplot.applyTo')));
    const tsel = el('select');
    tsel.add(new Option(t('studio.xyplot.positive'), 'positive'));
    tsel.add(new Option(t('studio.xyplot.negative'), 'negative'));
    tsel.add(new Option(t('studio.xyplot.both'), 'both'));
    tsel.value = ax.target || 'positive';
    ax.target = tsel.value;
    tsel.onchange = () => { ax.target = tsel.value; persistXy(); };
    row.append(tsel);
    body.append(row);
  }

  if (ax.type === 'clip_skip' && !clipSkipUsable()) {
    body.append(el('div', 'xy-hint', t('studio.xyplot.clipSkipAxisOff')));
    card.append(body);
    return card;
  }
  if (ax.type === 'wildcard') {
    renderWildcardBody(ax, body);
    card.append(body);
    return card;
  }

  // バックエンド軸（ComfyUI / Forge Neo の2択固定・並び順のみ入替可）
  if (ax.type === 'backend' && !backendAxisUsable()) {
    body.append(el('div', 'xy-hint', t('studio.xyplot.backendAxisOff')));
    card.append(body);
    return card;  // 下の入力欄は描かない（並び順の配列を文字列で上書きしないため）
  }
  if (ax.type === 'backend') {
    if (!Array.isArray(ax.values) || ax.values.length !== 2) {
      ax.values = ['comfy', 'forge'];
    }
    const row = el('div', 'xy-backend-row');
    const chips = el('div', 'xy-backend-pair');
    chips.append(
      el('span', 'xy-chip', labelOfPick('backend', ax.values[0])),
      el('span', 'xy-vs', 'vs'),
      el('span', 'xy-chip', labelOfPick('backend', ax.values[1])),
    );
    const revBtn = el('button', 'xy-mini-btn', t('studio.xyplot.swapOrder'));
    revBtn.type = 'button';
    revBtn.title = t('studio.xyplot.swapOrderComfyUIForgeNeo');
    revBtn.onclick = () => {
      ax.values = [ax.values[1], ax.values[0]];
      persistXy();
      renderAxes();
      syncXySummaryUI();
    };
    row.append(chips, revBtn);
    body.append(row);
    card.append(body);
    return card;
  }

  // 選択系（チップ追加UI）
  if (PICK_TYPES.has(ax.type)) {
    const list = Array.isArray(ax.values) ? ax.values : splitRawTokens(ax.type, ax.values);
    ax.values = list;
    const cands = getPickCandidates(ax.type);

    const pickRow = el('div', 'xy-pick-row');
    const psel = el('select', 'xy-pick-sel');
    if (!cands.length) psel.add(new Option(t('studio.xyplot.noOptions'), ''));
    for (const c of cands) psel.add(new Option(c.label, c.value));

    const addBtn = el('button', 'xy-mini-btn', t('studio.xyplot.add'));
    addBtn.type = 'button';
    addBtn.onclick = () => {
      if (!cands.length) return;
      const v = psel.value;
      if (list.includes(v)) { toast(t('studio.xyplot.alreadyAdded'), 1500); return; }
      list.push(v);
      persistXy();
      renderAxes();
      syncXySummaryUI();
    };
    pickRow.append(psel, addBtn);
    body.append(pickRow);

    const chips = el('div', 'xy-chips');
    if (!list.length) {
      chips.append(el('span', 'xy-empty', t('studio.xyplot.pickOptionAboveClickAdd')));
    } else {
      list.forEach((v, i) => {
        const ch = el('span', 'xy-chip');
        const sp = el('span', null, labelOfPick(ax.type, v));
        sp.title = v || t('common.auto');
        const rm = el('button', null, '×');
        rm.type = 'button';
        rm.title = t('common.delete');
        rm.onclick = () => {
          list.splice(i, 1);
          persistXy();
          renderAxes();
          syncXySummaryUI();
        };
        ch.append(sp, rm);
        chips.append(ch);
      });
    }
    body.append(chips);
  } else if (TEXT_TYPES.has(ax.type)) {
    const row = el('div', 'xy-val-row');
    const ta = el('textarea', 'xy-val-ta');
    ta.spellcheck = false;
    ta.placeholder = PLACEHOLDERS[ax.type] || '';
    ta.value = typeof ax.values === 'string' ? ax.values : (ax.values || []).join('\n');
    ta.addEventListener('input', () => {
      ax.values = ta.value;
      persistXy();
      syncXySummaryUI();
    });
    row.append(ta);
    body.append(row);
  } else {
    // 数値系
    const row = el('div', 'xy-val-row');
    const inp = el('input', 'xy-val-input');
    inp.type = 'text';
    inp.placeholder = PLACEHOLDERS[ax.type] || '';
    inp.value = typeof ax.values === 'string' ? ax.values : (ax.values || []).join(', ');
    inp.addEventListener('input', () => {
      ax.values = inp.value;
      persistXy();
      syncXySummaryUI();
    });
    const curBtn = el('button', 'xy-mini-btn', t('studio.xyplot.current2'));
    curBtn.type = 'button';
    curBtn.title = t('studio.xyplot.appendCurrentFormValue');
    curBtn.onclick = () => {
      const cv = currentValOf(ax.type);
      if (!cv) return;
      const cur = inp.value.trim();
      inp.value = cur ? `${cur}, ${cv}` : cv;
      ax.values = inp.value;
      persistXy();
      syncXySummaryUI();
    };
    row.append(inp, curBtn);
    body.append(row);
  }

  if (HINTS[ax.type]) body.append(el('div', 'xy-hint', HINTS[ax.type]));
  card.append(body);
  return card;
}

// ---------- ワイルドカード軸 ----------
// 名前を選ぶと値の欄にそのワイルドカードの全行が入る（要らない行は消せる。改行区切り）
const wildUrl = name => '/api/wildcards/' + name.split('/').map(encodeURIComponent).join('/');
async function fetchWildLines(name) {
  try {
    const r = await fetch(wildUrl(name));
    if (!r.ok) throw new Error(r.statusText);
    return (await r.json()).lines || [];
  } catch {
    toast(t('studio.xyplot.wildcardLoadFailed', {name}), 3000);
    return null;
  }
}
// askFirst: 今の欄に、入れ直すと消える行・書き換えがあれば、先に確かめる（「読み直す」のとき）
async function fillWildLines(ax, name, askFirst = false) {
  const lines = await fetchWildLines(name);
  if (!lines || ax.target !== name) return;  // 読めなかった・待っているあいだに別の名前を選んだときは入れない
  const next = lines.join('\n');
  const cur = splitRawTokens('wildcard', ax.values).join('\n');
  if (askFirst && cur && cur !== next) {
    const ok = await askConfirm({
      title: t('studio.xyplot.reloadLinesConfirmTitle'),
      message: t('studio.xyplot.reloadLinesConfirm', {name}),
      okLabel: t('studio.xyplot.reloadLines'),
    });
    if (!ok || ax.target !== name) return;
  }
  ax.values = next;
  persistXy();
  renderAxes();
  syncXySummaryUI();
}
function renderWildcardBody(ax, body) {
  const row = el('div', 'xy-target-row');
  row.append(el('label', null, t('studio.xyplot.targetWildcard')));
  const wsel = el('select');
  // 一覧は開くたびに作り直す（起動直後で辞書・ワイルドカードがまだ読めていないとき・ワイルドカードを足したあとも出るように）
  let shown = null;
  const fillOptions = () => {
    const names = pm.loaded ? wildNames() : [];
    const key = names.join('\n');
    if (key === shown) return;  // 変わっていなければ作り直さない（開いている一覧を閉じないように）
    shown = key;
    wsel.innerHTML = '';
    wsel.add(new Option(names.length ? t('studio.xyplot.chooseWildcard') : t('studio.xyplot.noWildcards'), ''));
    for (const n of names) wsel.add(new Option(n, n));
    if (ax.target && !names.includes(ax.target)) wsel.add(new Option(ax.target, ax.target));
    wsel.value = ax.target || '';
  };
  fillOptions();
  wsel.addEventListener('mousedown', fillOptions);
  wsel.addEventListener('focus', fillOptions);
  wsel.onchange = () => {
    ax.target = wsel.value;
    ax.values = '';
    persistXy();
    // 先に空の欄・件数を見せる（読めなかったときに前のワイルドカードの行が残って見えないように）
    renderAxes();
    syncXySummaryUI();
    if (ax.target) fillWildLines(ax, ax.target);
  };
  const reloadBtn = el('button', 'xy-mini-btn', t('studio.xyplot.reloadLines'));
  reloadBtn.type = 'button';
  reloadBtn.title = t('studio.xyplot.reloadLinesTitle');
  reloadBtn.disabled = !ax.target;
  reloadBtn.onclick = () => { if (ax.target) fillWildLines(ax, ax.target, true); };
  row.append(wsel, reloadBtn);
  body.append(row);

  const vrow = el('div', 'xy-val-row');
  const ta = el('textarea', 'xy-val-ta');
  ta.spellcheck = false;
  ta.placeholder = t('studio.xyplot.wildcardLinesPlaceholder');
  ta.value = Array.isArray(ax.values) ? ax.values.join('\n') : String(ax.values || '');
  ta.addEventListener('input', () => {
    ax.values = ta.value;
    persistXy();
    syncXySummaryUI();
  });
  vrow.append(ta);
  body.append(vrow, el('div', 'xy-hint', HINTS.wildcard));
}

// /api/status で「使う／使わない」・プロファイルが変わったときに呼ぶ（変わったときだけ描き直す。入力中の欄を消さないため）
const usableKey = () => `${backendAxisUsable()}:${clipSkipUsable()}`;
// 描いたときの値は renderAxes で取る（読み込みのときは models.js との循環でまだ使えない）
let lastUsableKey = null;
export function syncXyBackends() {
  if (usableKey() === lastUsableKey) return;
  renderAxes();
  syncXySummaryUI();
}

export function renderAxes() {
  const box = $('xyAxes');
  if (!box) return;
  lastUsableKey = usableKey();
  box.innerHTML = '';
  for (const k of ['x', 'y', 'z']) box.append(renderAxisCard(k));
}

// ---------- 中央ステージ ライブマトリクス表 ----------
let liveSession = null;
// liveSession = { jobId, dims:[nx,ny,nz], total, done, axes, cells: Map("z:y:x" -> data), grids: Map(z -> data), curZ: 0, viewMode: 'table'|'grid', open: false, activeCell: {x,y,z}|null }

function formatCellCoord(s, x, y, z) {
  const parts = [];
  if (s.axes.x?.type && s.axes.x.type !== 'none') parts.push(`${s.axes.x.title}: ${s.axes.x.labels[x] ?? x + 1}`);
  if (s.axes.y?.type && s.axes.y.type !== 'none') parts.push(`${s.axes.y.title}: ${s.axes.y.labels[y] ?? y + 1}`);
  if (s.axes.z?.type && s.axes.z.type !== 'none') parts.push(`${s.axes.z.title}: ${s.axes.z.labels[z] ?? z + 1}`);
  return parts.join(' · ');
}

function findNextCell(s, x, y, z, dx, dy, dz) {
  const [nx, ny, nz] = s.dims;
  let cx = x + dx, cy = y + dy, cz = z + dz;
  while (cx >= 0 && cx < nx && cy >= 0 && cy < ny && cz >= 0 && cz < nz) {
    const c = s.cells.get(`${cz}:${cy}:${cx}`);
    if (c) return { x: cx, y: cy, z: cz, cell: c };
    cx += dx; cy += dy; cz += dz;
  }
  return null;
}

function updateXyNav() {
  const nav = $('xyNav');
  if (!nav) return;
  const s = liveSession;
  if (!s || s.open) { nav.hidden = true; return; }
  const ac = s.activeCell;
  const lbl = $('xyNavLbl');
  const arrows = $('xyNavArrows');
  if (ac) {
    lbl.textContent = formatCellCoord(s, ac.x, ac.y, ac.z);
    lbl.title = lbl.textContent;
    arrows.hidden = false;
    $('xyNavL').disabled = !findNextCell(s, ac.x, ac.y, ac.z, -1, 0, 0);
    $('xyNavR').disabled = !findNextCell(s, ac.x, ac.y, ac.z, 1, 0, 0);
    $('xyNavU').disabled = !findNextCell(s, ac.x, ac.y, ac.z, 0, -1, 0);
    $('xyNavD').disabled = !findNextCell(s, ac.x, ac.y, ac.z, 0, 1, 0);
  } else {
    lbl.textContent = '';
    arrows.hidden = true;
  }
  nav.hidden = false;
}

export function openXyCellView(x, y, z) {
  const s = liveSession;
  if (!s) return null;
  const c = s.cells.get(`${z}:${y}:${x}`);
  if (!c) return null;
  s.curZ = z;
  s.activeCell = { x, y, z };
  hideXyStage(true);
  showImage(c.url, c.params, {view: true});
  updateXyNav();
  return c;
}

export function stepXyCell(dx, dy, dz = 0) {
  const s = liveSession;
  if (!s || !s.activeCell) return null;
  const hit = findNextCell(s, s.activeCell.x, s.activeCell.y, s.activeCell.z, dx, dy, dz);
  if (!hit) return null;
  return openXyCellView(hit.x, hit.y, hit.z);
}

export function syncXyActiveUrl(src) {
  const s = liveSession;
  if (!s || s.open) return;
  if (s.activeCell) {
    const c = s.cells.get(`${s.activeCell.z}:${s.activeCell.y}:${s.activeCell.x}`);
    if (c && c.url === src) { updateXyNav(); return; }
  }
  // 履歴クリック等で別画像を開いたとき：同じセッションのセルなら座標を追従、そうでなければ座標解除
  for (const [k, c] of s.cells.entries()) {
    if (c.url === src) {
      const [z, y, x] = k.split(':').map(Number);
      s.activeCell = { x, y, z };
      updateXyNav();
      return;
    }
  }
  s.activeCell = null;
  // 結合グリッドなら「← XYZ表」だけ出す。XYZ と関係ない画像（その後の通常の生成など）では消す。
  // 消えたあとは表へ戻れなくてよい（結合グリッドは履歴に残る。人が決めた仕様）
  if (src && [...s.grids.values()].some(g => g.url === src)) updateXyNav();
  else if ($('xyNav')) $('xyNav').hidden = true;
}

// id が今の XYZ（最後に回した XYZ）のジョブか
export function isXyJobId(id) {
  return !!liveSession && id != null && liveSession.jobId === id;
}


// 中央に出しているセルの拡大表示
export function getXyLbContext() {
  const s = liveSession;
  if (!s || s.open || !s.activeCell) return null;
  return makeXyLbContext(s, s.activeCell);
}

// 表のセルを右クリック →「拡大表示」。中央は変えずに開き、中央から開いたときと同じくセルの間を移る
export function openXyCellLightbox(x, y, z) {
  const s = liveSession;
  const c = s?.cells.get(`${z}:${y}:${x}`);
  if (!c) return;
  openLb(c.url, makeXyLbContext(s, { x, y, z }));
}

function makeXyLbContext(s, start) {
  // 拡大表示の中だけで移る（後ろの画面のセルは変えない）ので、拡大表示用の位置を別に持つ
  let ac = { x: start.x, y: start.y, z: start.z };
  const moveDir = (dx, dy, dz = 0) => {
    const hit = findNextCell(s, ac.x, ac.y, ac.z, dx, dy, dz);
    if (!hit) return false;
    ac = { x: hit.x, y: hit.y, z: hit.z };
    const c = hit.cell;
    $('lbImg').src = c.url;
    $('lb').classList.remove('full');
    const coord = formatCellCoord(s, ac.x, ac.y, ac.z);
    const meta = c.params ? `${c.params.width}x${c.params.height} · Seed ${c.params.seed}` : '';
    $('lbInfo').textContent = `${coord}${meta ? '　' + meta : ''}${c.temp ? t('studio.xyplot.temp') : ''}`;
    $('lbPrev').hidden = !findNextCell(s, ac.x, ac.y, ac.z, -1, 0, 0);
    $('lbNext').hidden = !findNextCell(s, ac.x, ac.y, ac.z, 1, 0, 0);
    return true;
  };
  return {
    list: () => {
      const cur = s.cells.get(`${ac.z}:${ac.y}:${ac.x}`);
      return cur ? [cur] : [];
    },
    onOpen: () => {
      const c = s.cells.get(`${ac.z}:${ac.y}:${ac.x}`);
      if (!c) return;
      const coord = formatCellCoord(s, ac.x, ac.y, ac.z);
      const meta = c.params ? `${c.params.width}x${c.params.height} · Seed ${c.params.seed}` : '';
      $('lbInfo').textContent = `${coord}${meta ? '　' + meta : ''}${c.temp ? t('studio.xyplot.temp') : ''}`;
      $('lbPrev').hidden = !findNextCell(s, ac.x, ac.y, ac.z, -1, 0, 0);
      $('lbNext').hidden = !findNextCell(s, ac.x, ac.y, ac.z, 1, 0, 0);
    },
    step: d => moveDir(d, 0, 0),
    key: e => {
      if (e.key === 'ArrowLeft') { e.preventDefault(); moveDir(-1, 0, 0); return true; }
      if (e.key === 'ArrowRight') { e.preventDefault(); moveDir(1, 0, 0); return true; }
      if (e.key === 'ArrowUp') { e.preventDefault(); moveDir(0, -1, 0); return true; }
      if (e.key === 'ArrowDown') { e.preventDefault(); moveDir(0, 1, 0); return true; }
      if (e.key === '[') { e.preventDefault(); moveDir(0, 0, -1); return true; }
      if (e.key === ']') { e.preventDefault(); moveDir(0, 0, 1); return true; }
      return false;
    },
  };
}

export function hideXyStage(keepBackBtn = false) {
  const st = $('xyStage');
  const wasOpen = st && !st.hidden;
  if (st) st.hidden = true;
  if (liveSession) liveSession.open = false;
  if (keepBackBtn && liveSession) updateXyNav();
  else if ($('xyNav')) $('xyNav').hidden = true;
  if (wasOpen) syncTargetFromStage();
}

export function openXyStage() {
  if (!liveSession) return;
  onOutpaintResultShown();  // Outpaint の枠の編集中なら、結果の表示に切り替えてから表を出す
  $('opStage').hidden = true;
  // Inpaint のマスク編集中なら結果の表示へ（表の上にマスクの道具が残らないように。「マスク編集に戻る」で戻れる）
  if (isInpaintActive() && appState.inpView === 'edit') { appState.inpView = 'result'; syncInpaintStageUI(); }
  closeBatchGrid();
  liveSession.open = true;
  liveSession.activeCell = null;   // 表に戻ったら前に開いていたセルは忘れる（あとで表を閉じたとき古い座標が出ないように）
  $('stageEmpty').hidden = true;
  $('view').hidden = true;
  $('viewMaskOv').hidden = true;
  $('cmpView').hidden = true;
  $('xyStage').hidden = false;
  if ($('xyNav')) $('xyNav').hidden = true;
  renderXyStage();
  syncTargetFromStage();
}

// 通常フォルダへ保存して画像の URL が変わったとき、セル・結合グリッドの URL も合わせる
export function remapXyUrl(oldUrl, newUrl) {
  const s = liveSession;
  if (!s) return;
  let hit = false;
  for (const c of [...s.cells.values(), ...s.grids.values()]) {
    if (c.url !== oldUrl) continue;
    c.url = newUrl;
    c.temp = false;   // 保存したので一時画像ではない（右クリックのメニュー・拡大表示の印に使う）
    hit = true;
  }
  if (hit && s.open) renderXyStage();   // 開いている表の画像も新しい URL にする
}

export function onXyStart(d) {
  liveSession = {
    jobId: d.job_id,
    dims: d.dims || [1, 1, 1],
    total: d.total || 0,
    done: 0,
    axes: d.axes || {},
    cells: new Map(),
    grids: new Map(),
    curZ: 0,
    viewMode: 'table',
    open: true,
    activeCell: null,
    wrapSingle: d.wrap_single ?? null,   // 全パターン生成のときだけ決まった値が来る（XYZ Plot は画面の設定に従う）
  };
  openXyStage();
}

export function onXyCell(d) {
  if (!liveSession || liveSession.jobId !== d.job_id) return;
  const key = `${d.z_idx}:${d.y_idx}:${d.x_idx}`;
  liveSession.cells.set(key, d);
  liveSession.done = d.done ?? liveSession.cells.size;
  if (liveSession.open) renderXyStage();
}

export function onXyGrid(d) {
  if (!liveSession || liveSession.jobId !== d.job_id) return;
  liveSession.grids.set(d.z_idx ?? 0, d);
  if (liveSession.open) renderXyStage();
}

function renderXyStage() {
  const s = liveSession;
  if (!s) return;
  const [nx, ny, nz] = s.dims;
  const axX = s.axes.x || { type: 'none', title: '', labels: [] };
  const axY = s.axes.y || { type: 'none', title: '', labels: [] };
  const axZ = s.axes.z || { type: 'none', title: '', labels: [] };

  const titleParts = [];
  if (axX.type !== 'none') titleParts.push(`X:${axX.title}`);
  if (axY.type !== 'none') titleParts.push(`Y:${axY.title}`);
  if (axZ.type !== 'none') titleParts.push(`Z:${axZ.title}`);
  $('xyStageTitle').textContent = titleParts.length ? `XYZ Plot (${titleParts.join(' × ')})` : 'XYZ Plot';
  $('xyStageTitle').title = $('xyStageTitle').textContent;  // 長くて「…」で切れたとき用
  $('xyStageProg').textContent = `${s.done} / ${s.total}`;

  // Z 軸切替タブ
  const zTabs = $('xyZTabs');
  zTabs.innerHTML = '';
  if (nz > 1 && axZ.type !== 'none') {
    zTabs.hidden = false;
    for (let zi = 0; zi < nz; zi++) {
      const b = el('button', zi === s.curZ ? 'on' : '', `${axZ.title}: ${axZ.labels[zi] ?? zi + 1}`);
      b.type = 'button';
      b.onclick = () => { s.curZ = zi; renderXyStage(); };
      zTabs.append(b);
    }
  } else {
    zTabs.hidden = true;
  }

  const hasGrid = s.grids.has(s.curZ);
  $('xyModeGrid').hidden = !hasGrid;
  if (!hasGrid && s.viewMode === 'grid') s.viewMode = 'table';
  $('xyModeTable').classList.toggle('on', s.viewMode === 'table');
  $('xyModeGrid').classList.toggle('on', s.viewMode === 'grid');

  const scroll = $('xyScroll');
  scroll.innerHTML = '';

  if (s.viewMode === 'grid' && hasGrid) {
    const g = s.grids.get(s.curZ);
    const wrap = el('div', 'xy-grid-img-wrap');
    const im = document.createElement('img');
    im.src = g.url;
    im.title = t('studio.xyplot.clickViewOne');
    im.onclick = () => {
      hideXyStage(true);
      showImage(g.url, g.params, {view: true});
    };
    wrap.append(im);
    scroll.append(wrap);
    return;
  }

  // アスペクト比見積もり
  const wVal = +$('w')?.value || 1024, hVal = +$('h')?.value || 1024;
  const ar = (wVal / hVal).toFixed(3);

  // 1 マス分の箱（画像・クリック・右クリック）
  const makeCell = (xi, yi) => {
    const c = s.cells.get(`${s.curZ}:${yi}:${xi}`);
    const box = el('div', 'xy-cell' + (c ? ' done' : ''));
    if (c) {
      const im = document.createElement('img');
      im.src = c.url;
      im.alt = '';
      im.title = t('studio.xyplot.clickEnlargeRightClickMenu');
      box.onclick = () => {
        openXyCellView(xi, yi, s.curZ);
      };
      box.oncontextmenu = e => {
        e.preventDefault();
        const z = s.curZ;
        openStageCtx(e.clientX, e.clientY, {
          url: c.url,
          temp: !!c.temp,
          params: c.params,
        }, () => openXyCellLightbox(xi, yi, z));
      };
      box.append(im);
      if (c.params?.backend && (axX.type === 'backend' || axY.type === 'backend' || axZ.type === 'backend')) {
        box.append(el('span', 'xy-cbadge', c.params.backend === 'forge' ? 'Forge' : 'Comfy'));
      }
    } else {
      box.append(el('span', 'xy-ph', t('studio.xyplot.waiting')));
    }
    return box;
  };

  // X か Y の片方だけを使うときは折り返して並べる（各マスの上に値、軸の名前は一番上に 1 回）
  // もう片方の軸に 1 値だけ入っているときは、その値が見えなくなるので折り返さない
  const onlyX = nx > 1 && ny === 1 && axY.type === 'none';
  const onlyY = ny > 1 && nx === 1 && axX.type === 'none';
  // 全パターン生成は XYZ Plot の設定に関係なく折り返す（サーバーが xy_start で wrap_single を渡す）
  if ((s.wrapSingle ?? xyState.wrap_single) && (onlyX || onlyY)) {
    const ax = onlyX ? axX : axY;
    const n = onlyX ? nx : ny;
    const wrap = el('div', 'xy-wrap');
    wrap.style.setProperty('--xy-ar', ar);
    const wt = el('div', 'xy-wrap-title', ax.title);
    wt.title = ax.title;
    wrap.append(wt);
    const grid = el('div', 'xy-wrap-grid');
    for (let i = 0; i < n; i++) {
      const item = el('div', 'xy-wrap-item');
      const lbl = el('div', 'xy-wrap-lbl', ax.labels[i] ?? String(i + 1));
      lbl.title = `${ax.title}: ${ax.labels[i] ?? ''}`;
      item.append(lbl, onlyX ? makeCell(i, 0) : makeCell(0, i));
      grid.append(item);
    }
    wrap.append(grid);
    scroll.append(wrap);
    fitXyStage();
    return;
  }

  const table = el('table', 'xy-table');
  table.style.setProperty('--xy-ar', ar);

  // 軸の名前は 1 行で、長ければ「…」で切る（LoRA のファイル名などで表が崩れないように）。全文はマウスを乗せると出る
  const axisTitle = (cls, text) => {
    const th = el('th', cls);
    th.title = text;
    th.append(el('div', 'xy-ttl', text));
    return th;
  };
  // ヘッダ行（X軸）: 1 行目に X の軸名（列の上に横長に）、2 行目の左上の角に Y の軸名と X の値
  if (axX.type !== 'none') {
    const thead = document.createElement('thead');
    const trT = el('tr', 'xy-title-row');
    if (axY.type !== 'none') trT.append(el('th', 'xy-corner'));
    const xt = axisTitle('xy-axis-title', axX.title);
    xt.colSpan = nx;
    trT.append(xt);
    thead.append(trT);
    const tr = document.createElement('tr');
    if (axY.type !== 'none') {
      tr.append(axisTitle('xy-corner', axY.title));
    }
    for (let xi = 0; xi < nx; xi++) {
      const th = el('th', null, axX.labels[xi] ?? String(xi + 1));
      th.title = `${axX.title}: ${axX.labels[xi] ?? ''}`;
      tr.append(th);
    }
    thead.append(tr);
    table.append(thead);
  }

  const tbody = document.createElement('tbody');
  for (let yi = 0; yi < ny; yi++) {
    const tr = document.createElement('tr');
    if (axY.type !== 'none') {
      const th = el('th', 'xy-row-h', axY.labels[yi] ?? String(yi + 1));
      th.title = `${axY.title}: ${axY.labels[yi] ?? ''}`;
      tr.append(th);
    }
    for (let xi = 0; xi < nx; xi++) {
      const td = document.createElement('td');
      td.append(makeCell(xi, yi));
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(tbody);
  scroll.append(table);
  fitXyStage();
}

// 表のマスの大きさを中央の広さに合わせる（表を作り直さず、幅だけ決め直す）
const XY_CELL_MIN = 64, XY_CELL_MAX = 280, XY_WRAP_MAX = 480;
function fitXyStage() {
  const scroll = $('xyScroll');
  if (!scroll || $('xyStage')?.hidden) return;
  const cs = getComputedStyle(scroll);
  const availW = scroll.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const availH = scroll.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  if (availW <= 0) return;

  const table = scroll.querySelector('.xy-table');
  if (table) {
    // 横幅に全部の列が収まる大きさ（収まらないほど列が多いときは最小の大きさで横スクロール）
    const spacing = parseFloat(getComputedStyle(table).borderSpacing) || 0;
    const rowHead = table.querySelector('th.xy-row-h');
    const firstRow = table.querySelector('tbody tr');
    const nCols = firstRow ? firstRow.querySelectorAll('td').length : 1;
    const headW = rowHead ? rowHead.offsetWidth + spacing : 0;
    const byW = Math.floor((availW - headW - spacing * (nCols + 1) - 2) / nCols);
    // 高さにも収める。行見出しや X の値の見出しは折り返しで高さが変わるので、計算で見込まず、
    // マスの大きさを試しに入れて表の実際の高さを測り、収まるいちばん大きい値を二分探索で探す
    const upper = Math.max(XY_CELL_MIN, Math.min(XY_CELL_MAX, byW));
    const fits = cw => {
      table.style.setProperty('--xy-cw', `${cw}px`);
      return table.getBoundingClientRect().height <= availH - 1;   // 端数の丸めで 1px はみ出さないように
    };
    let cw = upper;
    if (!fits(upper)) {
      // 最小の大きさでも入らないほど行が多いときは、最小の大きさで縦にスクロールする
      let lo = XY_CELL_MIN, hi = upper;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (fits(mid)) lo = mid; else hi = mid;
      }
      cw = lo;
    }
    table.style.setProperty('--xy-cw', `${cw}px`);
    return;
  }

  const wrap = scroll.querySelector('.xy-wrap');
  if (!wrap) return;
  const grid = wrap.querySelector('.xy-wrap-grid');
  const n = grid.children.length;
  const ar = parseFloat(wrap.style.getPropertyValue('--xy-ar')) || 1;
  const gap = parseFloat(getComputedStyle(grid).columnGap) || 0;
  const rowGap = parseFloat(getComputedStyle(grid).rowGap) || 0;
  const titleH = wrap.querySelector('.xy-wrap-title')?.offsetHeight || 0;
  const lblH = grid.querySelector('.xy-wrap-lbl')?.offsetHeight || 0;
  const h = availH - titleH - parseFloat(getComputedStyle(wrap).rowGap || 0);
  // 全部が画面に入り、マスがいちばん大きくなる列数（同じなら空きの少ない方）
  let best = { cols: 1, cw: -Infinity, empty: Infinity };
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const byW = (availW - gap * (cols - 1)) / cols;
    const byH = ((h - rowGap * (rows - 1)) / rows - lblH) * ar;
    const cw = Math.min(byW, byH, XY_WRAP_MAX);
    const empty = rows * cols - n;
    if (cw > best.cw + 0.5 || (Math.abs(cw - best.cw) <= 0.5 && empty < best.empty)) best = { cols, cw, empty };
  }
  let cw = Math.floor(best.cw);
  if (cw < XY_CELL_MIN) {
    // 1 画面に収まらないときは、最小の大きさで横幅に入るだけ並べ、縦にスクロールして見る
    cw = XY_CELL_MIN;
    best.cols = Math.min(n, Math.max(1, Math.floor((availW + gap) / (cw + gap))));
  }
  wrap.style.setProperty('--xy-cw', `${cw}px`);
  grid.style.gridTemplateColumns = `repeat(${best.cols}, ${cw}px)`;
}

// ---------- 初期化 ----------
export function initXyPlot() {
  // プロファイルを切り替えたら、Clip skip の軸が使えるかが変わる（定期の状態取得を待たずに描き直す）
  window.addEventListener('profileuichange', syncXyBackends);
  const en = $('xyEnabled');
  const sg = $('xySaveGrid');
  const dl = $('xyDrawLegend');
  const cs = $('xyCellSave');
  const ex = $('xyExpandMode');
  const ws = $('xyWrapSingle');

  en.checked = xyState.enabled;
  sg.checked = xyState.save_grid;
  dl.checked = xyState.draw_legend;
  cs.value = xyState.cell_save_mode;
  ex.value = xyState.expand_per_cell ? 'per_cell' : 'shared';
  ws.checked = xyState.wrap_single;

  en.onchange = () => {
    xyState.enabled = en.checked;
    syncXySummaryUI();
    window.dispatchEvent(new Event('xychange'));
  };
  sg.onchange = () => { xyState.save_grid = sg.checked; persistXy(); };
  dl.onchange = () => { xyState.draw_legend = dl.checked; persistXy(); };
  cs.onchange = () => { xyState.cell_save_mode = cs.value; persistXy(); };
  ex.onchange = () => { xyState.expand_per_cell = ex.value === 'per_cell'; persistXy(); };
  ws.onchange = () => {
    xyState.wrap_single = ws.checked;
    persistXy();
    if (liveSession?.open) renderXyStage();
  };
  // 中央の広さが変わったら（パネルの開け閉め・窓の大きさ）マスの大きさを決め直す
  new ResizeObserver(() => fitXyStage()).observe($('xyScroll'));

  $('xySwap').onclick = () => {
    [xyState.x, xyState.y] = [xyState.y, xyState.x];
    persistXy();
    renderAxes();
    syncXySummaryUI();
  };

  $('xyClear').onclick = async () => {
    const ok = await askConfirm({
      title: t('studio.xyplot.clearXYZPlotAxes'),
      message: t('studio.xyplot.resetAllXYZ'),
      okLabel: t('studio.xyplot.clear'),
    });
    if (!ok) return;
    xyState.x = defAxis('none', '');
    xyState.y = defAxis('none', '');
    xyState.z = defAxis('none', '');
    persistXy();
    renderAxes();
    syncXySummaryUI();
  };

  $('xyModeTable').onclick = () => { if (liveSession) { liveSession.viewMode = 'table'; renderXyStage(); } };
  $('xyModeGrid').onclick = () => { if (liveSession) { liveSession.viewMode = 'grid'; renderXyStage(); } };
  $('xyStageClose').onclick = () => {
    const s = liveSession;
    const fallbackGrid = s?.grids.get(s.curZ) || [...(s?.grids.values() || [])][0];
    liveSession = null;
    hideXyStage(false);
    if (fallbackGrid) {
      showImage(fallbackGrid.url, fallbackGrid.params, {view: true});
    } else if (appState.history.length) {
      showImage(appState.history[0].url, appState.history[0].params, {view: true});
    } else {
      $('stageEmpty').hidden = false;
      syncTargetFromStage();
    }
  };
  $('xyBackBtn').onclick = () => openXyStage();
  $('xyNavL').onclick = () => stepXyCell(-1, 0, 0);
  $('xyNavR').onclick = () => stepXyCell(1, 0, 0);
  $('xyNavU').onclick = () => stepXyCell(0, -1, 0);
  $('xyNavD').onclick = () => stepXyCell(0, 1, 0);

  // 中央ステージの1枚表示中に矢印キー（上下左右）で隣セルへ移動、Escで表へ戻る
  document.addEventListener('keydown', e => {
    if (!liveSession || liveSession.open || !liveSession.activeCell) return;
    if ($('lb')?.open || document.querySelector('dialog[open]')) return;
    if (document.body.classList.contains('mode-prompts') || document.body.classList.contains('mode-gallery')) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
    if ($('view')?.hidden) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); stepXyCell(-1, 0, 0); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); stepXyCell(1, 0, 0); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); stepXyCell(0, -1, 0); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); stepXyCell(0, 1, 0); }
    else if (e.key === '[') { e.preventDefault(); stepXyCell(0, 0, -1); }
    else if (e.key === ']') { e.preventDefault(); stepXyCell(0, 0, 1); }
    else if (e.key === 'Escape') { e.preventDefault(); openXyStage(); }
  });

  // サブタブで XYZ Plot を開いたときに最新のモデル・サンプラー・LoRA候補を反映
  $('subtabs')?.addEventListener('click', e => {
    const btn = e.target.closest('button[data-pane]');
    if (btn?.dataset.pane === 'xy') {
      renderAxes();
      syncXySummaryUI();
    }
  });
  window.addEventListener('savemodechange', syncXySummaryUI);

  renderAxes();
  syncXySummaryUI();
}
