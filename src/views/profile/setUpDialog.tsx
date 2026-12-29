import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Dropdown,
  Field,
  MessageBar,
  MessageBarBody,
  Option,
  Radio,
  RadioGroup,
  Spinner,
} from '@fluentui/react-components';
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Store } from '../../state/store';
import '../../styles/profile.css';
import { useAppState } from '../app/hooks';
import { plural } from '../shared/format';
import { closesOn } from '../settings/dialog';
import { profileDifferences } from './profileDiff';
import { copyFor, setUpQuestion, setUpState, withAnswer, type SetUp } from './setUp';

type Choice = 'process' | 'copy';

export interface SetUpProps {
  store: Store;
  question: SetUp;
  // Closed without an answer: the question stays open for others.
  onLater: () => void;
  // Answered, or there is nothing to ask any more.
  onDone: () => void;
  onClose: () => void;
}

export function SetUpDialog({ store, question, onLater, onDone, onClose }: SetUpProps) {
  const snap = useAppState((s) => s.snapshot);
  const busy = useAppState((s) => s.busy);
  const [failed, setFailed] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const now = useMemo(() => setUpQuestion(snap), [snap]);
  const [q, setQ] = useState(question);
  // The dialog stays with its project and process.
  if (now && now !== q && now.projectId === q.projectId && now.processId === q.processId) setQ(now);
  const [choice, setChoice] = useState<Choice>('process');
  const [from, setFrom] = useState('');
  const [saving, setSaving] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  // The button that had the focus can be gone after its own action.
  useLayoutEffect(() => {
    if (document.activeElement === null || document.activeElement === document.body) title.current?.focus();
  });
  useEffect(() => void store.learnProcessName(), [store]);
  // A save answers the question before the dialog closes.
  const state = saving ? 'open' : setUpState(snap, q);
  const answered = state === 'answered' && tried;
  // Before a choice there is nothing to explain.
  const over = state !== 'open' && !answered;
  const leave = useEffectEvent(() => {
    onClose();
    onDone();
  });
  useEffect(() => {
    if (over) leave();
  }, [over]);
  if (over) return null;

  const source = q.sources.find((s) => s.id === from) ?? q.sources[0];
  const differs = source ? profileDifferences(source.profile, q.processProfile).length : 0;

  const later = (): void => {
    store.clearError();
    onClose();
    if (answered) onDone();
    else onLater();
  };

  async function answer(): Promise<void> {
    const settings = store.get().snapshot?.settings;
    if (!source || !settings || saving || store.get().busy) return;
    setSaving(true);
    setTried(true);
    setFailed(null);
    const ok = await (choice === 'copy'
      ? store.saveProfile(copyFor(q, source), 'project')
      : store.saveSettings({ settings: withAnswer(settings, q.projectId), token: '' }));
    if (!ok) {
      setFailed(store.get().error?.message ?? null);
      store.clearError();
      // Somebody else can have answered. A refused profile was read again already.
      if (choice === 'process') await store.load();
      setSaving(false);
      return;
    }
    onClose();
    onDone();
  }

  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => closesOn(d, saving) && later()}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle ref={title} tabIndex={-1}>{`Set up ${q.project}`}</DialogTitle>
          <DialogContent className="settings-form">
            {(failed || answered) && !saving && (
              // Fluent announces a message when it appears, so another text is another message.
              <MessageBar key={answered ? '' : failed} intent="error" layout="multiline">
                <MessageBarBody>
                  {answered
                    ? `Your choice was not saved, because someone else has already set up ${q.project}.`
                    : failed}
                </MessageBarBody>
              </MessageBar>
            )}
            <RadioGroup
              aria-label="Profile"
              value={choice}
              disabled={saving || answered}
              onChange={(_, d) => setChoice(d.value as Choice)}
            >
              <Radio
                value="process"
                label={
                  <span className="profile-scope">
                    <span>{q.process ? `Use the ${q.process} process profile` : 'Use the process profile'}</span>
                    <small>
                      {`${q.sharedWith ? `Shared with ${q.sharedWith}. ` : ''}Updates when someone saves changes to the process profile.`}
                    </small>
                  </span>
                }
              />
              <Radio
                value="copy"
                label={
                  <span className="profile-scope">
                    <span>Copy a profile from another project</span>
                    <small>{`${q.project} gets its own independent profile.`}</small>
                  </span>
                }
              />
            </RadioGroup>
            {choice === 'copy' && source && (
              <Field
                className="profile-copy"
                label="Copy from"
                hint={`${
                  differs > 0
                    ? `${plural(differs, 'setting differs', 'settings differ')} from the process profile.`
                    : 'Its settings match the process profile.'
                } Only projects on ${q.process ?? 'the same process'} with a different profile are listed.`}
              >
                <Dropdown
                  disabled={saving || answered}
                  value={source.name}
                  selectedOptions={[source.id]}
                  onOptionSelect={(_, d) => d.optionValue && setFrom(d.optionValue)}
                >
                  {q.sources.map((s) => (
                    <Option key={s.id} value={s.id}>
                      {s.name}
                    </Option>
                  ))}
                </Dropdown>
              </Field>
            )}
          </DialogContent>
          <DialogActions>
            <Button disabledFocusable={saving} onClick={later}>
              {answered ? 'Close' : 'Not now'}
            </Button>
            {!answered && (
              <Button
                appearance="primary"
                icon={saving ? <Spinner size="tiny" /> : undefined}
                disabledFocusable={busy || saving}
                onClick={() => void answer()}
              >
                Continue
              </Button>
            )}
            <span className="sr-only" role="status">
              {saving ? 'Saving…' : ''}
            </span>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
