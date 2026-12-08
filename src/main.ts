import './styles/main.css';
import { AppViewMode } from './core/types';
import { VisualBarTimerApp } from './ui/app';
import { isTauriEnv } from './ui/desktopBridge';
import { CornerTimerOverlayView, TopBarOverlayView } from './ui/overlayViews';

function resolveViewMode(): AppViewMode {
  const param = new URLSearchParams(window.location.search).get('view');
  if (param === 'control' || isTauriEnv()) {
    return 'control';
  }
  return 'preview';
}

async function bootstrap(): Promise<void> {
  const viewMode = resolveViewMode();
  document.body.dataset.view = viewMode;

  if (viewMode === 'control') {
    const app = new VisualBarTimerApp();
    await app.init();
    return;
  }

  // ブラウザ単体プレビューモード (npm run dev:vite): 上部バー・右下タイマー・設定画面を同時体験
  const topBarContainer = document.getElementById('top-bar-overlay');
  const cornerContainer = document.getElementById('corner-timer-overlay');
  const topBarView = topBarContainer ? new TopBarOverlayView(topBarContainer) : null;

  let appRef: VisualBarTimerApp | null = null;
  const cornerView = cornerContainer
    ? new CornerTimerOverlayView(cornerContainer, {
        onStartStop: () => appRef?.handleCommand('start-stop'),
        onReset: () => appRef?.handleCommand('reset'),
        onOpenSettings: () => appRef?.showControlPanel(),
        onContextMenu: () => appRef?.showControlPanel(),
      })
    : null;

  const app = new VisualBarTimerApp({
    onStateSync: (payload) => {
      topBarView?.applySync(payload);
      cornerView?.applySync(payload);
    },
    onResetTimerPosition: () => {
      cornerView?.resetPreviewPosition();
    },
  });
  appRef = app;
  await app.init();
}

void bootstrap();
