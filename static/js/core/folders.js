// エクスプローラーでフォルダを開く。開けるのはサーバーが決めたフォルダ（保存先・一時保存・ワイルドカード）だけ
import { postJSON, toast } from './dom.js';
import { t } from './i18n.js';

export async function openFolder(which){
  try{
    const r = await postJSON('/api/open-folder', {which});
    if(!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
  }catch(err){ toast(t('folder.openFailed', {msg: err.message}), 5000); }
}

// 「フォルダを開く」ボタン（小さなアイコン付き）
export function openFolderButton(which, cls = 'ghost'){
  const b = document.createElement('button');
  b.type = 'button'; b.className = cls + ' open-folder';
  b.textContent = t('folder.open');
  b.onclick = e => { e.stopPropagation(); openFolder(which); };
  return b;
}

// ---------- 「参照…」：OS 標準のフォルダ選択画面で選んで欄に入れる ----------
// 選択画面は PrismUI を動かしている PC に出るので、別の PC から開いているときはボタンを出さない
let pickAvail = null;
const pickAvailable = () => (pickAvail ??= fetch('/api/pick-folder').then(r => r.json()).then(j => !!j.available).catch(() => false));

async function pickInto(inp, btn){
  btn.disabled = true;
  try{
    const r = await postJSON('/api/pick-folder', {initial: inp.value.trim(), title: t('folder.pickTitle')});
    const j = await r.json().catch(() => ({}));
    if(!r.ok) throw new Error(j.detail || r.statusText);
    if(j.path){
      inp.value = j.path;
      inp.dispatchEvent(new Event('input', {bubbles: true}));
      inp.dispatchEvent(new Event('change', {bubbles: true}));
      inp.dispatchEvent(new CustomEvent('folderpicked', {bubbles: true}));
    }
  }catch(err){ toast(t('folder.pickFailed', {msg: err.message}), 5000); }
  finally{ btn.disabled = false; inp.focus(); }
}

// 欄の横に「参照…」を付ける。欄が .cf-inrow の中にあればその中に、無ければ欄を .cf-inrow で包む
export function attachPicker(inp){
  if(!inp || inp.dataset.picker) return;
  inp.dataset.picker = '1';
  let row = inp.parentElement;
  if(!row.classList.contains('cf-inrow')){
    row = document.createElement('div'); row.className = 'cf-inrow';
    inp.replaceWith(row); row.append(inp);
  }
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'ghost pick-folder'; b.hidden = true;
  b.textContent = t('folder.pick'); b.title = t('folder.pickHint');
  b.onclick = () => pickInto(inp, b);
  inp.after(b);
  pickAvailable().then(ok => { b.hidden = !ok; });
}
