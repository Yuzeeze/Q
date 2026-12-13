import { createRoot } from 'react-dom/client';
import './styles.css';
import './workbench.css';
import './desktop.css';
import './dialog-glass.css';
import './liquid-glass.css';
import { App } from './App.tsx';

const root = document.getElementById('root');
if (!root) throw new Error('Missing application root');
createRoot(root).render(<App />);
