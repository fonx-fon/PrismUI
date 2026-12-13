// 小さな Markdown の表示（リリースノート用）
// 扱うのは 見出し（#〜####）・箇条書き（- / * / 1.。字下げで入れ子）・段落・**太字**・`コード`・[文字](URL) だけ。
// 外から来る文なので innerHTML は使わず、要素を組み立てて textContent で入れる（HTML を差し込まれない）。
// リンクは http(s) だけ。ほかの書き方はそのまま文字として出す。

const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const HEAD_RE = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
// 行の中の書式：`コード` / **太字** / [文字](URL)
const INLINE_RE = /`([^`]+)`|\*\*(.+?)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;

function inline(parent, text){
  let last = 0;
  for(const m of text.matchAll(INLINE_RE)){
    if(m.index > last) parent.append(text.slice(last, m.index));
    if(m[1] !== undefined){
      const c = document.createElement('code');
      c.textContent = m[1];
      parent.append(c);
    }else if(m[2] !== undefined){
      const b = document.createElement('strong');
      inline(b, m[2]);
      parent.append(b);
    }else{
      const a = document.createElement('a');
      a.href = m[4];
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      inline(a, m[3]);
      parent.append(a);
    }
    last = m.index + m[0].length;
  }
  if(last < text.length) parent.append(text.slice(last));
}

function indentOf(s){
  return s.replace(/\t/g, '    ').length;
}

// 見出しの深さは headingBase からにする（ダイアログの中で h2 がそのまま大きくならないように）
export function renderMarkdown(src, {headingBase = 4} = {}){
  const root = document.createDocumentFragment();
  const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
  let para = null;         // 書きかけの段落
  let lists = [];          // 開いている箇条書き [{el, indent}]（外側から）
  const closeLists = () => { lists = []; };
  for(const raw of lines){
    if(!raw.trim()){
      para = null;
      closeLists();
      continue;
    }
    const h = raw.match(HEAD_RE);
    if(h){
      para = null;
      closeLists();
      const lv = Math.min(6, headingBase + h[1].length - 2);
      const el = document.createElement('h' + Math.max(1, lv));
      el.className = 'md-h';
      inline(el, h[2]);
      root.append(el);
      continue;
    }
    const li = raw.match(LIST_RE);
    if(li){
      para = null;
      const ind = indentOf(li[1]);
      const ordered = /\d/.test(li[2]);
      // 今より浅い（または同じ深さで種類の違う）箇条書きは閉じる
      while(lists.length && (ind < lists.at(-1).indent ||
            (ind === lists.at(-1).indent && lists.at(-1).ordered !== ordered))){
        lists.pop();
      }
      if(!lists.length || ind > lists.at(-1).indent){
        const el = document.createElement(ordered ? 'ol' : 'ul');
        if(lists.length){
          const parentLi = lists.at(-1).el.lastElementChild;
          (parentLi || lists.at(-1).el).append(el);
        }else{
          root.append(el);
        }
        lists.push({el, indent: ind, ordered});
      }
      const item = document.createElement('li');
      inline(item, li[3]);
      lists.at(-1).el.append(item);
      continue;
    }
    // 箇条書きの続きの行（字下げした文）は、その項目につなげる
    if(lists.length && /^\s+/.test(raw)){
      const item = lists.at(-1).el.lastElementChild;
      if(item){
        item.append(' ');
        inline(item, raw.trim());
        continue;
      }
    }
    closeLists();
    if(para){
      para.append(document.createElement('br'));
      inline(para, raw.trim());
    }else{
      para = document.createElement('p');
      inline(para, raw.trim());
      root.append(para);
    }
  }
  return root;
}

// 「注意」の節（見出しに 注意 / Caution / Important / Warning を含む）を囲んで目立たせる。
// renderMarkdown の結果を、見出しごとの節（section）に分けて返す。
// 注意の節の中の小見出し（注意の見出しより深いもの）は、節を切らずに同じ囲みに入れる
export function renderNotes(src, opts){
  const frag = renderMarkdown(src, opts);
  const out = document.createDocumentFragment();
  let sec = null;
  let warnLevel = 0;   // 開いている注意の節の見出しの深さ（0 = 開いていない）
  for(const node of [...frag.childNodes]){
    if(node.classList?.contains('md-h')){
      const lv = Number(node.tagName[1]);
      if(warnLevel && lv > warnLevel){
        sec.append(node);
        continue;
      }
      warnLevel = 0;
      sec = document.createElement('section');
      sec.className = 'md-sec';
      if(/注意|caution|important|warning/i.test(node.textContent)){
        sec.classList.add('md-warn');
        warnLevel = lv;
      }
      out.append(sec);
    }
    (sec || out).append(node);
  }
  return out;
}
