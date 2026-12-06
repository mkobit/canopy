import {
  asEdgeId,
  asNodeId,
  asPropertyTypeId,
  asShapeId,
  createEdgeId,
  createNodeId,
  err,
  fromThrowable,
  ok,
  SYSTEM_EDGE_SHAPES,
  SYSTEM_IDS,
  type Graph,
  type PropertyTypeId,
  type Result,
  type ShapePropertyBinding,
} from '@canopy/graph';
import type { Query } from '@canopy/queries';
import type { CanopyV0Client } from './canopy-v0-client';
import type {
  CanopyV0ActorProvenance,
  CanopyV0BatchOperation,
  CanopyV0BundleManifestRecord,
  CanopyV0EdgeRecord,
  CanopyV0ExecuteStoredQueryResponse,
  CanopyV0InstallBundleResponse,
  CanopyV0NodeRecord,
  CanopyV0PropertyEntry,
  CanopyV0ReadConsistency,
  CanopyV0WritePrecondition,
} from './canopy-v0-contract';
import { createGraphAccessError, type GraphAccessError } from './result-errors';

export const BEADS_BUNDLE_ID = 'bundle.beads';
export const BEADS_BUNDLE_ALIAS_ID = 'bundle:beads';
export const BEADS_BUNDLE_VERSION = '1.0.0';

export const BEADS_IDS = {
  NAMESPACE: asNodeId('namespace:beads'),
  PROP_ISSUE_TYPE: asPropertyTypeId('beads:prop:issue-type'),
  PROP_STATUS: asPropertyTypeId('beads:prop:status'),
  PROP_PRIORITY: asPropertyTypeId('beads:prop:priority'),
  PROP_ASSIGNEE: asPropertyTypeId('beads:prop:assignee'),
  PROP_LABELS: asPropertyTypeId('beads:prop:labels'),
  PROP_MOLECULE_PHASE: asPropertyTypeId('beads:prop:molecule-phase'),
  SHAPE_ISSUE: asShapeId('beads:shape:issue'),
  SHAPE_FORMULA: asShapeId('beads:shape:formula'),
  SHAPE_MOLECULE: asShapeId('beads:shape:molecule'),
  EDGE_BLOCKS: asShapeId('beads:edge:blocks'),
  EDGE_PARENT: asShapeId('beads:edge:parent'),
  EDGE_DISCOVERED_FROM: asShapeId('beads:edge:discovered_from'),
  EDGE_SUPERSEDES: asShapeId('beads:edge:supersedes'),
  EDGE_CONTAINS: asShapeId('beads:edge:contains'),
  EDGE_STEP_OF: asShapeId('beads:edge:step_of'),
  EDGE_INSTANTIATED_FROM: asShapeId('beads:edge:instantiated_from'),
  QUERY_ALL_ISSUES: asNodeId('beads:query:all-issues'),
  QUERY_READY: asNodeId('beads:query:ready'),
  QUERY_BLOCKED: asNodeId('beads:query:blocked'),
  QUERY_BY_STATUS: asNodeId('beads:query:by-status'),
  QUERY_BY_TYPE: asNodeId('beads:query:by-type'),
  QUERY_FORMULAS: asNodeId('beads:query:formulas'),
  QUERY_MOLECULES: asNodeId('beads:query:molecules'),
  QUERY_MOLECULE_STEPS: asNodeId('beads:query:molecule-steps'),
  QUERY_TRANSITIVE_BLOCKERS: asNodeId('beads:query:transitive-blockers'),
  VIEW_KANBAN: asNodeId('beads:view:kanban'),
  VIEW_DEPENDENCIES: asNodeId('beads:view:dependencies'),
  VIEW_READY: asNodeId('beads:view:ready'),
  VIEW_BLOCKED: asNodeId('beads:view:blocked'),
  PLUGIN_WORKFLOW: asNodeId('beads:plugin:workflow'),
  PLUGIN_VIEWS: asNodeId('beads:plugin:views'),
  WORKFLOW_CLAIM_CAS: asNodeId('beads:workflow:claim-cas'),
  WORKFLOW_MOL_POUR: asNodeId('beads:workflow:mol-pour'),
  FORMULA_FEATURE: asNodeId('beads:formula:feature'),
  FORMULA_BUGFIX: asNodeId('beads:formula:bugfix'),
} as const;

export const BEADS_ISSUE_TYPES = ['task', 'bug', 'epic', 'decision'] as const;
export type BeadsIssueType = (typeof BEADS_ISSUE_TYPES)[number];

export const BEADS_ISSUE_STATUSES = [
  'open',
  'in_progress',
  'blocked',
  'deferred',
  'closed',
] as const;
export type BeadsIssueStatus = (typeof BEADS_ISSUE_STATUSES)[number];

export const BEADS_DEPENDENCY_EDGE_SHAPES = [
  BEADS_IDS.EDGE_BLOCKS,
  BEADS_IDS.EDGE_PARENT,
  BEADS_IDS.EDGE_DISCOVERED_FROM,
  BEADS_IDS.EDGE_SUPERSEDES,
] as const;

const BEADS_MINIMAL_WASM_BASE64 = 'AGFzbQEAAAA=';

export const BEADS_BUNDLE_MANIFEST: CanopyV0BundleManifestRecord = {
  bundleId: BEADS_BUNDLE_ID,
  name: 'Beads Issue Tracker',
  version: BEADS_BUNDLE_VERSION,
  shapeIds: [
    BEADS_IDS.SHAPE_ISSUE,
    BEADS_IDS.SHAPE_FORMULA,
    BEADS_IDS.SHAPE_MOLECULE,
    BEADS_IDS.EDGE_BLOCKS,
    BEADS_IDS.EDGE_PARENT,
    BEADS_IDS.EDGE_DISCOVERED_FROM,
    BEADS_IDS.EDGE_SUPERSEDES,
    BEADS_IDS.EDGE_CONTAINS,
    BEADS_IDS.EDGE_STEP_OF,
    BEADS_IDS.EDGE_INSTANTIATED_FROM,
  ],
  queryNodeIds: [
    BEADS_IDS.QUERY_ALL_ISSUES,
    BEADS_IDS.QUERY_READY,
    BEADS_IDS.QUERY_BLOCKED,
    BEADS_IDS.QUERY_BY_STATUS,
    BEADS_IDS.QUERY_BY_TYPE,
    BEADS_IDS.QUERY_FORMULAS,
    BEADS_IDS.QUERY_MOLECULES,
    BEADS_IDS.QUERY_MOLECULE_STEPS,
    BEADS_IDS.QUERY_TRANSITIVE_BLOCKERS,
  ],
  viewNodeIds: [
    BEADS_IDS.VIEW_KANBAN,
    BEADS_IDS.VIEW_DEPENDENCIES,
    BEADS_IDS.VIEW_READY,
    BEADS_IDS.VIEW_BLOCKED,
  ],
  pluginIds: [BEADS_IDS.PLUGIN_WORKFLOW, BEADS_IDS.PLUGIN_VIEWS],
  activationKeyRequired: false,
};

export const isBeadsBundleId = (bundleId: string): boolean =>
  [BEADS_BUNDLE_ID, BEADS_BUNDLE_ALIAS_ID, 'beads'].includes(bundleId);

interface ProvisionNodeSpec {
  readonly entityId: string;
  readonly shapeId: string;
  readonly properties: readonly CanopyV0PropertyEntry[];
}

interface ProvisionEdgeSpec {
  readonly entityId: string;
  readonly shapeId: string;
  readonly sourceNodeId: string;
  readonly targetNodeId: string;
  readonly properties: readonly CanopyV0PropertyEntry[];
}

const propertyEntry = (key: string, value: unknown): CanopyV0PropertyEntry => ({
  key,
  valueJson: JSON.stringify(value),
});

const referenceBinding = (
  name: string,
  propertyTypeId: PropertyTypeId,
  required: boolean,
  cardinality?: 'one' | 'many',
): ShapePropertyBinding => ({
  kind: 'reference',
  name,
  required,
  propertyTypeId,
  ...(cardinality !== undefined && { cardinality }),
});

const inlineBinding = (
  name: string,
  valueKind: 'text' | 'integer' | 'boolean',
  required: boolean,
  description: string,
): ShapePropertyBinding => ({
  kind: 'inline',
  definition: { name, valueKind, required, description },
});

