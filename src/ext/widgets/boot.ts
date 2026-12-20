/**
 * The dashboard widgets and their configuration page: the host handshake, the wasm bridge and a
 * read-only client, as in the hub (`ext/boot.ts`), then the dashboard's widget contract.
 *
 * Data: the shared profile is read from extension data, never written. The snapshot comes from the
 * IndexedDB cache when it is fresh (`CACHE_FRESH_SECS`), else from the server; one widget fetches at
 * a time (`SNAPSHOT_LOCK`), so the others then find it in the cache. History is fetched one request
 * at a time across all the widgets (`HISTORY_LOCK`). Each widget's settings are kept by the
 * dashboard (`customSettings`); a widget writes nothing.
 */
import { appError, isAppError, toAppError } from '../../api/client';
import type { AppError } from '../../api/generated/AppError';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { TeamInfo } from '../../api/generated/TeamInfo';
import { h } from '../../views/shared/dom';
import { sharedHistory } from '../../views/sprint/pace';
import type { PaceChartView } from '../../views/sprint/pace/types';
import { bridgeError, type WasmBridge } from '../bridge';
import { createExtClient, type ExtClient, type ExtClientDeps } from '../extClient';
import { redact } from '../safety';
import { connectHost, type ExtSdk, type HostContext } from '../sdk';
import { CACHE_FRESH_SECS } from '../snapshotCache';
import { browserThemeEnv, followHostTheme } from '../theme';
import {
  CONFIGURATION_EVENT,
  eventArgs,
  saveValid,
  widgetFailure,
  widgetSuccess,
  type IConfigurableWidget,
  type IWidgetConfiguration,
  type IWidgetConfigurationContext,
  type WidgetSettings,
} from './contracts';
import { createSharedLock, type SharedLock } from './lock';
import { widgetView } from './model';
import { footText, frame, message, renderBody, SETUP_TEXT, type WidgetFrame } from './render';
import { parseConfig, resolveTeam, serializeConfig, type WidgetConfig, type WidgetKind } from './settings';

/** The SDK calls a widget needs on top of the hub's. */
export interface WidgetSdk extends ExtSdk {
  register(instanceId: string, instance: unknown): void;
  getContributionId(): string;
  /** The dashboard's team. Throws where the page has no team context. */
  getTeamContext(): { id: string; name: string };
  /** Asks the host to fit the frame to the page (the configuration panel). */
  resize?(width?: number, height?: number): void;
}

/** Lock names: one snapshot fetch, and one history request, at a time across the widgets. */
export const SNAPSHOT_LOCK = 'adomap.snapshot';
export const HISTORY_LOCK = 'adomap.history';

/** The widget's and the configuration's contribution ids, without the `publisher.extension.` part. */
const widgetContribution = (kind: WidgetKind): string => `adomap-widget-${kind}`;
export const CONFIG_CONTRIBUTION = 'adomap-widget-config';

export interface WidgetBootOptions {
  sdk: WidgetSdk;
  loadBridge: () => Promise<WasmBridge>;
  root: HTMLElement;
  client?: Pick<ExtClientDeps, 'now' | 'pageProtocol' | 'cache'>;
  lock?: SharedLock;
}

export type WidgetData =
  { kind: 'setup' } | { kind: 'ready'; snapshot: Snapshot; profile: Profile; fetchedAt: number; warnings: string[] };

/**
 * The widget's data: the shared profile, then the snapshot from the cache when fresh, else
 * fetched. All under `SNAPSHOT_LOCK`: a widget waiting for it finds the snapshot the one before
 * it fetched, in the cache. `{ kind: 'setup' }` when there is no shared profile yet.
 */
export function loadWidgetData(client: ExtClient, lock: SharedLock, now: () => number): Promise<WidgetData> {
  return lock.run(SNAPSHOT_LOCK, async () => {
    const st = await client.getState();
    const fresh = st.fetched_at !== null && Math.floor(now() / 1000) - st.fetched_at < CACHE_FRESH_SECS;
    if (st.profile && st.data && st.fetched_at !== null && fresh) {
      return { kind: 'ready', snapshot: st.data, profile: st.profile, fetchedAt: st.fetched_at, warnings: [] };
    }
    try {
      // Without a profile this throws: `no_profile`, or why the profile could not be read.
      const r = await client.refresh();
      const profile = r.profile ?? st.profile;
      if (!profile) return { kind: 'setup' };
      return { kind: 'ready', snapshot: r.data, profile, fetchedAt: r.fetched_at, warnings: r.data.warnings };
    } catch (e) {
      if (isAppError(e) && e.code === 'no_profile') return { kind: 'setup' };
      throw e;
    }
  });
}

/** Text of a failure, safe to show. */
function failureText(e: unknown): string {
  return redact(toAppError(e).message);
}

interface Started {
  host: HostContext;
  bridge: WasmBridge;
}

/**
 * Handshake and bridge, once per page. `beforeLoaded` registers the page's object under its full
 * contribution id as well (the short id is registered before the handshake): which one the
 * dashboard asks for is not documented for SDK 5.
 */
