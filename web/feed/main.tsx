import { RegistryContext } from '@effect/atom-react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import '../styles.css';
import { registerThemes } from '../themes';
import { registry } from './client';
import { FeedApp } from './FeedApp';
import './feed.css';

registerThemes();

const root = document.getElementById('root');

if (root !== null)
  createRoot(root).render(
    <StrictMode>
      <RegistryContext.Provider value={registry}>
        <FeedApp />
      </RegistryContext.Provider>
    </StrictMode>,
  );
