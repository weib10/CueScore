// A minimal pure-JS XML parser and DOMParser for songParser in Node, shared by the parser tests.
// Moved here verbatim from parser-performance.test.mjs.

// Minimal pure-JS XML parser producing DOM nodes compatible with scripts/verify_songparser.mjs.
// Explicitly omits firstElementChild / nextElementSibling (and throws if accessed) to guard compatibility.
function decodeEntities(text) {
  if (!text.includes("&")) return text;
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseMinimalXml(xmlText) {
  const stack = [];
  let root = null;
  let i = 0;
  const len = xmlText.length;

  while (i < len) {
    const lt = xmlText.indexOf("<", i);
    if (lt === -1) break;
    if (lt > i && stack.length > 0) {
      stack[stack.length - 1].textParts.push(decodeEntities(xmlText.slice(i, lt)));
    }
    if (xmlText.startsWith("<!--", lt)) {
      const end = xmlText.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xmlText.startsWith("<?", lt)) {
      const end = xmlText.indexOf("?>", lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (xmlText.startsWith("<!DOCTYPE", lt) || xmlText.startsWith("<!doctype", lt)) {
      const end = xmlText.indexOf(">", lt + 9);
      i = end === -1 ? len : end + 1;
      continue;
    }
    if (xmlText.startsWith("<![CDATA[", lt)) {
      const end = xmlText.indexOf("]]>", lt + 9);
      if (stack.length > 0) {
        stack[stack.length - 1].textParts.push(xmlText.slice(lt + 9, end === -1 ? len : end));
      }
      i = end === -1 ? len : end + 3;
      continue;
    }
    const gt = xmlText.indexOf(">", lt + 1);
    if (gt === -1) throw new Error("Unclosed XML tag");
    const raw = xmlText.slice(lt + 1, gt).trim();
    i = gt + 1;

    if (raw.startsWith("/")) {
      stack.pop();
      continue;
    }

    const selfClosing = raw.endsWith("/");
    const content = selfClosing ? raw.slice(0, -1).trim() : raw;
    let spaceIdx = -1;
    for (let k = 0; k < content.length; k += 1) {
      const ch = content.charCodeAt(k);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
        spaceIdx = k;
        break;
      }
    }
    const rawTag = spaceIdx === -1 ? content : content.slice(0, spaceIdx);
    const colonIdx = rawTag.indexOf(":");
    const tag = colonIdx === -1 ? rawTag : rawTag.slice(colonIdx + 1);
    const attrs = {};
    if (spaceIdx !== -1) {
      const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      attrRe.lastIndex = spaceIdx + 1;
      let match;
      while ((match = attrRe.exec(content)) !== null) {
        attrs[match[1]] = decodeEntities(match[2] ?? match[3] ?? "");
      }
    }

    const node = { tag, attrs, textParts: [], children: [] };
    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else {
      root = node;
    }
    if (!selfClosing) {
      stack.push(node);
    }
  }
  if (!root) throw new Error("Empty XML document");
  return root;
}

export function createStrictMinimalDomParser(stats, { forbidUnsupportedDomProps = true } = {}) {
  const wrapNode = (rawNode) => {
    const children = rawNode.children.map(wrapNode);
    const fullText = children.length === 0
      ? rawNode.textParts.join("")
      : `${rawNode.textParts.join("")}${children.map((c) => c.textContent).join("")}`;
    const el = {
      tagName: rawNode.tag,
      localName: rawNode.tag,
      nodeName: rawNode.tag,
      textContent: fullText,
      children,
      childNodes: children,
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(rawNode.attrs, name) ? rawNode.attrs[name] : null;
      },
      hasAttribute(name) {
        return Object.prototype.hasOwnProperty.call(rawNode.attrs, name);
      },
      getElementsByTagName(name) {
        stats.totalGetElementsByTagName += 1;
        if (name === "*") stats.wildcardGetElementsByTagName += 1;
        else if (name === "parsererror") stats.parserErrorChecks += 1;
        const out = [];
        const walk = (node) => {
          for (let idx = 0; idx < node.children.length; idx += 1) {
            stats.wildcardVisitedNodes += 1;
            const child = node.children[idx];
            if (name === "*" || child.localName === name) out.push(child);
            walk(child);
          }
        };
        walk(el);
        return out;
      },
    };
    if (forbidUnsupportedDomProps) {
      for (const forbidden of [
        "firstElementChild",
        "lastElementChild",
        "nextElementSibling",
        "previousElementSibling",
        "querySelector",
        "querySelectorAll",
      ]) {
        Object.defineProperty(el, forbidden, {
          get() {
            throw new Error(`Forbidden DOM property accessed (incompatible with verify_songparser.mjs): ${forbidden}`);
          },
        });
      }
    }
    return el;
  };

  return class StrictMinimalDOMParser {
    parseFromString(xmlText) {
      const rootRaw = parseMinimalXml(xmlText);
      const rootEl = wrapNode(rootRaw);
      return {
        documentElement: rootEl,
        getElementsByTagName(name) {
          return rootEl.getElementsByTagName(name);
        },
      };
    }
  };
}
