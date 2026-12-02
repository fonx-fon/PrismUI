import { $, store, toast } from '../core/dom.js';
import { appState } from '../core/state.js';
import { loadSozai } from '../prompt/sozai-core.js';
import { loadAdModels } from '../studio/adetailer.js';
import { applyNsfw, nsfwOk } from '../studio/detail.js';
import { ensureOpt } from '../studio/form.js';
import { loadCheckpoints, loadComponents, loadLoras, loadOptions } from '../studio/models.js';
import { poll, setSysPop } from '../studio/queue.js';
import { glLoad, loadHistory } from './gallery.js';

// ---------- 設定 ----------
let cfgTab = 'common';
function setCfgTab(tab){
  cfgTab = tab;
  for(const b of $('cfgNav').querySelectorAll('button[data-ctab]')) b.classList.toggle('on', b.dataset.ctab === tab);
  for(const p of document.querySelectorAll('#cfgDlg .cfg-pane')) p.classList.toggle('on', p.id === 'cpane-' + tab);
}


function syncAutoVramUI(){
  $('autoVramSub')?.classList.toggle('off', !$('c_autoVram')?.checked);
}

export function initSettings() {
  for(const b of $('cfgNav').querySelectorAll('button[data-ctab]')) b.onclick = () => setCfgTab(b.dataset.ctab);
  $('c_autoVram')?.addEventListener('change', syncAutoVramUI);
  for(const btnId of ['sysAutoCfg', 'sbAutoBtn']){
    $(btnId)?.addEventListener('click', () => {
      setSysPop(false);
      cfgTab = 'common';
      $('openCfg').click();
    });
  }

  $('openCfg').onclick = async () => {
    try{
      const [c, wfs] = await Promise.all([
        fetch('/api/config').then(r => r.json()),
        fetch('/api/workflows').then(r => r.json()).catch(() => ({workflows: ['txt2img', 'anima']})),
      ]);
      $('c_comfy').value = c.comfy || ''; $('c_forge').value = c.forge || ''; $('c_ollama').value = c.ollama || '';
      $('c_out').value = c.output_dir || ''; $('c_wc').value = c.wildcards_dir || '';
      $('c_temp').value = c.temp_dir || '';
      $('c_temp').placeholder = c.temp_dir_default ? `空欄のときは ${c.temp_dir_default} を使用` : '空欄のときは保存先フォルダ内の _temp を使用';
      $('c_nsfw').checked = nsfwOk();
      $('c_autoVram').checked = !!c.auto_vram;
      $('c_autoVramOllama').checked = c.auto_vram_ollama !== false;
      $('c_autoVramMargin').value = c.auto_vram_margin_gb ?? 2.0;
      syncAutoVramUI();
      $('c_civ').value = ''; $('c_civ').placeholder = c.civitai_key_set ? '設定済み（変えるときだけ入力 / 消すときは「-」）' : '';
      $('cfgDotC').className = $('cDot2').className;
      $('cfgDotF').className = $('fDot2').className;

      const ps = c.profiles || {};
      const sdxl = ps.sdxl || {}, anima = ps.anima || {};
      $('p_sdxl_ckpt').value = sdxl.checkpoint_dir || '';
      $('p_sdxl_lora').value = sdxl.lora_dir || '';
      $('p_anima_ckpt').value = anima.checkpoint_dir || '';
      $('p_anima_lora').value = anima.lora_dir || '';
      $('p_sdxl_vae').value = sdxl.vae_dir || '';
      $('p_anima_vae').value = anima.vae_dir || '';
      $('p_anima_te').value = anima.text_encoder_dir || '';
      $('c_adDir').value = c.adetailer_dir || '';
      $('c_adDirHint').textContent = c.adetailer_dirs_auto?.length
        ? `空欄時の自動検出先: ${c.adetailer_dirs_auto.join(' / ')}`
        : 'StabilityMatrix の Models\\Adetailer や Ultralytics フォルダを自動認識します。任意のフォルダを指定することもできます。';

      const wfList = wfs.workflows?.length ? wfs.workflows : ['txt2img', 'anima'];
      for(const [selId, val] of [['p_sdxl_wf', sdxl.comfy_workflow || 'txt2img'], ['p_anima_wf', anima.comfy_workflow || 'anima']]){
        const sel = $(selId); sel.innerHTML = '';
        for(const w of wfList) sel.add(new Option(`workflows/${w}.json`, w));
        ensureOpt(sel, val); sel.value = val;
      }

      setCfgTab(cfgTab || 'common');
      $('cfgDlg').showModal();
    }catch{ toast('設定を読み込めません'); }
  };
  $('cfgCancel').onclick = $('cfgCloseTop').onclick = () => $('cfgDlg').close();
  $('cfgForm').addEventListener('submit', async e => {
    e.preventDefault();
    if(!$('c_comfy').value.trim()){ setCfgTab('comfy'); $('c_comfy').focus(); toast('ComfyUI のURLを入力してください', 3000); return; }
    if(!$('c_ollama').value.trim()){ setCfgTab('common'); $('c_ollama').focus(); toast('Ollama のURLを入力してください', 3000); return; }
    const profiles = {
      sdxl: {
        checkpoint_dir: $('p_sdxl_ckpt').value.trim(),
        lora_dir: $('p_sdxl_lora').value.trim(),
        vae_dir: $('p_sdxl_vae').value.trim(),
        comfy_workflow: $('p_sdxl_wf').value || 'txt2img',
      },
      anima: {
        checkpoint_dir: $('p_anima_ckpt').value.trim(),
        lora_dir: $('p_anima_lora').value.trim(),
        vae_dir: $('p_anima_vae').value.trim(),
        text_encoder_dir: $('p_anima_te').value.trim(),
        comfy_workflow: $('p_anima_wf').value || 'anima',
      },
    };
    try{
      const r = await fetch('/api/config', {method:'PUT', headers:{'Content-Type':'application/json'}, body: JSON.stringify({
        comfy:$('c_comfy').value, forge:$('c_forge').value, ollama:$('c_ollama').value,
        profiles, output_dir:$('c_out').value, temp_dir:$('c_temp').value, wildcards_dir:$('c_wc').value,
        adetailer_dir: $('c_adDir').value.trim(),
        auto_vram: $('c_autoVram').checked,
        auto_vram_ollama: $('c_autoVramOllama').checked,
        auto_vram_margin_gb: Math.max(0, parseFloat($('c_autoVramMargin').value) || 0),
        civitai_api_key: $('c_civ').value.trim() === '' ? null : ($('c_civ').value.trim() === '-' ? '' : $('c_civ').value.trim())})});
      const j = await r.json();
      if(!r.ok) throw new Error(j.detail || r.statusText);
      if($('c_nsfw').checked !== nsfwOk()){ store.set('civNsfw', $('c_nsfw').checked); applyNsfw(); }
      $('cfgDlg').close();
      toast(j.warnings?.length ? '保存しました（' + j.warnings.join(' / ') + '）' : '保存しました', j.warnings?.length ? 6000 : 2000);
      await poll();
      loadCheckpoints(); loadComponents(); loadLoras().then(loadSozai); loadOptions(); loadAdModels();
      appState.history = []; loadHistory();
      if(!$('gallery').hidden) glLoad();
    }catch(err){ toast('保存できません: ' + err.message, 5000); }
  });
}
