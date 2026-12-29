import React, { useCallback, useEffect, useRef } from 'react';
import { Maximize2, Minus, Plus } from 'lucide-react';
import { boundsOf, buildGraph, placeNodes, radiusOf, stepLayout } from '../../projects/graph.js';

const MIN_ZOOM = 0.2;
const MAX_ZOOM = 3;
const COOLING = 0.985;
const PADDING = 70;

const clampZoom = (k) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k));

/** Couleurs du thème actif, lues sur l'élément (le canvas ignore les variables CSS). */
function themeColors(el) {
  const css = getComputedStyle(el);
  const get = (name) => css.getPropertyValue(name).trim();
  return {
    background: get('--bg'),
    accent: get('--accent'),
    text: get('--text-bright'),
    dim: get('--text-dim'),
    line: get('--text-faint'),
    font: get('--ui-font') || 'sans-serif',
  };
}

/**
 * Carte des notes : un rond par note (d'autant plus gros qu'elle est liée), un
 * trait par lien. Glisser le fond déplace la vue, la molette zoome, glisser un
 * rond le range, cliquer l'ouvre. Dessinée sur un canvas pour rester fluide ;
 * la liste des notes, à côté, donne le même accès au clavier.
 */
export default function MemoryGraph({ notes, globalNotes, selectedKey, matches, theme, onOpen }) {
  const wrapRef = useRef(null);
  const canvasRef = useRef(null);
  // tout ce qui change à chaque image vit ici, hors de React
  const sim = useRef({
    graph: { nodes: [], edges: [] },
    view: { x: 0, y: 0, k: 1 },
    size: { w: 0, h: 0 },
    heat: 0,
    frame: 0,
    hover: null,
    held: null,
    moved: false, // l'utilisateur a bougé la vue : on ne recadre plus tout seul
  });
  const props = useRef({});
  props.current = { selectedKey, matches, onOpen };

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const s = sim.current;
    if (!canvas || !s.colors) return;
    const { nodes, edges } = s.graph;
    const { w, h } = s.size;
    const { x, y, k } = s.view;
    const { selectedKey: selected, matches: found } = props.current;
    const c = s.colors;
    const ratio = window.devicePixelRatio || 1;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.setTransform(ratio * k, 0, 0, ratio * k, ratio * (w / 2 + x), ratio * (h / 2 + y));

    // voisinage du rond survolé (ou ouvert) mis en avant
    const focus = s.hover || nodes.find((n) => n.key === selected) || null;
    const near = new Set(focus ? [focus] : []);
    for (const [i, j] of edges) {
      if (nodes[i] === focus) near.add(nodes[j]);
      if (nodes[j] === focus) near.add(nodes[i]);
    }

    ctx.lineWidth = 1 / Math.sqrt(k);
    for (const [i, j] of edges) {
      const lit = focus && (nodes[i] === focus || nodes[j] === focus);
      ctx.globalAlpha = lit ? 0.9 : focus ? 0.4 : 0.7;
      ctx.strokeStyle = lit ? c.accent : c.line;
      ctx.beginPath();
      ctx.moveTo(nodes[i].x, nodes[i].y);
      ctx.lineTo(nodes[j].x, nodes[j].y);
      ctx.stroke();
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.font = `${12 / Math.max(k, 0.75)}px ${c.font}`;
    for (const node of nodes) {
      const faded = (found && !found.has(node.key)) || (focus && !near.has(node));
      const r = radiusOf(node);
      ctx.beginPath();
      ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
      // masque les traits qui passent sous un rond creux ou estompé
      ctx.globalAlpha = 1;
      ctx.fillStyle = c.background;
      ctx.fill();
      ctx.globalAlpha = faded ? 0.4 : 1;
      if (node.kind === 'note') {
        ctx.fillStyle = node.key === selected || node === s.hover ? c.accent : c.dim;
        ctx.fill();
      } else {
        // pas une note de cette mémoire : rond creux, en pointillé si elle n'existe pas
        ctx.setLineDash(node.kind === 'missing' ? [3, 3] : []);
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = node.kind === 'global' ? c.accent : c.line;
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (node.key === selected) {
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = c.accent;
        ctx.beginPath();
        ctx.arc(node.x, node.y, r + 4, 0, Math.PI * 2);
        ctx.stroke();
      }
      // de loin, seuls les noms utiles restent lisibles
      if (k > 0.55 || near.has(node)) {
        ctx.globalAlpha = faded ? 0.5 : node.kind === 'missing' ? 0.6 : 0.95;
        ctx.fillStyle = near.has(node) ? c.text : c.dim;
        const label = node.name.length > 28 ? `${node.name.slice(0, 27)}…` : node.name;
        ctx.fillText(label, node.x, node.y + r + 5);
      }
    }
    ctx.globalAlpha = 1;
  }, []);

  const fit = useCallback(() => {
    const s = sim.current;
    const box = boundsOf(s.graph.nodes);
    if (!box || !s.size.w) return;
    const k = Math.min(
      1.3,
      (s.size.w - PADDING * 2) / Math.max(box.x1 - box.x0, 1),
      (s.size.h - PADDING * 2) / Math.max(box.y1 - box.y0, 1)
    );
    const zoom = clampZoom(k);
    s.view = { k: zoom, x: (-(box.x0 + box.x1) / 2) * zoom, y: (-(box.y0 + box.y1) / 2) * zoom };
  }, []);

  /** Fait vivre la carte tant qu'elle bouge, puis s'arrête (aucun coût au repos). */
  const run = useCallback(
    (heat = 0) => {
      const s = sim.current;
      s.heat = Math.max(s.heat, heat);
      if (s.frame) return;
      const tick = () => {
        s.frame = 0;
        if (s.heat > 0.02) {
          stepLayout(s.graph, s.heat, s.held);
          s.heat *= COOLING;
          if (!s.moved) fit();
          s.frame = requestAnimationFrame(tick);
        }
        draw();
      };
      s.frame = requestAnimationFrame(tick);
    },
    [draw, fit]
  );

  const zoomBy = useCallback(
    (factor, cx, cy) => {
      const s = sim.current;
      const k = clampZoom(s.view.k * factor);
      const px = (cx ?? s.size.w / 2) - s.size.w / 2;
      const py = (cy ?? s.size.h / 2) - s.size.h / 2;
      s.view = {
        k,
        x: px - ((px - s.view.x) * k) / s.view.k,
        y: py - ((py - s.view.y) * k) / s.view.k,
      };
      s.moved = true;
      run();
    },
    [run]
  );

  // nouvelles notes : les ronds déjà là gardent leur place
  useEffect(() => {
    const s = sim.current;
    const previous = new Map(s.graph.nodes.map((n) => [n.key, n]));
    const graph = buildGraph(notes, globalNotes);
    placeNodes(graph, previous);
    s.graph = graph;
    s.hover = null;
    s.held = null;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const steps = Math.min(250, Math.round(4e6 / (graph.nodes.length ** 2 + 1)));
      for (let i = 0; i < steps; i += 1) stepLayout(graph, COOLING ** i);
      if (!s.moved) fit();
      run();
    } else {
      run(previous.size ? 0.35 : 1);
    }
  }, [notes, globalNotes, run, fit]);

  useEffect(() => {
    run();
  }, [selectedKey, matches, run]);

  // les variables CSS du thème sont posées juste après le rendu
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      if (wrapRef.current) sim.current.colors = themeColors(wrapRef.current);
      run();
    });
    return () => cancelAnimationFrame(id);
  }, [theme, run]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const s = sim.current;
    const resize = new ResizeObserver(() => {
      const { clientWidth: w, clientHeight: h } = wrapRef.current;
      const ratio = window.devicePixelRatio || 1;
      s.size = { w, h };
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(h * ratio);
      if (!s.moved) fit();
      draw(); // tout de suite : changer la taille vide le canvas
    });
    resize.observe(wrapRef.current);
    // React pose les écouteurs « wheel » en passif : preventDefault y est ignoré
    const onWheel = (e) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const delta = Math.max(-60, Math.min(60, e.deltaY));
      zoomBy(Math.exp(-delta / (e.ctrlKey ? 90 : 260)), e.clientX - rect.left, e.clientY - rect.top);
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      resize.disconnect();
      canvas.removeEventListener('wheel', onWheel);
      cancelAnimationFrame(s.frame);
      s.frame = 0;
    };
  }, [draw, fit, zoomBy]);

  /* -------------------------------- souris -------------------------------- */
  const toWorld = (e) => {
    const s = sim.current;
    const rect = canvasRef.current.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left - s.size.w / 2 - s.view.x) / s.view.k,
      y: (e.clientY - rect.top - s.size.h / 2 - s.view.y) / s.view.k,
    };
  };
  const nodeAt = (e) => {
    const p = toWorld(e);
    const slack = 5 / sim.current.view.k;
    return (
      sim.current.graph.nodes.findLast(
        (n) => Math.hypot(n.x - p.x, n.y - p.y) <= radiusOf(n) + slack
      ) || null
    );
  };

  const drag = useRef(null);
  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    const s = sim.current;
    canvasRef.current.setPointerCapture(e.pointerId);
    drag.current = { node: nodeAt(e), px: e.clientX, py: e.clientY, view: { ...s.view }, far: false };
  };
  const onPointerMove = (e) => {
    const s = sim.current;
    const d = drag.current;
    if (!d) {
      const node = nodeAt(e);
      if (node !== s.hover) {
        s.hover = node;
        canvasRef.current.style.cursor = node ? 'pointer' : 'grab';
        canvasRef.current.title = node?.summary || '';
        run();
      }
      return;
    }
    if (!d.far && Math.hypot(e.clientX - d.px, e.clientY - d.py) < 4) return;
    d.far = true;
    s.moved = true;
    if (d.node) {
      const p = toWorld(e);
      s.held = d.node;
      d.node.x = p.x;
      d.node.y = p.y;
      run(0.3);
    } else {
      s.view = { ...s.view, x: d.view.x + e.clientX - d.px, y: d.view.y + e.clientY - d.py };
      run();
    }
  };
  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    sim.current.held = null;
    if (d?.node && !d.far) props.current.onOpen(d.node);
  };
  const onPointerCancel = () => {
    drag.current = null;
    sim.current.held = null;
  };

  return (
    <div className="memory-graph" ref={wrapRef}>
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={`Carte de ${notes.length} note${notes.length > 1 ? 's' : ''}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onPointerLeave={() => {
          if (sim.current.hover) {
            sim.current.hover = null;
            run();
          }
        }}
      />
      <div className="memory-graph-zoom">
        <button className="icon-btn small" title="Zoomer" aria-label="Zoomer" onClick={() => zoomBy(1.25)}>
          <Plus size={13} strokeWidth={1.5} />
        </button>
        <button className="icon-btn small" title="Dézoomer" aria-label="Dézoomer" onClick={() => zoomBy(0.8)}>
          <Minus size={13} strokeWidth={1.5} />
        </button>
        <button
          className="icon-btn small"
          title="Tout voir"
          aria-label="Tout voir"
          onClick={() => {
            sim.current.moved = false;
            fit();
            run();
          }}
        >
          <Maximize2 size={12} strokeWidth={1.5} />
        </button>
      </div>
    </div>
  );
}
