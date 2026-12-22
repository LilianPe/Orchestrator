import { describe, expect, it } from 'vitest';
import { declaredNode, nodeVersionWarnings } from './node-version.js';

const reads = (files: Record<string, string>) => async (path: string) => files[path];
const answers = (version: string | undefined) => async () => ({ code: version === undefined ? 1 : 0, stdout: `${version ?? ''}\n` });
const warnings = async (files: Record<string, string>, runner: string | undefined = 'v24.22.1') => nodeVersionWarnings(await declaredNode(reads(files)), answers(runner), 'factory-runner');

describe('the Node version a repository asks for (ORC-532)', () => {
  it('warns with both versions and what to do', async () => {
    const [warning, ...more] = await warnings({ '.nvmrc': '22\n' });
    expect(more).toEqual([]);
    expect(warning).toContain('.nvmrc asks for Node 22');
    expect(warning).toContain('factory-runner has Node 24.22.1');
    expect(warning).toContain('NODE_VERSION');
    expect(warning).toContain('FACTORY_RUNNER_IMAGE');
  });

  it.each([
    ['.nvmrc', 'v22.11.0\n'],
    ['.nvmrc', 'lts/jod\n'],
    ['.nvmrc', 'lts/gallium\n'],
    ['.node-version', '24.1.0\n'],
    ['package.json', '{"engines":{"node":"22.x"}}'],
    ['package.json', '{"engines":{"node":"^20 || ^22"}}'],
    ['package.json', '\uFEFF{"engines":{"node":"22.x"}}'],
  ])('warns on %s: %s', async (file, content) => {
    expect(await warnings({ [file]: content })).toHaveLength(1);
  });

  it.each([
    ['.nvmrc', '24\n'],
    ['.nvmrc', '# the LTS\nv24.22.1\n'],
    ['.nvmrc', 'lts/krypton\n'],
    ['.nvmrc', 'lts/*\n'],
    ['.node-version', '24.22\n'],
    ['package.json', '{"engines":{"node":">=18"}}'],
    ['package.json', '{"engines":{"pnpm":">=10"}}'],
    ['package.json', '{"engines":{"node":22}}'],
    ['package.json', 'not json'],
  ])('says nothing of %s: %s', async (file, content) => {
    expect(await warnings({ [file]: content })).toEqual([]);
  });

  it('names every declaration the runner does not satisfy, in one warning', async () => {
    const [warning] = await warnings({ '.nvmrc': '22', 'package.json': '{"engines":{"node":"^22"}}' });
    expect(warning).toContain('.nvmrc asks for Node 22');
    expect(warning).toContain('package.json (engines.node) asks for Node ^22');
  });

  it("says that the runner's version could not be read", async () => {
    const [warning] = await nodeVersionWarnings(await declaredNode(reads({ '.nvmrc': '22' })), answers(undefined), 'factory-runner');
    expect(warning).toContain('could not be read');
    expect(warning).toContain('.nvmrc asks for Node 22');
  });

  it("prints no control character of the repository's, and only its start", async () => {
    const [warning] = await nodeVersionWarnings(await declaredNode(reads({ '.nvmrc': `\u001b[2J${'9'.repeat(200)}` })), answers(undefined), 'factory-runner');
    expect(warning).not.toContain('\u001b');
    expect(warning!.length).toBeLessThan(200);
  });

  it('says nothing of a repository that declares none', async () => {
    expect(await warnings({}, undefined)).toEqual([]);
  });
});
