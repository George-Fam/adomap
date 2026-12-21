import {
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Dropdown,
  Field,
  Input,
  Link,
  MessageBar,
  MessageBarBody,
  Option,
  Text,
} from '@fluentui/react-components';
import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { AuthKind } from '../../api/generated/AuthKind';
import type { Settings } from '../../api/generated/Settings';
import type { SettingsForm } from '../../api/generated/SettingsForm';
import type { Theme } from '../../api/generated/Theme';
import {
  activeProject,
  DEFAULT_SETTINGS,
  isServicesHost,
  profileNotice,
  servicesOrganization,
  withProcessDefault,
  withProjectName,
  type ProfileNotice,
} from '../../domain/settings';
import type { AppState, Store } from '../../state/store';
import { useAppState } from '../app/hooks';
import { openProfile } from '../profile/profileView';
import { closesOn, openDialog } from './dialog';
import { TokenField } from './tokenField';

export interface SettingsOptions {
  /** First launch: the dialog cannot be dismissed without saving. */
  required: boolean;
  onSaved?: () => void;
  /**
   * Show the connection and token controls (server URL, collection, project, authentication,
   * API version, plain HTTP, CA certificate, token). Default true. False in the web extension,
   * whose host provides the connection: only the theme is shown, and the saved form carries
   * the current connection values unchanged and an empty token.
   */
  connection?: boolean;
}

/** The dialog's fields, except the token, which stays in its input only. */
interface Fields {
  server: string;
  collection: string;
  project: string;
  auth: AuthKind;
  apiVersion: string;
  allowHttp: boolean;
  ca: string;
  theme: Theme;
  diagnose: boolean;
  /** An organization URL typed as the server is split into server and collection: this says so. */
  orgNote: string;
}

/** Services: a personal access token or Entra ID; Server: a token or Windows sign-in. */
function fitAuth(auth: AuthKind, server: string): AuthKind {
  const services = isServicesHost(server);
  if (services && auth === 'windows') return 'pat';
  if (!services && auth === 'entra') return 'pat';
  return auth;
}

/** What the steps of the dialog ask of it. */
interface DialogHandle {
  /** False once closed: the steps after an await stop there. */
  isOpen(): boolean;
  close(): void;
}

interface Props {
  store: Store;
  opts: SettingsOptions;
  dlg: DialogHandle;
  connection: boolean;
  /** The settings as the dialog opened. */
  cur: Settings;
}

function ErrorBox({ state }: { state: AppState }) {
  if (!state.error) return null;
  return (
    <MessageBar intent="error">
      <MessageBarBody>{state.error.message}</MessageBarBody>
    </MessageBar>
  );
}

/** After adding a project: the profile it uses, or detect / preset / collection default. */
function AddedStep({
  store,
  opts,
  dlg,
  state,
  name,
  notice,
}: {
  store: Store;
  opts: SettingsOptions;
  dlg: DialogHandle;
  state: AppState;
  name: string;
  notice: ProfileNotice;
}) {
  const last = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    last.current?.focus();
  }, []);
  const done = (): void => {
    dlg.close();
    opts.onSaved?.();
  };
  return (
    <DialogBody>
      <DialogTitle>{`Project ${name} added`}</DialogTitle>
      <DialogContent className="settings-form">
        <ErrorBox state={state} />
        <MessageBar intent={notice.kind === 'unknown_process' ? 'warning' : 'info'}>
          <MessageBarBody>{notice.text}</MessageBarBody>
        </MessageBar>
      </DialogContent>
      <DialogActions>
        {notice.kind === 'unknown_process' ? (
          <>
            <Button
              onClick={() => {
                dlg.close();
                openProfile(store, { guide: true, onSaved: opts.onSaved });
              }}
            >
              Detect or pick a preset…
            </Button>
            <Button
              appearance="primary"
              ref={last}
              onClick={() => {
                // A known process takes the collection default as its own, so the next project
                // on it reuses the profile. While the process is unknown there is nothing to record.
                const s = store.get().snapshot?.settings;
                if (!notice.templateId || !s) return done();
                const next = withProcessDefault(s, notice.templateId, notice.profileId);
                void store.saveSettings({ settings: next, token: '' }).then((ok) => {
                  if (ok && dlg.isOpen()) done();
                });
              }}
            >
              Use the collection default
            </Button>
          </>
        ) : (
          <Button appearance="primary" ref={last} onClick={done}>
            OK
          </Button>
        )}
      </DialogActions>
    </DialogBody>
  );
}

