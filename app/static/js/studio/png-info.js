import { t } from '../core/i18n.js';
import { $, toast } from '../core/dom.js';
import { A1111_SAMPLER, A1111_SCHED } from '../core/state.js';
import { applyMeta } from './detail.js';
import { genMode, uploadInputFile } from './i2i-canvas.js';
import { setSubPane, stemOf } from './models.js';
import { setMode } from '../views/prompts.js';

// ---------- PNG Info ----------
const td8 = new TextDecoder('utf-8');
const tdL1 = new TextDecoder('latin1');
function dec(bytes){ try{ return new TextDecoder('utf-8',{fatal:true}).decode(bytes); }catch(e){ return tdL1.decode(bytes); } }
async function inflate(bytes){
  const ds = new DecompressionStream('deflate');
  const out = new Blob([bytes]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(out).arrayBuffer());
}
async function pngText(buf){
  const u = new Uint8Array(buf), dv = new DataView(buf), res = {};
  let p = 8;
  while(p + 8 <= u.length){
    const len = dv.getUint32(p), type = tdL1.decode(u.subarray(p+4,p+8));
    const d = u.subarray(p+8, p+8+len);
    if(type==='tEXt'){
      const z = d.indexOf(0); res[tdL1.decode(d.subarray(0,z))] = dec(d.subarray(z+1));
    }else if(type==='zTXt'){
      const z = d.indexOf(0); res[tdL1.decode(d.subarray(0,z))] = dec(await inflate(d.subarray(z+2)));
    }else if(type==='iTXt'){
      const z = d.indexOf(0), key = tdL1.decode(d.subarray(0,z)), comp = d[z+1];
      let q = z+3; q = d.indexOf(0,q)+1; q = d.indexOf(0,q)+1;
      let tx = d.subarray(q); if(comp) tx = await inflate(tx);
      res[key] = td8.decode(tx);
    }else if(type==='IEND') break;
    p += 12 + len;
  }
  return res;
}
function userComment(u, tx){
  if(tx+8>u.length) return null;
  const le = u[tx]===0x49;
  const r16 = o => le ? u[tx+o]|(u[tx+o+1]<<8) : (u[tx+o]<<8)|u[tx+o+1];
  const r32 = o => (le ? (u[tx+o]|(u[tx+o+1]<<8)|(u[tx+o+2]<<16)|(u[tx+o+3]<<24)) : ((u[tx+o]<<24)|(u[tx+o+1]<<16)|(u[tx+o+2]<<8)|u[tx+o+3]))>>>0;
  const entry = (ifd, tag) => { if(tx+ifd+2>u.length) return null; const n = r16(ifd); for(let i=0;i<n;i++){ const e = ifd+2+i*12; if(tx+e+12>u.length) return null; if(r16(e)===tag) return {count:r32(e+4), val:r32(e+8)}; } return null; };
  const ifd0 = r32(4);
  const ex = entry(ifd0, 0x8769); if(!ex) return null;
  const c = entry(ex.val, 0x9286); if(!c) return null;
  const off = c.count>4 ? c.val : null; if(off===null) return null;
  return u.subarray(tx+off, tx+off+c.count);
}
function exifText(buf){
  const u = new Uint8Array(buf), res = {};
  const find = (pat, from=0) => { outer: for(let i=from;i<=u.length-pat.length;i++){ for(let j=0;j<pat.length;j++) if(u[i+j]!==pat[j]) continue outer; return i; } return -1; };
  let tiff = find([69,120,105,102,0,0]);
  if(tiff>=0) tiff += 6;
  else { const c = find([69,88,73,70]); if(c>=0 && u[0]===82) tiff = c+8; }
  const uc = tiff>=0 ? userComment(u, tiff) : null;
  if(uc){
    const head = tdL1.decode(uc.subarray(0,8)), b = uc.subarray(8);
    if(head.startsWith('UNICODE')){
      const be = b.length>1 && b[0]===0 && b[1]!==0;
      res.parameters = new TextDecoder(be?'utf-16be':'utf-16le').decode(b).replace(/\0+$/,'');
    } else res.parameters = dec(b).replace(/\0+$/,'');
  }else{
    const asc = find([65,83,67,73,73,0,0,0]);
    if(asc>=0){ let e=asc+8; while(e<u.length&&u[e]!==0) e++; res.parameters = dec(u.subarray(asc+8,e)); }
  }
  for(const k of ['prompt','workflow']){
    const at = find([...new TextEncoder().encode(k+':{')]);
    if(at>=0){ let e=at; while(e<u.length&&u[e]!==0) e++; res[k] = dec(u.subarray(at+k.length+1,e)); }
  }
  return res;
}
function parseA1111(tx){
  tx = tx.trim();
  const lines = tx.split('\n');
  let si = -1;
  for(let i=lines.length-1;i>=0;i--){ if(/^Steps: /.test(lines[i])){ si=i; break; } }
  const settings = si>=0 ? lines.slice(si).join('\n') : '';
  const body = si>=0 ? lines.slice(0,si).join('\n') : tx;
  const ni = body.indexOf('Negative prompt:');
  return { pos: (ni>=0 ? body.slice(0,ni) : body).trim(), neg: ni>=0 ? body.slice(ni+16).trim() : '', settings };
}
const SKIP = new Set(['clip','model','vae','image','images','pixels','latent_image','samples','control_net','mask','noise','sigmas','sampler','upscale_model','clip_vision','style_model']);
const TEXTKEYS = ['text','text_g','text_l','string','value','prompt','text_a','text_b','populated_text','wildcard_text','String','Text'];
function comfyResolve(g, ref, seen, out, depth){
  if(!Array.isArray(ref) || depth>30) return;
  const id = String(ref[0]); if(seen.has(id)) return; seen.add(id);
  const n = g[id]; if(!n || !n.inputs) return;
  let got = false;
  for(const k of TEXTKEYS){
    const v = n.inputs[k];
    if(typeof v==='string' && v.trim()){ out.push(v.trim()); got = true; }
    else if(Array.isArray(v)) { comfyResolve(g, v, seen, out, depth+1); got = true; }
  }
  if(got && /TextEncode|Text|String|Prompt|Wildcard/i.test(n.class_type||'')) return;
  for(const [k,v] of Object.entries(n.inputs)){
    if(SKIP.has(k) || TEXTKEYS.includes(k)) continue;
    if(Array.isArray(v) && v.length===2 && (typeof v[0]==='string'||typeof v[0]==='number')) comfyResolve(g, v, seen, out, depth+1);
  }
}
function parseComfy(promptJson, workflowJson){
  let g = null; try{ g = JSON.parse(promptJson); }catch(e){}
  const res = {pos:'', neg:'', settings:'', extra:[]};
  if(g && typeof g==='object'){
    const pos=[], neg=[], st=[];
    for(const [id,n] of Object.entries(g)){
      const i = n && n.inputs; if(!i) continue;
      if(Array.isArray(i.positive)) comfyResolve(g, i.positive, new Set(), pos, 0);
      if(Array.isArray(i.negative)) comfyResolve(g, i.negative, new Set(), neg, 0);
      if(i.positive!==undefined && i.negative!==undefined){
        const bits = [n.class_type];
        for(const k of ['seed','noise_seed','steps','cfg','sampler_name','scheduler','denoise']) if(i[k]!==undefined && !Array.isArray(i[k])) bits.push(k+': '+i[k]);
        st.push(bits.join(', '));
      }
    }
    const uniq = a => [...new Set(a)];
    res.pos = uniq(pos).join('\n\n'); res.neg = uniq(neg).join('\n\n'); res.settings = uniq(st).join('\n');
    if(!res.pos && !res.neg){
      for(const n of Object.values(g)){
        if(n && n.inputs && /TextEncode/i.test(n.class_type||'')) for(const k of TEXTKEYS){ const v=n.inputs[k]; if(typeof v==='string'&&v.trim()) res.extra.push(v.trim()); }
      }
    }
  }
  if(!res.pos && !res.neg && !res.extra.length && workflowJson){
    try{
      const w = JSON.parse(workflowJson);
      for(const n of (w.nodes||[])) if(/TextEncode|Prompt/i.test(n.type||'') && Array.isArray(n.widgets_values)) for(const v of n.widgets_values) if(typeof v==='string'&&v.trim()) res.extra.push(v.trim());
    }catch(e){}
  }
  return res;
}
async function extract(buf){
  const u = new Uint8Array(buf);
  let meta = {};
  if(u[0]===0x89 && u[1]===0x50) meta = await pngText(buf);
  else meta = exifText(buf);
  if(meta.parameters) return {kind: 'a1111', src:t('studio.pngInfo.a1111Style'), raw:meta, ...parseA1111(meta.parameters)};
  if(meta.prompt || meta.workflow) return {kind: 'comfy', src:'ComfyUI', raw:meta, ...parseComfy(meta.prompt, meta.workflow)};
  if(meta.Comment){
    try{ const c = JSON.parse(meta.Comment); return {kind: 'novelai', src:'NovelAI', pos:c.prompt||meta.Description||'', neg:c.uc||'', settings:['steps','scale','seed','sampler'].filter(k=>c[k]!==undefined).map(k=>k+': '+c[k]).join(', ')}; }catch(e){}
  }
  return {kind: null, src:null, keys:Object.keys(meta)};
}
function parseSettings(line){
  const out = {};
  for(const m of (line || '').matchAll(/\s*([\w \-\/\.+]+?):\s*("(?:\\.|[^\\"])*"|[^,]*)(?:,|$)/g)){
    let v = m[2].trim(); if(v.startsWith('"')) try{ v = JSON.parse(v); }catch{}
    out[m[1].trim()] = v;
  }
  return out;
}
function comfySettings(promptJson){
  let g; try{ g = JSON.parse(promptJson); }catch{ return {}; }
  const smp = Object.values(g).find(n => n?.inputs && n.inputs.positive !== undefined && n.inputs.negative !== undefined);
  if(!smp) return {};
  const i = smp.inputs, out = {};
  const num = v => (v === undefined || Array.isArray(v)) ? undefined : v;
  out.seed = num(i.seed) ?? num(i.noise_seed); out.steps = num(i.steps); out.cfgScale = num(i.cfg);
  out.sampler = num(i.sampler_name); out['Schedule type'] = num(i.scheduler);
  let ref = i.latent_image, guard = 0;
  while(Array.isArray(ref) && guard++ < 10){ const n = g[ref[0]]; if(!n) break;
    if(n.inputs?.width !== undefined && !Array.isArray(n.inputs.width)){ out.Size = `${n.inputs.width}x${n.inputs.height}`; break; }
    ref = n.inputs?.samples ?? n.inputs?.latent_image ?? n.inputs?.pixels; }
  const cs = Object.values(g).find(n => n?.class_type === 'CLIPSetLastLayer' && typeof n.inputs?.stop_at_clip_layer === 'number');
  if(cs && cs.inputs.stop_at_clip_layer <= -2) out['Clip skip'] = -cs.inputs.stop_at_clip_layer;
  const ck = Object.values(g).find(n => n?.inputs?.ckpt_name || n?.inputs?.unet_name);
  if(ck) out.Model = stemOf(ck.inputs.ckpt_name || ck.inputs.unet_name);
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined && v !== null));
}
// バッファから applyMeta 互換のメタデータを抽出（プロンプト自動反映はせず呼び出し側で任意に使う）
export async function parseImageMeta(buf){
  try{
    const r = await extract(buf);
    if(!r.kind) return null;
    if(r.kind === 'a1111'){
      const meta = {prompt: r.pos, negativePrompt: r.neg, ...parseSettings(r.settings)};
      if(meta['CFG scale']) meta.cfgScale = meta['CFG scale'];
      if(meta.Steps) meta.steps = meta.Steps;
      if(meta.Seed) meta.seed = meta.Seed;
      if(meta.Sampler) meta.sampler = meta.Sampler;
      if(meta.prompt || meta.negativePrompt || meta.Template) return {src: r.src, meta, rawText: r.raw.parameters.trim()};
      return null;
    }
    if(r.kind === 'comfy'){
      const meta = {prompt: r.pos || (r.extra || [])[0] || '', negativePrompt: r.neg || '', ...comfySettings(r.raw.prompt)};
      if(meta.prompt || meta.negativePrompt) return {src: r.src, meta, rawText: ''};
      return null;
    }
    if(r.pos || r.neg){
      return {src: r.src, meta: {prompt: r.pos, negativePrompt: r.neg}, rawText: ''};
    }
  }catch{}
  return null;
}

