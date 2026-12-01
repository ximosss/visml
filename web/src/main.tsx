import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { NotebookApp } from './features/shell/NotebookApp';
import './styles/tokens.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <NotebookApp />
  </StrictMode>,
);
