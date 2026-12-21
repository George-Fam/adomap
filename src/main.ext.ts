import { bootExtension } from './ext/boot';
import { hostSdk } from './ext/hostSdk';
import { loadBridge } from './ext/loadWasm';
import './styles/index.css';
import './styles/settings.css';

// Only entry point that imports the real Azure DevOps SDK (ext/hostSdk).
const root = document.getElementById('app');
if (root) void bootExtension({ sdk: hostSdk, loadBridge, root });
