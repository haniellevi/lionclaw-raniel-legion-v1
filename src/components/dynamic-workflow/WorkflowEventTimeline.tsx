/**
 * src/components/dynamic-workflow/WorkflowEventTimeline.tsx
 *
 * Timeline de eventos do run (SPEC redesign sec 9 item 3). EXTRAIDA do feed que
 * vivia embutido no `InterventionComposer` (o feed Clock+texto+HH:MM): no
 * redesign de layout chat-esquerda / cockpit-direita, a timeline vai pro CANTO
 * INFERIOR DIREITO, sob o `WorkflowCockpitRail`. O composer fica so com textarea
 * + Pausar/Abortar/Enviar.
 *
 * Honestidade semantica (SPEC 13.3.4): a timeline mostra eventos do motor +
 * intervencoes humanas (ecos auditaveis) em ORDEM, visualmente um feed. Cada
 * item e dado puro (`ComposerFeedItem`, reusado do composer para nao duplicar o
 * shape) vindo da RunView a partir do store.
 *
 * Design system (sec 9 item 6 / 13.6): superficies zinc-950/zinc-900, brand
 * amber nas intervencoes humanas, mono nos metadados, icones lucide. So muda o
 * LUGAR do feed (composer -> rail rodape); o visual e o mesmo.
 */
import { useEffect, useRef } from 'react';
import { Clock, CornerDownLeft, ListEnd } from 'lucide-react';
import type { ComposerFeedItem } from './InterventionComposer';

function shortTime(at?: string): string {
  if (!at) return '';
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export interface WorkflowEventTimelineProps {
  /** Feed em ordem (eventos + intervencoes). A RunView monta a partir do store. */
  feed: ComposerFeedItem[];
}

/**
 * Feed de eventos + intervencoes ancorado no rodape do rail (canto inferior
 * direito). Auto-scroll para o fim quando chegam itens novos (mesmo que o feed
 * antigo do composer). Renderer puro.
 */
export function WorkflowEventTimeline({ feed }: WorkflowEventTimelineProps) {
  const feedEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ block: 'end' });
  }, [feed.length]);

  return (
    <div
      className="flex flex-col border-t border-zinc-800 bg-zinc-950/40 shrink-0"
      data-testid="event-timeline"
    >
      <div className="flex items-center gap-1.5 px-3 pt-2 pb-1 shrink-0">
        <ListEnd size={11} className="text-zinc-600 shrink-0" />
        <span className="text-[9px] uppercase tracking-wide text-zinc-600 font-medium">
          Linha do tempo
        </span>
      </div>
      <div
        className="max-h-44 overflow-y-auto px-3 pb-2 flex flex-col gap-1"
        data-testid="timeline-feed"
      >
        {feed.length === 0 ? (
          <p className="text-[11px] text-zinc-600">
            Eventos e intervencoes do run aparecem aqui.
          </p>
        ) : (
          feed.map((item) => (
            <div
              key={item.id}
              className={`flex items-start gap-2 text-[11px] ${
                item.kind === 'human' ? 'text-amber-200' : 'text-zinc-400'
              }`}
            >
              <span className="mt-0.5 shrink-0">
                {item.kind === 'human' ? (
                  <CornerDownLeft size={11} className="text-amber-400" />
                ) : (
                  <Clock size={11} className="text-zinc-600" />
                )}
              </span>
              <span className="min-w-0 break-words">
                {item.text}
                {item.nodeId && (
                  <span className="ml-1 font-mono text-zinc-600">[{item.nodeId}]</span>
                )}
              </span>
              {item.at && (
                <span className="ml-auto shrink-0 font-mono text-[9px] text-zinc-600">
                  {shortTime(item.at)}
                </span>
              )}
            </div>
          ))
        )}
        <div ref={feedEndRef} />
      </div>
    </div>
  );
}
