import { Button, MessageBar, MessageBarActions, MessageBarBody } from '@fluentui/react-components';
import { DismissRegular } from '@fluentui/react-icons';
import { useMemo } from 'react';
import { activeProject } from '../../domain/settings';
import { createProjectMemory } from '../../state/projectPrefs';
import type { Store } from '../../state/store';
import { processCheck } from '../profile/processCheck';
import type { Questions } from '../profile/processQuestions';
import { affected, barText } from '../profile/review';
import { focusBelow } from './focus';

export function ProcessBar({
  store,
  asked,
  busy,
  onReview,
}: {
  store: Store;
  asked: Questions;
  busy: boolean;
  onReview: () => void;
}) {
  const { snapshot: snap } = store.get();
  const text = useMemo(() => {
    const id = activeProject(snap?.settings)?.id;
    return barText(asked, snap && id ? affected(snap, asked, createProjectMemory().recall(id).levels) : []);
  }, [snap, asked]);
  return (
    <MessageBar intent="warning" className="process-bar">
      <MessageBarBody>{text}</MessageBarBody>
      <MessageBarActions
        containerAction={
          <Button
            appearance="transparent"
            aria-label="Dismiss"
            icon={<DismissRegular />}
            onClick={() => {
              focusBelow();
              processCheck(store).later(asked.list);
            }}
          />
        }
      >
        <Button disabledFocusable={busy} onClick={onReview}>
          Review
        </Button>
      </MessageBarActions>
    </MessageBar>
  );
}
