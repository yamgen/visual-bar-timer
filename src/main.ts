import './styles/main.css';
import { AppViewMode } from './core/types';
import { VisualBarTimerApp } from './ui/app';
import {
  getLatestOverlayState,
  openControlWindow,
  sendOverlayAction,
  showNativeContextMenu,
  subscribeOverlayState,
} from './ui/desktopBridge';
import { CornerTimerOverlayView, TopBarOverlayView } from './ui/overlayViews';

function resolveViewMode(): AppViewMode {
  const param = new URLSearchParams(window.location.search).get('view');
  if (param === 'bar' || param === 'timer' || param === 'control') {
    return param;
  }
  return 'preview';
}

async function bootstrap(): Promise<void> {
  const viewMode = resolveViewMode();
  document.body.dataset.view = viewMode;

  if (viewMode === 'bar') {
    const container = document.getElementById('top-bar-overlay');
    if (!container) return;
    const params = new URLSearchParams(window.location.search);
    const initialPos = params.get('barPosition') === 'bottom' ? 'bottom' : 'top';
    const initialThickness = Number(params.get('barThickness'));
    document.body.dataset.barPosition = initialPos;
    container.dataset.barPosition = initialPos;
    if (Number.isFinite(initialThickness) && initialThickness >= 4 && initialThickness <= 32) {
      container.style.setProperty('--bar-thickness', `${Math.round(initialThickness)}px`);
    }
    const view = new TopBarOverlayView(container);
    subscribeOverlayState((payload) => view.applySync(payload));
    const latest = await getLatestOverlayState();
    if (latest) view.applySync(latest);
    return;
  }

  if (viewMode === 'timer') {
    const container = document.getElementById('corner-timer-overlay');
    if (!container) return;
    const view = new CornerTimerOverlayView(container, {
      onStartStop: () => void sendOverlayAction('start-stop'),
      onOpenSettings: () => void openControlWindow(),
      onContextMenu: () => void showNativeContextMenu(),
    });
    subscribeOverlayState((payload) => view.applySync(payload));
    const latest = await getLatestOverlayState();
    if (latest) view.applySync(latest);
    return;
  }

  if (viewMode === 'control') {
    const app = new VisualBarTimerApp();
    await app.init();
    return;
  }

  // ブラウザ単体プレビューモード: 上部10pxバー・右下50px透過タイマー・設定画面を同一画面で同時体験
  const topBarContainer = document.getElementById('top-bar-overlay');
  const cornerContainer = document.getElementById('corner-timer-overlay');
  const topBarView = topBarContainer ? new TopBarOverlayView(topBarContainer) : null;

  let appRef: VisualBarTimerApp | null = null;
  const cornerView = cornerContainer
    ? new CornerTimerOverlayView(cornerContainer, {
        onStartStop: () => appRef?.handleCommand('start-stop'),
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
