import { useEffect, useRef } from 'react';
import Graph from 'graphology';
import Sigma from 'sigma';
import FA2Layout from 'graphology-layout-forceatlas2/worker';
import forceAtlas2 from 'graphology-layout-forceatlas2';
import type { GraphNode, GraphEdge } from '@/types';
import { NODE_COLORS, EDGE_COLOR, EDGE_HIGHLIGHT_COLOR, BG_COLOR, LABEL_STYLE } from './graph-styles';

interface GraphCanvasProps {
  nodes: GraphNode[];
  edges: GraphEdge[];
  onNodeClick: (nodeId: string, nodeType: string) => void;
  /** Node IDs que casam com o filtro/busca atual. null = todos visiveis */
  activeNodeIds: Set<string> | null;
  zoomIn?: number;
  zoomOut?: number;
}

// Cores de "dim" (mesma intencao do opacity 0.12 da versao SVG, mas via cor —
// sigma renderiza em WebGL e nao tem opacity por elemento).
const DIM_NODE_COLOR = '#242424';
const DIM_EDGE_COLOR = '#161616';

// Tamanho do no em px com escala SUBLINEAR (sqrt): hubs crescem, mas sem virar
// bolha gigante. A versao SVG usava nodeRadius (6-24), grande demais p/ a sigma.
function nodeSize(connections: number): number {
  return Math.max(2.5, Math.min(12, 2 + Math.sqrt(Math.max(0, connections)) * 1.3));
}

/**
 * Render do memory graph em WebGL (sigma.js v3 + graphology).
 *
 * Por que WebGL: a versao SVG anterior mutava milhares de elementos do DOM por
 * tick da simulacao d3-force, travando com muitas notas. Sigma desenha tudo num
 * canvas WebGL (zero DOM por no) e o layout ForceAtlas2 roda num Web Worker
 * (fora da main thread), entao a UI nao trava nem durante o assentamento.
 *
 * Comportamento preservado da versao SVG: cores/tamanho por tipo, labels com LOD
 * (sigma so desenha label quando cabe), click -> onNodeClick, hover destacando
 * vizinhos, filtro activeNodeIds (dim sem relayout, via reducers), zoom externo,
 * drag de no. A interface de props e identica (GraphPage nao muda).
 */
