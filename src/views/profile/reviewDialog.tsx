import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  MessageBar,
  MessageBarBody,
  Radio,
  RadioGroup,
  Spinner,
  Text,
} from '@fluentui/react-components';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { StateCategory } from '../../api/generated/StateCategory';
import { activeProject } from '../../domain/settings';
import { canRefreshByItself } from '../../domain/signIn';
import type { Store } from '../../state/store';
import '../../styles/profile.css';
import { useAppState } from '../app/hooks';
import { closesOn } from '../settings/dialog';
import { CategoryPick } from './categoryPick';
import { processCheck } from './processCheck';
import type { Answers, Question, Questions } from './processQuestions';
import { profileTargets } from './profileTarget';
import { heard, say, shownQuestions, type Said } from './review';
import { OnlyProject } from './onlyProject';
import {
  noLevelText,
  questionText,
  reachOf,
  reachText,
  refusedText,
  reviewAnswersText,
  type Asked,
} from './reviewText';

type Answer = boolean | StateCategory;

interface RowProps {
  q: Question;
  text: Asked;
  answer: Answer | undefined;
  disabled: boolean;
  onAnswer: (value: Answer) => void;
}

function Row({ q, text, answer, disabled, onAnswer }: RowProps) {
  const id = useId();
  const yes = answer !== undefined && answer !== false;
  return (
    <li className="review-row">
      <div className="review-text">
        <span id={id}>{text.question}</span>
        <small id={`${id}-hint`}>{text.hint}</small>
        {q.kind === 'state' && yes && (
          <CategoryPick value={answer as StateCategory} disabled={disabled} onPick={onAnswer} />
        )}
      </div>
      <RadioGroup
        layout="horizontal"
        aria-labelledby={id}
        aria-describedby={`${id}-hint`}
        disabled={disabled}
        value={answer === undefined ? '' : yes ? 'yes' : 'no'}
        onChange={(_, d) => onAnswer(d.value === 'no' ? false : q.kind === 'state' ? q.category : true)}
      >
        <Radio value="yes" label="Yes" />
        <Radio value="no" label="No" />
      </RadioGroup>
    </li>
  );
}

interface Message {
  kind: 'error' | 'info';
  text: string;
}

export interface ReviewProps {
  store: Store;
  onClose: () => void;
}

const isOwn = (q: Question): boolean => q.kind === 'level' || q.kind === 'process';

