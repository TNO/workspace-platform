import m from 'mithril';
import type { LocalProvider, WorkspaceData } from '@workspace-platform/contracts';
import { createLocalProvider } from '@workspace-platform/local';
import { crimeScriptImportAdapter } from './crime-script-import.js';
import './styles.css';

let provider: LocalProvider | undefined;
let data: WorkspaceData = { schemaVersion: 1, workspaces: [] };
let message = '';
let error = '';

function showError(cause: unknown): void {
  error = cause instanceof Error ? cause.message : 'The local workspace could not be updated.';
  message = '';
  m.redraw();
}

function refresh(): void {
  try {
    if (!provider) {
      provider = createLocalProvider(window.localStorage, {
        importAdapters: [crimeScriptImportAdapter],
      });
    }
    data = provider.read();
    error = '';
    m.redraw();
  } catch (cause) {
    showError(cause);
  }
}

function exportData(): void {
  try {
    if (!provider) throw new Error('Local storage is unavailable.');
    const blob = new Blob([provider.export()], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'workspace-platform.json';
    link.click();
    URL.revokeObjectURL(url);
    message = 'Workspace exported.';
    error = '';
    m.redraw();
  } catch (cause) {
    showError(cause);
  }
}

async function importFile(event: Event): Promise<void> {
  const input = event.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  try {
    if (!provider) throw new Error('Local storage is unavailable.');
    provider.import(await file.text());
    refresh();
    message = 'Workspace imported and saved on this device.';
  } catch (cause) {
    showError(cause);
  } finally {
    input.value = '';
    m.redraw();
  }
}

function resetData(): void {
  if (!window.confirm('Reset local workspace data? A backup will be kept on this device.')) return;
  try {
    if (!provider) throw new Error('Local storage is unavailable.');
    provider.reset();
    refresh();
    message = 'Local workspace data was reset. A backup is available on this device.';
    m.redraw();
  } catch (cause) {
    showError(cause);
  }
}

refresh();

const App = {
  view: () =>
    m('.container', [
      m('header', [
        m('h1', 'Workspace Platform'),
        m('p', 'An offline workspace demo. Your data stays in this browser.'),
      ]),
      m('section.card', { 'aria-labelledby': 'standalone-heading' }, [
        m('h2#standalone-heading', 'Standalone profile'),
        m('p', 'No API or network service is used. Import, export, and reset operate on local browser storage.'),
        m('div.actions', [
          m('label.file-action', [
            'Import JSON',
            m('input', {
              type: 'file',
              accept: '.json,application/json',
              'aria-label': 'Import workspace or crime-script JSON',
              onchange: importFile,
            }),
          ]),
          m('button', { type: 'button', onclick: exportData }, 'Export workspace'),
          m('button', { type: 'button', onclick: resetData }, 'Reset local data'),
        ]),
        m('p', { role: 'status', 'aria-live': 'polite' }, message),
        error ? m('p.error', { role: 'alert' }, error) : null,
        m('h3', 'Saved workspaces'),
        data.workspaces.length
          ? m('ul', data.workspaces.map((workspace) =>
            m('li', { key: workspace.id }, [
              m('strong', `${workspace.name} · v${workspace.version}`),
              workspace.description ? m('p', workspace.description) : null,
            ]),
          ))
          : m('p', 'No local workspace data yet. Import a JSON file to get started.'),
        provider?.migrationBackup()
          ? m('p', 'A copy of the imported source is kept locally for migration recovery.')
          : null,
        provider?.backup() ? m('p', 'A backup of the previous workspace is available on this device.') : null,
      ]),
    ]),
};

const root = document.getElementById('app');
if (!root) throw new Error('Demo mount point is missing.');
m.mount(root, App);
