/**
 * The dashboard's widget contracts. The types come from `azure-devops-extension-api` (types only,
 * `import type`: its runtime modules are not bundled, and its REST clients are forbidden by the lint
 * rule, as their default api-version breaks Azure DevOps Server). The few runtime values the
 * contracts need are here, with the values of that package's `WidgetHelpers` and
 * `WidgetConfigHelpers` (5.282.0).
 */
import type {
  CustomSettings,
  EventArgs,
  IConfigurableWidget,
  IWidgetConfiguration,
  IWidgetConfigurationContext,
  SaveStatus,
  WidgetSettings,
  WidgetStatus,
} from 'azure-devops-extension-api/Dashboard';

export type {
  CustomSettings,
  IConfigurableWidget,
  IWidgetConfiguration,
  IWidgetConfigurationContext,
  SaveStatus,
  WidgetSettings,
  WidgetStatus,
};

/** `WidgetStatusType.Success` (an enum there, which a type-only import cannot read). */
const SUCCESS = 0;

/** `WidgetStatusHelper.Success()`. */
export function widgetSuccess(): Promise<WidgetStatus> {
  return Promise.resolve({ statusType: SUCCESS });
}

/** `WidgetStatusHelper.Failure(message)`: the host shows the message in its error card. */
export function widgetFailure(message: string): Promise<WidgetStatus> {
  return Promise.reject({ message, isRichText: false, isUserVisible: true });
}

/** `WidgetConfigurationSave.Valid(customSettings)`. */
export function saveValid(customSettings: CustomSettings): Promise<SaveStatus> {
  return Promise.resolve({ customSettings, isValid: true });
}

/** `ConfigurationEvent`: the events a configuration notifies to the dashboard. */
export const CONFIGURATION_EVENT = {
  /** The settings changed: the preview is drawn again and Save is enabled. Payload: the custom settings. */
  change: 'ms.vss-dashboards-web.configurationChange',
  /** The configuration could not load. Payload: the message shown above it. */
  error: 'ms.vss-dashboards-web.configurationError',
} as const;

/** `ConfigurationEvent.Args(payload)`. */
export function eventArgs<T>(data: T): EventArgs<T> {
  return { data };
}
