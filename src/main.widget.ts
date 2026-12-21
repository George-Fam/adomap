import { hostWidgetSdk } from './ext/hostSdk';
import { loadBridge } from './ext/loadWasm';
import { bootWidget } from './ext/widgets/widget';
import { widgetKind } from './ext/widgets/settings';
import './styles/index.css';
import './styles/sprint.css';
import './styles/widget.css';

const root = document.getElementById('app');
const kind = widgetKind(document.body.dataset.widget);
if (root && kind) bootWidget({ sdk: hostWidgetSdk, loadBridge, root }, kind);