const buildPropertyTypeSpecs = (): readonly ProvisionNodeSpec[] => [
  {
    entityId: BEADS_IDS.PROP_ISSUE_TYPE,
    shapeId: SYSTEM_IDS.PROPERTY_TYPE,
    properties: [
      propertyEntry('name', 'issueType'),
      propertyEntry('namespace', 'beads'),
      propertyEntry('valueKind', 'text'),
      propertyEntry('cardinality', 'one'),
      propertyEntry('choices', JSON.stringify(BEADS_ISSUE_TYPES)),
      propertyEntry('description', 'Beads issue category (task, bug, epic, decision).'),
    ],
  },
  {
    entityId: BEADS_IDS.PROP_STATUS,
    shapeId: SYSTEM_IDS.PROPERTY_TYPE,
    properties: [
      propertyEntry('name', 'status'),
      propertyEntry('namespace', 'beads'),
      propertyEntry('valueKind', 'text'),
      propertyEntry('cardinality', 'one'),
      propertyEntry('choices', JSON.stringify(BEADS_ISSUE_STATUSES)),
      propertyEntry('description', 'Beads issue lifecycle status.'),
    ],
  },
  {
    entityId: BEADS_IDS.PROP_PRIORITY,
    shapeId: SYSTEM_IDS.PROPERTY_TYPE,
    properties: [
      propertyEntry('name', 'priority'),
      propertyEntry('namespace', 'beads'),
      propertyEntry('valueKind', 'integer'),
      propertyEntry('cardinality', 'one'),
      propertyEntry('min', 0),
      propertyEntry('max', 4),
      propertyEntry('description', 'Beads issue priority (0 critical through 4 backlog).'),
    ],
  },
  {
    entityId: BEADS_IDS.PROP_ASSIGNEE,
    shapeId: SYSTEM_IDS.PROPERTY_TYPE,
    properties: [
      propertyEntry('name', 'assignee'),
      propertyEntry('namespace', 'beads'),
      propertyEntry('valueKind', 'text'),
      propertyEntry('cardinality', 'one'),
      propertyEntry('description', 'Actor identifier currently claiming or assigned to the issue.'),
    ],
  },
  {
    entityId: BEADS_IDS.PROP_LABELS,
    shapeId: SYSTEM_IDS.PROPERTY_TYPE,
    properties: [
      propertyEntry('name', 'labels'),
      propertyEntry('namespace', 'beads'),
      propertyEntry('valueKind', 'text'),
      propertyEntry('cardinality', 'many'),
      propertyEntry('unique', true),
      propertyEntry('description', 'Tags and labels attached to an issue.'),
    ],
  },
  {
    entityId: BEADS_IDS.PROP_MOLECULE_PHASE,
    shapeId: SYSTEM_IDS.PROPERTY_TYPE,
    properties: [
      propertyEntry('name', 'moleculePhase'),
      propertyEntry('namespace', 'beads'),
      propertyEntry('valueKind', 'text'),
      propertyEntry('cardinality', 'one'),
      propertyEntry('choices', JSON.stringify(['solid', 'liquid', 'vapor'])),
      propertyEntry(
        'description',
        'Beads workflow phase (solid formula, liquid molecule, vapor wisp).',
      ),
    ],
  },
];

const NODE_SHAPE_SPECS: readonly ProvisionNodeSpec[] = [
  {
    entityId: BEADS_IDS.SHAPE_ISSUE,
    shapeId: SYSTEM_IDS.SHAPE,
    properties: [
      propertyEntry('name', 'Issue'),
      propertyEntry('namespace', 'beads'),
      propertyEntry(
        'description',
        'Beads issue node covering task, bug, epic, and decision items.',
      ),
      propertyEntry('status', 'active'),
      propertyEntry('entityKind', 'node'),
      propertyEntry('closed', false),
      propertyEntry('validOutgoingEdges', [
        BEADS_IDS.EDGE_BLOCKS,
        BEADS_IDS.EDGE_PARENT,
        BEADS_IDS.EDGE_DISCOVERED_FROM,
        BEADS_IDS.EDGE_SUPERSEDES,
        BEADS_IDS.EDGE_STEP_OF,
        BEADS_IDS.EDGE_INSTANTIATED_FROM,
      ]),
      propertyEntry('validIncomingEdges', [
        BEADS_IDS.EDGE_BLOCKS,
        BEADS_IDS.EDGE_PARENT,
        BEADS_IDS.EDGE_DISCOVERED_FROM,
        BEADS_IDS.EDGE_SUPERSEDES,
        BEADS_IDS.EDGE_CONTAINS,
      ]),
      propertyEntry(
        'properties',
        JSON.stringify([
          inlineBinding('title', 'text', true, 'Short issue summary.'),
          referenceBinding('issueType', BEADS_IDS.PROP_ISSUE_TYPE, true),
          referenceBinding('status', BEADS_IDS.PROP_STATUS, true),
          referenceBinding('priority', BEADS_IDS.PROP_PRIORITY, true),
          referenceBinding('assignee', BEADS_IDS.PROP_ASSIGNEE, false),
          referenceBinding('labels', BEADS_IDS.PROP_LABELS, false, 'many'),
          inlineBinding('description', 'text', false, 'Detailed issue context and specification.'),
          inlineBinding('acceptance', 'text', false, 'Observable acceptance criteria.'),
          inlineBinding('notes', 'text', false, 'Working notes and findings.'),
          inlineBinding('stepKey', 'text', false, 'Template step key when part of a molecule.'),
          inlineBinding('ephemeral', 'boolean', false, 'True when created as an ephemeral wisp.'),
          inlineBinding('closeReason', 'text', false, 'Resolution summary when closed.'),
        ] satisfies readonly ShapePropertyBinding[]),
      ),
    ],
  },
  {
    entityId: BEADS_IDS.SHAPE_FORMULA,
    shapeId: SYSTEM_IDS.SHAPE,
    properties: [
      propertyEntry('name', 'Formula'),
      propertyEntry('namespace', 'beads'),
      propertyEntry(
        'description',
        'Reusable Beads workflow template compiled into a molecule DAG.',
      ),
      propertyEntry('status', 'active'),
      propertyEntry('entityKind', 'node'),
      propertyEntry('closed', false),
      propertyEntry('validIncomingEdges', [BEADS_IDS.EDGE_INSTANTIATED_FROM]),
      propertyEntry(
        'properties',
        JSON.stringify([
          inlineBinding('name', 'text', true, 'Unique formula identifier.'),
          inlineBinding('description', 'text', false, 'What workflow this formula instantiates.'),
          inlineBinding('formulaVersion', 'integer', false, 'Schema version of the formula.'),
          referenceBinding('phase', BEADS_IDS.PROP_MOLECULE_PHASE, false),
          inlineBinding(
            'variablesJson',
            'text',
            false,
            'JSON list of formula variable definitions.',
          ),
          inlineBinding(
            'stepsJson',
            'text',
            true,
            'JSON list of templated step and dependency definitions.',
          ),
        ] satisfies readonly ShapePropertyBinding[]),
      ),
    ],
  },
  {
    entityId: BEADS_IDS.SHAPE_MOLECULE,
    shapeId: SYSTEM_IDS.SHAPE,
    properties: [
      propertyEntry('name', 'Molecule'),
      propertyEntry('namespace', 'beads'),
      propertyEntry('description', 'Instantiated root node grouping Beads workflow step issues.'),
      propertyEntry('status', 'active'),
      propertyEntry('entityKind', 'node'),
      propertyEntry('closed', false),
      propertyEntry('validOutgoingEdges', [
        BEADS_IDS.EDGE_CONTAINS,
        BEADS_IDS.EDGE_INSTANTIATED_FROM,
        BEADS_IDS.EDGE_SUPERSEDES,
      ]),
      propertyEntry('validIncomingEdges', [BEADS_IDS.EDGE_STEP_OF, BEADS_IDS.EDGE_SUPERSEDES]),
      propertyEntry(
        'properties',
        JSON.stringify([
          inlineBinding('name', 'text', true, 'Molecule display title.'),
          inlineBinding('formulaName', 'text', false, 'Name of the source formula.'),
          referenceBinding('phase', BEADS_IDS.PROP_MOLECULE_PHASE, true),
          referenceBinding('status', BEADS_IDS.PROP_STATUS, true),
          inlineBinding('ephemeral', 'boolean', false, 'True when cooked into an ephemeral wisp.'),
          inlineBinding(
            'variablesJson',
            'text',
            false,
            'JSON map of variable bindings used at pour time.',
          ),
        ] satisfies readonly ShapePropertyBinding[]),
      ),
    ],
  },
];