let piMeta = null;
async function readInfo(file){
  if(!file) return;
  setMode('gen');
  setSubPane('info');
  $('piOut').hidden = false; $('piDrop').hidden = true; $('piName').textContent = file.name || t('studio.pngInfo.pastedImage');
  $('piImg').src = URL.createObjectURL(file); $('piText').textContent = t('common.loading'); piMeta = null;
  for(const id of ['piUse', 'piAll', 'piCopy']) $(id).disabled = true; $('piTpl').hidden = true;
  try{
    const r = await extract(await file.arrayBuffer());
    if(!r.kind){ $('piSrc').textContent = t('studio.pngInfo.noInfo');
      $('piText').textContent = t('studio.pngInfo.noPromptInformationFound') + (r.keys?.length ? t('studio.pngInfo.keysFound', {keys: r.keys.join(', ')}) : t('studio.pngInfo.metadataMayHaveBeenStripped')); return; }
    $('piSrc').textContent = r.src;
    if(r.kind === 'a1111'){
      piMeta = {prompt: r.pos, negativePrompt: r.neg, ...parseSettings(r.settings)};
      if(piMeta['CFG scale']) piMeta.cfgScale = piMeta['CFG scale']; if(piMeta.Steps) piMeta.steps = piMeta.Steps;
      if(piMeta.Seed) piMeta.seed = piMeta.Seed; if(piMeta.Sampler) piMeta.sampler = piMeta.Sampler;
      $('piTpl').hidden = !piMeta.Template;
      $('piText').textContent = r.raw.parameters.trim();
    } else if(r.kind === 'comfy'){
      piMeta = {prompt: r.pos || (r.extra || [])[0] || '', negativePrompt: r.neg || '', ...comfySettings(r.raw.prompt)};
      $('piText').textContent = [piMeta.prompt, piMeta.negativePrompt && 'Negative prompt: ' + piMeta.negativePrompt,
        [['Steps', piMeta.steps], ['Sampler', A1111_SAMPLER[piMeta.sampler] || piMeta.sampler], ['Schedule type', A1111_SCHED[piMeta['Schedule type']] || piMeta['Schedule type']],
         ['CFG scale', piMeta.cfgScale], ['Seed', piMeta.seed], ['Size', piMeta.Size], ['Model', piMeta.Model], ['Clip skip', piMeta['Clip skip']]].filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}`).join(', ')].filter(Boolean).join('\n')
        + ((!r.pos && r.extra?.length > 1) ? t('studio.pngInfo.multipleTextsCanTIdentified') + r.extra.join('\n---\n') : '');
    } else {
      piMeta = {prompt: r.pos, negativePrompt: r.neg};
      $('piText').textContent = [r.pos, r.neg && 'Negative prompt: ' + r.neg, r.settings].filter(Boolean).join('\n');
    }
    for(const id of ['piUse', 'piAll', 'piCopy']) $(id).disabled = false;
  }catch(e){ $('piSrc').textContent = t('studio.pngInfo.error'); $('piText').textContent = t('studio.pngInfo.couldnTLoad') + e.message; }
}
const isFileDrag = e => [...(e.dataTransfer?.types || [])].includes('Files');

function isStudioVisible(){
  const cl = document.body.classList;
  return !cl.contains('mode-prompts') && !cl.contains('mode-gallery') && !cl.contains('mode-models') && !cl.contains('mode-llm');
}

export function initPngInfo() {
  $('piUse').onclick = () => piMeta && applyMeta(piMeta, false);
  $('piAll').onclick = () => piMeta && applyMeta(piMeta, true);
  $('piTpl').onclick = () => piMeta && applyMeta({...piMeta, prompt: piMeta.Template, negativePrompt: piMeta['Negative Template'] ?? piMeta.negativePrompt}, false);
  $('piCopy').onclick = () => navigator.clipboard.writeText($('piText').textContent).then(() => toast(t('studio.pngInfo.copied'), 1200));
  $('piPick').onclick = () => $('piFile').click();
  $('piOther').onclick = () => $('piFile').click();
  $('piImg').onclick = () => $('piFile').click();
  $('piFile').onchange = () => { readInfo($('piFile').files[0]); $('piFile').value = ''; };
  const setDragOver = on => {
    $('piDrop').classList.toggle('over', on);
    $('piImg').classList.toggle('over', on);
    $('i2iCard')?.classList.toggle('over', on);
    const i2iActive = on && genMode !== 'txt2img' && !$('pane-info').classList.contains('on') && isStudioVisible();
    $('stage')?.classList.toggle('i2i-over', i2iActive);
  };
  document.addEventListener('dragover', e => { if(!isFileDrag(e)) return; e.preventDefault(); setDragOver(true); });
  document.addEventListener('dragleave', e => { if(!e.relatedTarget) setDragOver(false); });
  document.addEventListener('drop', e => { if(!isFileDrag(e)) return; e.preventDefault(); setDragOver(false);
    const f = [...e.dataTransfer.files].find(f => f.type.startsWith('image/')); if(!f) return;
    const onI2iTarget = e.target?.closest?.('#i2iCard, #inpStage, #opStage, #i2iStageBar, #i2iTargetChip') || (genMode !== 'txt2img' && !$('pane-info').classList.contains('on') && isStudioVisible());
    if(onI2iTarget && typeof uploadInputFile === 'function'){ uploadInputFile(f); return; }
    readInfo(f); });
  document.addEventListener('paste', e => {
    if(!isStudioVisible() || document.querySelector('dialog[open]')) return;
    const items = [...(e.clipboardData?.items || [])];
    const imgItem = items.find(i => i.kind === 'file' && (!i.type || i.type.startsWith('image/')));
    const f = imgItem?.getAsFile();
    if($('pane-info').classList.contains('on')){
      if(f && (!f.type || f.type.startsWith('image/'))){ e.preventDefault(); readInfo(f); }
      return;
    }
    if(genMode === 'txt2img') return;
    if(!f || (f.type && !f.type.startsWith('image/'))) return;
    // テキスト入力欄にフォーカスがあり、クリップボードにテキストが含まれるときは通常の貼付を妨げない
    const ae = document.activeElement;
    const isEditable = !!(ae && (['INPUT', 'TEXTAREA'].includes(ae.tagName) || ae.isContentEditable));
    const hasText = items.some(i => i.kind === 'string' && i.type === 'text/plain');
    if(isEditable && hasText) return;
    e.preventDefault();
    uploadInputFile(f);
  });
}
