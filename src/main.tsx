import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { APIProvider } from '@vis.gl/react-google-maps';
import App from './App.tsx';
import './index.css';

// Case A Google Maps Platform Quota Defense (module root before render)
const dispatchQuotaEvent = () => {
  window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
};

(window as unknown as { gm_authFailure?: () => void }).gm_authFailure = () => {
  dispatchQuotaEvent();
};

const originalConsoleError = console.error;
console.error = (...args: unknown[]) => {
  const joined = args.map((arg) => (typeof arg === 'string' ? arg : String(arg ?? ''))).join(' ');
  if (/OverQuotaMapError|QuotaExceededError|OVER_QUERY_LIMIT|RESOURCE_EXHAUSTED/i.test(joined)) {
    dispatchQuotaEvent();
  }
  originalConsoleError.apply(console, args);
};

const GOOGLE_MAPS_API_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <APIProvider
      apiKey={GOOGLE_MAPS_API_KEY}
      language="en"
      region="US"
      internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio', 'gmp_git_agentskills_v1']}
    >
      <App />
    </APIProvider>
  </StrictMode>
);
