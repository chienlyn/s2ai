import mermaid from 'mermaid';

mermaid.initialize({ startOnLoad: false, theme: 'default', securityLevel: 'strict', suppressErrorRendering: true });

const revisions = new WeakMap();
let diagramId = 0;
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const formatInline = s => esc(s)
  .replace(/`([^`]+)`/g, '<code>$1</code>')
  .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  .replace(/\*([^*]+)\*/g, '<em>$1</em>')
  .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
  .replace(/\[(\d+)\]\(#mcp-source-(\d+)\)/g, '<a href="#mcp-source-$2" data-source-number="$2">[$1]</a>');

// Same lightweight Markdown subset as Electron, shared by both Tauri windows.
export async function render(element, text, complete = false, options = {}) {
  const revision = (revisions.get(element) || 0) + 1;
  revisions.set(element, revision);
  const images = [];
  const inline = source => {
    if (options.loadImage) source = source.replace(/`[^`]+`|!\[([^\]]*)\]\(([^)\s]+)\)/g, (match, alt, path) => {
      if (alt === undefined || images.length >= 32) return match;
      return '\u0000' + (images.push({alt, path}) - 1) + '\u0000';
    });
    return formatInline(source).replace(/\u0000(\d+)\u0000/g, (_, index) => images[index] ? `<img data-artifact-image="${index}" alt="${esc(images[index].alt)}"/>` : '');
  };
  const output = [], diagrams = [];
  let code = null, language = '', list = null, table = [];
  const flushList = () => { if (list) { output.push(`</${list}>`); list = null; } };
  const flushTable = () => {
    if (!table.length) return;
    const [head, ...rows] = table;
    const cells = (row, tag) => row.map(cell => `<${tag}>${inline(cell)}</${tag}>`).join('');
    output.push(`<table><thead><tr>${cells(head, 'th')}</tr></thead><tbody>${rows.map(row => `<tr>${cells(row, 'td')}</tr>`).join('')}</tbody></table>`);
    table = [];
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
    if (line.trim().startsWith('```')) {
      flushList(); flushTable();
      if (code !== null) flushCode();
      else { code = []; language = line.trim().slice(3).trim().toLowerCase(); }
      continue;
    }
    if (code !== null) { code.push(line); continue; }
    const sourceAnchor = line.match(/^<a id="mcp-source-(\d+)"><\/a>$/);
    if (sourceAnchor) { flushList(); flushTable(); output.push(`<span data-mcp-source="${sourceAnchor[1]}"></span>`); continue; }
    if (line.trim().startsWith('|') && line.trim().endsWith('|')) {
      flushList();
      if (!/^\|[\s\-:|]+\|$/.test(line.trim())) table.push(line.trim().slice(1, -1).split('|').map(s => s.trim()));
      continue;
    }
    flushTable();
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) { flushList(); const level = heading[1].length + 1; output.push(`<h${level}>${inline(heading[2])}</h${level}>`); continue; }
    const item = line.match(/^\s*(?:([-*•])|\d+\.)\s+(.*)$/);
    if (item) {
      const tag = item[1] ? 'ul' : 'ol';
      if (list !== tag) { flushList(); list = tag; output.push(`<${tag}>`); }
      output.push(`<li>${inline(item[2])}</li>`);
      continue;
    }
    flushList();
    if (line.trim()) output.push(`<p>${inline(line)}</p>`);
  }
  flushList(); flushTable(); flushCode();
  element.classList.add('md');
  element.innerHTML = output.join('\n');
  for (const link of element.querySelectorAll('[data-source-number]')) link.onclick = event => {
    event.preventDefault();
    element.querySelector('[data-mcp-source="'+link.dataset.sourceNumber+'"]')?.scrollIntoView({block:'nearest'});
  };
  // Do not try to parse unfinished Mermaid syntax while streaming.
  if (!complete) return;
  const reads = new Map();
  await Promise.all(images.map(async ({path}, index) => {
    const image = element.querySelector(`[data-artifact-image="${index}"]`);
    try {
      if (/^[\\/]|:/.test(path)) throw new Error('仅支持本地相对图片');
      if (!reads.has(path)) reads.set(path, options.loadImage(path));
      const src = await reads.get(path);
      if (revisions.get(element) !== revision) return;
      if (!/^data:image\/(png|jpeg|gif|webp);base64,/.test(src)) throw new Error('不支持的图片格式');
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
      // Keep readable source for invalid/unsupported diagrams.
    }
  }
}
