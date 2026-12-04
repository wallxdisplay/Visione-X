import '@wallx-play/ui/tokens.css';
import '@wallx-play/render/render.css';
import './player.css';

import i18n from 'i18next';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initReactI18next } from 'react-i18next';
import { RenderDataProvider } from '@wallx-play/render';
// Only the renderer's texts (screens render in English, like the Android player).
import { library, render } from '../../../web/src/locales/en/content.json';
import { agentRenderData } from './agentData';
import { App } from './App';

void i18n.use(initReactI18next).init({
  lng: 'en',
  resources: { en: { translation: { render, library: { status: library.status } } } },
  interpolation: { escapeValue: false },
});

// Kiosk: no context menu, no text selection, no accidental zoom.
window.addEventListener('contextmenu', (e) => e.preventDefault());

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RenderDataProvider value={agentRenderData}>
      <App />
    </RenderDataProvider>
  </StrictMode>,
);
