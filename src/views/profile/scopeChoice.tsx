import {
  Button,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogTitle,
  Field,
  MessageBar,
  MessageBarBody,
  Radio,
  RadioGroup,
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
  Text,
} from '@fluentui/react-components';
import { useEffect, useRef } from 'react';
import type { SaveScope } from '../../api/generated/SaveScope';
import type { SettingDifference } from './profileDiff';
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

export interface UseProcessProfileProps {
  project: string;
  differences: SettingDifference[];
  unsaved: boolean;
  busy: boolean;
  error: string | null;
  onKeep: () => void;
  onUse: () => void;
}

/** What a project loses when it goes back to the profile of its process. */
export function UseProcessProfile(props: UseProcessProfileProps) {
  const { project, differences } = props;
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  const stays = 'Its old profile stays saved. Use Load previous version to restore it.';
  return (
    <DialogBody>
      <DialogTitle ref={title} tabIndex={-1}>{`Use the process profile for ${project}?`}</DialogTitle>
      <DialogContent className="settings-form profile-form">
        {props.error && (
          <MessageBar intent="error">
            <MessageBarBody>{props.error}</MessageBarBody>
          </MessageBar>
        )}
        <Text>
          {differences.length > 0
            ? `${project} will lose these differences and follow the process profile. ${stays}`
            : `${project} will follow the process profile. ${stays}`}
          {props.unsaved && ` Your unsaved changes for ${project} will be lost.`}
        </Text>
        {differences.length > 0 && (
          <Table size="small" className="profile-table" aria-label="Differences">
            <TableHeader>
              <TableRow>
                {['Setting', `${project} now`, 'Process'].map((h) => (
                  <TableHeaderCell key={h}>{h}</TableHeaderCell>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {differences.map((d) => (
                <TableRow key={d.what}>
                  <TableCell role="rowheader">{d.what}</TableCell>
                  <TableCell>{d.a}</TableCell>
                  <TableCell>{d.b}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </DialogContent>
      <DialogActions>
        <Button disabledFocusable={props.busy} onClick={props.onKeep}>
          Keep own profile
        </Button>
        <Button appearance="primary" disabledFocusable={props.busy} onClick={props.onUse}>
          Use process profile
        </Button>
      </DialogActions>
    </DialogBody>
  );
}
