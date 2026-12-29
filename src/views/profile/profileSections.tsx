import {
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Button,
  Checkbox,
  Combobox,
  Dropdown,
  Field,
  Input,
  Link,
  Option,
  Popover,
  PopoverSurface,
  PopoverTrigger,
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
import { AddRegular, ArrowDownRegular, ArrowUpRegular, DeleteRegular } from '@fluentui/react-icons';
import { Fragment, useId, useRef, useState, type ReactElement, type ReactNode } from 'react';
import type { Level } from '../../api/generated/Level';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { StateCategory } from '../../api/generated/StateCategory';
import { hideInProject } from '../../domain/projectView';
import { saveText } from '../shared/exportActions';
import { plural } from '../shared/format';
import { reasonSuggestions, type Target } from './detectionNotes';
import * as edit from './profileEdit';
import { lastShown, levelView } from './projectLevels';

export type Apply = (next: Profile, live?: boolean) => void;
interface SectionProps {
  p: Profile;
  apply: Apply;
}

// Lifted to the dialog so the per-type view survives Detect and preset changes.
export interface EditorUi {
  perType: boolean;
}

export function sectionItem(section: Target['section']): string {
  return section === 'links' || section === 'fields' ? 'advanced' : section;
}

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

// With `blocked` (why it cannot be used) the button stays focusable, so the keyboard reaches the reason.
function IconButton(props: {
  label: string;
  icon: ReactElement;
  disabled?: boolean;
  blocked?: string;
  onClick: () => void;
}) {
  return (
    <Tooltip content={props.blocked ?? props.label} relationship={props.blocked ? 'description' : 'label'}>
      <Button
        aria-label={props.label}
        icon={props.icon}
        appearance="subtle"
        disabled={props.disabled}
        disabledFocusable={!!props.blocked}
        onClick={props.onClick}
      />
    </Tooltip>
  );
}

// Review and Set scroll to sections by querying data-section.
function Section(props: { value: string; title: string; summary?: string; section?: string; children: ReactNode }) {
  return (
    <AccordionItem value={props.value}>
      <AccordionHeader>
        <span>
          {props.title}
          {props.summary && (
            <>
              {' '}
              <span className="profile-summary">{props.summary}</span>
            </>
          )}
        </span>
      </AccordionHeader>
      <AccordionPanel className="profile-panel" data-section={props.section}>
        {props.children}
      </AccordionPanel>
    </AccordionItem>
  );
}

// "8 states, 2 hidden, 1 blocked": counts of zero are left out.
function summary(total: string, extra: Array<[number, string]>): string {
  return [total, ...extra.filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`)].join(', ');
}

const Hint = ({ children }: { children: ReactNode }) => (
  <Text size={200} className="settings-hint">
    {children}
  </Text>
);

interface ProjectSettings {
  // The name of the project.
  project: string;
  overlay: ProjectOverlay;
  setOverlay: (next: ProjectOverlay) => void;
  // False: the project keeps another profile than the one in the dialog, which can show other levels.
  used: boolean;
}

// A setting of the project, like the area path: it changes no profile.
function HideLevel({ level, p, project, overlay, setOverlay, used }: { level: Level; p: Profile } & ProjectSettings) {
  const id = useId();
  if (level.types.length === 0) return null;
  const view = levelView(level, p, overlay);
  if (view === 'profile') return <Hint>All types on this level are hidden under Types.</Hint>;
  const last = used && view === 'shown' && lastShown(p, overlay) === level;
  const here = level.types.filter((t) => overlay.hidden_types.includes(t));
  const text = {
    hidden: `Hidden in ${project}. Other projects are not affected.`,
    some: `Hidden in ${project}: ${here.join(', ')}.`,
    shown: last ? `${project} must show at least one level.` : '',
  }[view];
  return (
    <div className="settings-row">
      <Checkbox
        label={`Hide in ${project}`}
        aria-label={`Hide in ${project}: level ${level.name}`}
        aria-describedby={text ? id : undefined}
        disabled={last}
        checked={view === 'some' ? 'mixed' : view === 'hidden'}
        onChange={() => setOverlay(hideInProject(overlay, level.types, view === 'shown'))}
      />
      {text && (
        <Text id={id} size={200} className="settings-hint">
          {text}
        </Text>
      )}
    </div>
  );
}

function LevelsSection({ p, apply, onCommit, ...settings }: SectionProps & ProjectSettings & { onCommit: () => void }) {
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
  const hidden = p.levels.filter((l) => levelView(l, p, settings.overlay) === 'hidden').length;
  return (
    <Section
      value="levels"
      section="levels"
      title="Levels (top-down)"
      summary={summary(plural(p.levels.length, 'level'), [[hidden, `hidden in ${settings.project}`]])}
    >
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
              <IconButton
                label={`Remove level ${lv.name}`}
                icon={<DeleteRegular />}
                blocked={lv.types.length > 0 ? 'Move its types to another level first.' : undefined}
                onClick={() => {
                  setIds(keys.filter((_, k) => k !== i));
                  apply(edit.removeLevel(p, i));
                }}
              />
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
            <HideLevel level={lv} p={p} {...settings} />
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

// Same column widths in the types and states tables, so their columns line up.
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
  const hidden = p.types.filter((t) => p.hidden_types.includes(t.name)).length;
  return (
    <Section
      value="types"
      section="types"
      title="Types"
      summary={summary(plural(p.types.length, 'type'), [[hidden, 'hidden']])}
    >
      <Hint>
        Detection hides the same types as the closest preset, since most maps do not need them. Clear Hidden to show a
        type. Mark a type as External if it represents work outside the team.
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
        hint="Server reference name for the link from a child item to its parent."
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
  const label = edit.categoryWords(c);
  return [c, label.charAt(0).toUpperCase() + label.slice(1)];
});

function StateTypes({ state, types }: { state: string; types: string[] }) {
  const [open, setOpen] = useState(false);
  const count = plural(types.length, 'type');
  return (
    <Popover inline withArrow open={open} onOpenChange={(_, d) => setOpen(d.open)}>
      <PopoverTrigger disableButtonEnhancement>
        <Button size="small" aria-label={`${count} using ${state}`} onBlur={() => setOpen(false)}>
          {count}
        </Button>
      </PopoverTrigger>
      <PopoverSurface aria-label={`Types using ${state}`}>
        <ul className="profile-types">
          {types.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ul>
      </PopoverSurface>
    </Popover>
  );
}

function StatesSection({
  p,
  apply,
  perType,
  onPerType,
}: SectionProps & { perType: boolean; onPerType: (on: boolean) => void }) {
  const allTypes = p.types.length;
  const rows = edit.stateRows(p);
  const count = (names: readonly string[]): number => rows.filter((r) => names.includes(r.name)).length;
  return (
    <Section
      value="states"
      section="states"
      title="States"
      summary={summary(plural(rows.length, 'state'), [
        [count(p.hidden_states), 'hidden'],
        [count(p.blocked_states), 'blocked'],
      ])}
    >
      <Hint>
        Names come from the server. The category decides what counts as not started, in progress, done or removed.
      </Hint>
      <Table size="small" className="profile-table" aria-label="States">
        <TableHead cols={['State', 'Category', 'Hidden', 'Blocked']} />
        <TableBody>
          {rows.map((row) => {
            const mixed = new Set(row.uses.map((u) => u.category)).size > 1;
            const open = (mixed || perType) && row.uses.length > 1;
            return (
              <Fragment key={row.name}>
                <TableRow>
                  <TableCell role="rowheader">
                    <div className="profile-state">
                      {row.name}
                      {row.uses.length < allTypes && (
                        <StateTypes state={row.name} types={row.uses.map((u) => u.type)} />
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

export const optionalFields: Array<[edit.OptionalField, string, string]> = [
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

export const fieldLabel = (key: string): string => optionalFields.find(([k]) => k === key)?.[1] ?? key;

// Keep raw typed text while it trims to the stored value, so trailing spaces are not eaten mid-typing.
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
  const suggested = reasonSuggestions(p, customText);
  return (
    <section className="profile-sub" data-section="fields">
      <Text as="h3" weight="semibold">
        Fields
      </Text>
      <Hint>
        Server reference names. Leave a field empty if the server does not have it or you do not use it. Cleared fields
        are not filled in again during detection.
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

export interface EditorProps extends ProjectSettings {
  p: Profile;
  apply: Apply;
  ui: EditorUi;
  setUi: (key: keyof EditorUi, on: boolean) => void;
  customText: readonly string[];
  onCommit: () => void;
  onAreaPathChange: () => void;
  ioText: string;
  setIoText: (text: string) => void;
  onImport: (parsed: ReturnType<typeof edit.parseProfile>) => void;
  note: (kind: 'error' | 'info', text: string) => void;
}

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
      <LevelsSection
        p={p}
        apply={apply}
        onCommit={props.onCommit}
        project={props.project}
        overlay={overlay}
        setOverlay={setOverlay}
        used={props.used}
      />
      <TypesSection p={p} apply={apply} />
      <StatesSection p={p} apply={apply} perType={ui.perType} onPerType={(on) => setUi('perType', on)} />
      <Section value="advanced" title="Advanced: link names, field names, area path, WIQL filter">
        <LinksSection p={p} apply={apply} />
        <FieldsSection p={p} apply={apply} customText={props.customText} onCommit={props.onCommit} />
        <Field
          label="Area path"
          hint="Limit to items under this area path (this project only). Leave empty for all items. Uses the area path field above."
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
          hint="Extra condition joined with AND to the WHERE clause (this project only). Leave empty for none."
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
