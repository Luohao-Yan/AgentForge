import type { Bot, SopBranch, SopDefinition, SopNode } from "@rakazo/contracts";
import { SOP_HUMAN_OWNER, SopDefinitionSchema } from "@rakazo/contracts";
import { validateSopDefinition } from "@rakazo/core";

export type SopTreeNode = {
  node: SopNode;
  depth: number;
  parentId: string | null;
};

function uniqueId(prefix: string, used: ReadonlySet<string>): string {
  let index = 1;
  while (used.has(`${prefix}-${index}`)) index += 1;
  return `${prefix}-${index}`;
}

function nodeIds(definition: SopDefinition): Set<string> {
  return new Set(definition.nodes.map((node) => node.id));
}

export function createSopDefinition(ownerBotId: string): SopDefinition {
  return {
    start: "stage-1",
    nodes: [
      {
        id: "stage-1",
        name: "First stage",
        ownerBotId,
        instruction: "",
        doneWhen: "",
        artifacts: [],
        branches: [],
      },
    ],
  };
}

export function sopNodeLabel(definition: SopDefinition, nodeId: string, fallback: string): string {
  return definition.nodes.find((node) => node.id === nodeId)?.name || fallback;
}

export function sopOwnerOptions(members: readonly Bot[]) {
  return [
    ...members.map((bot) => ({ value: bot.id, label: bot.name })),
    { value: SOP_HUMAN_OWNER, label: "Human approval" },
  ];
}

export function sopOwnerLabel(members: readonly Bot[], ownerBotId: string): string {
  if (ownerBotId === SOP_HUMAN_OWNER) return "Human approval";
  return members.find((bot) => bot.id === ownerBotId)?.name ?? ownerBotId;
}

export function updateSopNode(
  definition: SopDefinition,
  nodeId: string,
  patch: Partial<Omit<SopNode, "id">>,
): SopDefinition {
  return {
    ...definition,
    nodes: definition.nodes.map((node) => (node.id === nodeId ? { ...node, ...patch } : node)),
  };
}

export function updateSopBranch(
  definition: SopDefinition,
  nodeId: string,
  branchId: string,
  patch: Partial<Omit<SopBranch, "id">>,
): SopDefinition {
  return {
    ...definition,
    nodes: definition.nodes.map((node) =>
      node.id === nodeId
        ? {
            ...node,
            branches: node.branches.map((branch) =>
              branch.id === branchId ? { ...branch, ...patch } : branch,
            ),
          }
        : node,
    ),
  };
}

export function addSopChild(
  definition: SopDefinition,
  parentId: string,
  ownerBotId: string,
): { definition: SopDefinition; nodeId: string } {
  const used = nodeIds(definition);
  const nodeId = uniqueId("stage", used);
  const parent = definition.nodes.find((node) => node.id === parentId);
  const branchId = uniqueId("branch", new Set(parent?.branches.map((branch) => branch.id) ?? []));
  return {
    nodeId,
    definition: {
      ...definition,
      nodes: [
        ...definition.nodes.map((node) =>
          node.id === parentId
            ? {
                ...node,
                branches: [...node.branches, { id: branchId, when: "Done", next: nodeId }],
              }
            : node,
        ),
        {
          id: nodeId,
          name: "Next stage",
          ownerBotId,
          instruction: "",
          doneWhen: "",
          artifacts: [],
          branches: [],
        },
      ],
    },
  };
}

export function addSopBranch(
  definition: SopDefinition,
  nodeId: string,
): { definition: SopDefinition } | { error: string } {
  const node = definition.nodes.find((candidate) => candidate.id === nodeId);
  if (!node) return { error: "That stage no longer exists." };
  const next = definition.nodes.find((candidate) => candidate.id !== nodeId);
  if (!next) return { error: "Add another stage before adding a branch." };
  const branchId = uniqueId("branch", new Set(node.branches.map((branch) => branch.id)));
  return {
    definition: updateSopNode(definition, nodeId, {
      branches: [...node.branches, { id: branchId, when: "Done", next: next.id }],
    }),
  };
}

export function removeSopBranch(
  definition: SopDefinition,
  nodeId: string,
  branchId: string,
): SopDefinition {
  return {
    ...definition,
    nodes: definition.nodes.map((node) =>
      node.id === nodeId
        ? { ...node, branches: node.branches.filter((branch) => branch.id !== branchId) }
        : node,
    ),
  };
}

/**
 * A stage is removable only as a leaf. Removing a branch point would orphan the stages below it,
 * so the editor asks the author to remove those branches first.
 */
export function removeSopNode(
  definition: SopDefinition,
  nodeId: string,
): { definition: SopDefinition } | { error: string } {
  if (nodeId === definition.start) return { error: "The first stage cannot be removed." };
  const node = definition.nodes.find((candidate) => candidate.id === nodeId);
  if (!node) return { error: "That stage no longer exists." };
  if (node.branches.length > 0) {
    return { error: "Remove this stage's branches before removing it." };
  }
  return {
    definition: {
      ...definition,
      nodes: definition.nodes
        .filter((candidate) => candidate.id !== nodeId)
        .map((candidate) => ({
          ...candidate,
          branches: candidate.branches.filter((branch) => branch.next !== nodeId),
        })),
    },
  };
}

/** Swaps a stage with the sibling before or after it, in display order. */
export function moveSopNode(
  definition: SopDefinition,
  nodeId: string,
  direction: -1 | 1,
): SopDefinition {
  if (nodeId === definition.start) return definition;
  const parent = definition.nodes.find((node) =>
    node.branches.some((branch) => branch.next === nodeId),
  );
  if (!parent) return definition;
  const branches = [...parent.branches];
  const index = branches.findIndex((branch) => branch.next === nodeId);
  const other = branches[index + direction];
  if (index === -1 || !other) return definition;
  [branches[index], branches[index + direction]] = [other, branches[index]!];
  return updateSopNode(definition, parent.id, { branches });
}

/** Depth-first stage order, with unreachable stages shown at the top level for repair. */
export function layoutSopTree(definition: SopDefinition): SopTreeNode[] {
  const byId = new Map(definition.nodes.map((node) => [node.id, node]));
  const parentOf = new Map<string, string>();
  for (const node of definition.nodes) {
    for (const branch of node.branches) {
      if (!parentOf.has(branch.next)) parentOf.set(branch.next, node.id);
    }
  }
  const visited = new Set<string>();
  const rows: SopTreeNode[] = [];
  const visit = (nodeId: string, depth: number) => {
    if (visited.has(nodeId)) return;
    const node = byId.get(nodeId);
    if (!node) return;
    visited.add(nodeId);
    rows.push({ node, depth, parentId: parentOf.get(nodeId) ?? null });
    for (const branch of node.branches) visit(branch.next, depth + 1);
  };
  visit(definition.start, 0);
  for (const node of definition.nodes) {
    if (!visited.has(node.id)) rows.push({ node, depth: 0, parentId: null });
  }
  return rows;
}

export function sopEditorIssues(definition: SopDefinition, members: readonly Bot[]): string[] {
  const structure = validateSopDefinition(definition, {
    allowedOwnerBotIds: new Set(members.map((bot) => bot.id)),
  }).map((issue) => issue.message);
  const shape = SopDefinitionSchema.safeParse(definition);
  return [
    ...new Set([
      ...(shape.success ? [] : shape.error.issues.map((issue) => issue.message)),
      ...structure,
    ]),
  ];
}