export function GraphCanvas({ nodes, edges, onNodeClick, activeNodeIds, zoomIn, zoomOut }: GraphCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const sigmaRef = useRef<Sigma | null>(null);
  const graphRef = useRef<Graph | null>(null);

  // Refs lidos pelos reducers/handlers para nao reconstruir o sigma a cada
  // mudanca de callback/filtro vinda do parent (mesma estrategia da versao SVG).
  const onNodeClickRef = useRef(onNodeClick);
  const activeNodeIdsRef = useRef(activeNodeIds);
  const hoveredNodeRef = useRef<string | null>(null);
  const hoveredNeighborsRef = useRef<Set<string> | null>(null);

  const prevZoomIn = useRef(zoomIn);
  const prevZoomOut = useRef(zoomOut);

  useEffect(() => { onNodeClickRef.current = onNodeClick; }, [onNodeClick]);

  // Constroi grafo + renderer + layout. So re-roda quando os dados mudam.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || nodes.length === 0) return;

    const graph = new Graph();
    for (const n of nodes) {
      if (graph.hasNode(n.id)) continue;
      graph.addNode(n.id, {
        // Posicoes iniciais aleatorias (nao-coincidentes) — o FA2 reorganiza.
        x: Math.random() * 1000,
        y: Math.random() * 1000,
        size: nodeSize(n.connections),
        label: n.title,
        color: NODE_COLORS[n.type] || '#888888',
        // 'type' e reservado pela sigma (seleciona o programa de render do no);
        // a categoria do provider vai em 'ntype'.
        ntype: n.type,
      });
    }
    for (const e of edges) {
      if (!graph.hasNode(e.source) || !graph.hasNode(e.target)) continue;
      if (graph.hasEdge(e.source, e.target)) continue;
      graph.addEdge(e.source, e.target, { size: 0.6, color: EDGE_COLOR });
    }
    graphRef.current = graph;

    const renderer = new Sigma(graph, container, {
      renderLabels: true,
      labelColor: { color: LABEL_STYLE.fill },
      labelFont: LABEL_STYLE.fontFamily,
      labelSize: 11,
      labelWeight: '600',
      // LOD: so rotula nos com tamanho de tela >= threshold + limita densidade de
      // labels por celula (declutter estilo Obsidian; labels aparecem ao dar zoom).
      labelRenderedSizeThreshold: 9,
      labelDensity: 0.6,
      labelGridCellSize: 160,
      defaultEdgeColor: EDGE_COLOR,
      zIndex: true,
      // Hover label: a sigma padrao desenha o fundo do label BRANCO, e como o
      // texto e branco (#FFF) some tudo numa barra branca. Aqui desenhamos o
      // fundo ESCURO (tema) com a mesma geometria do drawDiscNodeHover padrao e
      // delegamos o texto ao label drawer configurado (branco -> legivel).
      defaultDrawNodeHover: (context, data, settings) => {
        const size = settings.labelSize;
        context.font = `${settings.labelWeight} ${size}px ${settings.labelFont}`;
        context.fillStyle = '#18181b';
        const PADDING = 3;
        if (typeof data.label === 'string' && data.label) {
          const textWidth = context.measureText(data.label).width;
          const boxWidth = Math.round(textWidth + 7);
          const boxHeight = Math.round(size + 2 * PADDING);
          const radius = Math.max(data.size, size / 2) + PADDING;
          const angle = Math.asin(boxHeight / 2 / radius);
          const dx = Math.sqrt(Math.abs(radius ** 2 - (boxHeight / 2) ** 2));
          context.beginPath();
          context.moveTo(data.x + dx, data.y + boxHeight / 2);
          context.lineTo(data.x + radius + boxWidth, data.y + boxHeight / 2);
          context.lineTo(data.x + radius + boxWidth, data.y - boxHeight / 2);
          context.lineTo(data.x + dx, data.y - boxHeight / 2);
          context.arc(data.x, data.y, radius, angle, -angle);
          context.closePath();
          context.fill();
        } else {
          context.beginPath();
          context.arc(data.x, data.y, data.size + PADDING, 0, Math.PI * 2);
          context.closePath();
          context.fill();
        }
        settings.defaultDrawNodeLabel(context, data, settings);
      },
      nodeReducer: (node, data) => {
        const active = activeNodeIdsRef.current;
        const hov = hoveredNodeRef.current;
        const neigh = hoveredNeighborsRef.current;
        let dim = false;
        if (active && !active.has(node)) dim = true;
        if (hov && node !== hov && !(neigh && neigh.has(node))) dim = true;
        if (dim) return { ...data, color: DIM_NODE_COLOR, label: '', zIndex: 0 };
        if (hov && (node === hov || (neigh && neigh.has(node)))) return { ...data, zIndex: 1 };
        return data;
      },
      edgeReducer: (edge, data) => {
        const g = graphRef.current;
        if (!g) return data;
        const active = activeNodeIdsRef.current;
        const hov = hoveredNodeRef.current;
        const [s, t] = g.extremities(edge);
        if (hov) {
          if (s === hov || t === hov) return { ...data, color: EDGE_HIGHLIGHT_COLOR, size: 2, zIndex: 1 };
          return { ...data, color: DIM_EDGE_COLOR };
        }
        if (active && !(active.has(s) && active.has(t))) return { ...data, color: DIM_EDGE_COLOR };
        return data;
      },
    });
    sigmaRef.current = renderer;

    // Click — le o callback atual via ref.
    renderer.on('clickNode', ({ node }) => {
      const ntype = graph.getNodeAttribute(node, 'ntype') as string;
      onNodeClickRef.current(node, ntype || '');
    });

    // Hover -> destaca vizinhos (refresh so dos reducers, sem reindexar).
    renderer.on('enterNode', ({ node }) => {
      hoveredNodeRef.current = node;
      hoveredNeighborsRef.current = new Set(graph.neighbors(node));
      renderer.refresh({ skipIndexation: true });
    });
    renderer.on('leaveNode', () => {
      hoveredNodeRef.current = null;
      hoveredNeighborsRef.current = null;
      renderer.refresh({ skipIndexation: true });
    });

    // Drag de no (recipe oficial sigma v3).
    let draggedNode: string | null = null;
    let isDragging = false;
    const mouseCaptor = renderer.getMouseCaptor();

    renderer.on('downNode', (e) => {
      isDragging = true;
      draggedNode = e.node;
      graph.setNodeAttribute(draggedNode, 'highlighted', true);
    });
    const onMoveBody = (e: { x: number; y: number; preventSigmaDefault: () => void; original: Event }) => {
      if (!isDragging || !draggedNode) return;
      const pos = renderer.viewportToGraph(e);
      graph.setNodeAttribute(draggedNode, 'x', pos.x);
      graph.setNodeAttribute(draggedNode, 'y', pos.y);
      e.preventSigmaDefault();
      e.original.preventDefault();
      e.original.stopPropagation();
    };
    const onUp = () => {
      if (draggedNode) graph.removeNodeAttribute(draggedNode, 'highlighted');
      isDragging = false;
      draggedNode = null;
    };
    const onDown = () => {
      if (!renderer.getCustomBBox()) renderer.setCustomBBox(renderer.getBBox());
    };
    mouseCaptor.on('mousemovebody', onMoveBody);
    mouseCaptor.on('mouseup', onUp);
    mouseCaptor.on('mousedown', onDown);

    // Layout ForceAtlas2 num Web Worker (fora da main thread = sem trava).
    // Layout mais arejado (estilo Obsidian): mais repulsao e menos gravidade que o
    // default inferido, pra clusters densos nao colapsarem numa bolha.
    const settings = { ...forceAtlas2.inferSettings(graph), scalingRatio: 18, gravity: 0.4, barnesHutOptimize: true };
    const layout = new FA2Layout(graph, { settings });
    layout.start();
    // Assenta e para (evita CPU eterno); drag/zoom/hover seguem suaves depois.
    // O tempo escala com o tamanho do grafo (grafo grande converge mais devagar);
    // roda no worker, entao nao trava a UI durante o assentamento. Cap em 20s.
    const settleMs = Math.min(20000, 3000 + graph.order * 8);
    const stopTimer = window.setTimeout(() => {
      try { layout.stop(); } catch { /* worker ja morto */ }
    }, settleMs);

    return () => {
      window.clearTimeout(stopTimer);
      try { layout.kill(); } catch { /* */ }
      mouseCaptor.removeListener('mousemovebody', onMoveBody);
      mouseCaptor.removeListener('mouseup', onUp);
      mouseCaptor.removeListener('mousedown', onDown);
      renderer.kill();
      sigmaRef.current = null;
      graphRef.current = null;
      hoveredNodeRef.current = null;
      hoveredNeighborsRef.current = null;
    };
  }, [nodes, edges]);

  // Filtro: atualiza o ref + refresh (sem reconstruir nem relayout).
  useEffect(() => {
    activeNodeIdsRef.current = activeNodeIds;
    sigmaRef.current?.refresh({ skipIndexation: true });
  }, [activeNodeIds]);

  // Zoom externo (botoes).
  useEffect(() => {
    if (zoomIn === undefined || zoomIn === prevZoomIn.current) return;
    prevZoomIn.current = zoomIn;
    sigmaRef.current?.getCamera().animatedZoom({ factor: 1.3, duration: 250 });
  }, [zoomIn]);

  useEffect(() => {
    if (zoomOut === undefined || zoomOut === prevZoomOut.current) return;
    prevZoomOut.current = zoomOut;
    sigmaRef.current?.getCamera().animatedUnzoom({ factor: 1.3, duration: 250 });
  }, [zoomOut]);

  return <div ref={containerRef} className="w-full h-full" style={{ background: BG_COLOR }} />;
}
