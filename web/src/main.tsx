import { render } from 'preact';
import './tokens.css';
// latin subsets only, bundled locally (no network font loading)
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-500.css';
import '@fontsource/ibm-plex-mono/latin-600.css';
import './styles.css';
import { initPrefs } from './prefs';
import { App } from './App';

// theme and density attributes on <html> before the first render (no flash)
initPrefs();
render(<App />, document.getElementById('app')!);