const edgeShapeSpec = (
  entityId: string,
  name: string,
  description: string,
  options: Readonly<{
    transitive: boolean;
    sourceTypes: readonly string[];
    targetTypes: readonly string[];
    properties?: readonly ShapePropertyBinding[];
  }>,
): ProvisionNodeSpec => ({
  entityId,
  shapeId: SYSTEM_IDS.SHAPE,
  properties: [
    propertyEntry('name', name),
    propertyEntry('namespace', 'beads'),
    propertyEntry('description', description),
    propertyEntry('status', 'active'),
    propertyEntry('entityKind', 'edge'),
    propertyEntry('transitive', options.transitive),
    propertyEntry('sourceTypes', options.sourceTypes),
    propertyEntry('targetTypes', options.targetTypes),
    ...(options.properties
      ? [propertyEntry('properties', JSON.stringify(options.properties))]
      : []),
  ],
});

const buildEdgeShapeSpecs = (): readonly ProvisionNodeSpec[] => [
  edgeShapeSpec(
    BEADS_IDS.EDGE_BLOCKS,
    'blocks',
    'Source issue must close before target issue becomes ready.',
    {
      transitive: true,
      sourceTypes: [BEADS_IDS.SHAPE_ISSUE],
      targetTypes: [BEADS_IDS.SHAPE_ISSUE],
      properties: [inlineBinding('reason', 'text', false, 'Why source blocks target.')],
    },
  ),
  edgeShapeSpec(
    BEADS_IDS.EDGE_PARENT,
    'parent',
    'Child issue belongs to a parent issue or epic (inherits epic blockers).',
    {
      transitive: true,
      sourceTypes: [BEADS_IDS.SHAPE_ISSUE],
      targetTypes: [BEADS_IDS.SHAPE_ISSUE],
    },
  ),
  edgeShapeSpec(
    BEADS_IDS.EDGE_DISCOVERED_FROM,
    'discovered_from',
    'Issue was uncovered while working on the target origin issue.',
    {
      transitive: false,
      sourceTypes: [BEADS_IDS.SHAPE_ISSUE],
      targetTypes: [BEADS_IDS.SHAPE_ISSUE],
      properties: [inlineBinding('reason', 'text', false, 'Discovery context.')],
    },
  ),
  edgeShapeSpec(
    BEADS_IDS.EDGE_SUPERSEDES,
    'supersedes',
    'Source entity replaces an obsolete target issue or molecule.',
    {
      transitive: true,
      sourceTypes: [BEADS_IDS.SHAPE_ISSUE, BEADS_IDS.SHAPE_MOLECULE],
      targetTypes: [BEADS_IDS.SHAPE_ISSUE, BEADS_IDS.SHAPE_MOLECULE],
      properties: [inlineBinding('reason', 'text', false, 'Supersession rationale.')],
    },
  ),
  edgeShapeSpec(
    BEADS_IDS.EDGE_CONTAINS,
    'contains',
    'Links a Molecule root to each instantiated step issue.',
    {
      transitive: false,
      sourceTypes: [BEADS_IDS.SHAPE_MOLECULE],
      targetTypes: [BEADS_IDS.SHAPE_ISSUE],
      properties: [
        inlineBinding('stepKey', 'text', false, 'Template key of the contained step.'),
        inlineBinding(
          'order',
          'integer',
          false,
          'Zero-based topological order within the molecule.',
        ),
      ],
    },
  ),
  edgeShapeSpec(
    BEADS_IDS.EDGE_STEP_OF,
    'step_of',
    'Links an instantiated step issue back to its owning Molecule root.',
    {
      transitive: false,
      sourceTypes: [BEADS_IDS.SHAPE_ISSUE],
      targetTypes: [BEADS_IDS.SHAPE_MOLECULE],
      properties: [inlineBinding('stepKey', 'text', false, 'Template key of this step.')],
    },
  ),
  edgeShapeSpec(
    BEADS_IDS.EDGE_INSTANTIATED_FROM,
    'instantiated_from',
    'Provenance edge from a Molecule or step issue to its source Formula node.',
    {
      transitive: false,
      sourceTypes: [BEADS_IDS.SHAPE_MOLECULE, BEADS_IDS.SHAPE_ISSUE],
      targetTypes: [BEADS_IDS.SHAPE_FORMULA],
    },
  ),
];

export const BEADS_READY_QUERY_DEFINITION: Query = {
  steps: [
    { kind: 'node-scan', shape: BEADS_IDS.SHAPE_ISSUE },
    { kind: 'filter', predicate: { property: 'status', operator: 'eq', value: 'open' } },
    {
      kind: 'filter-match',
      mode: 'all',
      conditions: [
        {
          kind: 'reachable',
          exists: false,
          propagateAlong: [{ shape: BEADS_IDS.EDGE_PARENT, direction: 'out' }],
          edges: [{ shape: BEADS_IDS.EDGE_BLOCKS, direction: 'in' }],
          viaPredicates: [{ property: 'status', operator: 'neq', value: 'closed' }],
          targetPredicates: [{ property: 'status', operator: 'neq', value: 'closed' }],
        },
      ],
    },
    { kind: 'sort', sort: { property: 'priority', direction: 'asc' } },
  ],
};

export const BEADS_BLOCKED_QUERY_DEFINITION: Query = {
  steps: [
    { kind: 'node-scan', shape: BEADS_IDS.SHAPE_ISSUE },
    { kind: 'filter', predicate: { property: 'status', operator: 'neq', value: 'closed' } },
    {
      kind: 'filter-match',
      mode: 'any',
      conditions: [
        { kind: 'predicate', predicate: { property: 'status', operator: 'eq', value: 'blocked' } },
        {
          kind: 'reachable',
          exists: true,
          propagateAlong: [{ shape: BEADS_IDS.EDGE_PARENT, direction: 'out' }],
          edges: [{ shape: BEADS_IDS.EDGE_BLOCKS, direction: 'in' }],
          viaPredicates: [{ property: 'status', operator: 'neq', value: 'closed' }],
          targetPredicates: [{ property: 'status', operator: 'neq', value: 'closed' }],
        },
      ],
    },
    { kind: 'sort', sort: { property: 'priority', direction: 'asc' } },
  ],
};

