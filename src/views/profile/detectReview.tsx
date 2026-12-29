import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Button,
  Checkbox,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogTitle,
  Text,
} from '@fluentui/react-components';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { ProcessDifference } from '../../domain/processDiff';
import { plural } from '../shared/format';
import { GROUPS, linkName, tick, tickedAtFirst, type Group, type Review, type ReviewLine } from './detectAgain';
import { categoryWords } from './profileEdit';
import { fieldLabel } from './profileSections';

export const NO_CHANGES = 'No changes found in the process.';

const GROUP_TITLES: Record<Group, string> = {
  new: 'New in the process',
  changed: 'Changed in the process',
  conflict: 'Changed here and in the process',
  unknown: 'Not in this profile',
  gone: 'Gone from the process',
  removed: 'Left out earlier',
};

const names = (list: readonly string[]): string => new Intl.ListFormat('en').format(list);

function lineLabel({ differences }: ReviewLine, review: Review): string {
  const d = differences[0];
  if (d.part === 'level') return `Level: ${d.name}`;
  if (d.part === 'type') return `Type: ${d.name}`;
  if (d.part === 'link') return `Link: ${[d.name, d.process ?? ''].map((n) => linkName(review, n)).join(' / ')}`;
  if (d.part === 'field') return `Field: ${fieldLabel(d.name)}`;
  const types = differences.map((x) => x.type ?? '');
  // The other types keep the state as it is.
  const others = review.profile.types.some(
    (t) => ![...types, ...review.profile.hidden_types].includes(t.name) && t.states.some((s) => s.name === d.name),
  );
  const some = others && d.profile !== undefined;
  return `State: ${d.name}${some ? ` (${names(types)})` : ''}`;
}

/** Where a new level goes, and the types that come with it. */
export function levelPlace(d: ProcessDifference, brings: readonly string[], review: Review) {
  const { levels } = review.profile;
  const under = levels[levels.findIndex((l) => l.name === d.below) + 1]?.name;
  const place =
    d.below && under ? `Between ${d.below} and ${under}` : under ? `Above ${under}` : d.below ? `Below ${d.below}` : '';
  const from = (type: string) => levels.find((l) => l.types.includes(type))?.name;
  const types = brings.map((t) => (from(t) ? `${t} (now under ${from(t)})` : t));
  return { place, types: types.length > 0 ? `${types.length === 1 ? 'type' : 'types'} ${names(types)}` : '' };
}

function placeText(d: ProcessDifference, brings: readonly string[], review: Review): string {
  const { place, types } = levelPlace(d, brings, review);
  return types ? `${place ? `${place}. ` : ''}With ${types}.` : place;
}

function whyNot({ blocked, uses = 0, differences: [d] }: ReviewLine, labelOf: (key: string) => string): string | null {
  if (!blocked) return null;
  if (blocked.by === 'items')
    return `${plural(uses, 'loaded item still uses', 'loaded items still use')} it, so it stays in the profile.`;
  if (blocked.by === 'types')
    return `${names(blocked.types)} ${blocked.types.length === 1 ? 'is' : 'are'} still on it, so it stays in the profile.`;
  if (blocked.by === 'line') return `Not possible without ${labelOf(blocked.key)}.`;
  return `The profile already has a level ${d.process ?? ''}. Rename that level first.`;
}

function lineHint(line: ReviewLine, review: Review): string {
  const d = line.differences[0];
  const words = d.part === 'state' ? categoryWords : (s: string) => s;
  const [was, now] = [words(d.profile ?? ''), words(d.process ?? '')];
  if (d.kind === 'gone') {
    const remove = 'Select to remove it from the profile.';
    if (d.part === 'field') return `${was}. ${remove}`;
    return line.uses === 0 ? `No loaded items use it. ${remove}` : remove;
  }
  if (d.kind === 'conflict') return `Profile: ${was}. Process: ${now}. Select to use the process value.`;
  if (d.kind === 'changed') {
    if (d.part === 'state') return `Now counts as ${now} (was ${was}).`;
    if (d.part === 'type') return `Now under level ${now} (was ${was}).`;
    return `Now ${now} (was ${was}).`;
  }
  if (d.part === 'level') return placeText(d, line.brings, review);
  if (d.part === 'type') return `Under level ${d.into ?? now}.`;
  if (d.part === 'state') return `Counts as ${now}. Used by ${names(line.differences.map((x) => x.type ?? ''))}.`;
  return d.part === 'link' ? 'Used for dependency links.' : now;
}

