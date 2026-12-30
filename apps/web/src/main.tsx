import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PROTOCOL_VERSION, ROUTES, SERVER_EVENTS } from '@agentsplit/protocol';
import './styles.css';

function App() {
  const [ready, setReady] = useState(false);
  return (
    <main className="shell">
      <p className="eyebrow">R1 工程骨架</p>
      <h1>AgentSplit Rewrite Shell</h1>
      <p className="lead">这是独立的新架构渲染层空壳，不替换当前运行中的 AgentSplit 界面。</p>
      <dl className="facts">
        <div>
          <dt>Protocol</dt>
          <dd>v{PROTOCOL_VERSION}</dd>
        </div>
        <div>
          <dt>Health route</dt>
          <dd>{ROUTES.health}</dd>
        </div>
        <div>
          <dt>Server events</dt>
          <dd>{SERVER_EVENTS.length}</dd>
        </div>
      </dl>
      <button type="button" onClick={() => setReady(true)}>
        {ready ? '骨架已就绪' : '检查骨架'}
      </button>
    </main>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('missing #root');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
