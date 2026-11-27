import type { SopDefinition, SopNode } from "@rakazo/contracts";
import { SOP_HUMAN_OWNER } from "@rakazo/contracts";

export type SopValidationIssue = { path: string; message: string };

export function sopNodeById(definition: SopDefinition, nodeId: string): SopNode | undefined {
  return definition.nodes.find((node) => node.id === nodeId);
}

/**
 * Validate one bounded decision tree. Every node has at most one parent, every branch points
 * at an existing node, no cycle exists, and every node is reachable from the start.
 */
export function validateSopDefinition(
  definition: SopDefinition,
  options: { allowedOwnerBotIds: ReadonlySet<string> },
): SopValidationIssue[] {
  const issues: SopValidationIssue[] = [];
  const nodes = new Map<string, SopNode>();
  for (const [index, node] of definition.nodes.entries()) {
    if (nodes.has(node.id)) {
      issues.push({ path: `nodes.${index}.id`, message: `Duplicate node id "${node.id}".` });
    }
    nodes.set(node.id, node);
  }
  if (!nodes.has(definition.start)) {
    issues.push({ path: "start", message: "Start must name an existing node." });
  }
  const parents = new Map<string, Set<string>>();
  for (const node of definition.nodes) {
    const branchIds = new Set<string>();
    for (const [index, branch] of node.branches.entries()) {
      if (branchIds.has(branch.id)) {
        issues.push({
          path: `nodes.${node.id}.branches.${index}.id`,
          message: `Duplicate branch id "${branch.id}".`,
        });
      }
      branchIds.add(branch.id);
      if (!nodes.has(branch.next)) {
        issues.push({
          path: `nodes.${node.id}.branches.${index}.next`,
          message: `Unknown next node "${branch.next}".`,
        });
      } else {
        // Two branches of the same node may meet again; that is still one parent.
        parents.set(branch.next, (parents.get(branch.next) ?? new Set()).add(node.id));
      }
    }
    if (
      node.ownerBotId !== SOP_HUMAN_OWNER &&
      !options.allowedOwnerBotIds.has(node.ownerBotId)
    ) {
      issues.push({
        path: `nodes.${node.id}.ownerBotId`,
        message: "Owner must be a group member or human.",
      });
    }
  }
  for (const [id, owners] of parents) {
    if (owners.size > 1) {
      issues.push({ path: `nodes.${id}`, message: `Node "${id}" has more than one parent.` });
    }
  }
  if (hasCycle(definition, nodes)) {
    issues.push({ path: "nodes", message: "SOP must not contain a cycle." });
  }
  for (const node of definition.nodes) {
    if (!nodes.has(definition.start) || !reachable(definition, node.id, nodes)) {
      issues.push({ path: `nodes.${node.id}`, message: "Node is not reachable from the start." });
    }
  }
  return issues;
}

function hasCycle(definition: SopDefinition, nodes: ReadonlyMap<string, SopNode>): boolean {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const branch of nodes.get(id)?.branches ?? []) {
      if (visit(branch.next)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  return nodes.has(definition.start) && visit(definition.start);
}

function reachable(
  definition: SopDefinition,
  targetId: string,
  nodes: ReadonlyMap<string, SopNode>,
): boolean {
  const seen = new Set<string>();
  const visit = (id: string): boolean => {
    if (id === targetId) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return (nodes.get(id)?.branches ?? []).some((branch) => visit(branch.next));
  };
  return nodes.has(definition.start) && visit(definition.start);
}

/**
 * The next node after `nodeId` leaves by `branchId`.
 * A node with no branches ends the SOP. A missing or unknown branch is an error.
 */
export function nextSopNode(
  definition: SopDefinition,
  nodeId: string,
  branchId: string | undefined,
): { ok: true; node?: SopNode } | { ok: false; message: string } {
  const node = sopNodeById(definition, nodeId);
  if (!node) return { ok: false, message: "The current node is missing from the definition." };
  if (node.branches.length === 0) return { ok: true };
  if (!branchId) return { ok: false, message: "Choose one of this node's branches." };
  const branch = node.branches.find((candidate) => candidate.id === branchId);
  if (!branch) return { ok: false, message: "That branch is not declared on this node." };
  const next = sopNodeById(definition, branch.next);
  if (!next) return { ok: false, message: "The next node is missing from the definition." };
  return { ok: true, node: next };
}
