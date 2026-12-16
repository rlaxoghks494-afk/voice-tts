import { registerRootComponent } from 'expo';
import { createElement } from 'react';

import App from './App';
import { ErrorBoundary } from './src/ErrorBoundary';

registerRootComponent(() => createElement(ErrorBoundary, null, createElement(App)));
