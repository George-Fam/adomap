import {
  Button,
  Caption1,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Dropdown,
  Field,
  makeStyles,
  MessageBar,
  MessageBarBody,
  Option,
  Spinner,
  tokens,
} from '@fluentui/react-components';
import { useEffect, useMemo, useRef, useState } from 'react';
import { errorText } from '../../api/client';
import { exportFileName } from '../../domain/export/files';
import { shareHistory, type HistoryLoad } from '../../domain/pace/share';
import type { ProjectMemory } from '../../state/projectPrefs';
import { today } from '../attention/snooze';
import { pause } from '../overview/afterPaint';
import type { MarkPlace } from '../overview/reading';
import { closesOn } from '../settings/dialog';
import { downloadFile } from '../shared/exportActions';
import { plural } from '../shared/format';
import { notify } from '../shared/toast';
import { parseOverlays } from '../sprint/pace/overlays';
import { reportCharts } from './charts';
import { buildReport, missingParts, withoutPeople, type Report, type ReportInput } from './data';
import type { Paper } from './definition';
import { lettersText } from './fonts';
import { Preview } from './preview';
import { renderOffPage } from './render';

// What is on screen, as it is: reading it is left to this file, so the page loads nothing more at its start.
export interface ReportRequest extends Pick<ReportInput, 'ctx' | 'team' | 'fetchedAt' | 'filters'> {
  memory: ProjectMemory;
  loadHistory: HistoryLoad;
  marks: MarkPlace | undefined;
}

// From here on, a hint on how to make the report shorter.
const LONG = 500;

const PAPERS: Record<Paper, string> = { A4: 'A4', LETTER: 'Letter' };

const useStyles = makeStyles({
  surface: { maxWidth: '860px' },
  columns: {
    display: 'grid',
    gridTemplateColumns: '260px minmax(0, 1fr)',
    gap: tokens.spacingHorizontalXXL,
    '@media (max-width: 640px)': { gridTemplateColumns: 'minmax(0, 1fr)' },
  },
  form: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM },
  muted: { color: tokens.colorNeutralForeground3 },
  preview: { maxWidth: '480px', width: '100%', justifySelf: 'center' },
});

async function load({ memory, loadHistory, marks, ...screen }: ReportRequest): Promise<Report> {
  await pause();
  const loaded = await marks?.store.load(marks.projectId, marks.team);
  return buildReport({
    ...screen,
    workingOnly: memory.pace?.workingOnly ?? false,
    snoozes: memory.snoozes ?? {},
    now: today(),
    history: shareHistory(loadHistory),
    ...(marks && loaded ? { reading: { overlay: marks.overlay, loaded } } : {}),
  });
}

export function ReportDialog({ request, onClose }: { request: ReportRequest; onClose: () => void }) {
  const styles = useStyles();
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [paper, setPaper] = useState<Paper>('A4');
  const [bare, setBare] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let dead = false;
    load(request).then(
      (r) => !dead && setReport(r),
      (e: unknown) => !dead && setError(errorText(e)),
    );
    return () => {
      dead = true;
    };
  }, [request]);
  const data = useMemo(() => report && (bare ? withoutPeople(report.data) : report.data), [report, bare]);
  const letters = useMemo(() => data && lettersText(data), [data]);
  const missing = report?.missing;
  const listed = data?.items.rows.length ?? 0;
  const closed = useRef(false);
  // Also while the file is made: it is then not saved.
  const close = (): void => {
    closed.current = true;
    onClose();
  };

  async function save(): Promise<void> {
    if (!report || !data) return;
    setSaving(true);
    setError(null);
    try {
      await pause();
      const { team, ctx, memory } = request;
      const { makePdf } = await import('./pdf');
      const scope = team ?? 'Whole project';
      const choices = {
        workingOnly: memory.pace?.workingOnly ?? false,
        overlays: parseOverlays(memory.pace?.overlays),
      };
      const charts = await reportCharts(report, scope, choices, renderOffPage);
      const name = exportFileName(ctx.projectName, 'report', new Date(), 'pdf');
      if (closed.current) return;
      const pdf = await makePdf(data, charts, paper);
      if (closed.current) return;
      downloadFile(name, pdf, 'application/pdf');
      notify(`Exported ${name}.`);
      close();
    } catch (e) {
      if (closed.current) return;
      setError(errorText(e));
      setSaving(false);
    }
  }

  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => closesOn(d) && close()}>
      <DialogSurface className={styles.surface}>
        <DialogBody>
          <DialogTitle>Export report</DialogTitle>
          <DialogContent className={styles.columns}>
            <div className={styles.form}>
              <Field label="Paper">
                <Dropdown
                  value={PAPERS[paper]}
                  selectedOptions={[paper]}
                  onOptionSelect={(_, d) => d.optionValue && setPaper(d.optionValue as Paper)}
                >
                  {Object.entries(PAPERS).map(([value, label]) => (
                    <Option key={value} value={value}>
                      {label}
                    </Option>
                  ))}
                </Dropdown>
              </Field>
              <Field hint="Leaves out assignees and external owners. A name typed inside a title or a blocked reason stays.">
                <Checkbox label="Leave out people" checked={bare} onChange={(_, d) => setBare(d.checked === true)} />
              </Field>
              {data && (
                <Caption1 className={styles.muted}>
                  {data.items.note} {`The table lists ${plural(listed, 'card')}.`}{' '}
                  {data.changes ? '' : 'What changed is left out: there is nothing to compare with.'}
                </Caption1>
              )}
              {listed > LONG && (
                <MessageBar intent="info" layout="multiline">
                  <MessageBarBody>
                    The report gets long. A filter, or a higher level in Cards, makes it shorter.
                  </MessageBarBody>
                </MessageBar>
              )}
              {missing && (
                <MessageBar intent="warning" layout="multiline">
                  <MessageBarBody>
                    {`The report is not complete: the history could not be read. It leaves out ${missingParts(missing).join(', ')}. ${missing.why} Close this dialog and open it again to try once more.`}
                  </MessageBarBody>
                </MessageBar>
              )}
              {letters && (
                <MessageBar intent="warning" layout="multiline">
                  <MessageBarBody>{letters}</MessageBarBody>
                </MessageBar>
              )}
              {error && (
                <MessageBar intent="error" layout="multiline">
                  <MessageBarBody>{`Could not make the report: ${error}`}</MessageBarBody>
                </MessageBar>
              )}
            </div>
            <div className={styles.preview}>
              {data ? <Preview data={data} paper={paper} /> : !error && <Spinner label="Preparing page 1…" />}
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="primary" disabled={!data} disabledFocusable={saving} onClick={() => void save()}>
              {saving ? 'Making the PDF…' : 'Save PDF'}
            </Button>
            <Button onClick={close}>Cancel</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
