/* Safe HTML escaping, lightweight markdown rendering, and native Sanitizer API integration. */

const ALLOWED_TAGS = new Set([
  "div", "p", "br", "strong", "b", "em", "i", "code", "pre",
  "h1", "h2", "h3", "h4", "ul", "ol", "li", "blockquote", "span", "button", "kbd", "img",
]);
const ALLOWED_ATTRS = new Set([
  "class", "id", "type", "aria-label", "aria-hidden", "disabled",
  // data-opt-idx and data-act are inert hook attributes used by already-trusted UI code.
  "title", "data-opt-idx", "data-act", "role", "tabindex", "style", "src", "alt",
]);

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeViaDomParser(html) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(`<div>${html}</div>`, "text/html");
  const root = doc.body.firstChild;

  const cleanNode = (node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) continue;
      if (child.nodeType !== Node.ELEMENT_NODE) {
        child.remove();
        continue;
      }
      const tag = child.tagName.toLowerCase();
      if (!ALLOWED_TAGS.has(tag)) {
        child.remove();
        continue;
      }
      for (const attr of Array.from(child.attributes)) {
        const aname = attr.name.toLowerCase();
        if (!ALLOWED_ATTRS.has(aname)) {
          child.removeAttribute(attr.name);
        } else if (aname === "src" && !/^(\/static\/|data:image\/)/.test(attr.value.trim())) {
          child.removeAttribute(attr.name);
        }
      }
      cleanNode(child);
    }
  };
  cleanNode(root);
  return root.childNodes;
}

export function safeSetHTML(el, html) {
  if (!el) return;
  const raw = String(html ?? "");
  const nodes = sanitizeViaDomParser(raw);
  el.replaceChildren(...nodes);
}

/**
 * Convert simple markdown (headings, fenced code, inline code, bold, italic, bullets)
 * into strictly escaped HTML suitable for safeSetHTML().
 */
export function renderSimpleMarkdown(md) {
  const text = String(md ?? "").replace(/\r\n/g, "\n");
  if (!text.trim()) return "";

  const codeBlocks = [];
  const withPlaceholders = text.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre class="md-pre"><code>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`);
    return `\u0000CODEBLOCK${idx}\u0000`;
  });

  const formatInline = (line) => {
    const inlineCodes = [];
    let raw = String(line).replace(/`([^`]+)`/g, (_, code) => {
      const idx = inlineCodes.length;
      inlineCodes.push(`<code class="inline-code">${escapeHtml(code)}</code>`);
      return `\u0000INLINECODE${idx}\u0000`;
    });
    let safe = escapeHtml(raw);
    safe = safe.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    safe = safe.replace(/\*([^*]+)\*/g, "<em>$1</em>");
    safe = safe.replace(/\u0000INLINECODE(\d+)\u0000/g, (_, idx) => inlineCodes[Number(idx)]);
    return safe;
  };

  const lines = withPlaceholders.split("\n");
  const out = [];
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) { out.push("</ul>"); inUl = false; }
    if (inOl) { out.push("</ol>"); inOl = false; }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const cbMatch = line.match(/^\u0000CODEBLOCK(\d+)\u0000$/);
    if (cbMatch) {
      closeLists();
      out.push(codeBlocks[Number(cbMatch[1])]);
      continue;
    }
    if (!line) {
      closeLists();
      continue;
    }
    if (line.startsWith("### ")) {
      closeLists();
      out.push(`<h3>${formatInline(line.slice(4))}</h3>`);
      continue;
    }
    if (line.startsWith("## ") || line.startsWith("# ")) {
      closeLists();
      out.push(`<h3>${formatInline(line.replace(/^#+\s*/, ""))}</h3>`);
      continue;
    }
    const ulMatch = line.match(/^[-•*]\s+(.*)$/);
    if (ulMatch) {
      if (inOl) { out.push("</ol>"); inOl = false; }
      if (!inUl) { out.push("<ul>"); inUl = true; }
      out.push(`<li>${formatInline(ulMatch[1])}</li>`);
      continue;
    }
    const olMatch = line.match(/^\d+\.\s+(.*)$/);
    if (olMatch) {
      if (inUl) { out.push("</ul>"); inUl = false; }
      if (!inOl) { out.push("<ol>"); inOl = true; }
      out.push(`<li>${formatInline(olMatch[1])}</li>`);
      continue;
    }
    closeLists();
    out.push(`<p>${formatInline(line)}</p>`);
  }
  closeLists();
  return out.join("\n");
}

const PY_KEYWORDS = new Set([
  "def", "class", "return", "if", "elif", "else", "for", "while", "break",
  "continue", "pass", "in", "not", "and", "or", "is", "True", "False", "None",
  "import", "from", "as", "try", "except", "finally", "raise", "with", "lambda",
  "yield", "global", "nonlocal", "del", "assert", "async", "await",
]);

const PY_BUILTINS = new Set([
  "print", "len", "range", "list", "dict", "set", "tuple", "str", "int", "float",
  "bool", "sum", "min", "max", "abs", "round", "sorted", "reversed", "enumerate",
  "zip", "map", "filter", "type", "isinstance", "open", "input", "append", "np",
  "ValueError", "TypeError", "KeyError", "IndexError", "ZeroDivisionError", "Exception",
]);

const PY_TOKEN_RE = /(#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

/**
 * Safely highlight a Python snippet into numbered lines with token spans.
 * All text is HTML-escaped before insertion.
 */
export function renderPythonSnippet(code) {
  const src = String(code ?? "").replace(/\r\n/g, "\n").replace(/\n+$/, "");
  if (!src) return "";
  const lines = src.split("\n");
  return lines
    .map((line, i) => {
      let highlighted = "";
      let lastIdx = 0;
      PY_TOKEN_RE.lastIndex = 0;
      let m;
      while ((m = PY_TOKEN_RE.exec(line)) !== null) {
        if (m.index > lastIdx) {
          highlighted += escapeHtml(line.slice(lastIdx, m.index));
        }
        const tok = m[0];
        if (tok.startsWith("#")) {
          highlighted += `<span class="tok-cmt">${escapeHtml(tok)}</span>`;
        } else if (tok.startsWith('"') || tok.startsWith("'")) {
          highlighted += `<span class="tok-str">${escapeHtml(tok)}</span>`;
        } else if (/^\d/.test(tok)) {
          highlighted += `<span class="tok-num">${escapeHtml(tok)}</span>`;
        } else if (PY_KEYWORDS.has(tok)) {
          highlighted += `<span class="tok-kw">${escapeHtml(tok)}</span>`;
        } else if (PY_BUILTINS.has(tok)) {
          highlighted += `<span class="tok-bi">${escapeHtml(tok)}</span>`;
        } else {
          highlighted += escapeHtml(tok);
        }
        lastIdx = m.index + tok.length;
      }
      if (lastIdx < line.length) {
        highlighted += escapeHtml(line.slice(lastIdx));
      }
      return `<div class="snippet-line"><span class="snippet-ln">${i + 1}</span><span class="snippet-code">${highlighted || " "}</span></div>`;
    })
    .join("");
}
