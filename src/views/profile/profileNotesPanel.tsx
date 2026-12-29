import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Button,
  Dropdown,
  Field,
  MessageBar,
  MessageBarBody,
  Option,
  Text,
} from '@fluentui/react-components';
import { useId, useState } from 'react';
import type { DetectionNote } from '../../api/generated/DetectionNote';
import type { Profile } from '../../api/generated/Profile';
import {
  noteKind,
  reviewTarget,
  sortNotes,
  summaryLine,
  unsetRows,
  type CustomNames,
  type Target,
  type UnsetRow,
} from './detectionNotes';
import * as edit from './profileEdit';
import type { Apply } from './profileSections';
import { nameList } from './profileTarget';

const MAX_ROW_SUGGESTIONS = 4;

export interface GuideProps {
  presets: Profile[] | null;
  onDetect(): void;
  onLoadPresets(): void;
  onUsePreset(p: Profile | undefined): void;
}

export function Guide({ presets, onDetect, onLoadPresets, onUsePreset }: GuideProps) {
  const [pick, setPick] = useState('0');
  return (
    <div className="settings-form">
      <Text>
        The profile tells adomap which work item types, states and links to use. Start from the server or from a preset.
      </Text>
      <div className="settings-row">
        <Button appearance="primary" onClick={onDetect}>
          Detect process
        </Button>
        <Button onClick={onLoadPresets}>Load preset</Button>
      </div>
      {presets && presets.length === 0 && <Text className="settings-hint">No presets available.</Text>}
      {presets && presets.length > 0 && (
        <>
          <Field label="Preset">
            <Dropdown
              value={presets[Number(pick)]?.name ?? ''}
              selectedOptions={[pick]}
              onOptionSelect={(_, d) => d.optionValue !== undefined && setPick(d.optionValue)}
            >
              {presets.map((p, i) => (
                <Option key={i} value={String(i)}>
                  {p.name}
                </Option>
              ))}
            </Dropdown>
          </Field>
          <div className="settings-row">
            <Button onClick={() => onUsePreset(presets[Number(pick)])}>Use preset</Button>
          </div>
        </>
      )}
    </div>
  );
}

function flash(el: HTMLElement): void {
  el.classList.remove('pn-flash');
  void el.offsetWidth;
  el.classList.add('pn-flash');
  el.addEventListener('animationend', () => el.classList.remove('pn-flash'), { once: true });
}

export function jumpToTarget(body: HTMLElement, t: Target, open: (section: Target['section']) => void): boolean {
  open(t.section);
  const section = body.querySelector<HTMLElement>(`[data-section="${t.section}"]`);
  const input = t.field ? body.querySelector<HTMLElement>(`[data-field="${t.field}"]`) : null;
  // The Fluent control around an input: the input itself may be drawn by it (a checkbox).
  const box = (el: HTMLElement): HTMLElement =>
    el.closest<HTMLElement>('.fui-Input, .fui-Combobox, .fui-Checkbox') ?? el;
  const mark = input ? box(input) : section;
  const column = t.column && section ? [...section.querySelectorAll<HTMLElement>(`input[data-col="${t.column}"]`)] : [];
  if (!mark) return false;
  // A panel that was closed is still growing: there is nothing to scroll to until it has opened.
  const opening = mark.closest('.fui-AccordionPanel')?.getAnimations() ?? [];
  void Promise.allSettled(opening.map((a) => a.finished)).then(() => {
    mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
    flash(mark);
    for (const c of column) flash(box(c));
  });
  (input ?? column[0])?.focus({ preventScroll: true });
  return true;
}

export interface NotesProps {
  p: Profile;
  draft: Profile;
  notes: readonly DetectionNote[];
  closestPreset: string | null;
  customText: readonly string[];
  custom: CustomNames;
  apply: Apply;
  jump: (t: Target) => boolean;
  project: string;
  // Levels that the first detection hid in the project, because the team hides them.
  hiddenLevels: string[];
  openNotes: ReadonlySet<number>;
  onOpenNote: (i: number, open: boolean) => void;
  // Kept by the dialog so the open state survives re-detection.
  details: boolean;
  onDetails: (open: boolean) => void;
}

