import { describe, expect, it } from 'bun:test';
import {
  asActorId,
  asDeviceId,
  asGraphId,
  bootstrap,
  createGraph,
  createHlcClock,
} from '@canopy/graph';
import {
  BEADS_BUNDLE_ID,
  BEADS_IDS,
  claimBeadsIssueCas,
  createCanopyV0Client,
  createCanopyV0InProcessHandlers,
  createCanopyV0ServerRouter,
  createGraphAccessContext,
  createInProcessCanopyV0Transport,
  installBeadsBundle,
  instantiateBeadsFormulaToMolecule,
  queryBeadsBlocked,
  queryBeadsReady,
  queryBeadsTransitiveBlockers,
  readStringProperty,
} from '../src';

const setupBeadsHarness = async () => {
  const graphId = asGraphId('graph-beads-bundle-test');
  const created = createGraph(graphId, 'Beads Test Graph');
  if (!created.ok) throw created.error;
  const booted = bootstrap(created.value);
  if (!booted.ok) throw booted.error;

  const deviceId = asDeviceId('00000000-0000-0000-0000-00000000b100');
  const context = createGraphAccessContext({
    graph: booted.value,
  });
  const router = createCanopyV0ServerRouter(createCanopyV0InProcessHandlers(context));
  const client = createCanopyV0Client(createInProcessCanopyV0Transport(router));

  const provenance = (actorId: string) => ({
    principalId: `principal:${actorId}`,
    actorId,
    actorKind: 'agent' as const,
    deviceId,
    hlcTimestamp: createHlcClock(asActorId(actorId)).tick(),
  });

  const installed = await installBeadsBundle(client, {
    graphId,
    provenance: provenance('agent-alpha'),
  });
  if (!installed.ok) throw new Error(installed.error.message);

  return { graphId, client, provenance, installed: installed.value };
};

