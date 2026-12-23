import { Field, FluentProvider, Input, MessageBar, MessageBarBody, Select } from '@fluentui/react-components';
import { useEffect, useState } from 'react';
import { parseUnit, type BurndownUnit } from '../../domain/pace/unit';
import '../../styles/fluent.css';
import { useFluentTheme, useThemeVariables } from '../../views/shared/theme';

export interface ConfigFormProps {
  team: string;
  names: string[] | null;
  dashboardTeam: string;
  failure: string;
  onChange(team: string): void;
  unit: BurndownUnit | 'auto' | null;
  onUnit(unit: BurndownUnit | undefined): void;
  onShown(): void;
}

export function ConfigForm(props: ConfigFormProps) {
  const { team, names, dashboardTeam, failure, onChange, onUnit, onShown } = props;
  const { theme, variant } = useFluentTheme('extension');
  useThemeVariables(theme, variant);
  const [value, setValue] = useState(team);
  const [unit, setUnit] = useState(props.unit);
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
        <Field label="Team" hint="Uses the team's current sprint and the profile saved in Boards → adomap.">
          {names ? (
            <Select value={value} onChange={(_, d) => commit(d.value)}>
              <option value="">{dashboardTeam ? `Dashboard team (${dashboardTeam})` : 'Dashboard team'}</option>
              {names.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </Select>
          ) : (
            // Each change is told at once: the host enables its Save on it, and saves what it was last told.
            <Input value={value} placeholder="Dashboard team" onChange={(_, d) => commit(d.value)} />
          )}
        </Field>
        {unit && (
          <Field
            label="Unit"
            hint="Automatic (default) follows the team's unit in adomap. Points uses estimates. Count treats each item as 1, estimated or not, and works without a points field."
          >
            <Select
              value={unit}
              onChange={(_, d) => {
                const next = parseUnit(d.value);
                setUnit(next ?? 'auto');
                onUnit(next);
              }}
            >
              <option value="auto">Automatic</option>
              <option value="points">Points</option>
              <option value="count">Count</option>
            </Select>
          </Field>
        )}
        {failure && (
          <MessageBar intent="error">
            <MessageBarBody>{`Could not load teams: ${failure}`}</MessageBarBody>
          </MessageBar>
        )}
      </div>
    </FluentProvider>
  );
}
