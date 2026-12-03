import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { createSqliteStorage, RevisionConflictError } from '../packages/storage-sqlite/src/index.js';

interface WorkerInput {
  databasePath: string;
  gate: SharedArrayBuffer;
  content: { writer: string };
}

if (!parentPort) throw new Error('This module must run in a worker thread.');

const input: WorkerInput = workerData;
const gate = new Int32Array(input.gate);
const storage = createSqliteStorage(new DatabaseSync(input.databasePath));
Atomics.add(gate, 0, 1);
Atomics.notify(gate, 0);
Atomics.wait(gate, 1, 0);

try {
  await storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: { issuer: 'https://id.example.test/', subject: 'owner-1' },
    mutationId: `race-${input.content.writer}`,
    expectedRevision: 1,
    content: input.content,
  });
  parentPort.postMessage('saved');
} catch (error) {
  if (error instanceof RevisionConflictError) {
    parentPort.postMessage('conflict');
  } else {
    parentPort.postMessage(error instanceof Error ? error.message : 'unknown failure');
  }
} finally {
  await storage.close();
}
