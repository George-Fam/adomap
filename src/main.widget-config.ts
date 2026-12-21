import { hostWidgetSdk } from './ext/hostSdk';
import { loadBridge } from './ext/loadWasm';
import { bootWidgetConfig } from './ext/widgets/config';
import './styles/index.css';
import './styles/widget.css';

/** Web extension entry: the configuration page of the dashboard widgets (`extension/widget-config.html`). */
const root = document.getElementById('app');
if (root) bootWidgetConfig({ sdk: hostWidgetSdk, loadBridge, root });
