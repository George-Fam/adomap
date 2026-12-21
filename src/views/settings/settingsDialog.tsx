import { render, type ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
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
import { openProfile } from '../profile/profileView';
import { h, uid } from '../shared/dom';
import { Banner, Button } from '../shared/preact';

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

interface Props {
  store: Store;
  opts: SettingsOptions;
  dlg: HTMLDialogElement;
  connection: boolean;
  /** The settings as the dialog opened. */
  cur: Settings;
  tokenHint: string;
}

/** A labelled form row: the label tied to the control by `id`, then an optional hint. */
function Field({
  id,
  label,
  hint,
  children,
}: {
  /** The id of the control in `children`. */
  id: string;
  label: string;
  hint?: string;
  children: ComponentChildren;
}) {
  return (
    <div class="field">
      <label for={id}>{label}</label>
      {children}
      {hint && <p class="hint">{hint}</p>}
    </div>
  );
}

function ErrorBox({ state }: { state: AppState }) {
  return <div class="dialog-error">{state.error && <Banner kind="error">{state.error.message}</Banner>}</div>;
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
  dlg: HTMLDialogElement;
  state: AppState;
  name: string;
  notice: ProfileNotice;
}) {
  const actions = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    (actions.current?.lastElementChild as HTMLElement | null)?.focus();
  }, []);
  const done = (): void => {
    dlg.close();
    opts.onSaved?.();
  };
  return (
    <div class="form">
      <h2 id="settings-title">{`Project ${name} added`}</h2>
      <ErrorBox state={state} />
      <Banner kind={notice.kind === 'unknown_process' ? 'warning' : 'info'}>{notice.text}</Banner>
      <div class="actions" ref={actions}>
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
              cls="primary"
              onClick={() => {
                // A known process takes the collection default as its own, so the next project
                // on it reuses the profile. While the process is unknown there is nothing to record.
                const s = store.get().snapshot?.settings;
                if (!notice.templateId || !s) return done();
                const next = withProcessDefault(s, notice.templateId, notice.profileId);
                void store.saveSettings({ settings: next, token: '' }).then((ok) => {
                  if (ok && dlg.open) done();
                });
              }}
            >
              Use the collection default
            </Button>
          </>
        ) : (
          <Button cls="primary" onClick={done}>
            OK
          </Button>
        )}
      </div>
    </div>
  );
}

