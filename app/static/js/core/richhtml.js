// Civitai などの外部 HTML 説明文を安全に描画するレンダラ（ホワイトリスト DOM 再構築）
// - DOMParser で不活性なドキュメントとして解析し、許可した要素・属性だけを新しいノードに組み立てる（innerHTML は使わない）
// - script / style / iframe / on* 属性 / javascript: URL / 固定の色指定(style) はすべて除外する
// - 表の横スクロールラップ、コードブロックのコピー／プロンプト追加ボタン、NSFW 画像ぼかしに対応

const DROP_SUBTREE = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'applet',
  'form', 'input', 'button', 'textarea', 'select', 'option',
  'meta', 'link', 'base', 'title', 'head', 'svg', 'math',
  'template', 'noscript', 'audio', 'video', 'source', 'canvas',
]);

const ALLOWED_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'div', 'br', 'hr', 'blockquote', 'pre', 'details', 'summary',
  'figure', 'figcaption',
  'span', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'mark', 'small', 'sub', 'sup', 'code', 'kbd', 'abbr',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
  'a', 'img',
]);

const URL_RE = /https?:\/\/[^\s<>"'`]+/g;
const HAS_HTML_RE = /<(?:p|div|br|h[1-6]|ul|ol|li|table|tr|td|th|strong|b|em|i|a|img|pre|code|blockquote|hr|details|span)\b/i;

function safeHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
  } catch {
    return null;
  }
  return null;
}

// 画像の読み込み先にループバック（PrismUI 自身や手元の ComfyUI など）は許さない。
// 説明文を開いただけで手元のサービスへ GET が飛ばないようにする（リンクはクリックが要るので対象外）
const LOOPBACK_HOST_RE = /^(?:localhost|.*\.localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\]|\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]|\[::ffff:127(?:\.\d{1,3}){3}\])$/i;
function safeImageUrl(raw) {
  const href = safeHttpUrl(raw);
  if (!href) return null;
  // 末尾ドット付き（localhost. など）もループバックに解決されるので、外してから判定する
  return LOOPBACK_HOST_RE.test(new URL(href).hostname.replace(/\.$/, '')) ? null : href;
}

function clampInt(raw, min, max) {
  const n = Number.parseInt(String(raw || ''), 10);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, n));
}

// 素のテキスト中に含まれる http(s) URL を安全なリンクにする（<a> / <code> 内では使わない）
function appendTextWithLinks(parent, text) {
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0];
    // 末尾の句読点や閉じ括弧は URL から外す
    const trail = url.match(/[.,;:!?)\]」』】]+$/);
    if (trail) url = url.slice(0, -trail[0].length);
    const href = safeHttpUrl(url);
    if (!href) continue;
    if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
    const a = document.createElement('a');
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = url;
    parent.append(a);
    last = m.index + url.length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

function isEmptyParagraph(node) {
  if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
  const tag = node.tagName.toLowerCase();
  if (tag !== 'p' && tag !== 'div') return false;
  if (node.querySelector('img, table, pre, hr, details, ul, ol, blockquote')) return false;
  return !node.textContent.replace(/\u00a0/g, '').trim();
}

function makeCodeCard(preEl, opts) {
  const text = (preEl.textContent || '').trim();
  if (!text || (!opts.onCopy && !opts.onAddPrompt)) return preEl;
  const wrap = document.createElement('div');
  wrap.className = 'rh-code';
  const bar = document.createElement('div');
  bar.className = 'rh-code-bar';
  if (opts.onCopy) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ghost';
    b.textContent = opts.copyLabel || 'Copy';
    b.onclick = () => opts.onCopy(text);
    bar.append(b);
  }
  if (opts.onAddPrompt) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ghost';
    b.textContent = opts.addPromptLabel || '+ Prompt';
    b.onclick = () => opts.onAddPrompt(text);
    bar.append(b);
  }
  wrap.append(bar, preEl);
  return wrap;
}

function renderPlainText(src) {
  const frag = document.createDocumentFragment();
  const blocks = String(src || '').replace(/\r\n?/g, '\n').trim().split(/\n{2,}/);
  for (const blk of blocks) {
    const p = document.createElement('p');
    const lines = blk.split('\n');
    lines.forEach((line, i) => {
      if (i > 0) p.append(document.createElement('br'));
      appendTextWithLinks(p, line);
    });
    frag.append(p);
  }
  return frag;
}

