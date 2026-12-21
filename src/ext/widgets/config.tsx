import { StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { TeamInfo } from '../../api/generated/TeamInfo';
import { createExtClient } from '../extClient';
import { failureText, start, CONFIG_CONTRIBUTION, type WidgetBootOptions } from './boot';
import {
  CONFIGURATION_EVENT,
  eventArgs,
  saveValid,
  widgetFailure,
  widgetSuccess,
  type IWidgetConfiguration,
  type IWidgetConfigurationContext,
  type WidgetSettings,
} from './contracts';
import { ConfigForm } from './configForm';
import { parseConfig, serializeConfig, type WidgetConfig } from './settings';

/** The project's team names, sorted, with `saved` kept in the list. */
function teamNames(teams: TeamInfo[], saved: string): string[] {
  const names = teams.map((t) => t.name).sort((a, b) => a.localeCompare(b));
  if (saved && !names.includes(saved)) names.unshift(saved);
  return names;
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
  let page: Root | null = null;
  let shown = 0;
  let generation = 0;

  const notify = (): void => {
    void context?.notify(CONFIGURATION_EVENT.change, eventArgs(serializeConfig(config))).catch(() => undefined);
  };

  async function draw(settings: WidgetSettings): Promise<void> {
    const mine = ++generation;
    config = parseConfig(settings.customSettings);
    const ready = await started;
    // A newer load started meanwhile: it draws with its own settings.
    if (mine !== generation) return;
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
    if (mine !== generation) return;
    // A saved team that no longer exists stays listed, so saving again does not change it silently.
    const names = teams && teamNames(teams, config.team);
    page ??= createRoot(root);
    page.render(
      <StrictMode>
        <ConfigForm
          key={++shown}
          team={config.team}
          names={names}
          dashboardTeam={dashboardTeam}
          failure={failure}
          onChange={(team) => {
            config = { team: team.trim() };
            notify();
          }}
          onShown={() => sdk.resize?.()}
        />
      </StrictMode>,
    );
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
