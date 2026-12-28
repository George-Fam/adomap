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
import { authDisabled, authHint, authKinds, authLabel, detectPlatform } from '../../domain/signIn';
import type { AppState, Store } from '../../state/store';
import { useAppState } from '../app/hooks';
import { openProfile } from '../app/openDialogs';
import { closesOn } from './dialog';
import { TokenField } from './tokenField';

export interface SettingsOptions {
  required: boolean;
  onSaved?: () => void;
  connection?: boolean;
}

// Excludes the token, which must stay in its native input and never enter React state.
interface Fields {
  server: string;
  collection: string;
  project: string;
  auth: AuthKind;
  apiVersion: string;
  allowHttp: boolean;
  ca: string;
  spn: string;
  theme: Theme;
  diagnose: boolean;
  orgNote: string;
}

function fitAuth(auth: AuthKind, server: string): AuthKind {
  const services = isServicesHost(server);
  if (services && auth === 'windows') return 'pat';
  if (!services && auth === 'entra') return 'pat';
  return auth;
}

interface DialogHandle {
  isOpen(): boolean;
  close(): void;
}

interface Props {
  store: Store;
  opts: SettingsOptions;
  dlg: DialogHandle;
  connection: boolean;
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

/** Confirmation step shown before saving a Kerberos SPN override so the user sees which service receives the ticket. */
function SpnConfirmStep({
  host,
  spn,
  onConfirm,
  onBack,
}: {
  host: string;
  spn: string;
  onConfirm: () => void;
  onBack: () => void;
}) {
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    back.current?.focus();
  }, []);
  return (
    <DialogBody>
      <DialogTitle>Confirm Kerberos SPN</DialogTitle>
      <DialogContent className="settings-form">
        <MessageBar intent="warning">
          <MessageBarBody>
            adomap will request a Kerberos ticket for this service principal instead of the server host name. Only use
            an SPN given to you by your administrator.
          </MessageBarBody>
        </MessageBar>
        <Text>
          Server host: <code>{host}</code>
        </Text>
        <Text>
          Service principal: <code>{spn}</code>
        </Text>
      </DialogContent>
      <DialogActions>
        <Button ref={back} onClick={onBack}>
          Back
        </Button>
        <Button appearance="primary" onClick={onConfirm}>
          Confirm and save
        </Button>
      </DialogActions>
    </DialogBody>
  );
}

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
                // Record the collection default for this process so future projects on it reuse the profile.
                const s = store.get().snapshot?.settings;
                if (!notice.templateId || !s) return done();
                const next = withProcessDefault(s, notice.templateId, notice.profileId);
                void store.saveSettings({ settings: next, token: '' }).then((ok) => {
                  if (ok && dlg.isOpen()) done();
                });
              }}
            >
              Use collection default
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
      spn: conn.kerberos_spn ?? '',
      theme: cur.theme,
      diagnose: cur.diagnose,
      orgNote: '',
    };
  });
  const latest = useRef(fields);
  const set = (patch: Partial<Fields>): void => {
    const next = { ...latest.current, ...patch };
    next.auth = fitAuth(next.auth, next.server);
    latest.current = next;
    setFields(next);
  };
  const token = useRef<HTMLInputElement>(null);
  const clearToken = (): void => {
    if (token.current) token.current.value = '';
  };
  const [saving, setSaving] = useState(false);
  const [forgot, setForgot] = useState(false);
  const [added, setAdded] = useState<{ name: string; notice: ProfileNotice } | null>(null);
  const [spnConfirm, setSpnConfirm] = useState<Fields | null>(null);
  const serverEdited = useRef(false);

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

  function formBody(f = latest.current): SettingsForm {
    // The settings as saved now, not as the dialog opened: a refresh or detection since may
    // have learnt the project's GUID or process. Only the fields of the form change.
    const base = store.get().snapshot?.settings ?? cur;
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
              // Keep any stored SPN when another sign-in method is selected so switching temporarily does not erase it.
              kerberos_spn:
                f.auth === 'windows'
                  ? f.spn.trim()
                  : urlKey(f.server) === urlKey(base.connection.server_url)
                    ? base.connection.kerberos_spn
                    : undefined,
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

  function useCode(): void {
    splitOrganization();
    setSaving(true);
    void store.saveSettings(formBody()).then((ok) => {
      setSaving(false);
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
    const spn = connection && latest.current.auth === 'windows' ? latest.current.spn.trim() : '';
    const saved = (store.get().snapshot?.settings ?? cur).connection;
    const serverChanged = urlKey(latest.current.server) !== urlKey(saved.server_url);
    // Ask for confirmation whenever an SPN is new, changed, or paired with a different server URL.
    if (spn && (spn !== (saved.kerberos_spn ?? '') || serverChanged)) {
      setSaving(true);
      const checked = latest.current;
      void store.checkSettings(formBody(checked)).then((ok) => {
        setSaving(false);
        // The form stays editable while the check runs, so confirm and save the values that were checked.
        if (ok && dlg.isOpen()) setSpnConfirm(checked);
      });
      return;
    }
    save(formBody());
  }

  function save(body: SettingsForm): void {
    const before = activeProject(store.get().snapshot?.settings ?? cur)?.id;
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
      const notice = profileNotice(snapAfter);
      if (connection && project && project.id !== before && notice) {
        setAdded({ name: project.name, notice });
        return;
      }
      dlg.close();
      opts.onSaved?.();
    });
  }

  if (spnConfirm)
    return (
      <SpnConfirmStep
        host={hostOf(spnConfirm.server)}
        spn={spnConfirm.spn.trim()}
        onBack={() => setSpnConfirm(null)}
        onConfirm={() => {
          setSpnConfirm(null);
          save(formBody(spnConfirm));
        }}
      />
    );

  if (added)
    return <AddedStep store={store} opts={opts} dlg={dlg} state={state} name={added.name} notice={added.notice} />;

  const services = isServicesHost(fields.server);
  const entra = fields.auth === 'entra';
  const saved = state.snapshot;
  const signedIn = !!saved?.has_token && saved.settings?.connection.auth === 'entra';
  const signInShown = entra && store.browserSignIn;
  const platform = detectPlatform();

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
              <Field label="Authentication" hint={authHint(platform, services, fields.auth)}>
                <Dropdown
                  value={authLabel(fields.auth, platform)}
                  selectedOptions={[fields.auth]}
                  onOptionSelect={(_, d) => d.optionValue && set({ auth: d.optionValue as AuthKind })}
                >
                  {authKinds(platform, services, fields.auth).map((k) => (
                    <Option key={k} value={k} disabled={authDisabled(k, platform, services)}>
                      {authLabel(k, platform)}
                    </Option>
                  ))}
                </Dropdown>
              </Field>
              {fields.auth === 'windows' && platform !== 'other' && (
                <Field
                  label="Kerberos SPN"
                  hint="Optional. Must name a host in the same domain as the server (for example, HTTP/tfs.example.com or HTTP/tfs.example.com:8080). Used for Negotiate (Kerberos) only."
                >
                  <Input
                    autoComplete="off"
                    placeholder="HTTP/tfs.example.com"
                    value={fields.spn}
                    onChange={(_, d) => set({ spn: d.value })}
                  />
                </Field>
              )}
              {entra &&
                (signedIn ? (
                  <MessageBar intent="success">
                    <MessageBarBody>
                      Signed in with Microsoft Entra ID. Stored in the OS keyring; select Forget token to sign out.
                    </MessageBarBody>
                  </MessageBar>
                ) : (
                  <Text size={200} className="settings-hint">
                    Select Sign in with Microsoft to sign in using your browser. If that does not work, select Use a
                    code instead to get a link and code you can enter in any browser, then select Refresh. Your sign-in
                    is stored in the OS keyring.
                  </Text>
                ))}
              {signInShown && (
                <div className="settings-signin">
                  <div className="settings-row">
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
                    Opens your browser to sign in with your Microsoft account, then returns here.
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
                      if (!ok) return;
                      setForgot(true);
                      opts.onSaved?.();
                    });
                  }}
                >
                  Forget token
                </Button>
                <Text role="status" size={200} className="settings-hint">
                  {forgot && !state.snapshot?.has_token && 'Token removed. See you, space cowboy...'}
                </Text>
              </div>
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

function urlKey(server: string): string {
  try {
    return new URL(server.trim()).href.replace(/\/+$/, '');
  } catch {
    return server.trim();
  }
}

function hostOf(server: string): string {
  try {
    return new URL(server.trim()).hostname;
  } catch {
    return server.trim();
  }
}

export function SettingsDialog({ store, opts, onClose }: Pick<Props, 'store' | 'opts'> & { onClose: () => void }) {
  const [cur] = useState(() => store.get().snapshot?.settings ?? DEFAULT_SETTINGS);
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
        <SettingsView store={store} opts={opts} connection={opts.connection ?? true} cur={cur} dlg={dlg} />
      </DialogSurface>
    </Dialog>
  );
}