const QUERY_SPECS: readonly ProvisionNodeSpec[] = [
  {
    entityId: BEADS_IDS.QUERY_ALL_ISSUES,
    shapeId: SYSTEM_IDS.QUERY_DEFINITION,
    properties: [
      propertyEntry('name', 'Beads: All Issues'),
      propertyEntry('description', 'Lists every Beads issue sorted by priority.'),
      propertyEntry('nodeTypes', [BEADS_IDS.SHAPE_ISSUE]),
      propertyEntry(
        'definition',
        JSON.stringify({
          steps: [
            { kind: 'node-scan', shape: BEADS_IDS.SHAPE_ISSUE },
            { kind: 'sort', sort: { property: 'priority', direction: 'asc' } },
          ],
        } satisfies Query),
      ),
    ],
  },
  {
    entityId: BEADS_IDS.QUERY_READY,
    shapeId: SYSTEM_IDS.QUERY_DEFINITION,
    properties: [
      propertyEntry('name', 'Beads: Ready Work'),
      propertyEntry(
        'description',
        'Open issues with no active direct or inherited transitive blockers.',
      ),
      propertyEntry('nodeTypes', [BEADS_IDS.SHAPE_ISSUE]),
      propertyEntry('definition', JSON.stringify(BEADS_READY_QUERY_DEFINITION)),
    ],
  },
  {
    entityId: BEADS_IDS.QUERY_BLOCKED,
    shapeId: SYSTEM_IDS.QUERY_DEFINITION,
    properties: [
      propertyEntry('name', 'Beads: Blocked Issues'),
      propertyEntry(
        'description',
        'Non-closed issues marked blocked or awaiting an unclosed transitive blocker.',
      ),
      propertyEntry('nodeTypes', [BEADS_IDS.SHAPE_ISSUE]),
      propertyEntry('definition', JSON.stringify(BEADS_BLOCKED_QUERY_DEFINITION)),
    ],
  },
  {
    entityId: BEADS_IDS.QUERY_BY_STATUS,
    shapeId: SYSTEM_IDS.QUERY_DEFINITION,
    properties: [
      propertyEntry('name', 'Beads: Issues by Status'),
      propertyEntry('description', 'Filters Beads issues matching $status.'),
      propertyEntry('nodeTypes', [BEADS_IDS.SHAPE_ISSUE]),
      propertyEntry('parameters', ['status']),
      propertyEntry(
        'definition',
        JSON.stringify({
          steps: [
            { kind: 'node-scan', shape: BEADS_IDS.SHAPE_ISSUE },
            { kind: 'filter', predicate: { property: 'status', operator: 'eq', value: '$status' } },
            { kind: 'sort', sort: { property: 'priority', direction: 'asc' } },
          ],
        } satisfies Query),
      ),
    ],
  },
  {
    entityId: BEADS_IDS.QUERY_BY_TYPE,
    shapeId: SYSTEM_IDS.QUERY_DEFINITION,
    properties: [
      propertyEntry('name', 'Beads: Issues by Type'),
      propertyEntry('description', 'Filters Beads issues matching $issueType.'),
      propertyEntry('nodeTypes', [BEADS_IDS.SHAPE_ISSUE]),
      propertyEntry('parameters', ['issueType']),
      propertyEntry(
        'definition',
        JSON.stringify({
          steps: [
            { kind: 'node-scan', shape: BEADS_IDS.SHAPE_ISSUE },
            {
              kind: 'filter',
              predicate: { property: 'issueType', operator: 'eq', value: '$issueType' },
            },
            { kind: 'sort', sort: { property: 'priority', direction: 'asc' } },
          ],
        } satisfies Query),
      ),
    ],
  },
  {
    entityId: BEADS_IDS.QUERY_FORMULAS,
    shapeId: SYSTEM_IDS.QUERY_DEFINITION,
    properties: [
      propertyEntry('name', 'Beads: Formulas'),
      propertyEntry('description', 'Lists available Beads Formula workflow templates.'),
      propertyEntry('nodeTypes', [BEADS_IDS.SHAPE_FORMULA]),
      propertyEntry(
        'definition',
        JSON.stringify({
          steps: [{ kind: 'node-scan', shape: BEADS_IDS.SHAPE_FORMULA }],
        } satisfies Query),
      ),
    ],
  },
  {
    entityId: BEADS_IDS.QUERY_MOLECULES,
    shapeId: SYSTEM_IDS.QUERY_DEFINITION,
    properties: [
      propertyEntry('name', 'Beads: Molecules'),
      propertyEntry('description', 'Lists instantiated Beads Molecule workflow graphs.'),
      propertyEntry('nodeTypes', [BEADS_IDS.SHAPE_MOLECULE]),
      propertyEntry(
        'definition',
        JSON.stringify({
          steps: [{ kind: 'node-scan', shape: BEADS_IDS.SHAPE_MOLECULE }],
        } satisfies Query),
      ),
    ],
  },
  {
    entityId: BEADS_IDS.QUERY_MOLECULE_STEPS,
    shapeId: SYSTEM_IDS.QUERY_DEFINITION,
    properties: [
      propertyEntry('name', 'Beads: Molecule Steps'),
      propertyEntry('description', 'Lists step issues contained in molecule $moleculeId.'),
      propertyEntry('nodeTypes', [BEADS_IDS.SHAPE_MOLECULE, BEADS_IDS.SHAPE_ISSUE]),
      propertyEntry('parameters', ['moleculeId']),
      propertyEntry(
        'definition',
        JSON.stringify({
          steps: [
            { kind: 'node-scan', shape: BEADS_IDS.SHAPE_MOLECULE },
            { kind: 'filter', predicate: { property: 'id', operator: 'eq', value: '$moleculeId' } },
            { kind: 'traversal', shape: BEADS_IDS.EDGE_CONTAINS, direction: 'out' },
            { kind: 'sort', sort: { property: 'priority', direction: 'asc' } },
          ],
        } satisfies Query),
      ),
    ],
  },
  {
    entityId: BEADS_IDS.QUERY_TRANSITIVE_BLOCKERS,
    shapeId: SYSTEM_IDS.QUERY_DEFINITION,
    properties: [
      propertyEntry('name', 'Beads: Transitive Blockers'),
      propertyEntry('description', 'Traverses upstream blocks edges for issue $issueId.'),
      propertyEntry('nodeTypes', [BEADS_IDS.SHAPE_ISSUE]),
      propertyEntry('parameters', ['issueId']),
      propertyEntry(
        'definition',
        JSON.stringify({
          steps: [
            { kind: 'node-scan', shape: BEADS_IDS.SHAPE_ISSUE },
            { kind: 'filter', predicate: { property: 'id', operator: 'eq', value: '$issueId' } },
            { kind: 'traversal', shape: BEADS_IDS.EDGE_BLOCKS, direction: 'in', maxDepth: 32 },
          ],
        } satisfies Query),
      ),
    ],
  },
];

const buildViewSpecs = (): readonly ProvisionNodeSpec[] => [
  {
    entityId: BEADS_IDS.VIEW_KANBAN,
    shapeId: SYSTEM_IDS.VIEW_DEFINITION,
    properties: [
      propertyEntry('name', 'Beads Kanban'),
      propertyEntry(
        'description',
        'Status-grouped Kanban board for Beads issues with CAS claiming.',
      ),
      propertyEntry('layout', 'kanban'),
      propertyEntry('bindingKind', 'query-bound'),
      propertyEntry('queryRef', BEADS_IDS.QUERY_ALL_ISSUES),
      propertyEntry('groupBy', 'status'),
      propertyEntry('displayProperties', ['title', 'issueType', 'priority', 'assignee']),
      propertyEntry('isHermetic', true),
    ],
  },
  {
    entityId: BEADS_IDS.VIEW_DEPENDENCIES,
    shapeId: SYSTEM_IDS.VIEW_DEFINITION,
    properties: [
      propertyEntry('name', 'Beads Dependencies'),
      propertyEntry(
        'description',
        'Dependency DAG visualizing blocks, parent, discovered_from, and supersedes edges.',
      ),
      propertyEntry('layout', 'dependency'),
      propertyEntry('bindingKind', 'query-bound'),
      propertyEntry('queryRef', BEADS_IDS.QUERY_ALL_ISSUES),
      propertyEntry('displayProperties', ['title', 'status', 'issueType', 'priority', 'assignee']),
      propertyEntry('isHermetic', true),
    ],
  },
  {
    entityId: BEADS_IDS.VIEW_READY,
    shapeId: SYSTEM_IDS.VIEW_DEFINITION,
    properties: [
      propertyEntry('name', 'Beads Ready'),
      propertyEntry('description', 'Table of open Beads issues with zero active blockers.'),
      propertyEntry('layout', 'table'),
      propertyEntry('bindingKind', 'query-bound'),
      propertyEntry('queryRef', BEADS_IDS.QUERY_READY),
      propertyEntry('displayProperties', ['title', 'issueType', 'priority', 'assignee']),
      propertyEntry('isHermetic', true),
    ],
  },
  {
    entityId: BEADS_IDS.VIEW_BLOCKED,
    shapeId: SYSTEM_IDS.VIEW_DEFINITION,
    properties: [
      propertyEntry('name', 'Beads Blocked'),
      propertyEntry('description', 'Table of Beads issues blocked directly or transitively.'),
      propertyEntry('layout', 'table'),
      propertyEntry('bindingKind', 'query-bound'),
      propertyEntry('queryRef', BEADS_IDS.QUERY_BLOCKED),
      propertyEntry('displayProperties', ['title', 'issueType', 'status', 'priority', 'assignee']),
      propertyEntry('isHermetic', true),
    ],
  },
];

