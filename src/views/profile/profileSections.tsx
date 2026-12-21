import {
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Badge,
  Button,
  Checkbox,
  Combobox,
  Dropdown,
  Field,
  Input,
  Link,
  Option,
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
  Tag,
  TagGroup,
  Text,
  Textarea,
  Tooltip,
} from '@fluentui/react-components';
import { AddRegular, ArrowDownRegular, ArrowUpRegular } from '@fluentui/react-icons';
import { Fragment, useRef, useState, type ReactElement, type ReactNode } from 'react';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { StateCategory } from '../../api/generated/StateCategory';
import { saveText } from '../shared/exportActions';
import { reasonSuggestions, type Target } from './detectionNotes';
import * as edit from './profileEdit';

/** How a section changes the draft. `live`: a keystroke; the notes panel waits for the change. */
export type Apply = (next: Profile, live?: boolean) => void;
interface SectionProps {
  p: Profile;
  apply: Apply;
}

/** View state kept by the dialog across re-renders and Detect or preset: categories per type. */
export interface EditorUi {
  perType: boolean;
}

/** The accordion item a part of the editor is in. */
export function sectionItem(section: Target['section']): string {
  return section === 'links' || section === 'fields' ? 'advanced' : section;
}

/** A Fluent `Dropdown` over `[value, label]` options. */
function Pick(props: { options: Array<[string, string]>; value: string; label: string; onPick: (v: string) => void }) {
  const shown = props.options.find(([v]) => v === props.value)?.[1] ?? '';
  return (
    <Dropdown
      aria-label={props.label}
      value={shown}
      selectedOptions={[props.value]}
      onOptionSelect={(_, d) => d.optionValue !== undefined && props.onPick(d.optionValue)}
    >
      {props.options.map(([v, l]) => (
        <Option key={v} value={v}>
          {l}
        </Option>
      ))}
    </Dropdown>
  );
}

/** An icon button, named by its tooltip. */
function IconButton(props: { label: string; icon: ReactElement; disabled?: boolean; onClick: () => void }) {
  return (
    <Tooltip content={props.label} relationship="label">
      <Button icon={props.icon} appearance="subtle" disabled={props.disabled} onClick={props.onClick} />
    </Tooltip>
  );
}

/** A section of the editor: an accordion item whose panel carries `data-section` (Review and Set lead there). */
function Section(props: { value: string; title: string; section?: string; children: ReactNode }) {
  return (
    <AccordionItem value={props.value}>
      <AccordionHeader>{props.title}</AccordionHeader>
      <AccordionPanel className="profile-panel" data-section={props.section}>
        {props.children}
      </AccordionPanel>
    </AccordionItem>
  );
}

const Hint = ({ children }: { children: ReactNode }) => (
  <Text size={200} className="settings-hint">
    {children}
  </Text>
);

/** Level names and order, and the types on each level (a type dismissed goes to no level). */
function LevelsSection({ p, apply, onCommit }: SectionProps & { onCommit: () => void }) {
  // A key per level that moves with it: after Move up, the focus stays on the moved level's button.
  // Levels replaced from elsewhere (another count) get positional keys until the next edit here.
  const [ids, setIds] = useState(() => p.levels.map((_, i) => i));
  const nextId = useRef(p.levels.length);
  const keys = ids.length === p.levels.length ? ids : p.levels.map((_, i) => -1 - i);
  const move = (i: number, delta: -1 | 1): void => {
    const next = [...keys];
    const [a, b] = [next[i], next[i + delta]];
    if (a === undefined || b === undefined) return;
    next[i] = b;
    next[i + delta] = a;
    setIds(next);
    apply(edit.moveLevel(p, i, delta));
  };
  return (
    <Section value="levels" section="levels" title="Levels (top-down)">
      <div className="profile-levels">
        {p.levels.map((lv, i) => (
          <div className="profile-level" key={keys[i]}>
            <div className="settings-row">
              <Input
                aria-label={`Name of level ${i + 1}`}
                autoComplete="off"
                value={lv.name}
                onChange={(_, d) => apply(edit.renameLevel(p, i, d.value), true)}
                onBlur={onCommit}
              />
              <IconButton
                label={`Move level ${lv.name} up`}
                icon={<ArrowUpRegular />}
                disabled={i === 0}
                onClick={() => move(i, -1)}
              />
              <IconButton
                label={`Move level ${lv.name} down`}
                icon={<ArrowDownRegular />}
                disabled={i === p.levels.length - 1}
                onClick={() => move(i, 1)}
              />
              <Button
                aria-label={`Remove level ${lv.name}`}
                disabled={lv.types.length > 0}
                title={lv.types.length > 0 ? 'Move its types to another level first.' : ''}
                onClick={() => {
                  setIds(keys.filter((_, k) => k !== i));
                  apply(edit.removeLevel(p, i));
                }}
              >
                Remove
              </Button>
            </div>
            {lv.types.length > 0 && (
              <TagGroup
                size="small"
                aria-label={`Types on level ${lv.name}`}
                onDismiss={(_, d) => apply(edit.moveType(p, String(d.value), null))}
              >
                {lv.types.map((t) => (
                  <Tag key={t} value={t} dismissible dismissIcon={{ 'aria-label': `Remove ${t} from ${lv.name}` }}>
                    {t}
                  </Tag>
                ))}
              </TagGroup>
            )}
          </div>
        ))}
      </div>
      <div className="settings-row">
        <Button
          icon={<AddRegular />}
          onClick={() => {
            setIds([...keys, nextId.current++]);
            apply(edit.addLevel(p));
          }}
        >
          Add level
        </Button>
      </div>
    </Section>
  );
}