describe('Beads flagship graph bundle (@canopy/graph-access)', () => {
  it('installs shapes, property types, queries, render-selector views, plugins, and formulas idempotently', async () => {
    const { graphId, client, provenance, installed } = await setupBeadsHarness();

    expect(installed.bundleId).toBe(BEADS_BUNDLE_ID);
    expect(installed.installedNodeIds).toContain(BEADS_IDS.NAMESPACE);
    expect(installed.installedNodeIds).toContain(BEADS_IDS.SHAPE_ISSUE);
    expect(installed.installedNodeIds).toContain(BEADS_IDS.VIEW_KANBAN);
    expect(installed.installedNodeIds).toContain(BEADS_IDS.VIEW_DEPENDENCIES);
    expect(installed.installedNodeIds).toContain(BEADS_IDS.PLUGIN_WORKFLOW);
    expect(installed.installedNodeIds).toContain(BEADS_IDS.FORMULA_FEATURE);

    const bundles = await client.bundles.listBundles({ graphId });
    expect(bundles.ok).toBe(true);
    if (bundles.ok) {
      expect(bundles.value.bundles.some((b) => b.bundleId === BEADS_BUNDLE_ID)).toBe(true);
    }

    const schema = await client.bundles.getSchema({ graphId });
    expect(schema.ok).toBe(true);
    if (!schema.ok) return;

    const issueShape = schema.value.shapes.find((s) => s.shapeId === BEADS_IDS.SHAPE_ISSUE);
    expect(issueShape?.entityKind).toBe('node');
    expect(issueShape?.properties.map((p) => p.key)).toEqual(
      expect.arrayContaining(['title', 'issueType', 'status', 'priority', 'assignee', 'labels']),
    );

    const issueTypeProperty = schema.value.propertyTypes.find(
      (pt) => pt.propertyTypeId === BEADS_IDS.PROP_ISSUE_TYPE,
    );
    expect(issueTypeProperty?.constraints?.choices).toEqual(['task', 'bug', 'epic', 'decision']);

    for (const edgeShapeId of [
      BEADS_IDS.EDGE_BLOCKS,
      BEADS_IDS.EDGE_PARENT,
      BEADS_IDS.EDGE_DISCOVERED_FROM,
      BEADS_IDS.EDGE_SUPERSEDES,
      BEADS_IDS.EDGE_CONTAINS,
      BEADS_IDS.EDGE_STEP_OF,
      BEADS_IDS.EDGE_INSTANTIATED_FROM,
    ]) {
      const edgeShape = schema.value.shapes.find((s) => s.shapeId === edgeShapeId);
      expect(edgeShape?.entityKind).toBe('edge');
    }

    const reinstall = await installBeadsBundle(client, {
      graphId,
      provenance: provenance('agent-alpha'),
    });
    expect(reinstall.ok).toBe(true);
  });

  it('instantiates a Formula into a Molecule subgraph and computes transitive ready/blocked states', async () => {
    const { graphId, client, provenance } = await setupBeadsHarness();

    const missingVariable = await instantiateBeadsFormulaToMolecule(client, {
      graphId,
      formulaNodeId: BEADS_IDS.FORMULA_FEATURE,
      variables: {},
      provenance: provenance('agent-alpha'),
    });
    expect(missingVariable.ok).toBe(false);
    if (!missingVariable.ok) {
      expect(missingVariable.error.category).toBe('VALIDATION_ERROR');
    }

    const poured = await instantiateBeadsFormulaToMolecule(client, {
      graphId,
      formulaNodeId: BEADS_IDS.FORMULA_FEATURE,
      variables: { feature: 'OAuth Login' },
      provenance: provenance('agent-alpha'),
    });
    expect(poured.ok).toBe(true);
    if (!poured.ok) return;

    expect(poured.value.steps.length).toBe(3);
    const designStep = poured.value.steps.find(
      (node) => readStringProperty(node.properties, 'stepKey') === 'design',
    );
    const implementStep = poured.value.steps.find(
      (node) => readStringProperty(node.properties, 'stepKey') === 'implement',
    );
    const verifyStep = poured.value.steps.find(
      (node) => readStringProperty(node.properties, 'stepKey') === 'verify',
    );
    expect(designStep).toBeDefined();
    expect(implementStep).toBeDefined();
    expect(verifyStep).toBeDefined();
    if (!designStep || !implementStep || !verifyStep) return;

    expect(readStringProperty(designStep.properties, 'title')).toBe('Design OAuth Login');

    // Add an epic and child under blocked implementStep, plus discovered_from & supersedes edges
    const extraTx = await client.transactions.commitTransaction({
      graphId,
      provenance: provenance('agent-alpha'),
      precondition: { mode: 'unconditional' },
      operations: [
        {
          kind: 'create-node',
          entityId: 'issue:child-of-implement',
          shapeId: BEADS_IDS.SHAPE_ISSUE,
          properties: [
            { key: 'title', valueJson: JSON.stringify('Subtask waiting on design') },
            { key: 'issueType', valueJson: JSON.stringify('task') },
            { key: 'status', valueJson: JSON.stringify('open') },
            { key: 'priority', valueJson: JSON.stringify(1) },
          ],
        },
        {
          kind: 'create-edge',
          entityId: 'edge:child-parent',
          shapeId: BEADS_IDS.EDGE_PARENT,
          sourceNodeId: 'issue:child-of-implement',
          targetNodeId: implementStep.nodeId,
          properties: [],
        },
        {
          kind: 'create-edge',
          entityId: 'edge:child-discovered',
          shapeId: BEADS_IDS.EDGE_DISCOVERED_FROM,
          sourceNodeId: 'issue:child-of-implement',
          targetNodeId: designStep.nodeId,
          properties: [],
        },
      ],
    });
    expect(extraTx.ok).toBe(true);

    const readyBefore = await queryBeadsReady(client, { graphId });
    expect(readyBefore.ok).toBe(true);
    if (readyBefore.ok) {
      expect(readyBefore.value.nodes.map((n) => n.nodeId)).toEqual([designStep.nodeId]);
    }

    const blockedBefore = await queryBeadsBlocked(client, { graphId });
    expect(blockedBefore.ok).toBe(true);
    if (blockedBefore.ok) {
      expect(blockedBefore.value.nodes.map((n) => n.nodeId)).toEqual(
        expect.arrayContaining([
          implementStep.nodeId,
          verifyStep.nodeId,
          'issue:child-of-implement',
        ]),
      );
    }

    const transitiveBlockers = await queryBeadsTransitiveBlockers(client, {
      graphId,
      issueNodeId: verifyStep.nodeId,
    });
    expect(transitiveBlockers.ok).toBe(true);
    if (transitiveBlockers.ok) {
      expect(transitiveBlockers.value.nodes.map((n) => n.nodeId)).toEqual(
        expect.arrayContaining([implementStep.nodeId, designStep.nodeId]),
      );
    }

    // Close designStep -> implementStep and its child become ready; verifyStep stays blocked
    const closeDesign = await client.transactions.commitTransaction({
      graphId,
      provenance: provenance('agent-alpha'),
      precondition: { mode: 'unconditional' },
      operations: [
        {
          kind: 'update-node-properties',
          entityId: designStep.nodeId,
          properties: [{ key: 'status', valueJson: JSON.stringify('closed') }],
        },
      ],
    });
    expect(closeDesign.ok).toBe(true);

    const readyAfter = await queryBeadsReady(client, { graphId });
    expect(readyAfter.ok).toBe(true);
    if (readyAfter.ok) {
      expect(readyAfter.value.nodes.map((n) => n.nodeId)).toEqual(
        expect.arrayContaining([implementStep.nodeId, 'issue:child-of-implement']),
      );
      expect(readyAfter.value.nodes.map((n) => n.nodeId)).not.toContain(verifyStep.nodeId);
    }

    // Resolve Kanban and Dependency views via RenderSelector
    const kanbanView = await client.views.resolveView({
      graphId,
      targetShapeId: BEADS_IDS.SHAPE_ISSUE,
      context: 'kanban',
    });
    expect(kanbanView.ok).toBe(true);
    if (kanbanView.ok) {
      expect(kanbanView.value.view.layout).toBe('kanban');
      expect(kanbanView.value.view.groupBy).toBe('status');
      expect(kanbanView.value.nodes.length).toBeGreaterThanOrEqual(4);
    }

    const dependencyView = await client.views.resolveView({
      graphId,
      targetShapeId: BEADS_IDS.SHAPE_ISSUE,
      context: 'dependency',
    });
    expect(dependencyView.ok).toBe(true);
    if (!dependencyView.ok) return;
    expect(dependencyView.value.view.layout).toBe('dependency');
    expect(dependencyView.value.edges?.some((edge) => edge.shapeId === BEADS_IDS.EDGE_BLOCKS)).toBe(
      true,
    );
    expect(dependencyView.value.edges?.some((edge) => edge.shapeId === BEADS_IDS.EDGE_PARENT)).toBe(
      true,
    );
    expect(
      dependencyView.value.edges?.some((edge) => edge.shapeId === BEADS_IDS.EDGE_DISCOVERED_FROM),
    ).toBe(true);
  });

  it('enforces Entity CAS --claim atomicity across concurrent and sequential actors', async () => {
    const { graphId, client, provenance } = await setupBeadsHarness();

    const createIssue = await client.transactions.commitTransaction({
      graphId,
      provenance: provenance('agent-alpha'),
      precondition: { mode: 'unconditional' },
      operations: [
        {
          kind: 'create-node',
          entityId: 'issue:cas-race',
          shapeId: BEADS_IDS.SHAPE_ISSUE,
          properties: [
            { key: 'title', valueJson: JSON.stringify('Contended CAS Task') },
            { key: 'issueType', valueJson: JSON.stringify('bug') },
            { key: 'status', valueJson: JSON.stringify('open') },
            { key: 'priority', valueJson: JSON.stringify(0) },
          ],
        },
      ],
    });
    expect(createIssue.ok).toBe(true);

    const beforeClaim = await client.queries.queryNodes({
      graphId,
      nodeId: 'issue:cas-race',
    });
    expect(beforeClaim.ok).toBe(true);
    if (!beforeClaim.ok || !beforeClaim.value.nodes[0]) return;
    const initialSeq = beforeClaim.value.nodes[0].entitySeq;

    // Concurrent race with same stale entitySeq: exactly one wins, one fails CONCURRENCY_CONFLICT
    const [claimA, claimB] = await Promise.all([
      claimBeadsIssueCas(client, {
        graphId,
        issueNodeId: 'issue:cas-race',
        provenance: provenance('agent-alpha'),
        expectedEntitySeq: initialSeq,
      }),
      claimBeadsIssueCas(client, {
        graphId,
        issueNodeId: 'issue:cas-race',
        provenance: provenance('agent-beta'),
        expectedEntitySeq: initialSeq,
      }),
    ]);

    const successes = [claimA, claimB].filter((result) => result.ok);
    const failures = [claimA, claimB].filter((result) => !result.ok);
    expect(successes.length).toBe(1);
    expect(failures.length).toBe(1);
    if (failures[0] && !failures[0].ok) {
      expect(failures[0].error.category).toBe('CONCURRENCY_CONFLICT');
    }

    const winnerActor = claimA.ok
      ? readStringProperty(claimA.value.issue.properties, 'assignee')
      : 'agent-beta';
    expect(winnerActor).toBeDefined();
    if (!winnerActor) return;

    // Idempotent re-claim by winner succeeds without error
    const reClaim = await claimBeadsIssueCas(client, {
      graphId,
      issueNodeId: 'issue:cas-race',
      provenance: provenance(winnerActor),
    });
    expect(reClaim.ok).toBe(true);
    if (reClaim.ok) {
      expect(reClaim.value.idempotent).toBe(true);
    }

    // Subsequent sequential claim by loser fails with CONCURRENCY_CONFLICT
    const loserActor = winnerActor === 'agent-alpha' ? 'agent-beta' : 'agent-alpha';
    const stealAttempt = await claimBeadsIssueCas(client, {
      graphId,
      issueNodeId: 'issue:cas-race',
      provenance: provenance(loserActor),
    });
    expect(stealAttempt.ok).toBe(false);
    if (!stealAttempt.ok) {
      expect(stealAttempt.error.category).toBe('CONCURRENCY_CONFLICT');
    }
  });
});
