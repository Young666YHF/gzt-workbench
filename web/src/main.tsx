import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { App } from './App.tsx';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('index.html has no #root');

createRoot(root).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
);

// The built pages keep their shell and their files with a service worker, so that the workbench opens from a home screen while this computer has no network (see public/sw.js: it never comes near the data). In development there is no worker to register.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  // Once the page is on screen: the worker's own asking is not to come before what the page needs.
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((err: unknown) => {
      // Nothing of the page depends on the worker; a page that could not register it is a page as any other.
      console.error('the service worker was not registered', err);
    });
  });
}