const buildPluginAndWorkflowSpecs = (): readonly ProvisionNodeSpec[] => [
  {
    entityId: BEADS_IDS.PLUGIN_WORKFLOW,
    shapeId: SYSTEM_IDS.TYPE_PLUGIN,
    properties: [
      propertyEntry('version', BEADS_BUNDLE_VERSION),
      propertyEntry('wasm_binary', BEADS_MINIMAL_WASM_BASE64),
      propertyEntry(
        'manifest',
        JSON.stringify({
          name: 'Beads Workflow Plugin',
          version: BEADS_BUNDLE_VERSION,
          capabilities: [
            'read:nodes',
            'read:edges',
            'read:traversal',
            'write:create-node',
            'write:update-properties',
            'write:create-edge',
          ],
          menuItems: [
            { label: 'Beads: Ready Work', command: 'beads.ready' },
            { label: 'Beads: Pour Formula', command: 'beads.pour' },
          ],
          commands: [
            { id: 'beads.ready', title: 'Beads: Show Ready Work', category: 'Beads' },
            { id: 'beads.blocked', title: 'Beads: Show Blocked Work', category: 'Beads' },
            { id: 'beads.claim', title: 'Beads: Claim Issue via Entity CAS', category: 'Beads' },
            {
              id: 'beads.pour',
              title: 'Beads: Instantiate Formula to Molecule',
              category: 'Beads',
            },
          ],
        }),
      ),
    ],
  },
  {
    entityId: BEADS_IDS.PLUGIN_VIEWS,
    shapeId: SYSTEM_IDS.TYPE_PLUGIN,
    properties: [
      propertyEntry('version', BEADS_BUNDLE_VERSION),
      propertyEntry('wasm_binary', BEADS_MINIMAL_WASM_BASE64),
      propertyEntry(
        'manifest',
        JSON.stringify({
          name: 'Beads Kanban and Dependency Views',
          version: BEADS_BUNDLE_VERSION,
          capabilities: ['read:nodes', 'read:edges', 'read:traversal', 'render:declarative'],
          menuItems: [
            { label: 'Beads Kanban', command: 'beads.view.kanban' },
            { label: 'Beads Dependencies', command: 'beads.view.dependencies' },
          ],
          commands: [
            { id: 'beads.view.kanban', title: 'Open Beads Kanban View', category: 'Beads Views' },
            {
              id: 'beads.view.dependencies',
              title: 'Open Beads Dependency Graph',
              category: 'Beads Views',
            },
          ],
        }),
      ),
    ],
  },
  {
    entityId: BEADS_IDS.WORKFLOW_CLAIM_CAS,
    shapeId: SYSTEM_IDS.WORKFLOW_DEFINITION,
    properties: [
      propertyEntry('name', 'Beads CAS Issue Claim'),
      propertyEntry(
        'description',
        'Atomically transitions issue status to in_progress and sets assignee using entity-cas.',
      ),
      propertyEntry('pluginId', BEADS_IDS.PLUGIN_WORKFLOW),
      propertyEntry('operation', 'claim-cas'),
    ],
  },
  {
    entityId: BEADS_IDS.WORKFLOW_MOL_POUR,
    shapeId: SYSTEM_IDS.WORKFLOW_DEFINITION,
    properties: [
      propertyEntry('name', 'Beads Formula-to-Molecule Instantiation'),
      propertyEntry(
        'description',
        'Expands a Formula template into a Molecule subgraph and step dependency DAG in one transaction.',
      ),
      propertyEntry('pluginId', BEADS_IDS.PLUGIN_WORKFLOW),
      propertyEntry('operation', 'instantiate-molecule'),
    ],
  },
];

const buildFormulaSpecs = (): readonly ProvisionNodeSpec[] => [
  {
    entityId: BEADS_IDS.FORMULA_FEATURE,
    shapeId: BEADS_IDS.SHAPE_FORMULA,
    properties: [
      propertyEntry('name', 'feature-delivery'),
      propertyEntry(
        'description',
        'Three-step feature workflow: design decision -> implementation -> verification.',
      ),
      propertyEntry('formulaVersion', 1),
      propertyEntry('phase', 'solid'),
      propertyEntry(
        'variablesJson',
        JSON.stringify([
          {
            name: 'feature',
            required: true,
            description: 'Feature summary substituted into steps.',
          },
          {
            name: 'owner',
            required: false,
            default: '',
            description: 'Optional initial assignee.',
          },
        ]),
      ),
      propertyEntry(
        'stepsJson',
        JSON.stringify([
          {
            key: 'design',
            title: 'Design {{feature}}',
            issueType: 'decision',
            priority: 1,
            description: 'Author architecture and interface contract for {{feature}}.',
            assignee: '{{owner}}',
          },
          {
            key: 'implement',
            title: 'Implement {{feature}}',
            issueType: 'task',
            priority: 1,
            dependsOn: ['design'],
            description: 'Build code for {{feature}} according to design decision.',
          },
          {
            key: 'verify',
            title: 'Verify {{feature}}',
            issueType: 'task',
            priority: 2,
            dependsOn: ['implement'],
            description: 'Run verification suite and close {{feature}}.',
          },
        ]),
      ),
    ],
  },
  {
    entityId: BEADS_IDS.FORMULA_BUGFIX,
    shapeId: BEADS_IDS.SHAPE_FORMULA,
    properties: [
      propertyEntry('name', 'bugfix-triage'),
      propertyEntry('description', 'Reproduce -> patch -> regression test bugfix molecule DAG.'),
      propertyEntry('formulaVersion', 1),
      propertyEntry('phase', 'solid'),
      propertyEntry(
        'variablesJson',
        JSON.stringify([{ name: 'bug', required: true, description: 'Bug title or symptom.' }]),
      ),
      propertyEntry(
        'stepsJson',
        JSON.stringify([
          { key: 'repro', title: 'Reproduce {{bug}}', issueType: 'bug', priority: 0 },
          {
            key: 'fix',
            title: 'Patch {{bug}}',
            issueType: 'task',
            priority: 0,
            dependsOn: ['repro'],
          },
          {
            key: 'regression',
            title: 'Add regression test for {{bug}}',
            issueType: 'task',
            priority: 1,
            dependsOn: ['fix'],
          },
        ]),
      ),
    ],
  },
];

const buildSelectorEdgeSpecs = (): readonly ProvisionEdgeSpec[] => [
  {
    entityId: 'beads:selector:issue:default',
    shapeId: SYSTEM_EDGE_SHAPES.RENDER_SELECTOR,
    sourceNodeId: BEADS_IDS.SHAPE_ISSUE,
    targetNodeId: BEADS_IDS.VIEW_KANBAN,
    properties: [
      propertyEntry('context', 'default'),
      propertyEntry('priority', 10),
      propertyEntry('isDefault', true),
    ],
  },
  {
    entityId: 'beads:selector:issue:kanban',
    shapeId: SYSTEM_EDGE_SHAPES.RENDER_SELECTOR,
    sourceNodeId: BEADS_IDS.SHAPE_ISSUE,
    targetNodeId: BEADS_IDS.VIEW_KANBAN,
    properties: [
      propertyEntry('context', 'kanban'),
      propertyEntry('priority', 20),
      propertyEntry('isDefault', false),
    ],
  },
  {
    entityId: 'beads:selector:issue:dependency',
    shapeId: SYSTEM_EDGE_SHAPES.RENDER_SELECTOR,
    sourceNodeId: BEADS_IDS.SHAPE_ISSUE,
    targetNodeId: BEADS_IDS.VIEW_DEPENDENCIES,
    properties: [
      propertyEntry('context', 'dependency'),
      propertyEntry('priority', 20),
      propertyEntry('isDefault', false),
    ],
  },
  {
    entityId: 'beads:selector:ready:default',
    shapeId: SYSTEM_EDGE_SHAPES.RENDER_SELECTOR,
    sourceNodeId: BEADS_IDS.QUERY_READY,
    targetNodeId: BEADS_IDS.VIEW_READY,
    properties: [
      propertyEntry('context', 'default'),
      propertyEntry('priority', 10),
      propertyEntry('isDefault', true),
    ],
  },
  {
    entityId: 'beads:selector:blocked:default',
    shapeId: SYSTEM_EDGE_SHAPES.RENDER_SELECTOR,
    sourceNodeId: BEADS_IDS.QUERY_BLOCKED,
    targetNodeId: BEADS_IDS.VIEW_BLOCKED,
    properties: [
      propertyEntry('context', 'default'),
      propertyEntry('priority', 10),
      propertyEntry('isDefault', true),
    ],
  },
];

const getAllBeadsNodeSpecs = (): readonly ProvisionNodeSpec[] => [
  {
    entityId: BEADS_IDS.NAMESPACE,
    shapeId: SYSTEM_IDS.NAMESPACE,
    properties: [
      propertyEntry('name', 'beads'),
      propertyEntry('kind', 'user'),
      propertyEntry('description', 'Beads issue tracker, dependencies, queries, and molecules.'),
    ],
  },
  ...buildPropertyTypeSpecs(),
  ...NODE_SHAPE_SPECS,
  ...buildEdgeShapeSpecs(),
  ...QUERY_SPECS,
  ...buildViewSpecs(),
  ...buildPluginAndWorkflowSpecs(),
  ...buildFormulaSpecs(),
];

