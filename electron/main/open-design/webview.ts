import { WebContentsView, BrowserWindow } from 'electron';
import { createLogger } from '../logger';

const logger = createLogger('open-design-webview');

interface ViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

// One WebContentsView per BrowserWindow. Kept alive when user navigates away
// from the Studio page so the OD session persists. Destroyed on explicit stop.
let activeView: WebContentsView | null = null;
let attachedWindow: BrowserWindow | null = null;
// URL atualmente sendo carregada — usada para deduplicar chamadas concorrentes
// de `loadURL` (multiplas chamadas em cima geram ERR_ABORTED -3 quando o
// Electron cancela a primeira para servir a segunda). React StrictMode em dev
// dobra os useEffects; sem deduplicacao o log vira ruido.
let pendingLoadUrl: string | null = null;

export function getOrCreateODView(win: BrowserWindow): WebContentsView {
  if (activeView && !activeView.webContents.isDestroyed() && attachedWindow === win) {
    return activeView;
  }
  // Tear down stale view for a different window (shouldn't happen in single-window app).
  destroyODView();

  const view = new WebContentsView({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // Allow downloads and popups that the Open Design web app needs.
      allowRunningInsecureContent: false,
      // SPEC L1165: cookies/storage do OD (incluindo OAuth tokens) precisam
      // persistir entre runs do app. `persist:` prefix instrui o Electron a
      // gravar o partition em disco; sem isso o usuario reonboardaria toda vez.
      partition: 'persist:open-design',
    },
  });

  // Let Open Design handle its own window.open / popups internally.
  view.webContents.setWindowOpenHandler(() => ({ action: 'allow' }));

  win.contentView.addChildView(view);
  activeView = view;
  attachedWindow = win;
  logger.info('WebContentsView created and attached');
  return view;
}

export function showODView(win: BrowserWindow, url: string, bounds: ViewBounds): void {
  const view = getOrCreateODView(win);

  const currentUrl = view.webContents.getURL();
  const sameAsCurrent = currentUrl && sameUrl(currentUrl, url);
  const sameAsPending = pendingLoadUrl !== null && sameUrl(pendingLoadUrl, url);

  // Dedup: nao re-disparar loadURL se a URL atual ja eh a desejada OU se ja
  // existe um loadURL pendente para a mesma URL. Sem isso, duas chamadas
  // rapidas (StrictMode, openStudio + bootstrap concomitante) cancelam uma a
  // outra com ERR_ABORTED.
  if (!sameAsCurrent && !sameAsPending) {
    logger.info({ url }, 'Loading Open Design URL in WebContentsView');
    pendingLoadUrl = url;
    view.webContents
      .loadURL(url)
      .catch((err: Error) => {
        // ERR_ABORTED costuma ser benigno (o load foi substituido por outro).
        // Log como info pra nao poluir como error vermelho.
        const message = err?.message ?? String(err);
        if (message.includes('ERR_ABORTED')) {
          logger.info({ url, message }, 'Open Design loadURL aborted (substituido)');
        } else {
          logger.error({ err }, 'Failed to load Open Design URL');
        }
      })
      .finally(() => {
        if (pendingLoadUrl === url) pendingLoadUrl = null;
      });
  }

  view.setBounds(bounds);
  view.setVisible(true);
}

export function hideODView(): void {
  if (activeView && !activeView.webContents.isDestroyed()) {
    activeView.setVisible(false);
  }
}

export function setODViewBounds(bounds: ViewBounds): void {
  if (activeView && !activeView.webContents.isDestroyed()) {
    activeView.setBounds(bounds);
  }
}

export function destroyODView(): void {
  pendingLoadUrl = null;
  if (activeView && attachedWindow && !attachedWindow.isDestroyed()) {
    try {
      attachedWindow.contentView.removeChildView(activeView);
    } catch {
      // already detached
    }
  }
  if (activeView && !activeView.webContents.isDestroyed()) {
    activeView.webContents.close();
  }
  activeView = null;
  attachedWindow = null;
  logger.info('WebContentsView destroyed');
}

function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}
