import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import { MiaThemeProvider } from './theme';
import { WorkspacePreferencesProvider } from './workspacePreferences';
import './styles.css';
createRoot(document.getElementById('root')!).render(<BrowserRouter><MiaThemeProvider><WorkspacePreferencesProvider><App /></WorkspacePreferencesProvider></MiaThemeProvider></BrowserRouter>);
