// プロファイル（SDXL / Anima など）ごとの設定欄を、サーバーの定義（core/settings.py の PROFILE_DEFS → profile_defs）から組み立てる。
// 系統が増えてもここと index.html は直さなくてよい。モデル名では分岐せず、定義の項目（model_kind・dir_keys など）だけを見る
import { $, el } from '../core/dom.js';
import { attachPicker } from '../core/folders.js';
import { t } from '../core/i18n.js';

// フォルダの項目 → 欄の id の末尾
const DIR_ID = {checkpoint_dir: 'ckpt', lora_dir: 'lora', vae_dir: 'vae', text_encoder_dir: 'te'};
// Civitai の保存先サブフォルダを持つ種類 → フォルダの項目・id の末尾
const DL_KINDS = [['ckpt', 'checkpoint_dir', 'Ckpt'], ['lora', 'lora_dir', 'Lora']];
const EG_ROOT = 'Z:\\StabilityMatrix\\Data\\Models\\';

export const dirInputId = (pid, key) => `p_${pid}_${DIR_ID[key]}`;

// フォルダの項目の名前（モデル本体は種類で呼び方が違う）
export function dirLabel(def, key){
  if(key === 'checkpoint_dir') return t(def.model_kind === 'diffusion_models' ? 'settings.diffusionModels' : 'settings.checkpoints');
  return {lora_dir: 'LoRA', vae_dir: 'VAE', text_encoder_dir: 'Text Encoder'}[key];
}

// 入力例のパス。モデル本体は、種類によらず StableDiffusion の下に系統のフォルダを作る並びで示す
// （前からの Anima の例と同じ。DiffusionModels に置いた場合も、かんたん設定の推測では見つかる）
function egPath(def, key){
  const sub = {checkpoint_dir: 'StableDiffusion\\' + def.folder, lora_dir: 'Lora\\' + def.folder, vae_dir: 'VAE', text_encoder_dir: 'TextEncoders'}[key];
  return t('settings.egPath', {path: EG_ROOT + sub});
}

// Civitai の保存先サブフォルダの欄の情報（settings.js が見本・推測・語のボタンに使う）
export const dlProfiles = defs => defs.map(def => ({
  pid: def.id, def, inferBtn: `p_${def.id}_dlInfer`, inferBox: `p_${def.id}_dlInferBox`,
  fields: DL_KINDS.map(([kind, , sfx]) => ({
    kind, input: `p_${def.id}_dl${sfx}`, tokens: `p_${def.id}_tok${sfx}`, preview: `p_${def.id}_prev${sfx}`, keys: def.dl_placeholders[kind] || [],
  })),
}));

function withId(node, id){ node.id = id; return node; }

function label(text, forId){
  const l = el('label', null, text); l.htmlFor = forId;
  return l;
}

function textInput(id, placeholder){
  const i = withId(el('input'), id);
  i.spellcheck = false; i.placeholder = placeholder;
  return i;
}

function dirField(def, key, dl){
  const box = el('div', 'cf');
  const id = dirInputId(def.id, key);
  const inp = textInput(id, egPath(def, key));
  box.append(label(dirLabel(def, key), id), inp);
  attachPicker(inp);
  if(dl){
    const sub = el('div', 'cf-dlsub'), row = el('div', 'cf-dlsub-row');
    row.append(label(t('settings.dlTpl.subLabel'), dl.input), textInput(dl.input, t('settings.dlTpl.empty')));
    sub.append(row, withId(el('div', 'cf-tokens cf-dltoks'), dl.tokens), withId(el('div', 'cf-dlex-list'), dl.preview));
    box.append(sub);
  }
  return box;
}

function folderCard(prof){
  const {def} = prof;
  const card = el('div', 'cfg-card'); card.dataset.profile = def.id;
  const head = el('div', 'cfg-card-h'), right = el('div', 'right');
  const infer = withId(el('button', 'ghost', t('settings.dlTpl.inferBtn')), prof.inferBtn); infer.type = 'button';
  right.append(infer);
  head.append(el('b', null, def.label), right);
  const inferBox = withId(el('div', 'cf-dlinfer'), prof.inferBox); inferBox.hidden = true;
  card.append(head, inferBox);
  for(const [kind, key] of DL_KINDS) card.append(dirField(def, key, prof.fields.find(f => f.kind === kind)));
  // 残りのフォルダ（VAE・Text Encoder）。2 つあれば横に並べる
  const rest = def.dir_keys.filter(k => !DL_KINDS.some(([, dk]) => dk === k)).map(k => dirField(def, k));
  if(rest.length > 1){ const grid = el('div', 'cfg-grid2'); grid.append(...rest); card.append(grid); }
  else card.append(...rest);
  const note = el('div', 'cf'); note.append(el('small', null, t('settings.dlTpl.note')));
  card.append(note);
  return card;
}

function tagCheck(id){
  const td = el('td'), c = withId(el('input'), id); c.type = 'checkbox';
  td.append(c);
  return td;
}

// 設定画面のプロファイルごとの欄を作り直す（フォルダ・タグの書き方・ComfyUI のワークフロー）
export function renderProfileFields(profs){
  $('c_profCards').replaceChildren(...profs.map(folderCard));
  $('c_tagStyleHead').replaceChildren(el('th'), ...profs.map(p => el('th', null, p.def.label)));
  for(const [rowId, sfx] of [['c_tagStyleSp', 'sp'], ['c_tagStyleEsc', 'esc']]){
    const row = $(rowId);
    row.replaceChildren(row.firstElementChild, ...profs.map(p => tagCheck(`t_${p.pid}_${sfx}`)));
  }
  $('c_wfRows').replaceChildren(...profs.map(p => {
    const row = el('div', 'wf-row');
    row.append(el('div', 'wfn', p.def.label), withId(el('select'), `p_${p.pid}_wf`));
    return row;
  }));
}