export const buildBeadsBundleOperations = (
  existingGraph?: Graph,
): Readonly<{
  operations: readonly CanopyV0BatchOperation[];
  nodeIds: readonly string[];
}> => {
  const nodeSpecs = getAllBeadsNodeSpecs();
  const nodeOperations: readonly CanopyV0BatchOperation[] = nodeSpecs.map((spec) =>
    existingGraph?.nodes.has(asNodeId(spec.entityId))
      ? {
          kind: 'update-node-properties',
          entityId: spec.entityId,
          properties: spec.properties,
        }
      : {
          kind: 'create-node',
          entityId: spec.entityId,
          shapeId: spec.shapeId,
          properties: spec.properties,
        },
  );
  const edgeOperations: readonly CanopyV0BatchOperation[] = buildSelectorEdgeSpecs()
    .filter((spec) => !existingGraph?.edges.has(asEdgeId(spec.entityId)))
    .map((spec) => ({
      kind: 'create-edge',
      entityId: spec.entityId,
      shapeId: spec.shapeId,
      sourceNodeId: spec.sourceNodeId,
      targetNodeId: spec.targetNodeId,
      properties: spec.properties,
    }));
  return {
    operations: [...nodeOperations, ...edgeOperations],
    nodeIds: nodeSpecs.map((spec) => spec.entityId),
  };
};

export const decodePropertyEntryValue = (
  properties: readonly CanopyV0PropertyEntry[],
  key: string,
): unknown => {
  const found = properties.find((entry) => entry.key === key);
  if (!found) return undefined;
  const parsed = fromThrowable(() => JSON.parse(found.valueJson) as unknown);
  return parsed.ok ? parsed.value : undefined;
};

export const readStringProperty = (
  properties: readonly CanopyV0PropertyEntry[],
  key: string,
): string | undefined => {
  const value = decodePropertyEntryValue(properties, key);
  return typeof value === 'string' ? value : undefined;
};

export const readNumberProperty = (
  properties: readonly CanopyV0PropertyEntry[],
  key: string,
): number | undefined => {
  const value = decodePropertyEntryValue(properties, key);
  return typeof value === 'number' ? value : undefined;
};

export interface BeadsFormulaVariableSpec {
  readonly name: string;
  readonly required: boolean;
  readonly default?: string | undefined;
}

export interface BeadsFormulaStepSpec {
  readonly key: string;
  readonly title: string;
  readonly issueType: BeadsIssueType;
  readonly priority: number;
  readonly description?: string | undefined;
  readonly acceptance?: string | undefined;
  readonly assignee?: string | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly dependsOn: readonly string[];
  readonly parentKey?: string | undefined;
}

const isRecordObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parseIssueType = (raw: unknown): BeadsIssueType =>
  BEADS_ISSUE_TYPES.find((item) => item === raw) ?? 'task';

const parseStringArray = (raw: unknown): readonly string[] =>
  Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];

const parseFormulaVariables = (
  properties: readonly CanopyV0PropertyEntry[],
): Result<readonly BeadsFormulaVariableSpec[], GraphAccessError> => {
  const raw = readStringProperty(properties, 'variablesJson');
  if (raw === undefined || raw.trim().length === 0) return ok([]);
  const parsed = fromThrowable(() => JSON.parse(raw) as unknown);
  if (!parsed.ok || !Array.isArray(parsed.value)) {
    return err(
      createGraphAccessError('VALIDATION_ERROR', 'Formula variablesJson must be a JSON array'),
    );
  }
  const specs: readonly BeadsFormulaVariableSpec[] = parsed.value
    .filter(
      (entry): entry is Readonly<Record<string, unknown>> & Readonly<{ name: string }> =>
        isRecordObject(entry) && typeof entry.name === 'string' && entry.name.trim().length > 0,
    )
    .map((entry) => ({
      name: entry.name.trim(),
      required: entry.required === true,
      ...(typeof entry.default === 'string' && { default: entry.default }),
    }));
  return ok(specs);
};

const parseFormulaSteps = (
  properties: readonly CanopyV0PropertyEntry[],
): Result<readonly BeadsFormulaStepSpec[], GraphAccessError> => {
  const raw = readStringProperty(properties, 'stepsJson');
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return err(createGraphAccessError('VALIDATION_ERROR', 'Formula node is missing stepsJson'));
  }
  const parsed = fromThrowable(() => JSON.parse(raw) as unknown);
  if (!parsed.ok || !Array.isArray(parsed.value) || parsed.value.length === 0) {
    return err(
      createGraphAccessError(
        'VALIDATION_ERROR',
        'Formula stepsJson must be a non-empty JSON array',
      ),
    );
  }
  const collectStep = (
    item: unknown,
    index: number,
  ): Result<BeadsFormulaStepSpec, GraphAccessError> => {
    if (!isRecordObject(item)) {
      return err(
        createGraphAccessError('VALIDATION_ERROR', `Formula step ${index} must be an object`),
      );
    }
    if (typeof item.key !== 'string' || item.key.trim().length === 0) {
      return err(
        createGraphAccessError('VALIDATION_ERROR', `Formula step ${index} is missing key`),
      );
    }
    if (typeof item.title !== 'string' || item.title.trim().length === 0) {
      return err(
        createGraphAccessError('VALIDATION_ERROR', `Formula step '${item.key}' is missing title`),
      );
    }
    const rawPriority = item.priority;
    const priority =
      typeof rawPriority === 'number' &&
      Number.isSafeInteger(rawPriority) &&
      rawPriority >= 0 &&
      rawPriority <= 4
        ? rawPriority
        : 2;
    return ok({
      key: item.key.trim(),
      title: item.title,
      issueType: parseIssueType(item.issueType),
      priority,
      ...(typeof item.description === 'string' && { description: item.description }),
      ...(typeof item.acceptance === 'string' && { acceptance: item.acceptance }),
      ...(typeof item.assignee === 'string' && { assignee: item.assignee }),
      ...(Array.isArray(item.labels) && { labels: parseStringArray(item.labels) }),
      dependsOn: parseStringArray(item.dependsOn),
      ...(typeof item.parentKey === 'string' &&
        item.parentKey.length > 0 && { parentKey: item.parentKey }),
    });
  };
  const stepResults = parsed.value.map(collectStep);
  const firstFailure = stepResults.find((result) => !result.ok);
  if (firstFailure && !firstFailure.ok) return firstFailure;
  const steps = stepResults.flatMap((result) => (result.ok ? [result.value] : []));
  const keys = new Set(steps.map((step) => step.key));
  if (keys.size !== steps.length) {
    return err(createGraphAccessError('VALIDATION_ERROR', 'Formula steps must have unique keys'));
  }
  const missingDependency = steps.find(
    (step) =>
      step.dependsOn.some((dependency) => dependency === step.key || !keys.has(dependency)) ||
      (step.parentKey !== undefined && (step.parentKey === step.key || !keys.has(step.parentKey))),
  );
  return missingDependency
    ? err(
        createGraphAccessError(
          'VALIDATION_ERROR',
          `Formula step '${missingDependency.key}' references unknown or self step key`,
        ),
      )
    : ok(steps);
};

const substituteTemplate = (
  template: string,
  variables: Readonly<Record<string, string>>,
): string =>
  template.replaceAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_full, name: string) =>
    Object.hasOwn(variables, name) ? (variables[name] ?? '') : '',
  );

const resolveFormulaVariables = (
  specs: readonly BeadsFormulaVariableSpec[],
  provided: Readonly<Record<string, string>>,
): Result<Readonly<Record<string, string>>, GraphAccessError> => {
  const defaults = Object.fromEntries(
    specs
      .filter(
        (spec): spec is BeadsFormulaVariableSpec & Readonly<{ default: string }> =>
          spec.default !== undefined,
      )
      .map((spec) => [spec.name, spec.default] as const),
  ) as Readonly<Record<string, string>>;
  const merged: Readonly<Record<string, string>> = { ...defaults, ...provided };
  const missing = specs.filter(
    (spec) =>
      spec.required &&
      (!Object.hasOwn(merged, spec.name) || (merged[spec.name] ?? '').trim().length === 0),
  );
  return missing.length > 0
    ? err(
        createGraphAccessError(
          'VALIDATION_ERROR',
          `Missing required formula variable(s): ${missing.map((spec) => spec.name).join(', ')}`,
        ),
      )
    : ok(merged);
};

export interface InstallBeadsBundleInput {
  readonly graphId: string;
  readonly provenance: CanopyV0ActorProvenance;
  readonly precondition?: CanopyV0WritePrecondition | undefined;
}

export const installBeadsBundle = (
  client: CanopyV0Client,
  input: InstallBeadsBundleInput,
): Promise<Result<CanopyV0InstallBundleResponse, GraphAccessError>> =>
  client.bundles.installBundle({
    graphId: input.graphId,
    bundle: BEADS_BUNDLE_MANIFEST,
    provenance: input.provenance,
    ...(input.precondition !== undefined && { precondition: input.precondition }),
  });

export interface QueryBeadsListInput {
  readonly graphId: string;
  readonly consistency?: CanopyV0ReadConsistency | undefined;
}