function Check(props: { label: string; checked: boolean; on: (v: boolean) => void; column?: Target['column'] }) {
  return (
    <Checkbox
      aria-label={props.label}
      data-col={props.column}
      checked={props.checked}
      onChange={(_, d) => props.on(d.checked === true)}
    />
  );
}

/** Same column widths in the types and states tables, so their columns line up. */
function TableHead({ cols }: { cols: [string, string, string, string] }) {
  return (
    <TableHeader>
      <TableRow>
        <TableHeaderCell>{cols[0]}</TableHeaderCell>
        <TableHeaderCell className="profile-col-pick">{cols[1]}</TableHeaderCell>
        <TableHeaderCell className="profile-col-check">{cols[2]}</TableHeaderCell>
        <TableHeaderCell className="profile-col-check">{cols[3]}</TableHeaderCell>
      </TableRow>
    </TableHeader>
  );
}

function TypesSection({ p, apply }: SectionProps) {
  const levelOpts: Array<[string, string]> = [
    ...p.levels.map((l, i): [string, string] => [String(i), l.name]),
    ['none', 'No level'],
  ];
  return (
    <Section value="types" section="types" title="Types">
      <Hint>
        Detection hides the types the closest preset hides (such as Task), because most maps do not need them. Untick
        Hidden to show a type. External dependency: the type stands for work outside the team.
      </Hint>
      <Table size="small" className="profile-table" aria-label="Types">
        <TableHead cols={['Type', 'Level', 'Hidden', 'External']} />
        <TableBody>
          {p.types.map((t) => {
            const at = p.levels.findIndex((l) => l.types.includes(t.name));
            return (
              <TableRow key={t.name}>
                <TableCell role="rowheader">{t.name}</TableCell>
                <TableCell>
                  <Pick
                    options={levelOpts}
                    value={at < 0 ? 'none' : String(at)}
                    label={`Level of ${t.name}`}
                    onPick={(v) => apply(edit.moveType(p, t.name, v === 'none' ? null : Number(v)))}
                  />
                </TableCell>
                <TableCell>
                  <Check
                    label={`Hide ${t.name}`}
                    checked={p.hidden_types.includes(t.name)}
                    on={(v) => apply(edit.setTypeHidden(p, t.name, v))}
                  />
                </TableCell>
                <TableCell>
                  <Check
                    label={`${t.name} is an external dependency`}
                    checked={p.dependency_types.includes(t.name)}
                    on={(v) => apply(edit.setDependencyType(p, t.name, v))}
                    column="external"
                  />
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </Section>
  );
}

function LinksSection({ p, apply }: SectionProps) {
  return (
    <section className="profile-sub" data-section="links">
      <Text as="h3" weight="semibold">
        Link types
      </Text>
      <Field
        label="Parent"
        orientation="horizontal"
        className="profile-kv"
        hint="Reference names, as on the server. The link on a child that points to its parent."
      >
        <Input
          aria-label="Parent link"
          autoComplete="off"
          value={p.links.parent}
          placeholder="System.LinkTypes.Hierarchy-Reverse"
          onChange={(_, d) => apply(edit.setParentLink(p, d.value), true)}
        />
      </Field>
      <Text as="h4" size={200} weight="semibold">
        Dependencies
      </Text>
      <Hint>Forward on item A to B means A comes before B. Reverse means B comes before A.</Hint>
      <div className="link-grid">
        <Text size={200} className="settings-hint">
          Forward
        </Text>
        <Text size={200} className="settings-hint">
          Reverse
        </Text>
        <span />
        {p.links.dependencies.map((d, i) => (
          <Fragment key={i}>
            <Input
              aria-label={`Forward reference name of link ${i + 1}`}
              autoComplete="off"
              value={d.forward}
              placeholder="System.LinkTypes.Dependency-Forward"
              onChange={(_, v) => apply(edit.setDependencyLink(p, i, 'forward', v.value), true)}
            />
            <Input
              aria-label={`Reverse reference name of link ${i + 1}`}
              autoComplete="off"
              value={d.reverse}
              placeholder="System.LinkTypes.Dependency-Reverse"
              onChange={(_, v) => apply(edit.setDependencyLink(p, i, 'reverse', v.value), true)}
            />
            <Button
              aria-label={`Remove dependency link ${i + 1}`}
              onClick={() => apply(edit.removeDependencyLink(p, i))}
            >
              Remove
            </Button>
          </Fragment>
        ))}
      </div>
      <div className="settings-row">
        <Button icon={<AddRegular />} onClick={() => apply(edit.addDependencyLink(p))}>
          Add dependency link
        </Button>
      </div>
    </section>
  );
}

const categoryOpts = edit.STATE_CATEGORIES.map((c): [string, string] => {
  const label = c.replace('_', ' ');
  return [c, label.charAt(0).toUpperCase() + label.slice(1)];
});

function StatesSection({
  p,
  apply,
  perType,
  onPerType,
}: SectionProps & { perType: boolean; onPerType: (on: boolean) => void }) {
  const allTypes = p.types.length;
  const rows = edit.stateRows(p);
  return (
    <Section value="states" section="states" title="States">
      <Hint>
        Names come from the server. The category decides what counts as not started, in progress, done or removed.
      </Hint>
      <Table size="small" className="profile-table" aria-label="States">
        <TableHead cols={['State', 'Category', 'Hidden', 'Blocked']} />
        <TableBody>
          {rows.map((row) => {
            const mixed = new Set(row.uses.map((u) => u.category)).size > 1;
            // Mixed rows always show their types; "Set categories per type" opens the others too.
            const open = (mixed || perType) && row.uses.length > 1;
            return (
              <Fragment key={row.name}>
                <TableRow>
                  <TableCell role="rowheader">
                    <div className="profile-state">
                      {row.name}
                      {row.uses.length < allTypes && (
                        // Read-only labels: badges, not tags (which are interactive).
                        <span className="profile-types" role="group" aria-label={`Types with ${row.name}`}>
                          {row.uses.map((u) => (
                            <Badge key={u.type} appearance="outline" color="informative" shape="rounded">
                              {u.type}
                            </Badge>
                          ))}
                        </span>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <Pick
                      options={mixed ? [['', 'Mixed'], ...categoryOpts] : categoryOpts}
                      value={mixed ? '' : (row.uses[0]?.category ?? '')}
                      label={`Category of ${row.name}`}
                      onPick={(v) => v !== '' && apply(edit.setCategoryByName(p, row.name, v as StateCategory))}
                    />
                  </TableCell>
                  <TableCell>
                    <Check
                      label={`Hide ${row.name}`}
                      checked={p.hidden_states.includes(row.name)}
                      on={(v) => apply(edit.setStateHidden(p, row.name, v))}
                    />
                  </TableCell>
                  <TableCell>
                    <Check
                      label={`${row.name} means blocked`}
                      checked={p.blocked_states.includes(row.name)}
                      on={(v) => apply(edit.setBlockedState(p, row.name, v))}
                      column="blocked"
                    />
                  </TableCell>
                </TableRow>
                {open &&
                  row.uses.map((u) => (
                    <TableRow className="profile-sub-row" key={`${row.name}/${u.type}`}>
                      <TableCell role="rowheader">{u.type}</TableCell>
                      <TableCell>
                        <Pick
                          options={categoryOpts}
                          value={u.category}
                          label={`Category of ${row.name} in ${u.type}`}
                          onPick={(v) => apply(edit.setStateCategory(p, u.t, u.s, v as StateCategory))}
                        />
                      </TableCell>
                      <TableCell />
                      <TableCell />
                    </TableRow>
                  ))}
              </Fragment>
            );
          })}
        </TableBody>
      </Table>
      {/* Hidden when no state is shared. */}
      {rows.some((r) => r.uses.length > 1) && (
        <div>
          <Link as="button" aria-expanded={perType} onClick={() => onPerType(!perType)}>
            {perType ? 'Same category for all types' : 'Set categories per type'}
          </Link>
        </div>
      )}
    </Section>
  );
}

/** Optional field inputs: key, label, placeholder (an example reference name only). */
const optionalFields: Array<[edit.OptionalField, string, string]> = [
  ['priority', 'Priority', 'Microsoft.VSTS.Common.Priority'],
  ['points', 'Points', 'Microsoft.VSTS.Scheduling.StoryPoints'],
  ['blocked_reason', 'Blocked reason', 'Custom.BlockingReason'],
  ['blocked_flag', 'Blocked flag (Yes/No)', 'Microsoft.VSTS.CMMI.Blocked'],
  ['external_owner', 'External owner', 'Custom.ExternalOwner'],
  ['changed_date', 'Changed date', 'System.ChangedDate'],
  ['state_change_date', 'State change date', 'Microsoft.VSTS.Common.StateChangeDate'],
  ['activated_date', 'Activated date', 'Microsoft.VSTS.Common.ActivatedDate'],
  ['closed_date', 'Closed date', 'Microsoft.VSTS.Common.ClosedDate'],
  ['target_date', 'Target date', 'Microsoft.VSTS.Scheduling.TargetDate'],
  ['backlog_rank', 'Backlog rank', 'Microsoft.VSTS.Common.StackRank'],
  ['area_path', 'Area path', 'System.AreaPath'],
];

/**
 * An optional field's input. `setField` trims, so the input keeps the text as typed while it
 * reads as the field's value, and shows the value when it changed elsewhere (a suggestion picked).
 * With suggestions (the blocked reason), a combobox that offers them and takes any text.
 */
function FieldInput(props: {
  field: edit.OptionalField;
  p: Profile;
  example: string;
  suggestions: readonly string[];
  apply: Apply;
  onCommit: () => void;
}) {
  const value = props.p.fields[props.field] ?? '';
  const [text, setText] = useState(value);
  const shown = text.trim() === value ? text : value;
  const typed = (v: string): void => {
    setText(v);
    props.apply(edit.setField(props.p, props.field, v), true);
  };
  // Left empty on purpose: "Not used", and never filled from the server.
  const placeholder = edit.isDeclined(props.p, props.field) ? 'Not used' : props.example;
  if (props.suggestions.length > 0)
    return (
      <Combobox
        freeform
        autoComplete="off"
        data-field={props.field}
        placeholder={placeholder}
        value={shown}
        selectedOptions={props.suggestions.includes(value) ? [value] : []}
        onChange={(e) => typed(e.target.value)}
        onOptionSelect={(_, d) => {
          if (d.optionText !== undefined) typed(d.optionText);
          props.onCommit();
        }}
        // Once the field is set (on leaving it), its "set by hand" row goes.
        onBlur={props.onCommit}
      >
        {props.suggestions.map((r) => (
          <Option key={r}>{r}</Option>
        ))}
      </Combobox>
    );
  return (
    <Input
      autoComplete="off"
      data-field={props.field}
      placeholder={placeholder}
      value={shown}
      onChange={(_, d) => typed(d.value)}
      // Once the field is set (on leaving it), its "set by hand" row goes.
      onBlur={props.onCommit}
    />
  );
}

function FieldsSection({
  p,
  apply,
  customText,
  onCommit,
}: SectionProps & { customText: readonly string[]; onCommit: () => void }) {
  // The blocked reason offers the project's custom text fields first (none is chosen for the user).
  const suggested = reasonSuggestions(p, customText);
  return (
    <section className="profile-sub" data-section="fields">
      <Text as="h3" weight="semibold">
        Fields
      </Text>
      <Hint>
        Reference names, as on the server. Leave a field empty if the server does not have it or you do not use it: an
        emptied field is not filled from the server.
      </Hint>
      {optionalFields.map(([key, label, example]) => (
        <Field key={key} label={label} orientation="horizontal" className="profile-kv">
          <FieldInput
            field={key}
            p={p}
            example={example}
            suggestions={key === 'blocked_reason' ? suggested : []}
            apply={apply}
            onCommit={onCommit}
          />
        </Field>
      ))}
    </section>
  );
}

export interface EditorProps {
  p: Profile;
  apply: Apply;
  ui: EditorUi;
  setUi: (key: keyof EditorUi, on: boolean) => void;
  customText: readonly string[];
  /** A text field was left: the notes panel takes the draft's keystrokes. */
  onCommit: () => void;
  overlay: ProjectOverlay;
  setOverlay: (next: ProjectOverlay) => void;
  /** The area path was left: a profile without an area path field takes the presets' one. */
  onAreaPathChange: () => void;
  ioText: string;
  setIoText: (text: string) => void;
  onImport: (parsed: ReturnType<typeof edit.parseProfile>) => void;
  note: (kind: 'error' | 'info', text: string) => void;
}

/** The profile's name, above the sections. */
export function ProfileName({ p, apply }: SectionProps) {
  return (
    <Field label="Profile name">
      {/* Focused when the editor replaces the guide (a preset or a detection). */}
      <Input autoFocus value={p.name} onChange={(_, d) => apply(edit.setName(p, d.value), true)} />
    </Field>
  );
}

/** The profile editor's sections: items of the dialog's accordion. */
export function EditorSections(props: EditorProps) {
  const { p, apply, ui, setUi, overlay, setOverlay, note } = props;
  const areaEdited = useRef(false);
  const json = (): string => JSON.stringify(p, null, 2);
  const exportJson = (): void => {
    const text = json();
    props.setIoText(text);
    void navigator.clipboard?.writeText(text).then(
      () => note('info', 'Profile JSON shown below and copied to the clipboard.'),
      () => note('info', 'Profile JSON shown below. Copy it manually.'),
    );
  };
  const importJson = (): void => {
    try {
      props.onImport(edit.parseProfile(props.ioText));
    } catch (e) {
      note('error', e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <>
      <LevelsSection p={p} apply={apply} onCommit={props.onCommit} />
      <TypesSection p={p} apply={apply} />
      <StatesSection p={p} apply={apply} perType={ui.perType} onPerType={(on) => setUi('perType', on)} />
      <Section value="advanced" title="Advanced: link names, field names, area path, WIQL filter">
        <LinksSection p={p} apply={apply} />
        <FieldsSection p={p} apply={apply} customText={props.customText} onCommit={props.onCommit} />
        <Field
          label="Area path"
          hint="Only items under this area path, for this project only. Empty for all. Uses the area path field above."
        >
          <Input
            autoComplete="off"
            value={overlay.area_path}
            placeholder="Project\Team"
            onChange={(_, d) => {
              areaEdited.current = true;
              setOverlay({ ...overlay, area_path: d.value });
            }}
            // As the native `change` event: on leaving the field after an edit.
            onBlur={() => {
              if (!areaEdited.current) return;
              areaEdited.current = false;
              props.onAreaPathChange();
            }}
          />
        </Field>
        <Field
          label="WIQL filter"
          hint="Extra condition joined with AND to the generated WHERE clause, for this project only. Empty for none."
        >
          <Textarea
            rows={3}
            resize="vertical"
            spellCheck={false}
            className="profile-code"
            value={overlay.wiql_filter}
            onChange={(_, d) => setOverlay({ ...overlay, wiql_filter: d.value })}
          />
        </Field>
      </Section>
      <Section value="io" title="Export and import JSON">
        <Textarea
          rows={6}
          resize="vertical"
          spellCheck={false}
          aria-label="Profile JSON"
          className="profile-code"
          value={props.ioText}
          onChange={(_, d) => props.setIoText(d.value)}
        />
        <div className="settings-row">
          <Button onClick={exportJson}>Export JSON</Button>
          <Button
            onClick={() =>
              void saveText('adomap-profile.json', 'application/json', json()).then((r) =>
                note(r.failed ? 'error' : 'info', r.line),
              )
            }
          >
            Download
          </Button>
          <Button onClick={importJson}>Import pasted JSON</Button>
        </div>
      </Section>
    </>
  );
}
