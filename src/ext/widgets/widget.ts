import { toAppError } from '../../api/client';
import type { AppError } from '../../api/generated/AppError';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import { shareHistory as sharedHistory } from '../../domain/pace/share';
import { createExtClient } from '../extClient';
import { redact } from '../safety';
import {
  failureText,
  HISTORY_LOCK,
  loadWidgetData,
  start,
  widgetContribution,
  type Started,
  type WidgetBootOptions,
  type WidgetData,
} from './boot';
import { widgetSuccess, widgetFailure, type IConfigurableWidget, type WidgetSettings } from './contracts';
import { createSharedLock } from './lock';
import { widgetView } from './model';
import { footText, message, type WidgetBody, SETUP_TEXT, widgetBody } from './render';
import { parseConfig, resolveTeam, type WidgetKind } from './settings';
import { mountWidget, type WidgetStage } from './view';

/**
 * Starts a widget page: registers the widget object (`IConfigurableWidget`), then the handshake.
 * Every `load` / `reload` draws again with the settings it gets; an older draw still running is
 * dropped. Messages (set-up, failures) are drawn in the widget; the host's error card is used only
 * when the page itself could not start.
 */
export function bootWidget(opts: WidgetBootOptions, kind: WidgetKind): IConfigurableWidget {
  const { sdk, root } = opts;
  const now = opts.client?.now ?? Date.now;
  const lock = opts.lock ?? createSharedLock();
  let generation = 0;
  let stage: WidgetStage | null = null;

  async function draw(settings: WidgetSettings): Promise<void> {
    const mine = ++generation;
    stage ??= mountWidget(root);
    const name = settings.name || 'adomap';
    const show = (body: WidgetBody, foot = '', warnings = ''): void =>
      stage?.show({ name, size: settings.size, body, foot, warnings });
    show(message(''));
    let ready: Started;
    try {
      ready = await started;
    } catch (e) {
      if (mine === generation) show(message(failureText(e), 'error'));
      throw e;
    }
    // A newer draw started meanwhile: it shows its own steps.
    if (mine !== generation) return;
    const team = resolveTeam(parseConfig(settings.customSettings), () => sdk.getTeamContext().name);
    const client = createExtClient({
      sdk,
      bridge: ready.bridge,
      host: ready.host,
      ...opts.client,
      readOnly: true,
      team,
      themeStorage: null,
    });
    show(message('Loading…'));
    let data: WidgetData;
    try {
      data = await loadWidgetData(client, lock, now);
    } catch (e) {
      if (mine === generation) show(message(failureText(e), 'error'));
      return;
    }
    if (mine !== generation) return;
    if (data.kind === 'setup') {
      show(message(SETUP_TEXT));
      return;
    }
    const view = widgetView(data.snapshot, data.profile, data.fetchedAt);
    const history = sharedHistory((request: HistoryRequest): Promise<HistoryResult | AppError> =>
      lock
        .run(HISTORY_LOCK, () => client.history(request))
        .catch((e: unknown) => {
          const err = toAppError(e);
          return { ...err, message: redact(err.message) };
        }),
    );
    const openItem = (id: number): void => void client.openItem(id).catch(() => undefined);
    const foot = footText(team || ready.host.projectName, data.fetchedAt, Math.floor(now() / 1000));
    show(widgetBody(kind, view, { history, openItem }), foot, data.warnings.map(redact).join('\n'));
  }

  const widget: IConfigurableWidget = {
    preload: () => widgetSuccess(),
    load: (settings) => run(settings),
    reload: (settings) => run(settings),
    // Stakeholders see the widgets (maintainer decision, #150): read-only work item data they may read.
    disableWidgetForStakeholders: () => Promise.resolve(false),
  };
  function run(settings: WidgetSettings) {
    return draw(settings).then(
      () => widgetSuccess(),
      (e: unknown) => widgetFailure(failureText(e)),
    );
  }
  const started = start(opts, widgetContribution(kind), widget);
  started.catch(() => undefined);
  return widget;
}