export const queryBeadsReady = (
  client: CanopyV0Client,
  input: QueryBeadsListInput,
): Promise<Result<CanopyV0ExecuteStoredQueryResponse, GraphAccessError>> =>
  client.queries.executeStoredQuery({
    graphId: input.graphId,
    queryNodeId: BEADS_IDS.QUERY_READY,
    ...(input.consistency !== undefined && { consistency: input.consistency }),
  });

export const queryBeadsBlocked = (
  client: CanopyV0Client,
  input: QueryBeadsListInput,
): Promise<Result<CanopyV0ExecuteStoredQueryResponse, GraphAccessError>> =>
  client.queries.executeStoredQuery({
    graphId: input.graphId,
    queryNodeId: BEADS_IDS.QUERY_BLOCKED,
    ...(input.consistency !== undefined && { consistency: input.consistency }),
  });

export const queryBeadsTransitiveBlockers = (
  client: CanopyV0Client,
  input: Readonly<{
    graphId: string;
    issueNodeId: string;
    consistency?: CanopyV0ReadConsistency | undefined;
  }>,
): Promise<Result<CanopyV0ExecuteStoredQueryResponse, GraphAccessError>> =>
  client.queries.executeStoredQuery({
    graphId: input.graphId,
    queryNodeId: BEADS_IDS.QUERY_TRANSITIVE_BLOCKERS,
    parametersJson: JSON.stringify({ issueId: input.issueNodeId }),
    ...(input.consistency !== undefined && { consistency: input.consistency }),
  });

export interface ClaimBeadsIssueCasInput {
  readonly graphId: string;
  readonly issueNodeId: string;
  readonly provenance: CanopyV0ActorProvenance;
  readonly expectedEntitySeq?: number | undefined;
  readonly force?: boolean | undefined;
}

export interface ClaimBeadsIssueCasResult {
  readonly graphId: string;
  readonly issue: CanopyV0NodeRecord;
  readonly commitSeq: number;
  readonly entitySeq: number;
  readonly idempotent: boolean;
}

type ClaimPrecheckResult =
  Readonly<{ kind: 'proceed' }> | Readonly<{ kind: 'idempotent'; issue: CanopyV0NodeRecord }>;

const evaluateClaimPrecheck = (
  issueNode: CanopyV0NodeRecord,
  input: ClaimBeadsIssueCasInput,
): Result<ClaimPrecheckResult, GraphAccessError> => {
  if (issueNode.shapeId !== BEADS_IDS.SHAPE_ISSUE) {
    return err(
      createGraphAccessError(
        'VALIDATION_ERROR',
        `Node ${input.issueNodeId} is not a Beads Issue (shape: ${issueNode.shapeId ?? 'open'})`,
      ),
    );
  }
  const currentStatus = readStringProperty(issueNode.properties, 'status');
  const currentAssignee = readStringProperty(issueNode.properties, 'assignee');
  if (currentStatus === 'closed' && !input.force) {
    return err(
      createGraphAccessError(
        'CONCURRENCY_CONFLICT',
        `Cannot claim closed issue ${input.issueNodeId}`,
      ),
    );
  }
  const isExplicitSeq = input.expectedEntitySeq !== undefined;
  if (
    !isExplicitSeq &&
    currentStatus === 'in_progress' &&
    currentAssignee === input.provenance.actorId
  ) {
    return ok({ kind: 'idempotent', issue: issueNode });
  }
  const isClaimedByOther =
    !isExplicitSeq &&
    !input.force &&
    currentStatus === 'in_progress' &&
    currentAssignee !== undefined &&
    currentAssignee.length > 0 &&
    currentAssignee !== input.provenance.actorId;
  return isClaimedByOther
    ? err(
        createGraphAccessError(
          'CONCURRENCY_CONFLICT',
          `Issue ${input.issueNodeId} is already claimed by ${currentAssignee}`,
        ),
      )
    : ok({ kind: 'proceed' });
};

export const claimBeadsIssueCas = async (
  client: CanopyV0Client,
  input: ClaimBeadsIssueCasInput,
): Promise<Result<ClaimBeadsIssueCasResult, GraphAccessError>> => {
  const existing = await client.queries.queryNodes({
    graphId: input.graphId,
    nodeId: input.issueNodeId,
  });
  if (!existing.ok) return existing;
  const issueNode = existing.value.nodes[0];
  if (!issueNode) {
    return err(createGraphAccessError('NOT_FOUND', `Issue not found: ${input.issueNodeId}`));
  }
  const precheck = evaluateClaimPrecheck(issueNode, input);
  if (!precheck.ok) return precheck;
  if (precheck.value.kind === 'idempotent') {
    return ok({
      graphId: input.graphId,
      issue: precheck.value.issue,
      commitSeq: existing.value.appliedCommitSeq,
      entitySeq: precheck.value.issue.entitySeq,
      idempotent: true,
    });
  }
  const targetSeq = input.expectedEntitySeq ?? issueNode.entitySeq;
  const committed = await client.transactions.commitTransaction({
    graphId: input.graphId,
    provenance: input.provenance,
    precondition: {
      mode: 'entity-cas',
      expectedEntitySeq: [{ entityId: input.issueNodeId, expectedSeq: targetSeq }],
    },
    operations: [
      {
        kind: 'update-node-properties',
        entityId: input.issueNodeId,
        properties: [
          propertyEntry('status', 'in_progress'),
          propertyEntry('assignee', input.provenance.actorId),
        ],
      },
    ],
  });
  if (!committed.ok) return committed;

  const refreshed = await client.queries.queryNodes({
    graphId: input.graphId,
    nodeId: input.issueNodeId,
    consistency: { minCommitSeq: committed.value.commitSeq },
  });
  if (!refreshed.ok) return refreshed;
  const updatedIssue = refreshed.value.nodes[0];
  if (!updatedIssue) {
    return err(
      createGraphAccessError('INTERNAL_ERROR', `Updated issue ${input.issueNodeId} missing`),
    );
  }
  return ok({
    graphId: input.graphId,
    issue: updatedIssue,
    commitSeq: committed.value.commitSeq,
    entitySeq: updatedIssue.entitySeq,
    idempotent: false,
  });
};

export interface InstantiateBeadsFormulaInput {
  readonly graphId: string;
  readonly formulaNodeId: string;
  readonly provenance: CanopyV0ActorProvenance;
  readonly variables?: Readonly<Record<string, string>> | undefined;
  readonly title?: string | undefined;
  readonly assignee?: string | undefined;
  readonly ephemeral?: boolean | undefined;
  readonly moleculeId?: string | undefined;
  readonly precondition?: CanopyV0WritePrecondition | undefined;
}

export interface InstantiateBeadsMoleculeResult {
  readonly graphId: string;
  readonly molecule: CanopyV0NodeRecord;
  readonly steps: readonly CanopyV0NodeRecord[];
  readonly edges: readonly CanopyV0EdgeRecord[];
  readonly commitSeq: number;
}

const buildStepOperation = (
  step: BeadsFormulaStepSpec,
  stepNodeId: string,
  variables: Readonly<Record<string, string>>,
  input: InstantiateBeadsFormulaInput,
): CanopyV0BatchOperation => {
  const title = substituteTemplate(step.title, variables);
  const rawAssignee =
    step.assignee === undefined
      ? input.assignee
      : substituteTemplate(step.assignee, variables).trim();
  const assignee = rawAssignee !== undefined && rawAssignee.length > 0 ? rawAssignee : undefined;
  const description =
    step.description === undefined ? undefined : substituteTemplate(step.description, variables);
  const acceptance =
    step.acceptance === undefined ? undefined : substituteTemplate(step.acceptance, variables);

  return {
    kind: 'create-node',
    entityId: stepNodeId,
    shapeId: BEADS_IDS.SHAPE_ISSUE,
    properties: [
      propertyEntry('title', title),
      propertyEntry('issueType', step.issueType),
      propertyEntry('status', 'open'),
      propertyEntry('priority', step.priority),
      propertyEntry('stepKey', step.key),
      ...(assignee === undefined ? [] : [propertyEntry('assignee', assignee)]),
      ...(description === undefined ? [] : [propertyEntry('description', description)]),
      ...(acceptance === undefined ? [] : [propertyEntry('acceptance', acceptance)]),
      ...(step.labels !== undefined && step.labels.length > 0
        ? [propertyEntry('labels', step.labels)]
        : []),
      ...(input.ephemeral ? [propertyEntry('ephemeral', true)] : []),
    ],
  };
};

