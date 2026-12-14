import mermaid from 'mermaid';
import katex from 'katex';

mermaid.initialize({ startOnLoad: false, theme: 'default', securityLevel: 'strict', suppressErrorRendering: true });

const revisions = new WeakMap();
let diagramId = 0;
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const renderMath = (tex, displayMode = false) => {
  try {
    const html = katex.renderToString(String(tex || '').trim(), {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
    });
    return displayMode ? `<div class="md-math-block">${html}</div>` : html;
  } catch {
    return esc(displayMode ? `$$${tex}$$` : `$${tex}$`);
  }
};
const formatInline = s => {
  const codeSpans = [];
  const mathSpans = [];
  let raw = s.replace(/`([^`]+)`/g, (_, c) => '\u0001' + (codeSpans.push(esc(c)) - 1) + '\u0001');
  raw = raw.replace(/\\\$/g, '\u0003');
  raw = raw
    .replace(/\$\$([^\n]+?)\$\$/g, (full, m) => m.trim() ? '\u0002' + (mathSpans.push(renderMath(m, true)) - 1) + '\u0002' : full)
    .replace(/\\\[([^\n]+?)\\\]/g, (full, m) => m.trim() ? '\u0002' + (mathSpans.push(renderMath(m, true)) - 1) + '\u0002' : full)
    .replace(/\\\(([^\n]+?)\\\)/g, (full, m) => m.trim() ? '\u0002' + (mathSpans.push(renderMath(m, false)) - 1) + '\u0002' : full)
    .replace(/(?<![\\$\w])\$(?!\s)((?:[^$\\\n]|\\.)+?)(?<!\s)\$(?!\d)/g, (full, m) => {
      if (/^\d[\d,.\s]*$/.test(m) && !/[\\^_{}=+\-*/<>]/.test(m)) return full;
      return '\u0002' + (mathSpans.push(renderMath(m, false)) - 1) + '\u0002';
    });
  const text = esc(raw)
    .replace(/\u0003/g, '$')
    .replace(/&lt;mark&gt;([\s\S]*?)&lt;\/mark&gt;/gi, '<mark>$1</mark>')
    .replace(/==([^=\n]+)==/g, '<mark>$1</mark>')
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
    .replace(/\[(\d+)\]\(#mcp-source-(\d+)\)/g, '<a href="#mcp-source-$2" data-source-number="$2">[$1]</a>');
  return text
    .replace(/\u0002(\d+)\u0002/g, (_, i) => mathSpans[i])
    .replace(/\u0001(\d+)\u0001/g, (_, i) => `<code>${codeSpans[i]}</code>`);
};

// Only closed fences are deliverables. Offsets let the chat replace them without
// changing the saved answer or interpreting prose as a generated document.
export function artifactBlocks(text) {
  const blocks = [];
  let fence = null, offset = 0;
  for (const line of text.split('\n')) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})([^\r]*)\r?$/);
    if (!fence && marker && !marker[2].includes('`')) {
      fence = {start:offset, body:offset+line.length+1, marker:marker[1], language:marker[2].trim().split(/\s+/)[0].toLowerCase()};
    } else if (fence && marker && marker[1][0]===fence.marker[0] && marker[1].length>=fence.marker.length && !marker[2].trim()) {
      const source = text.slice(fence.body,offset).replace(/\r?\n$/,'');
      if (source.trim()) blocks.push({start:fence.start,end:offset+line.length,text:source,language:fence.language});
      fence = null;
    }
    offset += line.length+1;
  }
  return blocks;
}

