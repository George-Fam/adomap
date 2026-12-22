import type { Profile } from './api/generated/Profile';
import { parseUnit } from './domain/pace/unit';
import { settingsFromHost } from './ext/extClient';
import { loadBridge } from './ext/loadWasm';
import { PROFILES_COLLECTION, SETTINGS_COLLECTION, SETTINGS_DOC_ID } from './ext/profileStore';
import { SERVICE, type HostContext } from './ext/sdk';
import { fakeSdk, TOKEN } from './ext/testing';
import type { WidgetSdk } from './ext/widgets/boot';
import { bootWidgetConfig } from './ext/widgets/config';
import { bootWidget } from './ext/widgets/widget';
import type { IWidgetConfigurationContext, WidgetSettings } from './ext/widgets/contracts';
import { SIZES, spanPx } from './ext/widgets/render';
import { serializeConfig, widgetKind, WIDGET_KINDS, type WidgetKind } from './ext/widgets/settings';
import { h } from './views/shared/dom';
import './styles/index.css';
import './styles/sprint.css';
import './styles/widget.css';

const params = new URLSearchParams(location.search);
const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
const collection = params.get('collection') ?? 'DefaultCollection';
const project = params.get('project') ?? 'Atlas';
// The mock's id of its project (synthetic), so its team list is served.
const projectId = params.get('projectId') ?? '00000000-0000-4000-8000-000000000001';
const team = params.get('team') ?? 'Atlas Team';
const frameKind = params.get('frame');
const unit = parseUnit(params.get('unit'));
const WIDGET_TITLES: Record<WidgetKind, string> = {
  burndown: 'Sprint burndown',
  summary: 'Sprint summary',
  heldup: 'Held up',
};
let seeded: Map<string, { id: string; __etag: number; [k: string]: unknown }> | null = null;

// The SDK exposes the host theme via --background-color on :root, which followHostTheme reads.
document.documentElement.style.setProperty('--background-color', theme === 'dark' ? '#1f1f1f' : '#ffffff');

if (frameKind) void runFrame(frameKind);
else dashboard();

function dashboard(): void {
  const root = document.getElementById('app');
  if (!root) return;
  document.documentElement.dataset.theme = theme;
  root.className = 'dev-dashboard';
  const pass = ['theme', 'setup', 'flags', 'unit', 'team', 'collection', 'project', 'projectId']
    .filter((k) => params.has(k))
    .map((k) => `&${k}=${encodeURIComponent(params.get(k) ?? '')}`)
    .join('');
  const frame = (kind: string, cols: number, rows: number): HTMLElement => {
    const f = h('iframe', {
      src: `?frame=${kind}&cols=${cols}&rows=${rows}${pass}`,
      title: `${kind} ${cols}x${rows}`,
      'data-kind': kind,
      'data-size': `${cols}x${rows}`,
    });
    f.style.width = `${spanPx(cols)}px`;
    f.style.height = `${spanPx(rows)}px`;
    return h('figure', { class: 'dev-cell' }, f, h('figcaption', {}, `${kind} ${cols}×${rows}`));
  };
  for (const kind of WIDGET_KINDS) {
    root.append(h('section', { class: 'dev-row' }, ...SIZES[kind].map((s) => frame(kind, s.columnSpan, s.rowSpan))));
  }
  root.append(h('section', { class: 'dev-row' }, frame('config', 2, 2), frame('config-burndown', 2, 2)));
}

function sdkFor(host: { register(id: string, o: unknown): void }): WidgetSdk {
  const { sdk, data } = fakeSdk({
    project: { id: projectId, name: project },
    services: {
      [SERVICE.location]: {
        getResourceAreaLocation: async () => `${location.origin}/${encodeURIComponent(collection)}/`,
      },
    },
  });
  seeded = data.docs;
  return {
    ...sdk,
    register: host.register,
    getContributionId: () => 'example-publisher.adomap.dev-widget',
    getTeamContext: () => ({ id: '00000000-0000-4000-8000-00000000te00', name: team }),
  };
}

async function seedProfile(host: HostContext): Promise<void> {
  if (params.get('setup') === '0' || !seeded) return;
  const bridge = await loadBridge();
  const s = JSON.stringify(settingsFromHost(host, 'system', location.protocol));
  const detected = JSON.parse(await bridge.detect_profile(s, async () => TOKEN)) as { profile: Profile };
  // Detection leaves blocked states and dependency types to the user; populate them from the scenario unless flags=0.
  // Use a fixed saved_at so all frames share one cache key.
  const p: Profile = { ...detected.profile, origin: { kind: 'edited' } };
  if (params.get('flags') !== '0') {
    const states = new Set(p.types.flatMap((t) => t.states.map((st) => st.name)));
    p.blocked_states = [...states].filter((n) => /block/i.test(n));
    p.dependency_types = p.types.map((t) => t.name).filter((n) => /depend/i.test(n));
  }
  const id = 'dev-profile';
  seeded.set(`${PROFILES_COLLECTION}/${id}`, {
    id,
    __etag: 1,
    format: 2,
    profile: { ...p, id },
    saved_by: 'Dev',
    saved_at: 0,
  });
  seeded.set(`${SETTINGS_COLLECTION}/${SETTINGS_DOC_ID}`, {
    id: SETTINGS_DOC_ID,
    __etag: 1,
    format: 1,
    default_profile_id: id,
    process_defaults: {},
  });
}

async function runFrame(kind: string): Promise<void> {
  const root = document.getElementById('app');
  if (!root) return;
  const cols = Number(params.get('cols') ?? 2);
  const rows = Number(params.get('rows') ?? 1);
  const settings: WidgetSettings = {
    name: kind.startsWith('config') ? 'Settings' : (WIDGET_TITLES[widgetKind(kind) ?? 'summary'] ?? kind),
    size: { columnSpan: cols, rowSpan: rows },
    customSettings: serializeConfig({ team: '', unit }),
  };
  const sdk = sdkFor({ register: () => undefined });
  await seedProfile({
    projectId,
    projectName: project,
    collectionUrl: `${location.origin}/${encodeURIComponent(collection)}/`,
    userName: 'Dev',
    userId: '',
    extensionId: 'example-publisher.adomap',
  });
  if (kind.startsWith('config')) {
    const config = bootWidgetConfig({ sdk, loadBridge, root }, kind === 'config' ? null : 'burndown');
    const context: IWidgetConfigurationContext = {
      notify: async (event, args) => {
        console.info('dev-widgets: configuration event', event, JSON.stringify(args));
        return { getResponse: async () => '' };
      },
    };
    await config.load(settings, context);
    return;
  }
  const k = widgetKind(kind);
  if (!k) return;
  const widget = bootWidget({ sdk, loadBridge, root }, k);
  await widget.load(settings).catch((e: unknown) => console.warn('dev-widgets: load failed', e));
}
