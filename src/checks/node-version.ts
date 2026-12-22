import semver from 'semver';

/** Where a repository says which Node it wants, at its root (ORC-532), and how each is read. */
const SOURCES: { path: string; label: string; read: (content: string) => string | undefined }[] = [
  { path: '.nvmrc', label: '.nvmrc', read: versionLine },
  { path: '.node-version', label: '.node-version', read: versionLine },
  { path: 'package.json', label: 'package.json (engines.node)', read: engines },
];

/** nvm's names of the LTS lines; `lts/*`, `node` and the like name no version to compare. */
const LTS: Record<string, string> = { 'lts/fermium': '14', 'lts/gallium': '16', 'lts/hydrogen': '18', 'lts/iron': '20', 'lts/jod': '22', 'lts/krypton': '24' };

export interface NodeDeclaration {
  label: string;
  value: string;
}

function versionLine(content: string): string | undefined {
  return content.split('\n').map((line) => line.replace(/#.*/, '').trim()).find(Boolean);
}

function engines(content: string): string | undefined {
  try {
    const node = (JSON.parse(content) as { engines?: { node?: unknown } } | null)?.engines?.node;
    return typeof node === 'string' ? node.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** `read`: a file at the root of the commit, undefined without it. */
export async function declaredNode(read: (path: string) => Promise<string | undefined>): Promise<NodeDeclaration[]> {
  const declared = await Promise.all(
    SOURCES.map(async (source) => {
      const content = await read(source.path);
      const value = content === undefined ? undefined : source.read(content);
      return value ? [{ label: source.label, value }] : [];
    }),
  );
  return declared.flat();
}

/**
 * The warning of a repository whose declarations the runner image's Node does not satisfy, at the precision they are written
 * (`22` is any 22.x): the factory chooses no version (ORC-532). `output`: what `node --version` printed in the image,
 * undefined when it could not be asked.
 */
export function nodeVersionWarnings(declared: readonly NodeDeclaration[], output: string | undefined, image: string): string[] {
  if (!declared.length) return [];
  const asks = (list: readonly NodeDeclaration[]) => list.map((d) => `${d.label} asks for Node ${d.value}`).join(', ');
  const version = semver.valid(output?.trim());
  if (!version) return [`Warning: ${asks(declared)}, and the Node version of the runner image ${image} could not be read: compare them by hand.`];
  const unmet = declared.filter(({ value }) => {
    const range = LTS[value.toLowerCase()] ?? value;
    return semver.validRange(range) !== null && !semver.satisfies(version, range);
  });
  if (!unmet.length) return [];
  return [
    `Warning: ${asks(unmet)}, and the runner image ${image} has Node ${version}: setup and checks run on it, and may pass here and fail in CI, or the reverse. ` +
      "Build a runner image on the repository's version (`--build-arg NODE_VERSION=…` of docker/runner.Dockerfile) and set FACTORY_RUNNER_IMAGE to it, " +
      `for every repository of this instance, or move the repository to Node ${semver.major(version)} (docs/repository-configuration.md#the-node-version).`,
  ];
}
