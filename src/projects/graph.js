/**
 * Carte d'une mémoire : des notes ({ name, links }) aux ronds et traits, et
 * leur disposition. Code pur, sans dépendance ni DOM.
 */

/** Même règle que keyOf() du main (electron/code-mode/memory-store.js) : casse ignorée. */
export const noteKey = (name) => String(name || '').normalize('NFC').toLowerCase();

/**
 * @param {{ name: string, summary: string, links: string[] }[]} notes notes affichées
 * @param {{ name: string }[]} globalNotes notes globales, pour les liens qui y mènent
 * @returns {{ nodes: object[], edges: [number, number][] }}
 *   node.kind : 'note', 'global' (note globale citée ici) ou 'missing' (pas
 *   encore écrite) ; node.degree : nombre de liens
 */
export function buildGraph(notes, globalNotes = []) {
  const nodes = notes.map((n) => ({
    key: noteKey(n.name),
    name: n.name,
    summary: n.summary,
    kind: 'note',
    degree: 0,
  }));
  const index = new Map(nodes.map((n, i) => [n.key, i]));
  const globals = new Map(globalNotes.map((n) => [noteKey(n.name), n]));
  const edges = [];
  const seen = new Set();

  notes.forEach((note, from) => {
    for (const link of note.links) {
      const key = noteKey(link);
      if (!index.has(key)) {
        const target = globals.get(key);
        index.set(key, nodes.length);
        nodes.push({
          key,
          name: target ? target.name : link,
          summary: target ? target.summary : '',
          kind: target ? 'global' : 'missing',
          degree: 0,
        });
      }
      const to = index.get(key);
      const id = from < to ? `${from}-${to}` : `${to}-${from}`;
      if (from === to || seen.has(id)) continue;
      seen.add(id);
      edges.push([from, to]);
      nodes[from].degree += 1;
      nodes[to].degree += 1;
    }
  });
  return { nodes, edges };
}

export const radiusOf = (node) => 5 + Math.min(9, Math.sqrt(node.degree) * 2.4);

const SPRING_LENGTH = 95;
const REPULSION = 5200;
const GOLDEN_ANGLE = 2.399963;

/**
 * Pose les ronds : les anciens gardent leur place (`previous` : key → {x, y}),
 * les nouveaux partent près d'un voisin, ou en spirale autour du centre.
 */
export function placeNodes({ nodes, edges }, previous = new Map()) {
  nodes.forEach((node, i) => {
    const old = previous.get(node.key);
    const angle = i * GOLDEN_ANGLE;
    const distance = 34 * Math.sqrt(i + 0.5);
    node.x = old ? old.x : Math.cos(angle) * distance;
    node.y = old ? old.y : Math.sin(angle) * distance;
    node.vx = 0;
    node.vy = 0;
    node.fresh = !old;
  });
  edges.forEach(([a, b], i) => {
    for (const [node, near] of [[nodes[a], nodes[b]], [nodes[b], nodes[a]]]) {
      if (!node.fresh || near.fresh) continue;
      node.x = near.x + Math.cos(i * GOLDEN_ANGLE) * SPRING_LENGTH;
      node.y = near.y + Math.sin(i * GOLDEN_ANGLE) * SPRING_LENGTH;
      node.fresh = false;
    }
  });
}

/**
 * Un pas de simulation : répulsion entre ronds, ressorts le long des liens,
 * légère attraction vers le centre. `heat` (1 → 0) amortit le mouvement ;
 * `held` : rond tenu à la souris, qui ne bouge pas.
 */
export function stepLayout({ nodes, edges }, heat, held = null) {
  for (let i = 0; i < nodes.length; i += 1) {
    const a = nodes[i];
    for (let j = i + 1; j < nodes.length; j += 1) {
      const b = nodes[j];
      let dx = a.x - b.x;
      let dy = a.y - b.y;
      if (dx === 0 && dy === 0) {
        dx = 0.1 * (i + 1);
        dy = 0.1;
      }
      const d2 = Math.max(dx * dx + dy * dy, 100);
      const force = REPULSION / d2 / Math.sqrt(d2);
      a.vx += dx * force;
      a.vy += dy * force;
      b.vx -= dx * force;
      b.vy -= dy * force;
    }
    a.vx -= a.x * 0.012;
    a.vy -= a.y * 0.012;
  }
  for (const [i, j] of edges) {
    const a = nodes[i];
    const b = nodes[j];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const distance = Math.hypot(dx, dy) || 1;
    const force = ((distance - SPRING_LENGTH) / distance) * 0.06;
    a.vx += dx * force;
    a.vy += dy * force;
    b.vx -= dx * force;
    b.vy -= dy * force;
  }
  for (const node of nodes) {
    const speed = Math.hypot(node.vx, node.vy);
    const limit = speed > 30 ? 30 / speed : 1; // pas d'envolée au départ
    if (node !== held) {
      node.x += node.vx * limit * heat;
      node.y += node.vy * limit * heat;
    }
    node.vx *= 0.6;
    node.vy *= 0.6;
  }
}

/** Rectangle qui contient tous les ronds, ou null. */
export function boundsOf(nodes) {
  if (nodes.length === 0) return null;
  const xs = nodes.map((n) => n.x);
  const ys = nodes.map((n) => n.y);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}
