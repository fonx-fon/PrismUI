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