/** One question per change. Nothing is chosen at first, and nothing is saved before Save. */
export function ReviewDialog({ store, onClose }: ReviewProps) {
  const check = processCheck(store);
  const snap = useAppState((s) => s.snapshot);
  const busy = useAppState((s) => s.busy);
  // It stays while a save changes what is asked.
  const [asked, setAsked] = useState<Questions | null>(() => shownQuestions(snap, check.questions()));
  const [said, setSaid] = useState<readonly Said[]>([]);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  // The list for this project only, and what is chosen there. A refused save keeps both.
  const [only, setOnly] = useState(false);
  const [picks, setPicks] = useState<readonly Said[]>([]);
  const title = useRef<HTMLHeadingElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const onlyButton = useRef<HTMLButtonElement>(null);
  const wentBack = useRef(false);
  // After a refusal it was not known what is still asked.
  const unknown = useRef(false);
  const sharedId = useId();
  const mineId = useId();
  // The row that had the focus can be gone after its own answer.
  useLayoutEffect(() => {
    if (document.activeElement === null || document.activeElement === document.body)
      ((wentBack.current && onlyButton.current) || title.current)?.focus();
    wentBack.current = false;
  });

  useEffect(() => void store.learnProcessName(), [store]);
  // For whom the answers count is read before the first of them.
  useEffect(() => title.current?.focus(), []);

  const project = activeProject(snap?.settings)?.name ?? '';
  const list = asked?.list ?? [];
  const given: Answers = asked ? heard(asked, said) : new Map();
  const shared = asked && asked.scope !== 'project' ? list.filter((q) => !isOwn(q)) : list;
  const mine = list.filter((q) => !shared.includes(q));
  const givenShared = shared.filter((q) => given.has(q.key)).length;
  const target = profileTargets(snap).find((t) => t.scope === asked?.scope);
  const onlyMine = givenShared === 0 && (given.size > 0 || shared.length === 0);
  const button = asked?.scope !== 'project' && !onlyMine && target ? target.button : `Save for ${project}`;
  const first = asked?.more || list.some((q) => q.kind === 'process');

  // The own profile of the project stays saved, as when a person goes back in the Profile dialog.
  async function goToProcessProfile(moved: Question): Promise<'saved' | 'refused'> {
    const settings = store.get().snapshot?.settings;
    const now = activeProject(settings);
    // It can have moved once more since the question was asked.
    if (!settings || moved.key !== JSON.stringify(['process', now?.process_template_id])) return 'refused';
    const projects = settings.projects.map((p) => (p === now ? { ...p, profile_id: null } : p));
    return (await store.saveSettings({ settings: { ...settings, projects }, token: '' })) ? 'saved' : 'refused';
  }

  const showTop = (): void => body.current?.scrollTo({ top: 0 });

  // `saved`: the answers from the review, if they were saved before the ones for this project only.
  async function refused(outcome: 'refused' | 'no_level', before: typeof snap, saved?: Answers): Promise<void> {
    const { error, snapshot: after } = store.get();
    store.clearError();
    // Somebody else can have answered. Without the loaded items or a new check, nobody can tell what is left to ask.
    const known = await check.renew();
    unknown.current = !known;
    const left = asked && { ...asked, list: asked.list.filter((q) => !saved?.has(q.key)) };
    const next = known ? shownQuestions(store.get().snapshot, check.questions()) : left;
    setAsked(next);
    if (saved) setSaid([]);
    if (!next || next.scope === 'project' || !next.list.some((q) => !isOwn(q))) setOnly(false);
    const text =
      outcome === 'no_level'
        ? noLevelText(project, saved && project)
        : refusedText({ before, after, error, open: known ? !!next : null, project: saved && project });
    const lead = saved ? `${reviewAnswersText(givenShared || saved.size, givenShared > 0, true)} ` : '';
    setMessage({ kind: 'error', text: `${lead}${text}` });
    showTop();
  }

  // The desktop app drops the loaded items with the old profile, and a refresh can fail.
  async function isReady(): Promise<boolean> {
    if (!store.get().snapshot?.data && !(await store.refresh())) return false;
    if (!unknown.current) return !!store.get().snapshot?.data;
    if (!(await check.renew())) return false;
    // What a person has not seen is not saved.
    const now = shownQuestions(store.get().snapshot, check.questions());
    const same = (some: readonly Said[]) => !!now && !!asked && heard(now, some).size === heard(asked, some).size;
    return same(said) && same(picks);
  }

  // The answers for all projects first: once the project has its own copy, this page is not asked about the others.
  async function saveOnly(picked: Answers): Promise<void> {
    const start = store.get().snapshot;
    if (given.size > 0) {
      const outcome = (await isReady()) ? await check.save(given) : 'refused';
      if (outcome !== 'saved') return refused(outcome, start);
    }
    const saved = given.size > 0 ? given : undefined;
    const between = store.get().snapshot;
    const outcome = (await isReady()) ? await check.save(picked, 'project') : 'refused';
    if (outcome !== 'saved') return refused(outcome, between, saved);
    onClose();
    if (canRefreshByItself(store.get().snapshot)) void store.refresh();
  }

  async function saveReview(): Promise<void> {
    const start = store.get().snapshot;
    const moved = list.find((q) => q.kind === 'process');
    const outcome = !(await isReady())
      ? 'refused'
      : moved && given.get(moved.key) === true
        ? await goToProcessProfile(moved)
        : await check.save(given);
    if (outcome !== 'saved') return refused(outcome, start);
    const by = canRefreshByItself(store.get().snapshot);
    if (!first || !by) {
      onClose();
      if (by) void store.refresh();
      return;
    }
    // The next questions need the items as they count now.
    await store.refresh();
    const next = shownQuestions(store.get().snapshot, check.questions());
    if (!next) return onClose();
    setAsked(next);
    setSaid([]);
    setMessage({ kind: 'info', text: 'Saved. These questions follow from your answers.' });
    showTop();
    title.current?.focus();
  }

  // Whatever happens, the dialog can be closed again.
  async function run(save: () => Promise<void>): Promise<void> {
    if (saving || store.get().busy) return;
    setSaving(true);
    setMessage(null);
    try {
      await save();
    } catch {
      setMessage({ kind: 'error', text: 'Your answers were not saved.' });
    } finally {
      setSaving(false);
    }
  }

  const rows = (some: readonly Question[]) =>
    asked &&
    snap && (
      <ul className="review-list">
        {some.map((q) => (
          <Row
            key={q.key}
            q={q}
            text={questionText(q, asked, snap)}
            answer={given.get(q.key)}
            disabled={saving}
            onAnswer={(value) => {
              setSaid(say(asked, said, q.key, value));
              setMessage(null);
            }}
          />
        ))}
      </ul>
    );
  const reach = asked && snap && reachText(snap, asked);
  const offersOnly = !!asked && !!snap && asked.scope !== 'project' && reachOf(snap, asked).others !== '';

  if (only && asked && snap)
    return (
      <Dialog open modalType="modal" onOpenChange={(_, d) => closesOn(d, saving) && onClose()}>
        <DialogSurface className="profile-dialog">
          <OnlyProject
            asked={asked}
            snap={snap}
            given={{ count: givenShared || given.size, shared: givenShared > 0, keys: given }}
            picks={picks}
            message={message?.text ?? null}
            onPick={(next) => {
              setPicks(next);
              setMessage(null);
            }}
            saving={saving}
            busy={busy}
            titleRef={title}
            bodyRef={body}
            onBack={() => {
              wentBack.current = true;
              setMessage(null);
              setOnly(false);
            }}
            onSave={(picked) => void run(() => saveOnly(picked))}
          />
        </DialogSurface>
      </Dialog>
    );
  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => closesOn(d, saving) && onClose()}>
      <DialogSurface className="profile-dialog">
        <DialogBody>
          <DialogTitle ref={title} tabIndex={-1}>
            Changes to review
          </DialogTitle>
          <DialogContent className="settings-form" ref={body}>
            {message && (
              <MessageBar key={message.text} intent={message.kind} layout="multiline">
                <MessageBarBody>{message.text}</MessageBarBody>
              </MessageBar>
            )}
            {reach && shared.length > 0 && (
              <section className="review-group" role="group" aria-labelledby={sharedId}>
                <div className="review-head">
                  <div className="review-text">
                    <Text as="h3" id={sharedId} weight="semibold">
                      {reach.question}
                    </Text>
                    {reach.hint && <small>{reach.hint}</small>}
                  </div>
                  {offersOnly && (
                    <Button
                      ref={onlyButton}
                      size="small"
                      disabledFocusable={saving || shared.every((q) => given.has(q.key))}
                      onClick={() => {
                        setMessage(null);
                        setOnly(true);
                      }}
                    >
                      {`For ${project} only…`}
                    </Button>
                  )}
                </div>
                {rows(shared)}
              </section>
            )}
            {mine.length > 0 && (
              <section className="review-group" role="group" aria-labelledby={mineId}>
                <Text as="h3" id={mineId} weight="semibold">{`Applies to ${project} only`}</Text>
                {rows(mine)}
              </section>
            )}
            {asked && (
              <Text size={200} className="settings-hint">
                {first
                  ? 'More questions may follow after you answer this.'
                  : 'Yes or No closes a question for everyone. Not sure? Leave it open for a colleague to answer.'}
              </Text>
            )}
          </DialogContent>
          <DialogActions fluid className="review-actions">
            {asked && (
              <Text size={200} role="status" className="review-count">
                {saving ? 'Saving…' : `${given.size} of ${list.length} answered`}
              </Text>
            )}
            <Button disabledFocusable={saving} onClick={onClose}>
              {asked ? 'Later' : 'Close'}
            </Button>
            {asked && (
              <Button
                appearance="primary"
                icon={saving ? <Spinner size="tiny" /> : undefined}
                disabledFocusable={given.size === 0 || busy || saving}
                onClick={() => void run(saveReview)}
              >
                {button}
              </Button>
            )}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