interface MoleculeOperationsInput {
  readonly input: InstantiateBeadsFormulaInput;
  readonly moleculeNodeId: string;
  readonly moleculeName: string;
  readonly formulaName: string;
  readonly variables: Readonly<Record<string, string>>;
  readonly steps: readonly BeadsFormulaStepSpec[];
  readonly stepIdByKey: ReadonlyMap<string, string>;
}

const buildMoleculeEdgeOperations = (
  moleculeNodeId: string,
  formulaNodeId: string,
  steps: readonly BeadsFormulaStepSpec[],
  stepIdByKey: ReadonlyMap<string, string>,
): readonly CanopyV0BatchOperation[] => {
  const formulaLinkOperation: CanopyV0BatchOperation = {
    kind: 'create-edge',
    entityId: createEdgeId(),
    shapeId: BEADS_IDS.EDGE_INSTANTIATED_FROM,
    sourceNodeId: moleculeNodeId,
    targetNodeId: formulaNodeId,
    properties: [],
  };

  const membershipEdgeOperations: readonly CanopyV0BatchOperation[] = steps.flatMap(
    (step, index) => {
      const stepNodeId = stepIdByKey.get(step.key) ?? `${moleculeNodeId}:step:${step.key}`;
      return [
        {
          kind: 'create-edge',
          entityId: createEdgeId(),
          shapeId: BEADS_IDS.EDGE_CONTAINS,
          sourceNodeId: moleculeNodeId,
          targetNodeId: stepNodeId,
          properties: [propertyEntry('stepKey', step.key), propertyEntry('order', index)],
        },
        {
          kind: 'create-edge',
          entityId: createEdgeId(),
          shapeId: BEADS_IDS.EDGE_STEP_OF,
          sourceNodeId: stepNodeId,
          targetNodeId: moleculeNodeId,
          properties: [propertyEntry('stepKey', step.key)],
        },
        {
          kind: 'create-edge',
          entityId: createEdgeId(),
          shapeId: BEADS_IDS.EDGE_INSTANTIATED_FROM,
          sourceNodeId: stepNodeId,
          targetNodeId: formulaNodeId,
          properties: [],
        },
      ] satisfies readonly CanopyV0BatchOperation[];
    },
  );

  const dependencyEdgeOperations: readonly CanopyV0BatchOperation[] = steps.flatMap((step) => {
    const targetStepId = stepIdByKey.get(step.key) ?? `${moleculeNodeId}:step:${step.key}`;
    const blockEdges: readonly CanopyV0BatchOperation[] = step.dependsOn.map((dependencyKey) => ({
      kind: 'create-edge',
      entityId: createEdgeId(),
      shapeId: BEADS_IDS.EDGE_BLOCKS,
      sourceNodeId: stepIdByKey.get(dependencyKey) ?? `${moleculeNodeId}:step:${dependencyKey}`,
      targetNodeId: targetStepId,
      properties: [],
    }));
    const parentEdges: readonly CanopyV0BatchOperation[] =
      step.parentKey === undefined
        ? []
        : [
            {
              kind: 'create-edge',
              entityId: createEdgeId(),
              shapeId: BEADS_IDS.EDGE_PARENT,
              sourceNodeId: targetStepId,
              targetNodeId:
                stepIdByKey.get(step.parentKey) ?? `${moleculeNodeId}:step:${step.parentKey}`,
              properties: [],
            },
          ];
    return [...blockEdges, ...parentEdges];
  });

  return [formulaLinkOperation, ...membershipEdgeOperations, ...dependencyEdgeOperations];
};

const buildMoleculeTransactionOperations = (
  payload: MoleculeOperationsInput,
): readonly CanopyV0BatchOperation[] => {
  const { input, moleculeNodeId, moleculeName, formulaName, variables, steps, stepIdByKey } =
    payload;
  const moleculeOperation: CanopyV0BatchOperation = {
    kind: 'create-node',
    entityId: moleculeNodeId,
    shapeId: BEADS_IDS.SHAPE_MOLECULE,
    properties: [
      propertyEntry('name', moleculeName),
      propertyEntry('formulaName', formulaName),
      propertyEntry('phase', input.ephemeral ? 'vapor' : 'liquid'),
      propertyEntry('status', 'open'),
      ...(input.ephemeral ? [propertyEntry('ephemeral', true)] : []),
      propertyEntry('variablesJson', JSON.stringify(variables)),
    ],
  };

  const stepOperations = steps.map((step) =>
    buildStepOperation(
      step,
      stepIdByKey.get(step.key) ?? `${moleculeNodeId}:step:${step.key}`,
      variables,
      input,
    ),
  );

  return [
    moleculeOperation,
    ...stepOperations,
    ...buildMoleculeEdgeOperations(moleculeNodeId, input.formulaNodeId, steps, stepIdByKey),
  ];
};

export const instantiateBeadsFormulaToMolecule = async (
  client: CanopyV0Client,
  input: InstantiateBeadsFormulaInput,
): Promise<Result<InstantiateBeadsMoleculeResult, GraphAccessError>> => {
  const formulaQuery = await client.queries.queryNodes({
    graphId: input.graphId,
    nodeId: input.formulaNodeId,
  });
  if (!formulaQuery.ok) return formulaQuery;
  const formulaNode = formulaQuery.value.nodes[0];
  if (!formulaNode) {
    return err(createGraphAccessError('NOT_FOUND', `Formula not found: ${input.formulaNodeId}`));
  }
  if (formulaNode.shapeId !== BEADS_IDS.SHAPE_FORMULA) {
    return err(
      createGraphAccessError(
        'VALIDATION_ERROR',
        `Node ${input.formulaNodeId} is not a Beads Formula`,
      ),
    );
  }
  const variableSpecsResult = parseFormulaVariables(formulaNode.properties);
  if (!variableSpecsResult.ok) return variableSpecsResult;
  const stepsResult = parseFormulaSteps(formulaNode.properties);
  if (!stepsResult.ok) return stepsResult;
  const variablesResult = resolveFormulaVariables(variableSpecsResult.value, input.variables ?? {});
  if (!variablesResult.ok) return variablesResult;

  const variables = variablesResult.value;
  const steps = stepsResult.value;
  const formulaName = readStringProperty(formulaNode.properties, 'name') ?? input.formulaNodeId;
  const moleculeNodeId = input.moleculeId ?? `beads:mol:${createNodeId()}`;
  const defaultMoleculeName =
    variables.feature ?? variables.bug ?? Object.values(variables)[0] ?? formulaName;
  const moleculeName = input.title ?? `${formulaName}: ${defaultMoleculeName}`;

  const stepIdByKey = new Map<string, string>(
    steps.map((step) => [step.key, `${moleculeNodeId}:step:${step.key}`]),
  );

  const committed = await client.transactions.commitTransaction({
    graphId: input.graphId,
    provenance: input.provenance,
    precondition: input.precondition ?? { mode: 'unconditional' },
    operations: buildMoleculeTransactionOperations({
      input,
      moleculeNodeId,
      moleculeName,
      formulaName,
      variables,
      steps,
      stepIdByKey,
    }),
  });
  if (!committed.ok) return committed;

  const moleculeQuery = await client.queries.queryNodes({
    graphId: input.graphId,
    nodeId: moleculeNodeId,
    consistency: { minCommitSeq: committed.value.commitSeq },
  });
  if (!moleculeQuery.ok) return moleculeQuery;
  const moleculeNode = moleculeQuery.value.nodes[0];
  if (!moleculeNode) {
    return err(
      createGraphAccessError('INTERNAL_ERROR', `Created molecule ${moleculeNodeId} missing`),
    );
  }

  const stepsQuery = await client.queries.executeStoredQuery({
    graphId: input.graphId,
    queryNodeId: BEADS_IDS.QUERY_MOLECULE_STEPS,
    parametersJson: JSON.stringify({ moleculeId: moleculeNodeId }),
    consistency: { minCommitSeq: committed.value.commitSeq },
  });
  if (!stepsQuery.ok) return stepsQuery;

  const edgesQuery = await client.queries.queryEdges({
    graphId: input.graphId,
    consistency: { minCommitSeq: committed.value.commitSeq },
  });
  if (!edgesQuery.ok) return edgesQuery;
  const createdIds = new Set([moleculeNodeId, ...stepIdByKey.values()]);
  const moleculeEdges = edgesQuery.value.edges.filter(
    (edge) => createdIds.has(edge.sourceNodeId) || createdIds.has(edge.targetNodeId),
  );

  return ok({
    graphId: input.graphId,
    molecule: moleculeNode,
    steps: stepsQuery.value.nodes,
    edges: moleculeEdges,
    commitSeq: committed.value.commitSeq,
  });
};
