import { Field, MessageBar, MessageBarBody, Radio, RadioGroup } from '@fluentui/react-components';
import type { SaveScope } from '../../api/generated/SaveScope';
import type { Target } from './profileTarget';

export interface ScopeChoiceProps {
  targets: Target[];
  scope: SaveScope;
  // A preset or an import is not what a process is, so it cannot become its first profile.
  projectOnly: boolean;
  onPick: (scope: SaveScope) => void;
}

export function ScopeChoice({ targets, scope, projectOnly, onPick }: ScopeChoiceProps) {
  const warning = targets.find((t) => t.scope === scope)?.warning;
  return (
    <>
      <Field label="Edit profile for">
        <RadioGroup value={scope} onChange={(_, d) => onPick(d.value as SaveScope)}>
          {targets.map((t) => {
            const off = projectOnly && t.scope === 'process';
            return (
              <Radio
                key={t.scope}
                value={t.scope}
                disabled={off}
                label={
                  <span className="profile-scope">
                    <span>{t.label}</span>
                    <small>{off ? 'A preset or an import is for one project only.' : t.hint}</small>
                  </span>
                }
              />
            );
          })}
        </RadioGroup>
      </Field>
      {warning && (
        <MessageBar key={warning} intent="warning" layout="multiline">
          <MessageBarBody>{warning}</MessageBarBody>
        </MessageBar>
      )}
    </>
  );
}
