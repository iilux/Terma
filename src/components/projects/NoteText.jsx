import React from 'react';

/**
 * Affichage d'une note Markdown : titres, listes, citations, code, gras,
 * italique et liens [[…]]. Uniquement des éléments React, jamais de HTML
 * injecté : le texte d'une note n'est pas fiable par principe.
 */

const INLINE_RE =
  /(`[^`\n]+`)|\[\[([^[\]|#\n]{1,120})(#[^[\]|\n]*)?(?:\|([^[\]\n]*))?\]\]|\*\*([^*\n]+)\*\*|\*([^*\s][^*\n]*)\*|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?])/g;

function inline(text, onLink) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const key = m.index;
    if (m[1]) out.push(<code key={key}>{m[1].slice(1, -1)}</code>);
    else if (m[2]) {
      out.push(
        <button key={key} className="note-link" onClick={() => onLink(m[2].trim())}>
          {m[4] || m[2]}
        </button>
      );
    } else if (m[5]) out.push(<strong key={key}>{m[5]}</strong>);
    else if (m[6]) out.push(<em key={key}>{m[6]}</em>);
    else {
      out.push(
        <button key={key} className="note-link" onClick={() => window.terma?.openExternal(m[7])}>
          {m[7]}
        </button>
      );
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Texte → blocs { type, … }. */
function parseBlocks(content) {
  const blocks = [];
  const lines = content.split('\n');
  const push = (type, line) => {
    const prev = blocks[blocks.length - 1];
    if (prev && prev.type === type && !prev.closed) prev.lines.push(line);
    else blocks.push({ type, lines: [line] });
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      const code = [];
      for (i += 1; i < lines.length && !/^\s*```/.test(lines[i]); i += 1) code.push(lines[i]);
      blocks.push({ type: 'code', lines: code, closed: true });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const item = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (heading) blocks.push({ type: 'heading', level: heading[1].length, lines: [heading[2]], closed: true });
    else if (item) push('list', { depth: Math.min(4, Math.floor(item[1].length / 2)), text: item[2] });
    else if (/^>\s?/.test(line)) push('quote', line.replace(/^>\s?/, ''));
    else if (line.trim()) push('text', line);
    else if (blocks.length) blocks[blocks.length - 1].closed = true;
  }
  return blocks;
}

export default function NoteText({ content, onLink }) {
  return (
    <div className="note-text">
      {parseBlocks(content).map((block, i) => {
        switch (block.type) {
          case 'heading': {
            const Tag = block.level <= 1 ? 'h3' : block.level === 2 ? 'h4' : 'h5';
            return <Tag key={i}>{inline(block.lines[0], onLink)}</Tag>;
          }
          case 'code':
            return <pre key={i}>{block.lines.join('\n')}</pre>;
          case 'list':
            return (
              <ul key={i}>
                {block.lines.map((item, j) => (
                  <li key={j} style={{ marginLeft: item.depth * 14 }}>
                    {inline(item.text, onLink)}
                  </li>
                ))}
              </ul>
            );
          case 'quote':
            return <blockquote key={i}>{inline(block.lines.join('\n'), onLink)}</blockquote>;
          default:
            return <p key={i}>{inline(block.lines.join('\n'), onLink)}</p>;
        }
      })}
    </div>
  );
}
