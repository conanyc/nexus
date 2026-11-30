import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.tsx';
import { applyCachedTheme } from './lib/theme.ts';
import { initLang } from './lib/i18n.ts';
import './styles.css';

// Synchronously apply the cached theme and language on first paint to avoid a white flash / flash of untranslated text
applyCachedTheme();
initLang();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
