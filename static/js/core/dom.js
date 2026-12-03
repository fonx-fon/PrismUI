export const $ = id => document.getElementById(id);
export const store = {
  get(k, d){ try{ const v = localStorage.getItem('hub:'+k); return v==null ? d : JSON.parse(v); }catch{ return d; } },
  set(k, v){ try{ localStorage.setItem('hub:'+k, JSON.stringify(v)); }catch{} },
};
export function toast(msg, ms=3000){ const t=$('toast'); t.textContent=msg; t.classList.add('on'); clearTimeout(t._h); t._h=setTimeout(()=>t.classList.remove('on'), ms); }
export function el(tag, cls, text){ const e = document.createElement(tag); if(cls) e.className = cls; if(text != null) e.textContent = text; return e; }
export const isTempUrl = u => typeof u === 'string' && u.startsWith('/api/temp/');
export const relFromUrl = u => {
  if(typeof u !== 'string') return null;
  if(u.startsWith('/api/out/')) return decodeURIComponent(u.slice('/api/out/'.length));
  if(u.startsWith('/api/temp/')) return decodeURIComponent(u.slice('/api/temp/'.length));
  return null;
};

// 確認ダイアログ（Promise<boolean>）
export function askConfirm({title='確認', message='', okLabel='削除する'}){
  return new Promise(resolve => {
    const dlg = $('cfmDlg');
    $('cfmTitle').textContent = title;
    $('cfmMsg').textContent = message;
    $('cfmOk').textContent = okLabel;
    let settled = false;
    const finish = val => {
      if(settled) return;
      settled = true;
      $('cfmOk').onclick = null;
      $('cfmCancel').onclick = null;
      dlg.oncancel = null;
      dlg.onclick = null;
      if(dlg.open) dlg.close();
      resolve(val);
    };
    $('cfmOk').onclick = () => finish(true);
    $('cfmCancel').onclick = () => finish(false);
    dlg.oncancel = e => { e.preventDefault(); finish(false); };
    dlg.onclick = e => { if(e.target === dlg) finish(false); };
    dlg.showModal();
    $('cfmCancel').focus();
  });
}

// 保存モード（"save" = 通常保存 / "temp" = 一時保存）
export let saveMode = store.get('saveMode', 'save') === 'temp' ? 'temp' : 'save';
function applySaveMode(mode){
  saveMode = mode === 'temp' ? 'temp' : 'save';
  store.set('saveMode', saveMode);
  const isTemp = saveMode === 'temp';
  document.body.classList.toggle('temp-mode', isTemp);
  for(const b of $('saveModeSw').querySelectorAll('button[data-save]')){
    b.classList.toggle('on', b.dataset.save === saveMode);
  }
  const lbl = $('saveModeLbl')?.querySelector('span:last-child');
  if(lbl) lbl.textContent = isTemp ? '一時フォルダへ仮保存（起動時削除）' : '通常フォルダへ保存';
  const glbl = $('genLbl');
  if(glbl) glbl.textContent = isTemp ? '一時生成' : '生成';
  window.dispatchEvent(new Event('savemodechange'));
}

// ---------- テーマ切替（Slate Dark / Warm Stone Light） ----------
function applyTheme(t){
  document.documentElement.dataset.theme = t;
  store.set('theme', t);
  $('themeIcon').innerHTML = t === 'light'
    ? '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>'
    : '<circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"></path>';
}

function setFilmstrip(collapsed){
  $('filmstrip').classList.toggle('collapsed', collapsed);
  $('fsTog').textContent = collapsed ? '›' : '‹';
  store.set('fsCollapsed', collapsed);
}

export const postJSON = (url, body) => fetch(url, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});

// ---------- クリップボード & 画像コピー ----------
export async function copyText(text, label = 'テキスト'){
  if(text == null || text === '') return;
  try{
    await navigator.clipboard.writeText(String(text));
    toast(`${label}をコピーしました`, 1400);
  }catch{
    toast('コピーできませんでした（Ctrl+C を使ってください）', 2400);
  }
}
export async function copyImageToClipboard(url){
  if(!url) return;
  try{
    const res = await fetch(url);
    let blob = await res.blob();
    if(blob.type !== 'image/png'){
      const bmp = await createImageBitmap(blob);
      const cv2 = document.createElement('canvas');
      cv2.width = bmp.width; cv2.height = bmp.height;
      cv2.getContext('2d').drawImage(bmp, 0, 0);
      blob = await new Promise(ok => cv2.toBlob(ok, 'image/png'));
      bmp.close?.();
    }
    await navigator.clipboard.write([new ClipboardItem({'image/png': blob})]);
    toast('画像をコピーしました', 1500);
  }catch{
    toast('画像をコピーできませんでした', 2500);
  }
}

export function initDom() {
  for(const b of $('saveModeSw').querySelectorAll('button[data-save]')){
    b.onclick = () => applySaveMode(b.dataset.save);
  }
  applySaveMode(saveMode);
  applyTheme(store.get('theme', 'dark'));
  $('themeBtn').onclick = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  setFilmstrip(store.get('fsCollapsed', false));
  $('fsTog').onclick = () => setFilmstrip(!$('filmstrip').classList.contains('collapsed'));

  // パラメータ詳細シートの開閉
  $('toggleInfo').onclick = () => {
    const open = $('infoSheet').hidden;
    $('infoSheet').hidden = !open;
    $('toggleInfo').classList.toggle('on', open);
  };
  $('infoClose').onclick = () => {
    $('infoSheet').hidden = true;
    $('toggleInfo').classList.remove('on');
  };
}
