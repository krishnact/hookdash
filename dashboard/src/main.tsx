import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.tsx';
import { initCardResizeMode } from './utils/cardResizeMode.ts';
import { initTheme } from './utils/theme.ts';
import './styles/index.css';

initTheme();
initCardResizeMode();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
