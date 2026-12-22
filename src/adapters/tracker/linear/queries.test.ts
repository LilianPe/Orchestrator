import { Kind, parse, type DocumentNode, type FieldNode, type SelectionSetNode } from 'graphql';
import { describe, expect, it } from 'vitest';
import { Q } from './queries.js';

/** Linear's ceiling for one query (https://linear.app/developers/rate-limiting). */
const MAX_COMPLEXITY = 10_000;

const fields = (set: SelectionSetNode): FieldNode[] =>
  set.selections.map((s) => {
    if (s.kind !== Kind.FIELD) throw new Error('fragments are not counted here');
    return s;
  });

const isList = (f: FieldNode) => !!f.selectionSet && fields(f.selectionSet).some((c) => c.name.value === 'nodes' || c.name.value === 'edges');

/** The page a list asks for: its `first` or `last`, written in the document. */
function pageSize(f: FieldNode): number | undefined {
  const value = f.arguments?.find((a) => a.name.value === 'first' || a.name.value === 'last')?.value;
  return value?.kind === Kind.INT ? Number(value.value) : undefined;
}

/** Linear's formula: 0.1 a property, 1 an object, a list's nodes times its page, 50 when it names none; `pageInfo` counted once. */
function cost(set: SelectionSetNode, page = 1): number {
  return fields(set).reduce((total, f) => {
    if (!f.selectionSet) return total + 0.1;
    if (isList(f)) return total + cost(f.selectionSet, pageSize(f) ?? 50);
    return total + (f.name.value === 'nodes' ? page : 1) * (1 + cost(f.selectionSet));
  }, 0);
}

function lists(set: SelectionSetNode): FieldNode[] {
  return fields(set).flatMap((f) => (f.selectionSet ? [...(isList(f) ? [f] : []), ...lists(f.selectionSet)] : []));
}

function root(doc: DocumentNode): SelectionSetNode {
  const [def] = doc.definitions;
  if (def?.kind !== Kind.OPERATION_DEFINITION) throw new Error('no operation');
  return def.selectionSet;
}

const documents = Object.entries(Q).map(([name, doc]) => [name, root(parse(doc))] as const);

describe('Linear documents under the cost ceiling (ORC-535)', () => {
  it.each(documents)('%s names the page of every list it reads', (_name, set) => {
    expect(lists(set).filter((f) => pageSize(f) === undefined).map((f) => f.name.value)).toEqual([]);
  });

  it.each(documents)('%s stays under the ceiling', (_name, set) => {
    expect(cost(set)).toBeLessThanOrEqual(MAX_COMPLEXITY);
  });

  it.each(['team', 'teamLineage', 'teamMembers'] as const)('%s asks for one team', (name) => {
    expect(Q[name]).toContain('teams(first: 1,');
  });
});
