import m from 'mithril';
import { Button, ThemeManager } from 'mithril-materialized';
import 'mithril-materialized/index.css';
import './styles.css';

ThemeManager.setUseLocalStorage(false);
ThemeManager.initialize('auto');

const App = {
  view: () =>
    m('.container', [
      m('header', [
        m('p.eyebrow', 'Local scaffold'),
        m('h1', 'Workspace Platform'),
        m('p', 'A minimal starting point for an independently operated workspace.'),
      ]),
      m('section.card', { 'aria-labelledby': 'status-heading' }, [
        m('h2#status-heading', 'Standalone profile'),
        m('p', 'This demo is a static frontend. It does not connect to a managed API.'),
        m(Button, {
          label: 'Ready to build',
          disabled: true,
        }),
      ]),
    ]),
};

m.mount(document.getElementById('app')!, App);
