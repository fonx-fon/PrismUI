// 画面の言語（ID キー方式）。static/i18n/<言語>.json のネスト辞書をドット区切りへ展開して引く。
// - JS の文言は t('studio.mask.undo', {n: 値}) で書く（未訳なら ja.json → キー名へフォールバック）
// - index.html の固定の文言は data-i18n / data-i18n-title / data-i18n-placeholder /
//   data-i18n-aria-label / data-i18n-alt / data-i18n-tip 属性で指定し、起動時に translateDom() が反映する
// - 言語は store の 'lang'（サーバーにも保存）。このモジュールは他のどれよりも先に読むので、
//   localStorage の控え（store が必ず書く）から読む。切り替えたら画面を読み込み直す
export const LANGS = [['ja', '日本語'], ['en', 'English']];
export const VALID_LANGS = new Set(LANGS.map(([code]) => code));

function readLang(){
  try{ const v = JSON.parse(localStorage.getItem('hub:lang')); if(VALID_LANGS.has(v)) return v; }catch{}
  return (navigator.language || '').toLowerCase().startsWith('ja') ? 'ja' : 'en';
}
export const lang = readLang();

function flatten(obj, prefix = '', out = {}){
  if(!obj || typeof obj !== 'object') return out;
  for(const [k, v] of Object.entries(obj)){
    const full = prefix ? `${prefix}.${k}` : k;
    if(v && typeof v === 'object' && !Array.isArray(v)) flatten(v, full, out);
    else if(typeof v === 'string') out[full] = v;
  }
  return out;
}

async function fetchDict(code){
  try{
    const r = await fetch(`/i18n/${code}.json`);
    if(r.ok) return flatten(await r.json());
  }catch{}
  return {};
}

// ja.json をベースに読み込み、他言語のときはその言語を上書きマージする（未訳キーは ja にフォールバック）
const dict = lang === 'ja'
  ? await fetchDict('ja')
  : Object.assign(await fetchDict('ja'), await fetchDict(lang));

const fill = (s, p) => p ? s.replace(/\{(\w+)\}/g, (m, k) => k in p ? String(p[k]) : m) : s;
export function t(key, params){
  const raw = key in dict ? dict[key] : key;
  return fill(raw, params);
}

const ATTR_MAP = [
  ['data-i18n-title', 'title'],
  ['data-i18n-placeholder', 'placeholder'],
  ['data-i18n-aria-label', 'aria-label'],
  ['data-i18n-alt', 'alt'],
  ['data-i18n-tip', 'data-tip'],
];

export function translateDom(root = document.body){
  if(!root) return;
  for(const e of root.querySelectorAll('[data-i18n]')){
    const k = e.getAttribute('data-i18n');
    if(k && k in dict) e.textContent = dict[k];
  }
  for(const [dataAttr, targetAttr] of ATTR_MAP){
    for(const e of root.querySelectorAll(`[${dataAttr}]`)){
      const k = e.getAttribute(dataAttr);
      if(k && k in dict) e.setAttribute(targetAttr, dict[k]);
    }
  }
}

document.documentElement.lang = lang;
translateDom();
