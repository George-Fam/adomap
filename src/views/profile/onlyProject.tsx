import {
  Button,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogTitle,
  MessageBar,
  MessageBarBody,
  Spinner,
  Text,
} from '@fluentui/react-components';
import { useId, type Ref } from 'react';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { StateCategory } from '../../api/generated/StateCategory';
import { activeProject } from '../../domain/settings';
import { CheckLine, lineTexts } from './detectReview';
import type { Answers, Question, Questions } from './processQuestions';
import { CategoryPick } from './categoryPick';
import { heard, say, unsay, type Said } from './review';
import { questionText, reachOf, reviewAnswersText } from './reviewText';

export interface OnlyProjectProps {
  asked: Questions;
  snap: AppSnapshot;
  // The answers from the review. They are saved first. `shared`: some are for all projects, and `count` counts those.
  given: { keys: Answers; count: number; shared: boolean };
  // What is selected here. The dialog keeps it when a save is refused.
  picks: readonly Said[];
  message: string | null;
  onPick: (next: readonly Said[]) => void;
  saving: boolean;
  busy: boolean;
  // The title gets the focus when the view opens.
  titleRef: Ref<HTMLHeadingElement>;
  // Scrolled to the top for a message.
  bodyRef: Ref<HTMLDivElement>;
  onBack: () => void;
  onSave: (picked: Answers) => void;
}

/** The open questions for this project alone: what is selected is a yes for its own copy, the rest stays open. */
export function OnlyProject(props: OnlyProjectProps) {
  const { asked, snap, given, picks, message, onPick, saving, busy, titleRef, bodyRef, onBack, onSave } = props;
  const heading = useId();
  const project = activeProject(snap.settings)?.name ?? '';
  // Those about a level that the team hides are for this project already.
  const list = asked.list.filter((q) => q.kind !== 'level' && !given.keys.has(q.key));
  const { others } = reachOf(snap, asked);
  const picked = new Map([...heard(asked, picks)].filter(([key]) => list.some((q) => q.key === key)));

  function choose(q: Question, on: boolean): void {
    onPick(on ? say(asked, picks, q.key, q.kind === 'state' ? q.category : true) : unsay(asked, picks, q.key));
  }
  const texts = (q: Question) => {
    if (q.kind === 'line') return lineTexts(q.line, asked.review);
    const label = q.kind === 'state' ? `State: ${q.state} (${q.type})` : '';
    return { label, hint: questionText(q, asked, snap).hint };
  };

  return (
    <DialogBody>
      <DialogTitle ref={titleRef} tabIndex={-1}>{`Changes for ${project} only`}</DialogTitle>
      <DialogContent className="settings-form" ref={bodyRef}>
        {message && (
          <MessageBar key={message} intent="error" layout="multiline">
            <MessageBarBody>{message}</MessageBarBody>
          </MessageBar>
        )}
        <MessageBar intent="info" layout="multiline">
          <MessageBarBody>
            {`Saving gives ${project} its own copy of the profile. ${others} will not change, and these questions stay open there.`}
            {given.keys.size > 0 && ` ${reviewAnswersText(given.count, given.shared, false)}`}
          </MessageBarBody>
        </MessageBar>
        <section className="review-group" role="group" aria-labelledby={heading}>
          <Text as="h3" id={heading} weight="semibold">
            Open questions
          </Text>
          {list.map((q) => (
            <CheckLine
              key={q.key}
              {...texts(q)}
              ticked={picked.has(q.key)}
              disabled={saving}
              onTick={(on) => choose(q, on)}
            >
              {q.kind === 'state' && picked.has(q.key) && (
                <CategoryPick
                  value={(picked.get(q.key) as StateCategory | undefined) ?? q.category}
                  disabled={saving}
                  onPick={(c) => onPick(say(asked, picks, q.key, c))}
                />
              )}
            </CheckLine>
          ))}
        </section>
        <Text size={200} className="settings-hint">
          {`Lines you do not select stay open for ${project}.`}
        </Text>
      </DialogContent>
      <DialogActions>
        <Button disabledFocusable={saving} onClick={onBack}>
          Back
        </Button>
        <Button
          appearance="primary"
          icon={saving ? <Spinner size="tiny" /> : undefined}
          disabledFocusable={picked.size === 0 || busy || saving}
          onClick={() => onSave(picked)}
        >
          {given.keys.size > 0 ? `Save review and ${project}` : `Save for ${project}`}
        </Button>
        <span className="sr-only" role="status">
          {saving ? 'Saving…' : ''}
        </span>
      </DialogActions>
    </DialogBody>
  );
}
