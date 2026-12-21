// Type-only import from azure-devops-extension-api so its runtime REST clients (whose default
// api-version breaks Azure DevOps Server) are never bundled; runtime constants below mirror v5.282.0.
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

// WidgetStatusType.Success (inlined because import type cannot read enum values).
const SUCCESS = 0;

export function widgetSuccess(): Promise<WidgetStatus> {
  return Promise.resolve({ statusType: SUCCESS });
}

// Host displays the rejected message directly in the widget error card.
export function widgetFailure(message: string): Promise<WidgetStatus> {
  return Promise.reject({ message, isRichText: false, isUserVisible: true });
}

export function saveValid(customSettings: CustomSettings): Promise<SaveStatus> {
  return Promise.resolve({ customSettings, isValid: true });
}

export const CONFIGURATION_EVENT = {
  change: 'ms.vss-dashboards-web.configurationChange',
  error: 'ms.vss-dashboards-web.configurationError',
} as const;

export function eventArgs<T>(data: T): EventArgs<T> {
  return { data };
}
