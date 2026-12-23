import { toAppError } from '../../api/client';
import type { AppError } from '../../api/generated/AppError';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import { shareHistory as sharedHistory } from '../../domain/pace/share';
import { createExtClient, type FieldLookup } from '../extClient';
import type { SnapshotParts } from '../bridge';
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
import { defaultProfileText, footText, message, type WidgetBody, SETUP_TEXT, widgetBody } from './render';
import { parseConfig, resolveTeam, type WidgetKind } from './settings';
import { mountWidget, type WidgetStage } from './view';

const SANDBOX_PARTS: Record<WidgetKind, SnapshotParts> = {
  summary: 'cards',
  burndown: 'burndown',
  heldup: 'linked_cards',
};

export function bootWidget(opts: WidgetBootOptions, kind: WidgetKind): IConfigurableWidget {
  const { sdk, root } = opts;
  const now = opts.client?.now ?? Date.now;
  const lock = opts.lock ?? createSharedLock();
  const fieldLookup: FieldLookup = { names: null, failed: false };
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
    if (mine !== generation) return;
    const config = parseConfig(settings.customSettings);
    const team = resolveTeam(config, () => sdk.getTeamContext().name);
    const client = createExtClient({
      sdk,
      bridge: ready.bridge,
      host: ready.host,
      ...opts.client,
      readOnly: true,
      fieldLookup,
      team,
      // An opaque origin (Azure DevOps Server 25H2 sandbox) has no storage, so read only what this
      // widget draws; elsewhere read the whole snapshot so the hub and other widgets share it via cache.
      parts: globalThis.origin === 'null' ? SANDBOX_PARTS[kind] : 'all',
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
    const view = widgetView(data.snapshot, data.profile, data.fetchedAt, team === '', data.teamUnits);
    const history = sharedHistory((request: HistoryRequest): Promise<HistoryResult | AppError> =>
      lock
        .run(HISTORY_LOCK, () => client.history(request))
        .catch((e: unknown) => {
          const err = toAppError(e);
          return { ...err, message: redact(err.message) };
        }),
    );
    const openItem = (id: number): void => void client.openItem(id).catch(() => undefined);
    const { defaultProfile } = data;
    const nowSecs = Math.floor(now() / 1000);
    const foot = footText(team || ready.host.projectName, data.fetchedAt, nowSecs, defaultProfile !== null);
    const notes = [
      ...(defaultProfile === null ? [] : [defaultProfileText(defaultProfile)]),
      ...data.warnings.map(redact),
    ];
    show(widgetBody(kind, view, { history, openItem }, config.unit), foot, notes.join('\n'));
  }

  const widget: IConfigurableWidget = {
    preload: () => widgetSuccess(),
    load: (settings) => run(settings),
    reload: (settings) => run(settings),
    // Stakeholders may view widgets because they only show read-only work item data.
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