/**
 * 外部 HTML（またはプレーンテキスト）を安全な DocumentFragment に変換する。
 * @param {string} src
 * @param {object} [opts]
 * @param {boolean} [opts.nsfw] モデル自体が NSFW か（説明文内の画像へぼかし対象マークを付ける）
 * @param {boolean} [opts.blurNsfw] 現在 NSFW 画像をぼかす設定か
 * @param {(text: string) => void} [opts.onCopy] コードブロックのコピー押下時
 * @param {(text: string) => void} [opts.onAddPrompt] コードブロックのプロンプト追加押下時
 * @param {string} [opts.copyLabel]
 * @param {string} [opts.addPromptLabel]
 */
export function renderRichHtml(src, opts = {}) {
  const raw = String(src || '').trim();
  if (!raw) return document.createDocumentFragment();
  if (!HAS_HTML_RE.test(raw)) return renderPlainText(raw);

  const doc = new DOMParser().parseFromString(raw, 'text/html');

  const walkChildren = (srcParent, dstParent, ctx) => {
    let emptyRun = 0;
    for (const child of srcParent.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const tx = child.nodeValue || '';
        if (!tx) continue;
        if (tx.trim()) emptyRun = 0;
        if (ctx.inLink || ctx.inCode) {
          dstParent.append(document.createTextNode(tx));
        } else {
          appendTextWithLinks(dstParent, tx);
        }
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = child.tagName.toLowerCase();
      if (DROP_SUBTREE.has(tag)) continue;

      if (!ALLOWED_TAGS.has(tag)) {
        walkChildren(child, dstParent, ctx);
        continue;
      }

      if (tag === 'img') {
        const href = safeImageUrl(child.getAttribute('src'));
        if (!href) continue;
        const img = document.createElement('img');
        img.src = href;
        img.loading = 'lazy';
        img.decoding = 'async';
        img.referrerPolicy = 'no-referrer';
        const alt = child.getAttribute('alt');
        if (alt) img.alt = alt;
        const title = child.getAttribute('title');
        if (title) img.title = title;
        if (opts.nsfw) {
          img.dataset.nsfw = '1';
          if (opts.blurNsfw) img.classList.add('blur');
          img.onclick = e => {
            if (img.classList.contains('blur')) {
              e.preventDefault();
              e.stopPropagation();
              img.classList.remove('blur');
            }
          };
        }
        emptyRun = 0;
        dstParent.append(img);
        continue;
      }

      if (tag === 'a') {
        const href = safeHttpUrl(child.getAttribute('href'));
        if (!href) {
          walkChildren(child, dstParent, ctx);
          continue;
        }
        const a = document.createElement('a');
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        walkChildren(child, a, { ...ctx, inLink: true });
        if (a.childNodes.length) {
          emptyRun = 0;
          dstParent.append(a);
        }
        continue;
      }

      const out = document.createElement(tag);
      if (tag === 'th' || tag === 'td') {
        const cs = clampInt(child.getAttribute('colspan'), 1, 20);
        const rs = clampInt(child.getAttribute('rowspan'), 1, 20);
        if (cs && cs > 1) out.colSpan = cs;
        if (rs && rs > 1) out.rowSpan = rs;
      } else if (tag === 'col' || tag === 'colgroup') {
        const sp = clampInt(child.getAttribute('span'), 1, 20);
        if (sp && sp > 1) out.span = sp;
      } else if (tag === 'ol') {
        const st = clampInt(child.getAttribute('start'), 0, 9999);
        if (st !== null && st !== 1) out.start = st;
      } else if (tag === 'details') {
        if (child.hasAttribute('open')) out.open = true;
      } else if (tag === 'abbr') {
        const title = child.getAttribute('title');
        if (title) out.title = title;
      }

      const nextCtx = tag === 'code' || tag === 'pre' ? { ...ctx, inCode: true } : ctx;
      walkChildren(child, out, nextCtx);

      // Civitai のエディタが吐く連続する空 <p><br></p> を間引く
      if (isEmptyParagraph(out)) {
        emptyRun++;
        if (emptyRun > 1) continue;
        // 単独の空段落も前後になければ落とす
        if (!dstParent.childNodes.length) continue;
      } else {
        emptyRun = 0;
      }

      if (tag === 'table') {
        const wrap = document.createElement('div');
        wrap.className = 'rh-tbl-wrap';
        wrap.append(out);
        dstParent.append(wrap);
      } else if (tag === 'pre') {
        dstParent.append(makeCodeCard(out, opts));
      } else {
        dstParent.append(out);
      }
    }
    // 末尾の空段落を掃除
    while (dstParent.lastChild && isEmptyParagraph(dstParent.lastChild)) {
      dstParent.lastChild.remove();
    }
  };

  const frag = document.createDocumentFragment();
  walkChildren(doc.body, frag, { inLink: false, inCode: false });
  return frag;
}
