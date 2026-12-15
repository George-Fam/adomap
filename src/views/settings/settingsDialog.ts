import type { AuthKind } from '../../api/generated/AuthKind';
import type { SettingsForm } from '../../api/generated/SettingsForm';
import type { Theme } from '../../api/generated/Theme';
import { activeProject, DEFAULT_SETTINGS, withProjectName } from '../../domain/settings';
import type { Store } from '../../state/store';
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
    ],
    conn.auth,
  );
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
    h('h2', { id: 'settings-title' }, opts.required ? 'Connect to Azure DevOps Server' : 'Settings'),
    errorBox,
    ...(connection
      ? [
          field('Server URL', server, 'Server root including any virtual directory.'),
          field('Collection', collection),
          field('Project', project),
          field('Authentication', auth),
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
    token.disabled = auth.value !== 'pat';
    save.disabled = store.get().busy;
    forget.disabled = !store.get().snapshot?.has_token;
  }
  allowHttp.addEventListener('change', render);
  auth.addEventListener('change', render);
  const unsub = store.subscribe(render);

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    // The extension shows no connection fields: they keep their values.
    const edited = connection
      ? withProjectName(
          {
            ...cur,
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
      : cur;
    const body: SettingsForm = {
      settings: { ...edited, theme: theme.value as Theme, diagnose: diagnose.checked },
      token: token.value,
    };
    void store.saveSettings(body).then((ok) => {
      if (!ok) return;
      token.value = '';
      dlg.close();
      opts.onSaved?.();
    });
  });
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
