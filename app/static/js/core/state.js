// アプリ全体で共有する定数とミュータブルな状態
export const DEF = {pos:'', neg:'', w:1024, h:1024, steps:25, cfg:6, seed:-1, sampler:'euler_ancestral', scheduler:'normal', bcount:1, bsize:1, ckpt:'', clipSkip:1};
export const FIELDS = ['pos','neg','w','h','steps','cfg','seed','sampler','scheduler','bcount','bsize','ckpt','clipSkip'];
export const GEN_KEYS = ['sampler', 'scheduler', 'cfg', 'steps', 'clipSkip'];
export const cid = crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2);

export const A1111_SAMPLER = {
  euler:'Euler', euler_ancestral:'Euler a', heun:'Heun', dpm_2:'DPM2', dpm_2_ancestral:'DPM2 a', lms:'LMS',
  dpm_fast:'DPM fast', dpm_adaptive:'DPM adaptive', dpmpp_2s_ancestral:'DPM++ 2S a', dpmpp_sde:'DPM++ SDE', dpmpp_2m:'DPM++ 2M',
  dpmpp_2m_sde:'DPM++ 2M SDE', dpmpp_3m_sde:'DPM++ 3M SDE', ddim:'DDIM', uni_pc:'UniPC', lcm:'LCM', restart:'Restart',
  er_sde:'ER-SDE', euler_cfg_pp:'Euler CFG++', euler_ancestral_cfg_pp:'Euler a CFG++', dpmpp_2m_sde_heun:'DPM++ 2M SDE Heun',
};
export const A1111_SCHED = {
  normal:'Normal', karras:'Karras', exponential:'Exponential', sgm_uniform:'SGM Uniform', simple:'Simple',
  ddim_uniform:'DDIM', beta:'Beta', kl_optimal:'KL Optimal', automatic:'Automatic',
};
export const A1111_SAMPLER_REV = Object.fromEntries(Object.entries(A1111_SAMPLER).map(([k, v]) => [v.toLowerCase(), k]));
export const A1111_SCHED_REV = Object.fromEntries(Object.entries(A1111_SCHED).map(([k, v]) => [v.toLowerCase(), k]));

export const appState = {
  history: [],
  shown: null,
  input: null,   // I2I 系の入力（ユーザーが選んだ画像。shown と同じ形）。生成結果の表示では変わらない
  curBackend: 'comfy',
  backendsEnabled: {},   // バックエンドを使うか（/api/status の backends_enabled）
  curProfile: 'sdxl',
  profList: [],
  tagCategories: null,   // タグ補完で表示するカテゴリ（null = すべて）
  inpView: 'edit',
  lastPromptTa: null,
  popEl: null,
  szSel: null,
  szDirty: false,
  llmEnabled: true,      // LLM 機能（Ollama）を使うか。使わないなら .llm-only の入口を全部消す
  llmAdvanced: false,    // LLM の詳細設定（config.json の llm_advanced）。オフなら .llm-adv-only（LLM タブ）を消す
};

export function applyLlmEnabled(on){
  on = on !== false;
  if(appState.llmEnabled === on && document.body.classList.contains('no-llm') === !on) return;
  appState.llmEnabled = on;
  document.body.classList.toggle('no-llm', !on);
  // LLM 画面を開いたまま使わない設定にしたら、スタジオへ戻す
  if(!on && document.body.classList.contains('mode-llm')) document.querySelector('#modeTabs button[data-mode="gen"]')?.click();
  window.dispatchEvent(new CustomEvent('llmenabledchange', {detail: on}));
}

export function applyLlmAdvanced(on){
  on = !!on;
  if(appState.llmAdvanced === on && document.body.classList.contains('llm-adv') === on) return;
  appState.llmAdvanced = on;
  document.body.classList.toggle('llm-adv', on);
  if(!on && document.body.classList.contains('mode-llm')) document.querySelector('#modeTabs button[data-mode="gen"]')?.click();
  window.dispatchEvent(new CustomEvent('llmadvancedchange', {detail: on}));
}