const AUTH_LABELS: Record<AuthKind, string> = {
  pat: 'Personal access token',
  windows: 'Windows integrated (experimental)',
  entra: 'Microsoft Entra ID',
};

const THEME_LABELS: Record<Theme, string> = { system: 'Follow system', light: 'Light', dark: 'Dark' };

function SettingsView({ store, opts, dlg, connection, cur }: Props) {
  const state = useAppState();

  const [fields, setFields] = useState<Fields>(() => {
    const conn = cur.connection;
    return {
      server: conn.server_url,
      collection: conn.collection,
      project: activeProject(cur)?.name ?? '',
      auth: fitAuth(conn.auth, conn.server_url),
      apiVersion: conn.api_version,
      allowHttp: conn.allow_http,
      ca: conn.ca_cert_path,
      theme: cur.theme,
      diagnose: cur.diagnose,
      orgNote: '',
    };
  });
  /** The fields as last set, read by the handlers right after a change (before the next render). */
  const latest = useRef(fields);
  const set = (patch: Partial<Fields>): void => {
    const next = { ...latest.current, ...patch };
    next.auth = fitAuth(next.auth, next.server);
    latest.current = next;
    setFields(next);
  };
  /** The token stays in its input (never in state) until it is sent, then the input is cleared. */
  const token = useRef<HTMLInputElement>(null);
  const clearToken = (): void => {
    if (token.current) token.current.value = '';
  };
  /** A save with the form runs: the token field is disabled until it ends (and is emptied). */
  const [saving, setSaving] = useState(false);
  const [added, setAdded] = useState<{ name: string; notice: ProfileNotice } | null>(null);
  const serverEdited = useRef(false);

  /** Splits an organization URL in the server field into server and collection, with a note. */
  function splitOrganization(): void {
    const typed = latest.current.server;
    const org = servicesOrganization(typed);
    if (!org) return;
    set({
      server: org.server_url,
      collection: org.collection,
      orgNote: `${typed.trim()} is saved as server ${org.server_url}, collection (organization) ${org.collection}.`,
    });
  }

  /** The form to save: the settings as saved now, with the fields of the dialog. */
  function formBody(): SettingsForm {
    // The settings as saved now, not as the dialog opened: a refresh or detection since may
    // have learnt the project's GUID or process. Only the fields of the form change.
    const base = store.get().snapshot?.settings ?? cur;
    const f = latest.current;
    // The extension shows no connection fields: they keep their values.
    const edited = connection
      ? withProjectName(
          {
            ...base,
            connection: {
              server_url: f.server.trim(),
              collection: f.collection.trim(),
              auth: f.auth,
              api_version: f.apiVersion.trim(),
              allow_http: f.allowHttp,
              ca_cert_path: f.ca.trim(),
            },
          },
          f.project.trim(),
        )
      : base;
    return {
      settings: { ...edited, theme: f.theme, diagnose: f.diagnose },
      token: f.auth === 'pat' ? (token.current?.value ?? '') : '',
    };
  }

  // Entra ID (desktop): saves the form, then signs in in the system browser. Signed in: the
  // dialog closes and the next step runs (first launch: the profile), else a profiled project
  // is fetched.
  function signIn(): void {
    splitOrganization();
    setSaving(true);
    void store.saveSettings(formBody()).then(async (ok) => {
      setSaving(false);
      if (!ok || !dlg.isOpen()) return;
      clearToken();
      if (!(await store.entraSignIn()) || !dlg.isOpen()) return;
      dlg.close();
      if (opts.onSaved) opts.onSaved();
      else if (store.get().snapshot?.profile) void store.refresh();
    });
  }

  // Entra ID (desktop), the fallback for a directory or a machine where the browser sign-in
  // fails: saves the form, then a refresh starts the code sign-in, whose steps the banner shows.
  function useCode(): void {
    splitOrganization();
    setSaving(true);
    void store.saveSettings(formBody()).then((ok) => {
      setSaving(false);
      // Closed while saving: what follows is no longer asked for.
      if (!ok || !dlg.isOpen()) return;
      clearToken();
      dlg.close();
      opts.onSaved?.();
      void store.codeSignIn();
    });
  }

  function submit(ev: FormEvent): void {
    ev.preventDefault();
    // Save stays focusable while busy: Enter in a field must not save twice.
    if (store.get().busy) return;
    // Enter in the server field submits without a `change` event.
    if (connection) splitOrganization();
    const before = activeProject(store.get().snapshot?.settings ?? cur)?.id;
    const body = formBody();
    setSaving(true);
    void store.saveSettings(body).then(async (ok) => {
      setSaving(false);
      if (!ok || !dlg.isOpen()) return;
      clearToken();
      // A new project: learn its GUID and process first, so a shared profile is found.
      if (connection && activeProject(store.get().snapshot?.settings)?.id !== before) await store.learnProject();
      if (!dlg.isOpen()) return;
      const snapAfter = store.get().snapshot;
      const project = activeProject(snapAfter?.settings);
      // A project was added: say which profile it uses, or offer a choice for an unknown process.
      const notice = profileNotice(snapAfter);
      if (connection && project && project.id !== before && notice) {
        setAdded({ name: project.name, notice });
        return;
      }
      dlg.close();
      opts.onSaved?.();
    });
  }

  if (added)
    return <AddedStep store={store} opts={opts} dlg={dlg} state={state} name={added.name} notice={added.notice} />;

  const services = isServicesHost(fields.server);
  const entra = fields.auth === 'entra';
  const saved = state.snapshot;
  const signedIn = !!saved?.has_token && saved.settings?.connection.auth === 'entra';
  const signInShown = entra && store.browserSignIn;
  const authKinds: AuthKind[] = services ? ['pat', 'windows', 'entra'] : ['pat', 'windows'];

  return (
    <form onSubmit={submit}>
      <DialogBody>
        <DialogTitle>{opts.required ? 'Connect to Azure DevOps' : 'Settings'}</DialogTitle>
        <DialogContent className="settings-form">
          <ErrorBox state={state} />
          {connection && (
            <>
              <Field
                label="Server or organization URL"
                required
                hint="Azure DevOps Server: the server root including any virtual directory, e.g. https://tfs.example.com/tfs. Azure DevOps Services: https://dev.azure.com/<organization>."
                validationState="none"
                validationMessage={fields.orgNote || undefined}
              >
                <Input
                  type="url"
                  autoComplete="off"
                  placeholder="https://tfs.example.com/tfs"
                  value={fields.server}
                  onChange={(_, d) => {
                    serverEdited.current = true;
                    set({ server: d.value, orgNote: '' });
                  }}
                  // As the native `change` event: on leaving the field after an edit.
                  onBlur={() => {
                    if (!serverEdited.current) return;
                    serverEdited.current = false;
                    splitOrganization();
                  }}
                />
              </Field>
              <Field
                label="Collection"
                required
                hint="Azure DevOps Server: the collection, usually DefaultCollection. Azure DevOps Services: the organization."
              >
                <Input autoComplete="off" value={fields.collection} onChange={(_, d) => set({ collection: d.value })} />
              </Field>
              <Field label="Project" required>
                <Input autoComplete="off" value={fields.project} onChange={(_, d) => set({ project: d.value })} />
              </Field>
              <Field
                label="Authentication"
                hint={
                  services
                    ? 'Azure DevOps Services takes a personal access token or a Microsoft Entra ID sign-in. Windows integrated sign-in applies to Azure DevOps Server only.'
                    : undefined
                }
              >
                <Dropdown
                  value={AUTH_LABELS[fields.auth]}
                  selectedOptions={[fields.auth]}
                  onOptionSelect={(_, d) => d.optionValue && set({ auth: d.optionValue as AuthKind })}
                >
                  {authKinds.map((k) => (
                    <Option key={k} value={k} disabled={k === 'windows' && services}>
                      {AUTH_LABELS[k]}
                    </Option>
                  ))}
                </Dropdown>
              </Field>
              {/* Entra ID: no token to type. The sign-in: in the browser, or with a code (the fallback). */}
              {entra &&
                (signedIn ? (
                  <MessageBar intent="success">
                    <MessageBarBody>
                      Signed in with Microsoft Entra ID. The sign-in is kept in the OS keyring; Forget token signs out.
                    </MessageBarBody>
                  </MessageBar>
                ) : (
                  <Text size={200} className="settings-hint">
                    Select Sign in with Microsoft to sign in in your browser. If that cannot work here, select Use a
                    code instead: adomap shows a web address and a code to enter there, in any browser; then select
                    Refresh. The sign-in is kept in the OS keyring.
                  </Text>
                ))}
              {signInShown && (
                <div className="settings-signin">
                  <div className="settings-row">
                    {/* Signed in, it signs in again (another account): no longer the main action. */}
                    <Button
                      appearance={signedIn ? 'secondary' : 'primary'}
                      disabledFocusable={state.busy}
                      onClick={signIn}
                    >
                      Sign in with Microsoft
                    </Button>
                    {!signedIn && (
                      <Link as="button" disabled={state.busy} onClick={useCode}>
                        Use a code instead
                      </Link>
                    )}
                  </div>
                  <Text size={200} className="settings-hint">
                    Opens your browser to sign in with your Microsoft account, then comes back here.
                  </Text>
                </div>
              )}
              <Field label="API version">
                <Input autoComplete="off" value={fields.apiVersion} onChange={(_, d) => set({ apiVersion: d.value })} />
              </Field>
              <Checkbox
                label="Allow plain HTTP"
                checked={fields.allowHttp}
                onChange={(_, d) => set({ allowHttp: d.checked === true })}
              />
              {fields.allowHttp && (
                <MessageBar intent="warning">
                  <MessageBarBody>
                    Plain HTTP sends your token unencrypted. Use it only on a network you trust.
                  </MessageBarBody>
                </MessageBar>
              )}
              <Field
                label="CA certificate (PEM file path)"
                hint="Optional. Added to the OS trust store; certificate errors are never ignored."
              >
                <Input
                  autoComplete="off"
                  placeholder="/path/to/ca.pem"
                  value={fields.ca}
                  onChange={(_, d) => set({ ca: d.value })}
                />
              </Field>
            </>
          )}
          <Field label="Theme">
            <Dropdown
              value={THEME_LABELS[fields.theme]}
              selectedOptions={[fields.theme]}
              onOptionSelect={(_, d) => d.optionValue && set({ theme: d.optionValue as Theme })}
            >
              {(Object.keys(THEME_LABELS) as Theme[]).map((t) => (
                <Option key={t} value={t}>
                  {THEME_LABELS[t]}
                </Option>
              ))}
            </Dropdown>
          </Field>
          {connection && (
            <>
              <TokenField
                inputRef={token}
                hint={
                  state.snapshot?.has_token
                    ? 'A token is stored. Leave empty to keep it.'
                    : 'No token stored yet. Stored in the OS keyring only.'
                }
                pat={fields.auth === 'pat'}
                saving={saving}
              />
              <div className="settings-row">
                <Button
                  disabled={!state.snapshot?.has_token}
                  onClick={() => {
                    void store.clearToken().then((ok) => {
                      if (ok) opts.onSaved?.();
                    });
                  }}
                >
                  Forget token
                </Button>
              </div>
              {/* Diagnose mode (desktop): a redacted trace of every request, in the app data directory. */}
              <div className="settings-row">
                <Checkbox
                  label="Diagnose mode"
                  checked={fields.diagnose}
                  onChange={(_, d) => set({ diagnose: d.checked === true })}
                />
                <Button onClick={() => void store.revealTrace()}>Reveal trace</Button>
              </div>
            </>
          )}
        </DialogContent>
        <DialogActions>
          {!opts.required && <Button onClick={() => dlg.close()}>Cancel</Button>}
          <Button type="submit" appearance="primary" disabledFocusable={state.busy}>
            Save
          </Button>
        </DialogActions>
      </DialogBody>
    </form>
  );
}

/** The dialog around the form: modal, and not dismissible on first launch. */
function SettingsDialog(props: Omit<Props, 'dlg'> & { onClose: () => void }) {
  const { opts, onClose } = props;
  const open = useRef(true);
  const dlg: DialogHandle = {
    isOpen: () => open.current,
    close: () => {
      open.current = false;
      onClose();
    },
  };
  return (
    <Dialog
      open
      modalType={opts.required ? 'alert' : 'modal'}
      onOpenChange={(_, d) => closesOn(d, opts.required) && dlg.close()}
    >
      <DialogSurface>
        <SettingsView {...props} dlg={dlg} />
      </DialogSurface>
    </Dialog>
  );
}

/** Opens the settings dialog. Backend validation errors are shown inside it. */
export function openSettings(store: Store, opts: SettingsOptions): void {
  const connection = opts.connection ?? true;
  const snap = store.get().snapshot;
  const cur = snap?.settings ?? DEFAULT_SETTINGS;

  store.clearError();
  openDialog('settings', (close) => (
    <SettingsDialog store={store} opts={opts} connection={connection} cur={cur} onClose={close} />
  ));
}
