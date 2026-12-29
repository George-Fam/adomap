import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
} from '@fluentui/react-components';
import type { ReactNode } from 'react';
import { moveText } from '../../domain/settings';
import type { Store } from '../../state/store';
import '../../styles/profile.css';
import type { NixieDate } from '../overview/nixie';
import type { ProfileOptions } from '../profile/profileView';
import type { SetUpProps } from '../profile/setUpDialog';
import type { ProjectsOptions } from '../projects/projectsDialog';
import type { ReportRequest } from '../report/reportDialog';
import { closesOn, openDialog } from '../settings/dialog';
import type { SettingsOptions } from '../settings/settingsDialog';
import { LoadFailed } from './loadFailed';
import { createPart, usePart, type Part } from './part';

const profile = createPart(() => import('../profile/profileView').then((m) => m.ProfileDialog));
const setUp = createPart(() => import('../profile/setUpDialog').then((m) => m.SetUpDialog));
const review = createPart(() => import('../profile/reviewDialog').then((m) => m.ReviewDialog));
const projects = createPart(() => import('../projects/projectsDialog').then((m) => m.ProjectsDialog));
const settings = createPart(() => import('../settings/settingsDialog').then((m) => m.SettingsDialog));

// Not in DIALOG_PARTS: its fonts and the PDF library load only when somebody exports a report.
const report = createPart(() => import('../report/reportDialog').then((m) => m.ReportDialog));

// Not in DIALOG_PARTS: loaded only on the hidden 5-click trigger.
const nixie = createPart(() => import('../overview/nixie').then((m) => m.NixieDialog));

export const DIALOG_PARTS: ReadonlyArray<Part<unknown>> = [profile, settings, projects];

function LoadedDialog<T>({
  part,
  title,
  onClose,
  children,
}: {
  part: Part<T>;
  title: string;
  onClose: () => void;
  children: (value: T) => ReactNode;
}) {
  const { value, failed } = usePart(part);
  if (value) return children(value);
  if (!failed) return null;
  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => closesOn(d) && onClose()}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{title}</DialogTitle>
          <DialogContent>
            <LoadFailed part={part} />
          </DialogContent>
          <DialogActions>
            <Button onClick={onClose}>Close</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

export function openReport(request: ReportRequest): void {
  openDialog('report', (close) => (
    <LoadedDialog part={report} title="Export report" onClose={close}>
      {(ReportDialog) => <ReportDialog request={request} onClose={close} />}
    </LoadedDialog>
  ));
}

export function openNixie(date: NixieDate): void {
  openDialog('nixie', (close) => (
    <LoadedDialog part={nixie} title="Forecast date" onClose={close}>
      {(NixieDialog) => <NixieDialog date={date} onClose={close} />}
    </LoadedDialog>
  ));
}

export function openProfile(store: Store, options: ProfileOptions = {}): void {
  // The dialog opens because the project moved to a process without a profile.
  const opts = { ...options, notice: moveText(store.get().error) };
  store.clearError();
  openDialog('profile', (close) => (
    <LoadedDialog part={profile} title="Profile" onClose={close}>
      {(ProfileDialog) => <ProfileDialog store={store} opts={opts} onClose={close} />}
    </LoadedDialog>
  ));
}

export const SET_UP = 'set-up';

export function openSetUp(
  store: Store,
  opts: Omit<SetUpProps, 'store' | 'onClose'> & { onNotShown: () => void },
): void {
  store.clearError();
  openDialog(SET_UP, (close) => (
    <LoadedDialog
      part={setUp}
      title={`Set up ${opts.question.project}`}
      onClose={() => {
        close();
        opts.onNotShown();
      }}
    >
      {(SetUpDialog) => (
        <SetUpDialog
          store={store}
          question={opts.question}
          onLater={opts.onLater}
          onDone={opts.onDone}
          onClose={close}
        />
      )}
    </LoadedDialog>
  ));
}

export function openReview(store: Store, onClosed: () => void): void {
  store.clearError();
  openDialog('review', (close) => {
    const end = (): void => {
      close();
      onClosed();
    };
    return (
      <LoadedDialog part={review} title="Changes to review" onClose={end}>
        {(ReviewDialog) => <ReviewDialog store={store} onClose={end} />}
      </LoadedDialog>
    );
  });
}

export function openProjects(store: Store, opts: ProjectsOptions = {}): void {
  store.clearError();
  openDialog('projects', (close) => (
    <LoadedDialog part={projects} title="Projects" onClose={close}>
      {(ProjectsDialog) => <ProjectsDialog store={store} opts={opts} onClose={close} />}
    </LoadedDialog>
  ));
}

export function openSettings(store: Store, opts: SettingsOptions): void {
  store.clearError();
  openDialog('settings', (close) => (
    <LoadedDialog part={settings} title="Settings" onClose={close}>
      {(SettingsDialog) => <SettingsDialog store={store} opts={opts} onClose={close} />}
    </LoadedDialog>
  ));
}
