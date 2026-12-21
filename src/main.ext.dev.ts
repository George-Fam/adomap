import { bootExtension } from './ext/boot';
import { loadBridge } from './ext/loadWasm';
import { SERVICE } from './ext/sdk';
import { fakeSdk } from './ext/testing';
import './styles/index.css';
import './styles/settings.css';

// Vite proxies this origin to adomap-mock; start the mock with --bearer synthetic-token-0000-not-real and pass ?projectId= matching the mock for team lists.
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