function start(opts: WidgetBootOptions, shortId: string, instance: object): Promise<Started> {
  const { sdk } = opts;
  sdk.register(shortId, instance);
  const bridgeLoad = opts.loadBridge();
  bridgeLoad.catch(() => undefined);
  return (async () => {
    const host = await connectHost(sdk, () => {
      try {
        const full = sdk.getContributionId();
        if (full && full !== shortId) sdk.register(full, instance);
      } catch {
        /* no contribution id: the short one stays */
      }
    });
    followHostTheme(browserThemeEnv(), () => 'system');
    let bridge: WasmBridge;
    try {
      bridge = await bridgeLoad;
    } catch (e) {
      const err = bridgeError(e);
      throw appError(err.code, `adomap could not load its module: ${err.message}`);
    }
    return { host, bridge };
  })();
}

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
  let current: PaceChartView | null = null;

  async function draw(settings: WidgetSettings): Promise<void> {
    const mine = ++generation;
    current?.destroy();
    current = null;
    const f: WidgetFrame = frame(root, settings.name || 'adomap', settings.size);
    let ready: Started;
    try {
      ready = await started;
    } catch (e) {
      message(f, failureText(e), 'error');
      throw e;
    }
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
    message(f, 'Loading…');
    let data: WidgetData;
    try {
      data = await loadWidgetData(client, lock, now);
    } catch (e) {
      if (mine === generation) message(f, failureText(e), 'error');
      return;
    }
    if (mine !== generation) return;
    if (data.kind === 'setup') {
      message(f, SETUP_TEXT);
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
    current = renderBody(f, kind, view, { history, openItem });
    const foot = footText(team || ready.host.projectName, data.fetchedAt, Math.floor(now() / 1000));
    f.foot.textContent = foot;
    // One row high, the footer is hidden: the title's tooltip says it.
    f.title.title = `${f.title.textContent ?? ''}\n${foot}`;
    if (data.warnings.length > 0) f.foot.title = data.warnings.map(redact).join('\n');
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

/**
 * Starts the configuration page (one for the three widgets): the team, the dashboard's by default.
 * A change is sent to the dashboard (live preview, enables Save); Save returns the settings, which
 * the dashboard stores with the widget.
 */
export function bootWidgetConfig(opts: WidgetBootOptions): IWidgetConfiguration {
  const { sdk, root } = opts;
  let config: WidgetConfig = parseConfig(null);
  let context: IWidgetConfigurationContext | null = null;

  const notify = (): void => {
    void context?.notify(CONFIGURATION_EVENT.change, eventArgs(serializeConfig(config))).catch(() => undefined);
  };

  async function draw(settings: WidgetSettings): Promise<void> {
    config = parseConfig(settings.customSettings);
    root.className = 'adomap-widget-config';
    const ready = await started;
    let teams: TeamInfo[] | null = null;
    let failure = '';
    try {
      const client = createExtClient({
        sdk,
        bridge: ready.bridge,
        host: ready.host,
        ...opts.client,
        readOnly: true,
        themeStorage: null,
      });
      teams = await client.listTeams(ready.host.projectId);
    } catch (e) {
      failure = failureText(e);
    }
    let dashboardTeam = '';
    try {
      dashboardTeam = sdk.getTeamContext().name;
    } catch {
      /* no team context: the project's default team applies */
    }
    const label = h('label', { for: 'aw-team' }, 'Team');
    let control: HTMLSelectElement | HTMLInputElement;
    if (teams) {
      const select = h('select', { id: 'aw-team' });
      select.append(
        h('option', { value: '' }, dashboardTeam ? `Dashboard's team (${dashboardTeam})` : "Dashboard's team"),
      );
      const names = teams.map((t) => t.name).sort((a, b) => a.localeCompare(b));
      // A saved team that no longer exists stays listed, so saving again does not change it silently.
      if (config.team && !names.includes(config.team)) names.unshift(config.team);
      for (const n of names) select.append(h('option', { value: n }, n));
      select.value = config.team;
      control = select;
    } else {
      control = h('input', { id: 'aw-team', type: 'text', placeholder: "Dashboard's team" });
      control.value = config.team;
    }
    control.addEventListener('change', () => {
      config = { team: control.value.trim() };
      notify();
    });
    root.replaceChildren(
      h('div', { class: 'field' }, label, control),
      h(
        'p',
        { class: 'hint' },
        'The sprint shown is the team’s current one. Data comes from the profile saved in Boards → adomap.',
      ),
      failure && h('p', { class: 'aw-error', role: 'alert' }, `The teams could not be listed: ${failure}`),
    );
    sdk.resize?.();
  }

  const configuration: IWidgetConfiguration = {
    load(settings, ctx) {
      context = ctx;
      return draw(settings).then(
        () => widgetSuccess(),
        (e: unknown) => widgetFailure(failureText(e)),
      );
    },
    onSave: () => saveValid(serializeConfig(config)),
  };
  const started = start(opts, CONFIG_CONTRIBUTION, configuration);
  started.catch(() => undefined);
  return configuration;
}
