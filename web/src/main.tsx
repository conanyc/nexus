import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.tsx';
import { applyCachedTheme } from './lib/theme.ts';
import { initLang } from './lib/i18n.ts';
import './styles.css';

// 首屏同步应用缓存的主题与语言，避免闪白/闪文
applyCachedTheme();
initLang();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
