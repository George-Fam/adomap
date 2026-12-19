import { bootExtension } from './ext/boot';
import { loadBridge } from './ext/loadWasm';
import { SERVICE } from './ext/sdk';
import { fakeSdk } from './ext/testing';
import './styles/index.css';
import './styles/settings.css';

/**
 * Dev entry (`npm run ext:dev`, `extension/dev.html`): the extension page with the in-memory
 * SDK host of the tests instead of Azure DevOps. The collection URL is this page's own origin,
 * which Vite proxies to adomap-mock; start the mock with the fake host's token
 * (`--bearer synthetic-token-0000-not-real`). The saved profile lives in memory until reload.
 * `?collection=` and `?project=` default to the synthetic scenario's names; `?projectId=` sets the
 * project's id (default a fixed fake one), e.g. to the mock's id so its team list is served.
 */
const params = new URLSearchParams(location.search);
const collection = params.get('collection') ?? 'DefaultCollection';
const project = params.get('project') ?? 'Atlas';
const { sdk } = fakeSdk({
  project: { id: params.get('projectId') ?? '00000000-0000-4000-8000-0000000000de', name: project },
  services: {
    [SERVICE.location]: {
      getResourceAreaLocation: async () => `${location.origin}/${encodeURIComponent(collection)}/`,
    },
  },
});

const root = document.getElementById('app');
if (root) void bootExtension({ sdk, loadBridge, root });
