import { Fragment, type ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { StateCategory } from '../../api/generated/StateCategory';
import { uid } from '../shared/dom';
import { saveText } from '../shared/exportActions';
import { Button, Select } from '../shared/preact';
import { reasonSuggestions, type Target } from './detectionNotes';
import * as edit from './profileEdit';

/** How a section changes the draft. `live`: a keystroke; the notes panel waits for the change. */
export type Apply = (next: Profile, live?: boolean) => void;
interface SectionProps {
  p: Profile;
  apply: Apply;
}

/** View state kept by the dialog across re-renders and Detect or preset: folds, categories per type. */
export interface EditorUi {
  advanced: boolean;
  io: boolean;
  perType: boolean;
}

/** A text input that edits on every keystroke. */
function TextInput(props: {
  label?: string;
  value: string;
  onInput: (v: string) => void;
  placeholder?: string;
  id?: string;
  onChange?: () => void;
}) {
  return (
    <input
      type="text"
      autocomplete="off"
      id={props.id}
      aria-label={props.label}
      placeholder={props.placeholder ?? ''}
      value={props.value}
      onInput={(e) => props.onInput(e.currentTarget.value)}
      onChange={props.onChange}
    />
  );
}

/** A label and its control on one grid row, the label tied to the control by id. */
function KvRow({ label, children }: { label: string; children: (id: string) => ComponentChildren }) {
  const [id] = useState(() => uid('kv'));
  return (
    <>
      <label for={id}>{label}</label>
      {children(id)}
    </>
  );
}

/** A folded section; `open` and `onToggle` keep its state in the dialog (Review opens Advanced). */
export function Fold(props: {
  fold: string;
  title: string;
  open: boolean;
  onToggle: (open: boolean) => void;
  children: ComponentChildren;
}) {
  return (
    <details
      class="group"
      data-fold={props.fold}
      open={props.open}
      onToggle={(e) => props.onToggle(e.currentTarget.open)}
    >
      <summary>{props.title}</summary>
      {props.children}
    </details>
  );
}

/** Level names and order. Which type sits on which level is set in the types table. */
function LevelsSection({ p, apply, onCommit }: SectionProps & { onCommit: () => void }) {
  return (
    <section class="group" data-section="levels">
      <h3>Levels (top-down)</h3>
      <div class="levels">
        {p.levels.map((lv, i) => (
          <div class="row" key={i}>
            <TextInput
              label={`Name of level ${i + 1}`}
              value={lv.name}
              onInput={(v) => apply(edit.renameLevel(p, i, v), true)}
              onChange={onCommit}
            />
            <Button
              label={`Move level ${lv.name} up`}
              disabled={i === 0}
              onClick={() => apply(edit.moveLevel(p, i, -1))}
            >
              ↑
            </Button>
            <Button
              label={`Move level ${lv.name} down`}
              disabled={i === p.levels.length - 1}
              onClick={() => apply(edit.moveLevel(p, i, 1))}
            >
              ↓
            </Button>
            <Button
              label={`Remove level ${lv.name}`}
              disabled={lv.types.length > 0}
              title={lv.types.length > 0 ? 'Move its types to another level first.' : ''}
              onClick={() => apply(edit.removeLevel(p, i))}
            >
              Remove
            </Button>
          </div>
        ))}
      </div>
      <Button onClick={() => apply(edit.addLevel(p))}>Add level</Button>
    </section>
  );
}

function Check(props: { label: string; checked: boolean; on: (v: boolean) => void; column?: Target['column'] }) {
  return (
    <input
      type="checkbox"
      aria-label={props.label}
      data-col={props.column}
      checked={props.checked}
      onChange={(e) => props.on(e.currentTarget.checked)}
    />
  );
}

/** Same column widths in the types and states tables, so their columns line up. */
const Cols = () => (
  <colgroup>
    <col />
    <col class="col-pick" />
    <col class="col-check" />
    <col class="col-check" />
  </colgroup>
);

function TableHead({ cols }: { cols: [string, string, string, string] }) {
  return (
    <thead>
      <tr>
        <th scope="col">{cols[0]}</th>
        <th scope="col">{cols[1]}</th>
        <th scope="col" class="c">
          {cols[2]}
        </th>
        <th scope="col" class="c">
          {cols[3]}
        </th>
      </tr>
    </thead>
  );
}

function TypesSection({ p, apply }: SectionProps) {
  const levelOpts: Array<[string, string]> = [
    ...p.levels.map((l, i): [string, string] => [String(i), l.name]),
    ['none', 'No level'],
  ];
  return (
    <section class="group" data-section="types">
      <h3>Types</h3>
      <p class="hint">
        Detection hides the types the closest preset hides (such as Task), because most maps do not need them. Untick
        Hidden to show a type. External dependency: the type stands for work outside the team.
      </p>
      <table class="ptable">
        <Cols />
        <TableHead cols={['Type', 'Level', 'Hidden', 'External']} />
        <tbody>
          {p.types.map((t) => {
            const at = p.levels.findIndex((l) => l.types.includes(t.name));
            return (
              <tr key={t.name}>
                <th scope="row">{t.name}</th>
                <td>
                  <Select
                    options={levelOpts}
                    value={at < 0 ? 'none' : String(at)}
                    label={`Level of ${t.name}`}
                    onChange={(v) => apply(edit.moveType(p, t.name, v === 'none' ? null : Number(v)))}
                  />
                </td>
                <td class="c">
                  <Check
                    label={`Hide ${t.name}`}
                    checked={p.hidden_types.includes(t.name)}
                    on={(v) => apply(edit.setTypeHidden(p, t.name, v))}
                  />
                </td>
                <td class="c">
                  <Check
                    label={`${t.name} is an external dependency`}
                    checked={p.dependency_types.includes(t.name)}
                    on={(v) => apply(edit.setDependencyType(p, t.name, v))}
                    column="external"
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

function LinksSection({ p, apply }: SectionProps) {
  return (
    <section class="group" data-section="links">
      <h3>Link types</h3>
      <p class="hint">Reference names, as on the server.</p>
      <div class="kv">
        <KvRow label="Parent">
          {(id) => (
            <TextInput
              id={id}
              label="Parent link"
              value={p.links.parent}
              onInput={(v) => apply(edit.setParentLink(p, v), true)}
              placeholder="System.LinkTypes.Hierarchy-Reverse"
            />
          )}
        </KvRow>
      </div>
      <p class="hint">The link on a child that points to its parent.</p>
      <h4>Dependencies</h4>
      <p class="hint">Forward on item A to B means A comes before B. Reverse means B comes before A.</p>
      <div class="link-grid">
        <span class="col-head">Forward</span>
        <span class="col-head">Reverse</span>
        <span />
        {p.links.dependencies.map((d, i) => (
          <Fragment key={i}>
            <TextInput
              label={`Forward reference name of link ${i + 1}`}
              value={d.forward}
              onInput={(v) => apply(edit.setDependencyLink(p, i, 'forward', v), true)}
              placeholder="System.LinkTypes.Dependency-Forward"
            />
            <TextInput
              label={`Reverse reference name of link ${i + 1}`}
              value={d.reverse}
              onInput={(v) => apply(edit.setDependencyLink(p, i, 'reverse', v), true)}
              placeholder="System.LinkTypes.Dependency-Reverse"
            />
            <Button label={`Remove dependency link ${i + 1}`} onClick={() => apply(edit.removeDependencyLink(p, i))}>
              Remove
            </Button>
          </Fragment>
        ))}
      </div>
      <div class="row">
        <Button onClick={() => apply(edit.addDependencyLink(p))}>Add dependency link</Button>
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
    <section class="group" data-section="states">
      <h3>States</h3>
      <p class="hint">
        Names come from the server. The category decides what counts as not started, in progress, done or removed.
      </p>
      <table class="ptable">
        <Cols />
        <TableHead cols={['State', 'Category', 'Hidden', 'Blocked']} />
        <tbody>
          {rows.map((row) => {
            const mixed = new Set(row.uses.map((u) => u.category)).size > 1;
            // Mixed rows always show their types; "Set categories per type" opens the others too.
            const open = (mixed || perType) && row.uses.length > 1;
            return (
              <Fragment key={row.name}>
                <tr>
                  <th scope="row">
                    {row.name}
                    {row.uses.length < allTypes && (
                      <span class="muted">{` (${row.uses.map((u) => u.type).join(', ')})`}</span>
                    )}
                  </th>
                  <td>
                    <Select
                      options={mixed ? [['', 'Mixed'], ...categoryOpts] : categoryOpts}
                      value={mixed ? '' : (row.uses[0]?.category ?? '')}
                      label={`Category of ${row.name}`}
                      onChange={(v) => v !== '' && apply(edit.setCategoryByName(p, row.name, v as StateCategory))}
                    />
                  </td>
                  <td class="c">
                    <Check
                      label={`Hide ${row.name}`}
                      checked={p.hidden_states.includes(row.name)}
                      on={(v) => apply(edit.setStateHidden(p, row.name, v))}
                    />
                  </td>
                  <td class="c">
                    <Check
                      label={`${row.name} means blocked`}
                      checked={p.blocked_states.includes(row.name)}
                      on={(v) => apply(edit.setBlockedState(p, row.name, v))}
                      column="blocked"
                    />
                  </td>
                </tr>
                {open &&
                  row.uses.map((u) => (
                    <tr class="sub" key={`${row.name}/${u.type}`}>
                      <th scope="row">{u.type}</th>
                      <td>
                        <Select
                          options={categoryOpts}
                          value={u.category}
                          label={`Category of ${row.name} in ${u.type}`}
                          onChange={(v) => apply(edit.setStateCategory(p, u.t, u.s, v as StateCategory))}
                        />
                      </td>
                      <td />
                      <td />
                    </tr>
                  ))}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      {/* Hidden when no state is shared. */}
      {rows.some((r) => r.uses.length > 1) && (
        <button type="button" class="link" aria-expanded={perType} onClick={() => onPerType(!perType)}>
          {perType ? 'Same category for all types' : 'Set categories per type'}
        </button>
      )}
    </section>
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
 */
function FieldInput(props: {
  id: string;
  field: edit.OptionalField;
  p: Profile;
  example: string;
  list?: string;
  apply: Apply;
  onCommit: () => void;
}) {
  const value = props.p.fields[props.field] ?? '';
  const [text, setText] = useState(value);
  return (
    <input
      type="text"
      autocomplete="off"
      id={props.id}
      // Left empty on purpose: "Not used", and never filled from the server.
      placeholder={edit.isDeclined(props.p, props.field) ? 'Not used' : props.example}
      data-field={props.field}
      list={props.list}
      value={text.trim() === value ? text : value}
      onInput={(e) => {
        setText(e.currentTarget.value);
        props.apply(edit.setField(props.p, props.field, e.currentTarget.value), true);
      }}
      // Once the field is set (on leaving it), its "set by hand" row goes.
      onChange={props.onCommit}
    />
  );
}

function FieldsSection({
  p,
  apply,
  customText,
  onCommit,
}: SectionProps & { customText: readonly string[]; onCommit: () => void }) {
  const [listId] = useState(() => uid('fl'));
  // The blocked reason offers the project's custom text fields first (none is chosen for the user).
  const suggested = reasonSuggestions(p, customText);
  return (
    <section class="group" data-section="fields">
      <h3>Fields</h3>
      <p class="hint">
        Reference names, as on the server. Leave a field empty if the server does not have it or you do not use it: an
        emptied field is not filled from the server.
      </p>
      <div class="kv">
        {optionalFields.map(([key, label, example]) => (
          <KvRow key={key} label={label}>
            {(id) => (
              <FieldInput
                id={id}
                field={key}
                p={p}
                example={example}
                list={key === 'blocked_reason' && suggested.length > 0 ? listId : undefined}
                apply={apply}
                onCommit={onCommit}
              />
            )}
          </KvRow>
        ))}
      </div>
      {suggested.length > 0 && (
        <datalist id={listId}>
          {suggested.map((r) => (
            <option key={r} value={r} />
          ))}
        </datalist>
      )}
    </section>
  );
}

/** A text area section of the project's overlay (area path, WIQL filter). */
function OverlaySection(props: { title: string; hint: string; children: ComponentChildren }) {
  return (
    <section class="group">
      <h3>{props.title}</h3>
      <p class="hint">{props.hint}</p>
      {props.children}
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

/** The profile editor form sections. */
export function EditorSections(props: EditorProps) {
  const { p, apply, ui, setUi, overlay, setOverlay, note } = props;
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
      <div class="field">
        <KvRow label="Profile name">
          {(id) => (
            <input
              type="text"
              id={id}
              value={p.name}
              onInput={(e) => apply(edit.setName(p, e.currentTarget.value), true)}
            />
          )}
        </KvRow>
      </div>
      <LevelsSection p={p} apply={apply} onCommit={props.onCommit} />
      <TypesSection p={p} apply={apply} />
      <StatesSection p={p} apply={apply} perType={ui.perType} onPerType={(on) => setUi('perType', on)} />
      <Fold
        fold="advanced"
        title="Advanced: link names, field names, area path, WIQL filter"
        open={ui.advanced}
        onToggle={(open) => setUi('advanced', open)}
      >
        <LinksSection p={p} apply={apply} />
        <FieldsSection p={p} apply={apply} customText={props.customText} onCommit={props.onCommit} />
        <OverlaySection
          title="Area path"
          hint="Only items under this area path, for this project only. Empty for all. Uses the area path field above."
        >
          <TextInput
            label="Area path"
            value={overlay.area_path}
            onInput={(v) => setOverlay({ ...overlay, area_path: v })}
            placeholder="Project\Team"
            onChange={props.onAreaPathChange}
          />
        </OverlaySection>
        <OverlaySection
          title="WIQL filter"
          hint="Extra condition joined with AND to the generated WHERE clause, for this project only. Empty for none."
        >
          <textarea
            rows={3}
            spellcheck={false}
            aria-label="WIQL filter"
            value={overlay.wiql_filter}
            onInput={(e) => setOverlay({ ...overlay, wiql_filter: e.currentTarget.value })}
          />
        </OverlaySection>
      </Fold>
      <Fold fold="io" title="Export and import JSON" open={ui.io} onToggle={(open) => setUi('io', open)}>
        <section class="stack">
          <textarea
            rows={6}
            spellcheck={false}
            aria-label="Profile JSON"
            value={props.ioText}
            onInput={(e) => props.setIoText(e.currentTarget.value)}
          />
          <div class="row">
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
        </section>
      </Fold>
    </>
  );
}
