import semver from 'semver';

/** Where a repository says which Node it wants, at its root (ORC-532), and how each is read. */
const SOURCES: { path: string; label: string; read: (content: string) => string | undefined }[] = [
  { path: '.nvmrc', label: '.nvmrc', read: versionLine },
  { path: '.node-version', label: '.node-version', read: versionLine },
  { path: 'package.json', label: 'package.json (engines.node)', read: engines },
];

/** nvm's names of the LTS lines; `lts/*`, `node` and the like name no version to compare. */
const LTS: Record<string, string> = { 'lts/hydrogen': '18', 'lts/iron': '20', 'lts/jod': '22', 'lts/krypton': '24' };

export interface NodeDeclaration {
  label: string;
  value: string;
}

function versionLine(content: string): string | undefined {
  return content.split('\n').map((line) => line.replace(/#.*/, '').trim()).find(Boolean);
}

function engines(content: string): string | undefined {
  try {
    const node = (JSON.parse(content.replace(/^\uFEFF/, '')) as { engines?: { node?: unknown } } | null)?.engines?.node;
    return typeof node === 'string' ? node.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** The repository's own text, printed to a terminal and a log: no control character, and short. */
const shown = (value: string) => value.replace(/\p{Cc}/gu, '').slice(0, 60);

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
 * (`22` is any 22.x): the factory chooses no version (ORC-532). `ask`: `node --version` in the image, run only for a
 * repository that declares one.
 */
export async function nodeVersionWarnings(declared: readonly NodeDeclaration[], ask: () => Promise<{ code: number | null; stdout: string }>, image: string): Promise<string[]> {
  if (!declared.length) return [];
  const asks = (list: readonly NodeDeclaration[]) => list.map((d) => `${d.label} asks for Node ${shown(d.value)}`).join(', ');
  const node = await ask();
  const version = node.code === 0 ? semver.valid(node.stdout.trim()) : null;
  if (!version) return [`Warning: ${asks(declared)}, and the Node version of the runner image ${image} could not be read: compare them by hand.`];
  const unmet = declared.filter(({ value }) => {
    const name = value.toLowerCase();
    // A line this table does not name, older or newer, is not the image's: said.
    const range = LTS[name] ?? (/^lts\/[a-z]+$/.test(name) ? '<0.0.0' : value);
    return semver.validRange(range) !== null && !semver.satisfies(version, range);
  });
  if (!unmet.length) return [];
  return [
    `Warning: ${asks(unmet)}, and the runner image ${image} has Node ${version}: setup and checks run on it, and may pass here and fail in CI, or the reverse. ` +
      "Build a runner image on the repository's version (`--build-arg NODE_VERSION=…` of docker/runner.Dockerfile) and set FACTORY_RUNNER_IMAGE to it, " +
      `for every repository of this instance, or move the repository to Node ${semver.major(version)} (docs/repository-configuration.md#the-node-version).`,
  ];
}
