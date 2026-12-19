import { t } from './i18n.js';
import { $, getUiScale, store, toast } from './dom.js';
import { replaceRange, syncPromptHl } from '../prompt/highlight.js';


export function initLayoutUi() {
  // ---------- 右側ワークベンチのリサイズ（幅はブラウザに記憶） ----------
  {
    const app = $('app'), sp = $('split');
    // 下限 540px（UIサイズ連動）: タブ（生成・編集）と「プリセット」が 1 行に収まる幅
    const clamp = w => Math.round(Math.max(Math.round(540 * (getUiScale() / 100)), Math.min(w, app.clientWidth - 420)));
    const apply = w => {
      if(!w){ app.style.removeProperty('--rw'); return; }
      if(app.clientWidth <= 0) return;
      app.style.setProperty('--rw', clamp(w) + 'px');
    };
    apply(store.get('rightW', 0));
    sp.addEventListener('pointerdown', e => {
      e.preventDefault(); sp.setPointerCapture(e.pointerId); sp.classList.add('drag'); document.body.classList.add('resizing');
      const xRight = app.getBoundingClientRect().right;
      const mv = ev => apply(xRight - ev.clientX);
      const up = () => { sp.removeEventListener('pointermove', mv); sp.classList.remove('drag'); document.body.classList.remove('resizing');
        store.set('rightW', parseInt(app.style.getPropertyValue('--rw')) || 0); };
      sp.addEventListener('pointermove', mv); sp.addEventListener('pointerup', up, {once:true}); sp.addEventListener('pointercancel', up, {once:true});
    });
    sp.addEventListener('dblclick', () => { apply(0); store.set('rightW', 0); });
    let needsReClamp = false;
    const reClamp = () => {
      const w = store.get('rightW', 0);
      if(!w) return;
      if(app.clientWidth <= 0){ needsReClamp = true; return; }
      needsReClamp = false;
      apply(w);
    };
    addEventListener('resize', reClamp);
    addEventListener('hub:ui-scale', reClamp);
    // 非表示中に UI サイズ変更やリサイズが起きた場合、スタジオへ戻ったタイミングで再クランプする
    if(typeof ResizeObserver === 'function'){
      let prevW = app.clientWidth;
      new ResizeObserver(() => {
        const curW = app.clientWidth;
        if(curW > 0 && (curW !== prevW || needsReClamp)) reClamp();
        prevW = curW;
      }).observe(app);
    }
  }

  // field-sizing 非対応ブラウザ用：プロンプト欄を中身に合わせて伸ばす
  if(!CSS.supports('field-sizing', 'content')){
    const d = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    const fit = ta => { ta.style.height = 'auto'; ta.style.height = (ta.scrollHeight + 2) + 'px'; };
    for(const id of ['pos', 'neg']){
      const ta = $(id);
      Object.defineProperty(ta, 'value', {configurable:true, get(){ return d.get.call(this); }, set(v){ d.set.call(this, v); fit(this); syncPromptHl(); }});
      ta.addEventListener('input', () => fit(ta)); fit(ta);
    }
  }

  // ポジティブ・ネガティブ欄の折りたたみ & クリア（Ctrl+Z で元に戻せる）
  for(const [boxId, togId, clrId, taId, prevId, key, defOpen, label] of [
    ['posBox', 'posTog', 'posClr', 'pos', 'posPrev', 'posOpen', true, t('nav.positive')],
    ['negBox', 'negTog', 'negClr', 'neg', 'negPrev', 'negOpen', false, t('nav.negative')],
  ]){
    const box = $(boxId), tog = $(togId), clr = $(clrId), ta = $(taId), prev = $(prevId);
    const upd = () => { const v = ta.value.replace(/\s+/g, ' ').trim(); prev.textContent = v || t('common.noneParen'); prev.title = ta.value; clr.hidden = !ta.value; syncPromptHl(); };
    const set = (open, focus) => { box.classList.toggle('closed', !open); tog.setAttribute('aria-expanded', open); store.set(key, open);
      if(open && focus){ ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } else upd(); };
    const d = Object.getOwnPropertyDescriptor(ta, 'value') || Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    Object.defineProperty(ta, 'value', {configurable:true, get(){ return d.get.call(this); }, set(v){ d.set.call(this, v); upd(); }});
    ta.addEventListener('input', upd);
    tog.onclick = () => set(box.classList.contains('closed'), true);
    clr.onclick = () => {
      if(!ta.value) return;
      replaceRange(ta, 0, ta.value.length, '', 0, 0);
      toast(t('nav.clearedCtrlZUndo', {label}), 2200);
    };
    upd(); set(store.get(key, defOpen));
  }
}
