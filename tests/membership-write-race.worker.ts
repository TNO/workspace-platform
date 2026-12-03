import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { AuthorizationError, createSqliteStorage } from '../packages/storage-sqlite/src/index.js';

interface WorkerInput {
  databasePath: string;
  gate: SharedArrayBuffer;
  subject: string;
}

if (!parentPort) throw new Error('This module must run in a worker thread.');

const input: WorkerInput = workerData;
const gate = new Int32Array(input.gate);
const storage = createSqliteStorage(new DatabaseSync(input.databasePath));
const owner = { issuer: 'https://identity.example.test/', subject: 'owner' };
const admin = { issuer: owner.issuer, subject: input.subject };
Atomics.add(gate, 0, 1);
Atomics.notify(gate, 0);
Atomics.wait(gate, 1, 0);

try {
  await storage.setMembership({
    workspaceId: 'workspace-1',
    actor: owner,
    member: admin,
    role: 'member',
  });
  parentPort.postMessage('updated');
} catch (error) {
  if (error instanceof AuthorizationError) {
    parentPort.postMessage('rejected');
  } else {
    parentPort.postMessage(error instanceof Error ? error.message : 'unknown failure');
  }
} finally {
  await storage.close();
}
