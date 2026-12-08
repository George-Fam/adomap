import { bootExtension } from './ext/boot';
import { hostSdk } from './ext/hostSdk';
import { loadBridge } from './ext/loadWasm';
import './styles/index.css';
import './styles/settings.css';

/** Web extension entry: the Azure DevOps hub. The only module that imports `ext/hostSdk` (the real SDK). */
const root = document.getElementById('app');
if (root) void bootExtension({ sdk: hostSdk, loadBridge, root });