// Same lightweight Markdown subset as Electron, shared by both Tauri windows.
export async function render(element, text, complete = false, options = {}) {
  const revision = (revisions.get(element) || 0) + 1;
  revisions.set(element, revision);
  const links = [];
  if (options.openArtifact) {
    const blocks = artifactBlocks(text).filter(b => b.language !== 'mermaid');
    for (let i=blocks.length-1;i>=0;i--) {
      const block=blocks[i];
      links[i]=block;
      text=text.slice(0,block.start)+'\n\u0000artifact:'+i+'\u0000\n'+text.slice(block.end);
    }
  }
  const images = [];
  const inline = source => {
    if (options.loadImage) source = source.replace(/`[^`]+`|!\[([^\]]*)\]\(([^)\s]+)\)/g, (match, alt, path) => {
      if (alt === undefined || images.length >= 32) return match;
      return '\u0000' + (images.push({alt, path}) - 1) + '\u0000';
    });
    return formatInline(source).replace(/\u0000(\d+)\u0000/g, (_, index) => images[index] ? `<img data-artifact-image="${index}" alt="${esc(images[index].alt)}"/>` : '');
  };
  const output = [], diagrams = [];
  let code = null, language = '', fenceMarker = '', mathBlock = null, mathEnd = '', list = null, table = [], quote = null;
  const CALLOUT_RE = /^\[!(note|tip|info|warning|caution|important|quote|summary|abstract|todo|example|question|success|failure|danger|bug)\]([+-])?\s*(.*)$/i;
  const renderQuoteBody = lines => {
    const parts = [];
    let qList = null;
    const flushQList = () => { if (qList) { parts.push(`</${qList}>`); qList = null; } };
    for (const ql of lines) {
      const qh = ql.match(/^(#{1,4})\s+(.*)$/);
      if (qh) { flushQList(); const lv = qh[1].length + 1; parts.push(`<h${lv}>${inline(qh[2])}</h${lv}>`); continue; }
      const qi = ql.match(/^\s*(?:([-*•])|\d+\.)\s+(.*)$/);
      if (qi) {
        const tag = qi[1] ? 'ul' : 'ol';
        if (qList !== tag) { flushQList(); qList = tag; parts.push(`<${tag}>`); }
        parts.push(`<li>${inline(qi[2])}</li>`);
        continue;
      }
      flushQList();
      if (ql.trim()) parts.push(`<p>${inline(ql)}</p>`);
    }
    flushQList();
    return parts.join('\n');
  };
  const flushQuote = () => {
    if (!quote) return;
    const cm = quote[0].trim().match(CALLOUT_RE);
    if (cm) {
      const kind = cm[1].toLowerCase();
      const fold = cm[2] || '';
      const label = (cm[3] || '').trim() || cm[1].toUpperCase();
      const bodyHtml = renderQuoteBody(quote.slice(1));
      if (fold === '+' || fold === '-') {
        output.push(`<details class="md-callout md-callout-${kind}"${fold === '+' ? ' open' : ''}><summary class="md-callout-title">${esc(label)}</summary>${bodyHtml ? `<div class="md-callout-body">${bodyHtml}</div>` : ''}</details>`);
      } else {
        output.push(`<blockquote class="md-callout md-callout-${kind}"><div class="md-callout-title">${esc(label)}</div>${bodyHtml}</blockquote>`);
      }
    } else {
      output.push(`<blockquote>${renderQuoteBody(quote)}</blockquote>`);
    }
    quote = null;
  };
  const flushList = () => { if (list) { output.push(`</${list}>`); list = null; } };
  const flushTable = () => {
    if (!table.length) return;
    const [head, ...rows] = table;
    const cells = (row, tag) => row.map(cell => `<${tag}>${inline(cell)}</${tag}>`).join('');
    output.push(`<table><thead><tr>${cells(head, 'th')}</tr></thead><tbody>${rows.map(row => `<tr>${cells(row, 'td')}</tr>`).join('')}</tbody></table>`);
    table = [];
  };
  const flushMath = () => {
    if (mathBlock === null) return;
    const body = mathBlock.join('\n').trim();
    if (body) output.push(renderMath(body, true));
    mathBlock = null;
    mathEnd = '';
  };
  const flushCode = () => {
    if (code === null) return;
    const source = code.join('\n');
    if (language === 'mermaid') {
      const index = diagrams.push(source) - 1;
      output.push(`<div class="diagram" data-diagram="${index}"><pre><code>${esc(source)}</code></pre></div>`);
    } else output.push(`<pre><code>${esc(source)}</code></pre>`);
    code = null;
  };
  for (const line of text.split('\n')) {
    const artifactLink = line.match(/^\u0000artifact:(\d+)\u0000$/);
    if (artifactLink && links[Number(artifactLink[1])]) {
      flushQuote(); flushList(); flushTable();
      const index=Number(artifactLink[1]), block=links[index];
      output.push(`<p><button type="button" class="artifact-link" data-artifact-link="${index}">${esc(block.language||'text')} · ${esc(window.I18n?.t('artifact.preview')||'查看产物')}</button></p>`);
      continue;
    }
    const marker=line.match(/^ {0,3}(`{3,}|~{3,})([^\r]*)\r?$/);
    if (marker && (code===null || marker[1][0]===fenceMarker[0] && marker[1].length>=fenceMarker.length && !marker[2].trim())) {
      flushQuote(); flushList(); flushTable();
      if (code !== null) flushCode();
      else { code = []; fenceMarker=marker[1]; language = marker[2].trim().toLowerCase(); }
      continue;
    }
    if (code !== null) { code.push(line); continue; }
    const trimmed = line.trim();
    if (mathBlock !== null) {
      if (trimmed === mathEnd) {
        flushMath();
      } else if (trimmed.endsWith(mathEnd)) {
        mathBlock.push(trimmed.slice(0, -mathEnd.length));
        flushMath();
      } else {
        mathBlock.push(line);
      }
      continue;
    }
    if ((trimmed.startsWith('$$') && trimmed.endsWith('$$') && trimmed.length > 4) ||
        (trimmed.startsWith('\\[') && trimmed.endsWith('\\]') && trimmed.length > 4)) {
      flushQuote(); flushList(); flushTable();
      output.push(renderMath(trimmed.slice(2, -2), true));
      continue;
    }
    if (trimmed === '$$' || trimmed === '\\[' || trimmed.startsWith('$$') && !trimmed.slice(2).includes('$$') || trimmed.startsWith('\\[') && !trimmed.slice(2).includes('\\]')) {
      flushQuote(); flushList(); flushTable();
      mathEnd = trimmed.startsWith('$$') ? '$$' : '\\]';
      const rest = trimmed.slice(2).trim();
      mathBlock = rest ? [rest] : [];
      continue;
    }
    const sourceAnchor = line.match(/^<a id="mcp-source-(\d+)"><\/a>$/);
    if (sourceAnchor) { flushQuote(); flushList(); flushTable(); output.push(`<span data-mcp-source="${sourceAnchor[1]}"></span>`); continue; }
    const quoteLine = line.match(/^\s*>\s?(.*)$/);
    if (quoteLine) {
      flushList(); flushTable();
      if (!quote) quote = [];
      quote.push(quoteLine[1]);
      continue;
    }
    flushQuote();
    if (line.trim().startsWith('|') && line.trim().endsWith('|')) {
      flushList();
      if (!/^\|[\s\-:|]+\|$/.test(line.trim())) table.push(line.trim().slice(1, -1).split('|').map(s => s.trim()));
      continue;
    }
    flushTable();
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flushList(); output.push('<hr/>'); continue; }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) { flushList(); const level = heading[1].length + 1; output.push(`<h${level}>${inline(heading[2])}</h${level}>`); continue; }
    const item = line.match(/^\s*(?:([-*•])|\d+\.)\s+(.*)$/);
    if (item) {
      const tag = item[1] ? 'ul' : 'ol';
      if (list !== tag) { flushList(); list = tag; output.push(`<${tag}>`); }
      const task = item[1] && item[2].match(/^\[( |x|X)\]\s+(.*)$/);
      if (task) {
        const checked = task[1].toLowerCase() === 'x';
        output.push(`<li class="md-task${checked ? ' is-done' : ''}"><input type="checkbox" disabled${checked ? ' checked' : ''}/><span>${inline(task[2])}</span></li>`);
      } else {
        output.push(`<li>${inline(item[2])}</li>`);
      }
      continue;
    }
    flushList();
    if (line.trim()) output.push(`<p>${inline(line)}</p>`);
  }
  flushQuote(); flushList(); flushTable(); flushMath(); flushCode();
  element.classList.add('md');
  element.innerHTML = output.join('\n');
  for (const link of element.querySelectorAll('[data-artifact-link]')) link.onclick=()=>options.openArtifact(Number(link.dataset.artifactLink));
  // Collapse long source lists: MCP anchor runs and trailing bare-link lists.
  const sourcesLabel = count => (window.I18n?.t('md.sources') || '引用来源') + ' · ' + (window.I18n?.number ? window.I18n.number(count) : count);
  const wrapNodes = (nodes, label) => {
    if (!nodes.length) return;
    const details = document.createElement('details');
    details.className = 'sources';
    const summary = document.createElement('summary');
    summary.textContent = label;
    details.append(summary);
    nodes[0].before(details);
    for (const node of nodes) details.append(node);
  };
  const anchors = [...element.querySelectorAll(':scope > [data-mcp-source]')];
  if (anchors.length >= 3) {
    const nodes = [];
    let wellFormed = true;
    for (let i = 0; i < anchors.length; i++) {
      nodes.push(anchors[i]);
      let sib = anchors[i].nextElementSibling;
      let consumed = 0;
      while (sib && consumed < 3 && !sib.matches('[data-mcp-source]') && sib.matches('p,ul,ol,blockquote')) {
        nodes.push(sib);
        sib = sib.nextElementSibling;
        consumed++;
      }
      // Between sources only further anchors are expected; anything else aborts the collapse.
      if (i < anchors.length - 1 && sib !== anchors[i + 1]) { wellFormed = false; break; }
    }
    if (wellFormed) wrapNodes(nodes, sourcesLabel(anchors.length));
  }
  const tail = element.lastElementChild;
  if (tail && tail.matches('ul,ol')) {
    const items = [...tail.children].filter(n => n.tagName === 'LI');
    const pureLinks = items.filter(li => li.childElementCount === 1 && li.firstElementChild?.tagName === 'A' && li.firstChild === li.firstElementChild && li.lastChild === li.firstElementChild);
    if (items.length >= 8 && pureLinks.length / items.length >= 0.8) wrapNodes([tail], sourcesLabel(items.length));
  }
  for (const link of element.querySelectorAll('[data-source-number]')) link.onclick = event => {
    event.preventDefault();
    const target = element.querySelector('[data-mcp-source="'+link.dataset.sourceNumber+'"]');
    if (!target) return;
    for (let node = target; node && node !== element; node = node.parentElement) if (node.tagName === 'DETAILS') node.open = true;
    target.scrollIntoView({block:'nearest'});
  };
  // Do not try to parse unfinished Mermaid syntax while streaming.
  if (!complete) return;
  const reads = new Map();
  await Promise.all(images.map(async ({path}, index) => {
    const image = element.querySelector(`[data-artifact-image="${index}"]`);
    try {
      const isExt = options.allowExternalImages && /^https?:\/\//i.test(path);
      if (!isExt) {
        if (!options.allowRemoteImagePaths && /^[\\/]|:/.test(path)) throw new Error('仅支持本地相对图片');
        if (options.allowRemoteImagePaths && !/^\/(artifacts|ob\/asset|realbio\/img|s\/img)\b/.test(path) && /^[\\/]|:/.test(path)) throw new Error('不支持的远端图片路径');
      }
      if (!reads.has(path)) reads.set(path, options.loadImage(path));
      const src = await reads.get(path);
      if (revisions.get(element) !== revision) return;
      const validData = /^data:image\/(png|jpeg|gif|webp);base64,/.test(src);
      const validHttp = isExt && /^https?:\/\//i.test(src);
      if (!validData && !validHttp) throw new Error('不支持的图片格式');
      if (validHttp) {
        image.referrerPolicy = 'no-referrer';
        image.loading = 'lazy';
        image.onerror = () => {
          const link = document.createElement('a');
          link.className = 'image-error';
          link.href = src;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = '外链图片加载失败（点击打开）：' + (image.alt || src);
          image.replaceWith(link);
        };
      }
      image.src = src;
    } catch {
      if (revisions.get(element) !== revision) return;
      const fallback = document.createElement('span');fallback.className = 'image-error';fallback.textContent = '图片无法预览：' + path;
      image.replaceWith(fallback);
    }
  }));
  if (revisions.get(element) !== revision) return;
  for (const [index, source] of diagrams.entries()) {
    const holder = element.querySelector(`[data-diagram="${index}"]`);
    try {
      const { svg } = await mermaid.render(`diagram-${++diagramId}`, source);
      if (revisions.get(element) !== revision) return;
      holder.innerHTML = svg;
    } catch {
      const normalized = source.replace(/-\.([^.\r\n]+)\.->/g, '-. $1 .->');
      if (normalized !== source) {
        try {
          const { svg } = await mermaid.render(`diagram-${++diagramId}`, normalized);
          if (revisions.get(element) !== revision) return;
          holder.innerHTML = svg;
          continue;
        } catch {}
      }
      // Keep readable source for invalid/unsupported diagrams.
    }
  }
}
