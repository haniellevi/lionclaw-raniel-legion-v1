import { useEffect, useRef, useCallback } from 'react';
import { Globe, Loader2 } from 'lucide-react';
import type { SidecarStatus } from '@/stores/open-design-store';

interface OpenDesignShellProps {
  /** The URL from the sidecar that the WebContentsView should load. */
  webUrl: string;
  sidecarStatus: SidecarStatus | null;
}

/**
 * Transparent placeholder that tracks its own DOM bounds and relays them to
 * the main process via IPC so the WebContentsView can be positioned precisely
 * on top of it. This avoids iframes (which break OD's native menus/shortcuts).
 *
 * Strategy: recreate the view on every mount (simple, avoids stale-view bugs).
 * The sidecar keeps running so the OD session persists.
 */
export function OpenDesignShell({ webUrl, sidecarStatus }: OpenDesignShellProps) {
  const containerRef = useRef<HTMLDivElement>(null);

  const syncBounds = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    // Round to integers for Electron bounds API.
    const bounds = {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
    if (bounds.width <= 0 || bounds.height <= 0) return;

    window.lionclaw.openDesign.showView(webUrl, bounds).catch(() => { /* ignore */ });
  }, [webUrl]);

  // Show the WebContentsView when we mount, hide when we unmount.
  useEffect(() => {
    // Slight delay so the React layout paint settles before we read bounds.
    const raf = requestAnimationFrame(() => {
      syncBounds();
    });

    return () => {
      cancelAnimationFrame(raf);
      window.lionclaw.openDesign.hideView().catch(() => { /* ignore */ });
    };
  }, [syncBounds]);

  // Re-sync bounds on window resize.
  useEffect(() => {
    const handler = () => { syncBounds(); };
    window.addEventListener('resize', handler);
    return () => { window.removeEventListener('resize', handler); };
  }, [syncBounds]);

  // Re-sync when webUrl changes (e.g. sidecar restarted on different port).
  useEffect(() => {
    if (webUrl) syncBounds();
  }, [webUrl, syncBounds]);

  const sidecarRunning = sidecarStatus?.running ?? false;

  return (
    <div ref={containerRef} className="flex-1 relative overflow-hidden bg-zinc-900/30">
      {/* Visual placeholder: the real content is the WebContentsView rendered above this div. */}
      {!sidecarRunning && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-zinc-600">
          <Globe size={32} />
          <div className="flex items-center gap-2 text-sm">
            <Loader2 size={14} className="animate-spin" />
            <span>Aguardando sidecar Open Design...</span>
          </div>
          {sidecarStatus === null && (
            <p className="text-xs text-zinc-700">Verifique se o sidecar foi iniciado.</p>
          )}
        </div>
      )}
    </div>
  );
}
