import { hostWidgetSdk } from './ext/hostSdk';
import { loadBridge } from './ext/loadWasm';
import { bootWidgetConfig } from './ext/widgets/config';
import { widgetKind } from './ext/widgets/settings';
import './styles/index.css';
import './styles/widget.css';

const root = document.getElementById('app');
if (root) bootWidgetConfig({ sdk: hostWidgetSdk, loadBridge, root }, widgetKind(document.body.dataset.widget));
