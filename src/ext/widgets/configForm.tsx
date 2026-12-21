import { Field, FluentProvider, Input, MessageBar, MessageBarBody, Select } from '@fluentui/react-components';
import { useEffect, useState } from 'react';
import '../../styles/fluent.css';
import { useFluentTheme, useThemeVariables } from '../../views/shared/theme';

export interface ConfigFormProps {
  /** The saved team; empty: the dashboard's. */
  team: string;
  /** The project's teams; null when they could not be listed (a text field then). */
  names: string[] | null;
  dashboardTeam: string;
  /** Why the teams could not be listed. */
  failure: string;
  onChange(team: string): void;
  /** Called once drawn and when the content changes size, so the host fits its frame. */
  onShown(): void;
}

/** The configuration page of the three widgets: the team, the dashboard's by default. */
export function ConfigForm({ team, names, dashboardTeam, failure, onChange, onShown }: ConfigFormProps) {
  const { theme, variant } = useFluentTheme('extension');
  useThemeVariables(theme, variant);
  const [value, setValue] = useState(team);
  useEffect(() => {
    onShown();
  }, [onShown, failure]);
  const commit = (next: string): void => {
    setValue(next);
    onChange(next);
  };
  return (
    // The class on a wrapper: Fluent copies the provider's class onto its portal nodes.
    <FluentProvider theme={theme}>
      <div className="aw-config">
        <Field
          label="Team"
          hint="The sprint shown is the team’s current one. Data comes from the profile saved in Boards → adomap."
        >
          {names ? (
            <Select value={value} onChange={(_, d) => commit(d.value)}>
              <option value="">{dashboardTeam ? `Dashboard's team (${dashboardTeam})` : "Dashboard's team"}</option>
              {names.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </Select>
          ) : (
            // Each change is told at once: the host enables its Save on it, and saves what it was last told.
            <Input value={value} placeholder="Dashboard's team" onChange={(_, d) => commit(d.value)} />
          )}
        </Field>
        {failure && (
          <MessageBar intent="error">
            <MessageBarBody>{`The teams could not be listed: ${failure}`}</MessageBarBody>
          </MessageBar>
        )}
      </div>
    </FluentProvider>
  );
}