function Warning({
  n,
  i,
  openNotes,
  onOpenNote,
  jump,
}: {
  n: DetectionNote;
  i: number;
  openNotes: ReadonlySet<number>;
  onOpenNote: NotesProps['onOpenNote'];
  jump: NotesProps['jump'];
}) {
  const open = openNotes.has(i);
  const setOpen = (on: boolean): void => onOpenNote(i, on);
  const [missing, setMissing] = useState(false);
  const id = useId();
  const target = reviewTarget(n);
  const review = (): void => {
    setOpen(target ? true : !open);
    if (target && !jump(target)) setMissing(true);
  };
  return (
    <li className={`pn-row pn-warn${open ? ' open' : ''}`}>
      <span className="pn-text" id={id}>
        {n.message}
      </span>
      <Button
        size="small"
        aria-describedby={id}
        aria-expanded={target ? undefined : open}
        title={missing ? 'That part of the profile is not shown.' : undefined}
        onClick={review}
      >
        Review
      </Button>
    </li>
  );
}

function TodoRow({ r, draft, apply, jump }: { r: UnsetRow } & Pick<NotesProps, 'draft' | 'apply' | 'jump'>) {
  const id = useId();
  const key = r.target.field;
  const column = r.target.column;
  const fields = key ? (r.suggestions ?? []).slice(0, MAX_ROW_SUGGESTIONS) : [];
  const names = column ? (r.picks ?? []).slice(0, MAX_ROW_SUGGESTIONS) : [];
  return (
    <li className="pn-row pn-todo" data-row={r.id}>
      <span className="pn-text" id={id}>
        {r.label}
        {key && fields.length > 0 && (
          <span className="pn-suggest">
            {' Custom text fields: '}
            {fields.map((ref) => (
              <Button key={ref} size="small" onClick={() => apply(edit.setField(draft, key, ref))}>
                {ref}
              </Button>
            ))}
          </span>
        )}
        {column && names.length > 0 && (
          <span className="pn-suggest">
            {column === 'blocked' ? ' Custom states: ' : ' Custom types: '}
            {names.map((n) => (
              <Button
                key={n}
                size="small"
                onClick={() =>
                  apply(
                    column === 'blocked'
                      ? edit.setBlockedState(draft, n, true)
                      : edit.setDependencyType(draft, n, true),
                  )
                }
              >
                {n}
              </Button>
            ))}
          </span>
        )}
      </span>
      <Button size="small" aria-describedby={id} onClick={() => jump(r.target)}>
        Set
      </Button>
    </li>
  );
}

export function NotesPanel(props: NotesProps) {
  const { p } = props;
  const sorted = sortNotes(props.notes);
  const rows = unsetRows(p, props.customText, props.custom);
  return (
    <section className="pn" aria-label="Detection">
      <MessageBar intent="success" layout="multiline">
        <MessageBarBody>{summaryLine(p, props.closestPreset)}</MessageBarBody>
      </MessageBar>
      {props.hiddenLevels.length > 0 && (
        <Text>
          {`The default team of ${props.project} hides ${nameList(props.hiddenLevels, props.hiddenLevels.length)} in Azure DevOps, so adomap hides ${props.hiddenLevels.length === 1 ? 'this level' : 'these levels'} in ${props.project} too. You can change this under Levels.`}
        </Text>
      )}
      {sorted.warnings.length > 0 && (
        <div className="pn-block">
          <Text as="h3" weight="semibold">
            Needs review
          </Text>
          <ul className="pn-list">
            {sorted.warnings.map((n, i) => (
              <Warning
                key={`${i}:${n.message}`}
                n={n}
                i={i}
                openNotes={props.openNotes}
                onOpenNote={props.onOpenNote}
                jump={props.jump}
              />
            ))}
          </ul>
        </div>
      )}
      {rows.length > 0 && (
        <div className="pn-block">
          <Text as="h3" weight="semibold">
            Not detected: set manually
          </Text>
          <ul className="pn-list">
            {rows.map((r) => (
              <TodoRow key={r.id} r={r} draft={props.draft} apply={props.apply} jump={props.jump} />
            ))}
          </ul>
        </div>
      )}
      {sorted.details.length > 0 && (
        <Accordion
          collapsible
          openItems={props.details ? ['details'] : []}
          onToggle={(_, d) => props.onDetails(d.openItems.includes('details'))}
        >
          <AccordionItem value="details">
            <AccordionHeader size="small">{`Detection details (${sorted.details.length})`}</AccordionHeader>
            <AccordionPanel>
              <ul className="pn-details">
                {sorted.details.map((n, i) => (
                  <li key={i} className={noteKind(n) === 'not_detected' ? 'pn-nd' : ''}>
                    {n.message}
                  </li>
                ))}
              </ul>
            </AccordionPanel>
          </AccordionItem>
        </Accordion>
      )}
    </section>
  );
}