/** A line to select. `ticked` null: it cannot be selected, and the hint says why. */
export function CheckLine(props: {
  label: string;
  hint: string;
  ticked: boolean | null;
  disabled?: boolean;
  onTick: (on: boolean) => void;
  children?: ReactNode;
}) {
  const { label, hint, ticked, disabled = false, onTick } = props;
  const id = useId();
  return (
    <div className="detect-line">
      {ticked === null ? (
        <Text as="p" block>
          {label}
        </Text>
      ) : (
        <Checkbox
          label={label}
          aria-describedby={id}
          disabled={disabled}
          checked={ticked}
          onChange={(_, d) => onTick(d.checked === true)}
        />
      )}
      <Text as="p" block size={200} id={id} className="settings-hint">
        {hint}
      </Text>
      {props.children}
    </div>
  );
}

/** What a line says next to its checkbox. */
export function lineTexts(line: ReviewLine, review: Review): { label: string; hint: string } {
  const labelOf = (key: string): string => {
    const other = review.lines.find((l) => l.key === key);
    return other ? lineLabel(other, review) : '';
  };
  const also = line.needs.length > 0 ? ` Also selects ${names(line.needs.map(labelOf))}.` : '';
  return { label: lineLabel(line, review), hint: whyNot(line, labelOf) ?? `${lineHint(line, review)}${also}` };
}

export interface DetectReviewProps {
  review: Review;
  onBack: () => void;
  onApply: (picked: ReadonlySet<string>) => void;
}

/** The list after a detection for an existing profile. Nothing changes before Apply. */
export function DetectReview({ review, onBack, onApply }: DetectReviewProps) {
  const { lines } = review;
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => tickedAtFirst(lines));
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  const list = (group: Group) =>
    lines
      .filter((l) => l.group === group)
      .map((l) => (
        <CheckLine
          key={l.key}
          {...lineTexts(l, review)}
          ticked={l.blocked ? null : picked.has(l.key)}
          onTick={(on) => setPicked((old) => tick(lines, old, l.key, on))}
        />
      ));
  const left = list('removed');
  const asks = left.length < lines.length;
  const apply = picked.size > 0 ? `Apply ${plural(picked.size, 'change')}` : 'Continue';
  return (
    <DialogBody>
      <DialogTitle ref={title} tabIndex={-1}>
        {asks ? 'Changes found in the process' : 'No changes found in the process'}
      </DialogTitle>
      <DialogContent className="settings-form profile-form">
        <Text>Select the changes to apply. Nothing is saved until you save the profile.</Text>
        {GROUPS.filter((g) => g !== 'removed' && lines.some((l) => l.group === g)).map((g) => (
          <fieldset key={g} className="detect-group">
            <legend>{GROUP_TITLES[g]}</legend>
            {list(g)}
          </fieldset>
        ))}
        {left.length > 0 && (
          <Accordion collapsible>
            <AccordionItem value="removed">
              <AccordionHeader>{`${GROUP_TITLES.removed} (${left.length})`}</AccordionHeader>
              <AccordionPanel>
                <fieldset className="detect-group" aria-label={GROUP_TITLES.removed}>
                  {left}
                </fieldset>
              </AccordionPanel>
            </AccordionItem>
          </Accordion>
        )}
        <span className="sr-only" role="status">
          {apply}
        </span>
      </DialogContent>
      <DialogActions>
        <Button onClick={onBack}>Back</Button>
        <Button appearance="primary" onClick={() => onApply(picked)}>
          {apply}
        </Button>
      </DialogActions>
    </DialogBody>
  );
}