function SettingsView({ store, opts, dlg, connection, cur, tokenHint }: Props) {
  const [state, setState] = useState(store.get());
  useLayoutEffect(() => {
    setState(store.get());
    const unsub = store.subscribe(setState);
    return () => void unsub();
  }, []);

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
  const [ids] = useState(() => ({
    server: uid('f'),
    collection: uid('f'),
    project: uid('f'),
    auth: uid('f'),
    apiVersion: uid('f'),
    ca: uid('f'),
    theme: uid('f'),
    token: uid('f'),
  }));
  const [added, setAdded] = useState<{ name: string; notice: ProfileNotice } | null>(null);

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
    void store.saveSettings(formBody()).then(async (ok) => {
      if (!ok || !dlg.open) return;
      clearToken();
      if (!(await store.entraSignIn()) || !dlg.open) return;
      dlg.close();
      if (opts.onSaved) opts.onSaved();
      else if (store.get().snapshot?.profile) void store.refresh();
    });
  }

  // Entra ID (desktop), the fallback for a directory or a machine where the browser sign-in
  // fails: saves the form, then a refresh starts the code sign-in, whose steps the banner shows.
  function useCode(): void {
    splitOrganization();
    void store.saveSettings(formBody()).then((ok) => {
      // Closed while saving: what follows is no longer asked for.
      if (!ok || !dlg.open) return;
      clearToken();
      dlg.close();
      opts.onSaved?.();
      void store.codeSignIn();
    });
  }

  function submit(ev: Event): void {
    ev.preventDefault();
    // Enter in the server field submits without a `change` event.
    if (connection) splitOrganization();
    const before = activeProject(store.get().snapshot?.settings ?? cur)?.id;
    const body = formBody();
    void store.saveSettings(body).then(async (ok) => {
      if (!ok || !dlg.open) return;
      clearToken();
      // A new project: learn its GUID and process first, so a shared profile is found.
      if (connection && activeProject(store.get().snapshot?.settings)?.id !== before) await store.learnProject();
      if (!dlg.open) return;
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

  return (
    <form method="dialog" class="form" onSubmit={submit}>
      <h2 id="settings-title">{opts.required ? 'Connect to Azure DevOps' : 'Settings'}</h2>
      <ErrorBox state={state} />
      {connection && (
        <>
          <Field
            id={ids.server}
            label="Server or organization URL"
            hint="Azure DevOps Server: the server root including any virtual directory, e.g. https://tfs.example.com/tfs. Azure DevOps Services: https://dev.azure.com/<organization>."
          >
            <input
              type="url"
              required
              autocomplete="off"
              placeholder="https://tfs.example.com/tfs"
              id={ids.server}
              value={fields.server}
              onInput={(e) => set({ server: e.currentTarget.value, orgNote: '' })}
              onChange={splitOrganization}
            />
          </Field>
          <p class="hint" hidden={!fields.orgNote}>
            {fields.orgNote}
          </p>
          <Field
            id={ids.collection}
            label="Collection"
            hint="Azure DevOps Server: the collection, usually DefaultCollection. Azure DevOps Services: the organization."
          >
            <input
              type="text"
              required
              autocomplete="off"
              id={ids.collection}
              value={fields.collection}
              onInput={(e) => set({ collection: e.currentTarget.value })}
            />
          </Field>
          <Field id={ids.project} label="Project">
            <input
              type="text"
              required
              autocomplete="off"
              id={ids.project}
              value={fields.project}
              onInput={(e) => set({ project: e.currentTarget.value })}
            />
          </Field>
          <Field id={ids.auth} label="Authentication">
            <select
              id={ids.auth}
              value={fields.auth}
              onChange={(e) => set({ auth: e.currentTarget.value as AuthKind })}
            >
              <option value="pat">Personal access token</option>
              <option value="windows" disabled={services}>
                Windows integrated (experimental)
              </option>
              <option value="entra" hidden={!services} disabled={!services}>
                Microsoft Entra ID
              </option>
            </select>
          </Field>
          <p class="hint" hidden={!services}>
            Azure DevOps Services takes a personal access token or a Microsoft Entra ID sign-in. Windows integrated
            sign-in applies to Azure DevOps Server only.
          </p>
          {/* Entra ID: no token to type. The sign-in: in the browser, or with a code (the fallback). */}
          <p class="hint" hidden={!entra}>
            {signedIn
              ? 'Signed in with Microsoft Entra ID. The sign-in is kept in the OS keyring; Forget token signs out.'
              : 'Select Sign in with Microsoft to sign in in your browser. If that cannot work here, select Use a code instead: adomap shows a web address and a code to enter there, in any browser; then select Refresh. The sign-in is kept in the OS keyring.'}
          </p>
          <div class="field" hidden={!signInShown}>
            <div class="row">
              {/* Signed in, it signs in again (another account): no longer the main action. */}
              <Button cls={signedIn ? '' : 'primary'} disabled={state.busy} onClick={signIn}>
                Sign in with Microsoft
              </Button>
            </div>
            <p class="hint">Opens your browser to sign in with your Microsoft account, then comes back here.</p>
            <Button cls="link" hidden={!signInShown || signedIn} disabled={state.busy} onClick={useCode}>
              Use a code instead
            </Button>
          </div>
          <Field id={ids.apiVersion} label="API version">
            <input
              type="text"
              autocomplete="off"
              id={ids.apiVersion}
              value={fields.apiVersion}
              onInput={(e) => set({ apiVersion: e.currentTarget.value })}
            />
          </Field>
          <div class="field check">
            <input
              type="checkbox"
              id="allow-http"
              checked={fields.allowHttp}
              onChange={(e) => set({ allowHttp: e.currentTarget.checked })}
            />
            <label for="allow-http">Allow plain HTTP</label>
          </div>
          <p class="hint warn" hidden={!fields.allowHttp}>
            Plain HTTP sends your token unencrypted. Use it only on a network you trust.
          </p>
          <Field
            id={ids.ca}
            label="CA certificate (PEM file path)"
            hint="Optional. Added to the OS trust store; certificate errors are never ignored."
          >
            <input
              type="text"
              autocomplete="off"
              placeholder="/path/to/ca.pem"
              id={ids.ca}
              value={fields.ca}
              onInput={(e) => set({ ca: e.currentTarget.value })}
            />
          </Field>
        </>
      )}
      <Field id={ids.theme} label="Theme">
        <select id={ids.theme} value={fields.theme} onChange={(e) => set({ theme: e.currentTarget.value as Theme })}>
          <option value="system">Follow system</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
      </Field>
      {connection && (
        <>
          <Field id={ids.token} label="Token" hint={tokenHint}>
            {/* Uncontrolled: the token is never copied into state nor rendered back. */}
            <input
              type="password"
              autocomplete="new-password"
              id={ids.token}
              ref={token}
              disabled={fields.auth !== 'pat'}
            />
          </Field>
          <div class="row">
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
          <div class="field check">
            <input
              type="checkbox"
              id="diagnose"
              checked={fields.diagnose}
              onChange={(e) => set({ diagnose: e.currentTarget.checked })}
            />
            <label for="diagnose">Diagnose mode</label>
            <Button onClick={() => void store.revealTrace()}>Reveal trace</Button>
          </div>
        </>
      )}
      <div class="actions">
        <Button hidden={opts.required} onClick={() => dlg.close()}>
          Cancel
        </Button>
        <button type="submit" class="primary" disabled={state.busy}>
          Save
        </button>
      </div>
    </form>
  );
}

/** Opens the settings dialog. Backend validation errors are shown inside it. */
export function openSettings(store: Store, opts: SettingsOptions): void {
  const connection = opts.connection ?? true;
  const snap = store.get().snapshot;
  const cur = snap?.settings ?? DEFAULT_SETTINGS;
  const tokenHint = snap?.has_token
    ? 'A token is stored. Leave empty to keep it.'
    : 'No token stored yet. Stored in the OS keyring only.';

  const dlg = h('dialog', { class: 'dialog', 'aria-labelledby': 'settings-title' });
  if (opts.required) dlg.addEventListener('cancel', (ev) => ev.preventDefault());
  dlg.addEventListener('close', () => {
    render(null, dlg);
    dlg.remove();
  });

  store.clearError();
  render(
    <SettingsView store={store} opts={opts} dlg={dlg} connection={connection} cur={cur} tokenHint={tokenHint} />,
    dlg,
  );
  document.body.append(dlg);
  dlg.showModal();
  dlg.querySelector<HTMLElement>(connection ? 'input[type="url"]' : 'select')?.focus();
}
