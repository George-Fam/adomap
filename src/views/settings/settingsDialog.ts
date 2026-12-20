import type { AuthKind } from '../../api/generated/AuthKind';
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
} from '../../domain/settings';
import type { Store } from '../../state/store';
import { openProfile } from '../profile/profileView';
import { banner, button, field, h, select } from '../shared/dom';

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

/** Opens the settings dialog. Backend validation errors are shown inside it. */
export function openSettings(store: Store, opts: SettingsOptions): void {
  const connection = opts.connection ?? true;
  const snap = store.get().snapshot;
  const cur = snap?.settings ?? DEFAULT_SETTINGS;
  const conn = cur.connection;
  const hasToken = snap?.has_token ?? false;

  const dlg = h('dialog', { class: 'dialog', 'aria-labelledby': 'settings-title' });
  const errorBox = h('div', { class: 'dialog-error' });

  const server = h('input', {
    type: 'url',
    required: true,
    autocomplete: 'off',
    placeholder: 'https://tfs.example.com/tfs',
  });
  server.value = conn.server_url;
  const collection = h('input', { type: 'text', required: true, autocomplete: 'off' });
  collection.value = conn.collection;
  const project = h('input', { type: 'text', required: true, autocomplete: 'off' });
  project.value = activeProject(cur)?.name ?? '';
  const auth = select(
    [
      ['pat', 'Personal access token'],
      ['windows', 'Windows integrated (experimental)'],
      ['entra', 'Microsoft Entra ID'],
    ],
    conn.auth,
  );
  const windowsOption = auth.querySelector<HTMLOptionElement>('option[value="windows"]');
  const entraOption = auth.querySelector<HTMLOptionElement>('option[value="entra"]');
  const servicesAuthHint = h(
    'p',
    { class: 'hint' },
    'Azure DevOps Services takes a personal access token or a Microsoft Entra ID sign-in. Windows integrated sign-in applies to Azure DevOps Server only.',
  );
  // Entra ID: no token to type. The sign-in: in the browser, or with a code (the fallback).
  const entraHint = h('p', { class: 'hint' });
  // An organization URL typed as the server is split into server and collection.
  const orgNote = h('p', { class: 'hint' });
  /** Splits an organization URL in the server field into server and collection, with a note. */
  function splitOrganization(): void {
    const org = servicesOrganization(server.value);
    if (!org) return;
    const typed = server.value.trim();
    server.value = org.server_url;
    collection.value = org.collection;
    orgNote.textContent = `${typed} is saved as server ${org.server_url}, collection (organization) ${org.collection}.`;
  }
  const apiVersion = h('input', { type: 'text', autocomplete: 'off' });
  apiVersion.value = conn.api_version;
  const allowHttp = h('input', { type: 'checkbox' });
  allowHttp.checked = conn.allow_http;
  const httpWarn = h(
    'p',
    { class: 'hint warn' },
    'Plain HTTP sends your token unencrypted. Use it only on a network you trust.',
  );
  const ca = h('input', { type: 'text', autocomplete: 'off', placeholder: '/path/to/ca.pem' });
  ca.value = conn.ca_cert_path;
  const theme = select(
    [
      ['system', 'Follow system'],
      ['light', 'Light'],
      ['dark', 'Dark'],
    ],
    cur.theme,
  );
  const token = h('input', { type: 'password', autocomplete: 'new-password' });
  const tokenHint = hasToken
    ? 'A token is stored. Leave empty to keep it.'
    : 'No token stored yet. Stored in the OS keyring only.';

  const forget = button('Forget token', () => {
    void store.clearToken().then((ok) => {
      if (ok) opts.onSaved?.();
      render();
    });
  });
  forget.disabled = !hasToken;
  // Entra ID (desktop): saves the form, then signs in in the system browser. Signed in: the
  // dialog closes and the next step runs (first launch: the profile), else a profiled project
  // is fetched.
  const signIn = button(
    'Sign in with Microsoft',
    () => {
      splitOrganization();
      void store.saveSettings(formBody()).then(async (ok) => {
        if (!ok) return;
        token.value = '';
        if (!(await store.entraSignIn())) return render();
        dlg.close();
        if (opts.onSaved) opts.onSaved();
        else if (store.get().snapshot?.profile) void store.refresh();
      });
    },
    'primary',
  );
  const signInHint = h(
    'p',
    { class: 'hint' },
    'Opens your browser to sign in with your Microsoft account, then comes back here.',
  );
  const signInRow = h('div', { class: 'row' }, signIn);
  // Entra ID (desktop), the fallback for a directory or a machine where the browser sign-in
  // fails: saves the form, then a refresh starts the code sign-in, whose steps the banner shows.
  const useCode = button(
    'Use a code instead',
    () => {
      splitOrganization();
      void store.saveSettings(formBody()).then((ok) => {
        if (!ok) return;
        token.value = '';
        dlg.close();
        opts.onSaved?.();
        void store.codeSignIn();
      });
    },
    'link',
  );
  const signInBlock = h('div', { class: 'field' }, signInRow, signInHint, useCode);

  const checkRow = h('div', { class: 'field check' }, allowHttp, h('label', { for: 'allow-http' }, 'Allow plain HTTP'));
  allowHttp.id = 'allow-http';

  // Diagnose mode (desktop): a redacted trace of every request, in the app data directory.
  const diagnose = h('input', { type: 'checkbox', id: 'diagnose' });
  diagnose.checked = cur.diagnose;
  const revealTrace = button('Reveal trace', () => void store.revealTrace());
  const diagnoseRow = h(
    'div',
    { class: 'field check' },
    diagnose,
    h('label', { for: 'diagnose' }, 'Diagnose mode'),
    revealTrace,
  );

  const save = h('button', { type: 'submit', class: 'primary' }, 'Save');
  const cancel = button('Cancel', () => dlg.close());
  cancel.hidden = opts.required;

  const form = h(
    'form',
    { method: 'dialog', class: 'form' },
    h('h2', { id: 'settings-title' }, opts.required ? 'Connect to Azure DevOps' : 'Settings'),
    errorBox,
    ...(connection
      ? [
          field(
            'Server or organization URL',
            server,
            'Azure DevOps Server: the server root including any virtual directory, e.g. https://tfs.example.com/tfs. Azure DevOps Services: https://dev.azure.com/<organization>.',
          ),
          orgNote,
          field(
            'Collection',
            collection,
            'Azure DevOps Server: the collection, usually DefaultCollection. Azure DevOps Services: the organization.',
          ),
          field('Project', project),
          field('Authentication', auth),
          servicesAuthHint,
          entraHint,
          signInBlock,
          field('API version', apiVersion),
          checkRow,
          httpWarn,
          field(
            'CA certificate (PEM file path)',
            ca,
            'Optional. Added to the OS trust store; certificate errors are never ignored.',
          ),
        ]
      : []),
    field('Theme', theme),
    ...(connection ? [field('Token', token, tokenHint), h('div', { class: 'row' }, forget)] : []),
    ...(connection ? [diagnoseRow] : []),
    h('div', { class: 'actions' }, cancel, save),
  );
  dlg.append(form);

  function render(): void {
    errorBox.replaceChildren();
    const err = store.get().error;
    if (err) errorBox.append(banner('error', err.message));
    httpWarn.hidden = !allowHttp.checked;
    // Services: a personal access token or Entra ID; Server: a token or Windows sign-in.
    const services = isServicesHost(server.value);
    if (windowsOption) windowsOption.disabled = services;
    if (entraOption) entraOption.hidden = entraOption.disabled = !services;
    if (services && auth.value === 'windows') auth.value = 'pat';
    if (!services && auth.value === 'entra') auth.value = 'pat';
    servicesAuthHint.hidden = !services;
    const entra = auth.value === 'entra';
    const saved = store.get().snapshot;
    const signedIn = !!saved?.has_token && saved.settings?.connection.auth === 'entra';
    entraHint.hidden = !entra;
    entraHint.textContent = signedIn
      ? 'Signed in with Microsoft Entra ID. The sign-in is kept in the OS keyring; Forget token signs out.'
      : 'Select Sign in with Microsoft to sign in in your browser. If that cannot work here, select Use a code instead: adomap shows a web address and a code to enter there, in any browser; then select Refresh. The sign-in is kept in the OS keyring.';
    signInBlock.hidden = !(entra && store.browserSignIn);
    signIn.disabled = store.get().busy;
    // Signed in, it signs in again (another account): no longer the main action.
    signIn.classList.toggle('primary', !signedIn);
    useCode.hidden = !(entra && store.browserSignIn) || signedIn;
    useCode.disabled = store.get().busy;
    orgNote.hidden = !orgNote.textContent;
    token.disabled = auth.value !== 'pat';
    save.disabled = store.get().busy;
    forget.disabled = !store.get().snapshot?.has_token;
  }
  allowHttp.addEventListener('change', render);
  auth.addEventListener('change', render);
  server.addEventListener('input', () => {
    orgNote.textContent = '';
    render();
  });
  server.addEventListener('change', () => {
    splitOrganization();
    render();
  });
  const unsub = store.subscribe(render);

  /** The form to save: the settings as saved now, with the fields of the dialog. */
  function formBody(): SettingsForm {
    // The settings as saved now, not as the dialog opened: a refresh or detection since may
    // have learnt the project's GUID or process. Only the fields of the form change.
    const base = store.get().snapshot?.settings ?? cur;
    // The extension shows no connection fields: they keep their values.
    const edited = connection
      ? withProjectName(
          {
            ...base,
            connection: {
              server_url: server.value.trim(),
              collection: collection.value.trim(),
              auth: auth.value as AuthKind,
              api_version: apiVersion.value.trim(),
              allow_http: allowHttp.checked,
              ca_cert_path: ca.value.trim(),
            },
          },
          project.value.trim(),
        )
      : base;
    return {
      settings: { ...edited, theme: theme.value as Theme, diagnose: diagnose.checked },
      token: token.value,
    };
  }

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    // Enter in the server field submits without a `change` event.
    if (connection) splitOrganization();
    const before = activeProject(store.get().snapshot?.settings ?? cur)?.id;
    const body = formBody();
    void store.saveSettings(body).then(async (ok) => {
      if (!ok) return;
      token.value = '';
      // A new project: learn its GUID and process first, so a shared profile is found.
      if (connection && activeProject(store.get().snapshot?.settings)?.id !== before) await store.learnProject();
      const snapAfter = store.get().snapshot;
      const added = activeProject(snapAfter?.settings);
      // A project was added: say which profile it uses, or offer a choice for an unknown process.
      if (connection && added && added.id !== before && profileNotice(snapAfter)) {
        showAdded(added.name);
        return;
      }
      dlg.close();
      opts.onSaved?.();
    });
  });
  /** After adding a project: the profile it uses, or detect / preset / collection default. */
  function showAdded(name: string): void {
    const notice = profileNotice(store.get().snapshot);
    if (!notice) return;
    const done = (): void => {
      dlg.close();
      opts.onSaved?.();
    };
    const step = h('div', { class: 'form' }, h('h2', { id: 'settings-title' }, `Project ${name} added`), errorBox);
    step.append(banner(notice.kind === 'unknown_process' ? 'warning' : 'info', notice.text));
    const actions = h('div', { class: 'actions' });
    if (notice.kind === 'unknown_process') {
      actions.append(
        button('Detect or pick a preset…', () => {
          dlg.close();
          openProfile(store, { guide: true, onSaved: opts.onSaved });
        }),
        button(
          'Use the collection default',
          () => {
            // A known process takes the collection default as its own, so the next project
            // on it reuses the profile. While the process is unknown there is nothing to record.
            const s = store.get().snapshot?.settings;
            if (!notice.templateId || !s) return done();
            const next = withProcessDefault(s, notice.templateId, notice.profileId);
            void store.saveSettings({ settings: next, token: '' }).then((ok) => (ok ? done() : render()));
          },
          'primary',
        ),
      );
    } else actions.append(button('OK', done, 'primary'));
    step.append(actions);
    form.replaceWith(step);
    render();
    (actions.lastElementChild as HTMLElement | null)?.focus();
  }

  if (opts.required) dlg.addEventListener('cancel', (ev) => ev.preventDefault());
  dlg.addEventListener('close', () => {
    unsub();
    dlg.remove();
  });

  store.clearError();
  document.body.append(dlg);
  render();
  dlg.showModal();
  (connection ? server : theme).focus();
}
