// アプリ全体で共有する定数とミュータブルな状態
export const DEF = {pos:'', neg:'', w:1024, h:1024, steps:25, cfg:6, seed:-1, sampler:'euler_ancestral', scheduler:'normal', bcount:1, bsize:1, ckpt:''};
export const FIELDS = ['pos','neg','w','h','steps','cfg','seed','sampler','scheduler','bcount','bsize','ckpt'];
export const GEN_KEYS = ['sampler', 'scheduler', 'cfg', 'steps'];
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
  curBackend: 'comfy',
  curProfile: 'sdxl',
  profList: [],
  tagCategories: null,   // タグ補完で表示するカテゴリ（null = すべて）
  inpView: 'edit',
  lastPromptTa: null,
  popEl: null,
  szSel: null,
  szDirty: false,
};
