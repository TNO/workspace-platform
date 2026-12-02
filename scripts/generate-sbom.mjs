import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const rootManifest = JSON.parse(readFileSync('package.json', 'utf8'));
const workspaces = JSON.parse(execFileSync(
  'pnpm',
  ['list', '--recursive', '--prod', '--depth', 'Infinity', '--json'],
  { encoding: 'utf8' },
));

function packageUrl(name, version) {
  const packageName = name.startsWith('@') ? `%40${name.slice(1)}` : name;
  return `pkg:npm/${packageName}@${version}`;
}

const components = new Map();
const relationships = new Map();
const visited = new Set();

function addDependencies(ownerRef, dependencyMap) {
  for (const [name, dependency] of Object.entries(dependencyMap ?? {})) {
    if (typeof dependency.version !== 'string') continue;
    const ref = packageUrl(name, dependency.version);
    components.set(ref, {
      type: 'library',
      name,
      version: dependency.version,
      'bom-ref': ref,
    });
    const dependencies = relationships.get(ownerRef) ?? new Set();
    dependencies.add(ref);
    relationships.set(ownerRef, dependencies);
    if (!visited.has(ref)) {
      visited.add(ref);
      addDependencies(ref, dependency.dependencies);
    }
  }
}

const rootRef = packageUrl(rootManifest.name, rootManifest.version);
for (const workspace of workspaces) {
  const workspaceRef = packageUrl(workspace.name, workspace.version);
  if (workspaceRef !== rootRef) {
    components.set(workspaceRef, {
      type: 'library',
      name: workspace.name,
      version: workspace.version,
      'bom-ref': workspaceRef,
    });
  }
  addDependencies(workspaceRef, workspace.dependencies);
}

const bom = {
  bomFormat: 'CycloneDX',
  specVersion: '1.6',
  serialNumber: `urn:uuid:${randomUUID()}`,
  version: 1,
  metadata: {
    timestamp: new Date().toISOString(),
    component: {
      type: 'application',
      name: rootManifest.name,
      version: rootManifest.version,
      'bom-ref': rootRef,
    },
  },
  components: [...components.values()].filter((component) => typeof component === 'object')
    .sort((left, right) => left['bom-ref'].localeCompare(right['bom-ref'])),
  dependencies: [...new Set([rootRef, ...components.keys()])]
    .map((ref) => ({
      ref,
      dependsOn: [...(relationships.get(ref) ?? [])].sort(),
    }))
    .sort((left, right) => left.ref.localeCompare(right.ref)),
};

writeFileSync('sbom.json', `${JSON.stringify(bom, null, 2)}\n`);
