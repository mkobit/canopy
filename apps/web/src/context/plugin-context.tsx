/* eslint-disable max-lines-per-function -- Context provider exposes multiple complex hooks */
/* eslint-disable unicorn/prefer-direct-iteration -- WIT inputs format matches object entries exactly */
/* eslint-disable unicorn/prefer-switch -- Submissions have different dynamic branches */
/* eslint-disable unicorn/prefer-early-return -- Clean toggle structures */
/* eslint-disable functional/readonly-type -- React properties layout demands readonly fields */
/* eslint-disable @typescript-eslint/no-empty-function -- Context defaults are intentionally empty */
/* eslint-disable unicorn/prefer-number-is-safe-integer -- Compatibility with integer validation */
/* eslint-disable unicorn/no-useless-else -- Clear flow control */
/* eslint-disable functional/no-throw-statements -- Safe boundary checking */

import React, { createContext, useContext, useState, useMemo } from 'react';
import { z } from 'zod';
import { useGraph } from './graph-context';
import type { DraftSession, GraphEvent, PropertyValue } from '@canopy/graph';
import {
  asBatchId,
  asDeviceId,
  asEventId,
  asInstant,
  asNodeId,
  asShapeId,
  createDraftSession,
  fromAsyncThrowable,
  fromThrowable,
  SYSTEM_IDS,
} from '@canopy/graph';
import { DraftSessionHandle } from '../plugin/draft-session-shim';
import type { DraftSessionHandle as WitDraftSessionHandle } from 'canopy:graph/draft-session';
import * as mockPlugin from '../plugin/mock/guest';

export interface MenuItem {
  readonly label: string;
  readonly command: string;
  readonly shortcut?: string;
}

export interface CommandContribution {
  readonly id: string;
  readonly title: string;
  readonly category?: string;
}

export interface PluginManifest {
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly capabilities: readonly string[];
  readonly menuItems: readonly MenuItem[];
  readonly commands: readonly CommandContribution[];
}

export type FieldKind = 'text' | 'number' | 'boolean' | 'date' | 'node-reference';

export interface FieldDefinition {
  readonly name: string;
  readonly label: string;
  readonly kind: FieldKind;
  readonly required: boolean;
  readonly defaultValue?: unknown;
  readonly options?: readonly string[];
}

export interface FormSchema {
  readonly title: string;
  readonly description?: string;
  readonly fields: readonly FieldDefinition[];
  readonly submitLabel: string;
}

type WitPropertyValue =
  | Readonly<{ tag: 'text'; val: string }>
  | Readonly<{ tag: 'integer'; val: bigint }>
  | Readonly<{ tag: 'decimal'; val: number }>
  | Readonly<{ tag: 'boolean'; val: boolean }>
  | Readonly<{ tag: 'date-time'; val: string }>
  | Readonly<{ tag: 'node-id'; val: string }>
  | Readonly<{ tag: 'list-of-text'; val: readonly string[] }>
  | Readonly<{ tag: 'none' }>;

interface WitInputEntry {
  readonly fieldName: string;
  readonly value: WitPropertyValue;
}

interface WitPropertyEntry {
  readonly name: string;
  readonly value: WitPropertyValue;
}

interface WitNodeCreatedPayload {
  readonly eventId: string;
  readonly id: string;
  readonly shapeId?: string;
  readonly properties?: readonly WitPropertyEntry[];
  readonly timestamp?: string;
  readonly deviceId?: string;
  readonly batchId?: string;
}

interface WitNodePropertiesUpdatedPayload {
  readonly eventId: string;
  readonly id: string;
  readonly changes?: readonly WitPropertyEntry[];
  readonly timestamp?: string;
  readonly deviceId?: string;
  readonly batchId?: string;
}

type WitDraftEvent =
  | Readonly<{ tag: 'node-created'; val: WitNodeCreatedPayload }>
  | Readonly<{ tag: 'node-properties-updated'; val: WitNodePropertiesUpdatedPayload }>;

type WitStepDestination =
  | Readonly<{ tag: 'form'; val: FormSchema }>
  | Readonly<{ tag: 'complete' }>
  | Readonly<{ tag: 'cancel' }>;

interface WitStepResult {
  readonly nextStep: WitStepDestination;
  readonly eventsToStage?: readonly WitDraftEvent[];
}

export interface WizardSessionInstance {
  readonly renderStepSchema: () => FormSchema | Readonly<{ ok?: unknown; value: FormSchema }>;
  readonly handleStepSubmission: (
    inputs: readonly WitInputEntry[],
  ) => WitStepResult | Readonly<{ ok?: unknown; value: WitStepResult }>;
}

interface WizardPluginModule {
  readonly createWizardSession: (draft: WitDraftSessionHandle) => WizardSessionInstance;
}

export interface ActiveWizardState {
  readonly pluginName: string;
  readonly commandId: string;
  readonly stepSchema: FormSchema;
  readonly draftSession: DraftSession;
  readonly wizardSessionInstance: WizardSessionInstance;
  readonly error: string | null;
}

interface PluginContextType {
  readonly loadedPlugins: readonly PluginManifest[];
  readonly menuItems: readonly MenuItem[];
  readonly commands: readonly CommandContribution[];
  readonly activeWizard: ActiveWizardState | null;
  readonly startWizard: (commandId: string) => Promise<void>;
  readonly submitWizardStep: (inputs: ReadonlyMap<string, unknown>) => Promise<void>;
  readonly cancelWizard: () => void;
}

const menuItemSchema = z.object({
  label: z.string(),
  command: z.string(),
  shortcut: z.string().optional(),
});

const commandContributionSchema = z.object({
  id: z.string(),
  title: z.string(),
  category: z.string().optional(),
});

const pluginManifestSchema = z.object({
  name: z.string(),
  version: z.string(),
  description: z.string().optional(),
  capabilities: z.array(z.string()),
  menuItems: z.array(menuItemSchema),
  commands: z.array(commandContributionSchema),
});

const PluginContext = createContext<PluginContextType>({
  loadedPlugins: [],
  menuItems: [],
  commands: [],
  activeWizard: null,
  startWizard: async () => {},
  submitWizardStep: async () => {},
  cancelWizard: () => {},
});

const STATIC_PLUGINS: ReadonlyMap<string, WizardPluginModule> = new Map([
  [
    'Mock Wizard Plugin',
    {
      createWizardSession: (draft) => {
        const session = new mockPlugin.wizardExecution.WizardSession(draft);
        return {
          renderStepSchema: () => session.renderStepSchema(),
          handleStepSubmission: (inputs) =>
            session.handleStepSubmission(
              inputs.map((entry) => ({
                fieldName: entry.fieldName,
                value:
                  entry.value.tag === 'list-of-text'
                    ? { tag: 'list-of-text', val: [...entry.value.val] }
                    : entry.value,
              })),
            ),
        };
      },
    },
  ],
]);

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

const toWitValue = (value: unknown): WitPropertyValue => {
  if (typeof value === 'string') {
    return { tag: 'text', val: value };
  }
  if (typeof value === 'number') {
    return Number.isInteger(value)
      ? { tag: 'integer', val: BigInt(value) }
      : { tag: 'decimal', val: value };
  }
  if (typeof value === 'boolean') {
    return { tag: 'boolean', val: value };
  }
  if (isStringArray(value)) {
    return { tag: 'list-of-text', val: value };
  }
  return { tag: 'none' };
};

const toGraphPropertyValue = (value: WitPropertyValue): PropertyValue => {
  switch (value.tag) {
    case 'text':
    case 'date-time':
    case 'node-id':
    case 'decimal':
    case 'boolean':
    case 'list-of-text': {
      return value.val;
    }
    case 'integer': {
      return Number(value.val);
    }
    case 'none': {
      return null;
    }
  }
};

const entriesToPropertyMap = (
  entries: readonly WitPropertyEntry[] | undefined,
): ReadonlyMap<string, PropertyValue> =>
  new Map((entries ?? []).map((entry) => [entry.name, toGraphPropertyValue(entry.value)]));

const hasOkValue = <T,>(
  result: T | Readonly<{ ok?: unknown; value: T }>,
): result is Readonly<{ ok?: unknown; value: T }> =>
  typeof result === 'object' &&
  result !== null &&
  'ok' in result &&
  result.ok !== undefined &&
  'value' in result;

const unwrapStepValue = <T,>(result: T | Readonly<{ ok?: unknown; value: T }>): T =>
  hasOkValue(result) ? result.value : result;

const toWitDraftHandle = (handle: Readonly<DraftSessionHandle>): WitDraftSessionHandle =>
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- bridging DraftSessionHandle shim to WIT-generated DraftSessionHandle
  handle as unknown as WitDraftSessionHandle;

export const PluginProvider: React.FC<{ readonly children: React.ReactNode }> = ({ children }) => {
  const { graph, session: parentSession } = useGraph();
  const [activeWizard, setActiveWizard] = useState<ActiveWizardState | null>(null);

  // Scan graph for plugins when the graph changes
  const loadedPlugins = useMemo<readonly PluginManifest[]>(() => {
    if (!graph) {
      return [];
    }

    return [...graph.nodes.values()].flatMap((node) => {
      if (node.shape !== SYSTEM_IDS.TYPE_PLUGIN) {
        return [];
      }

      const manifestString = node.properties.get('manifest');
      if (typeof manifestString !== 'string') {
        return [];
      }

      const parsedJson = fromThrowable<unknown>(() => JSON.parse(manifestString));
      if (!parsedJson.ok) {
        console.error('Failed to parse plugin manifest:', parsedJson.error);
        return [];
      }

      const parsedManifest = pluginManifestSchema.safeParse(parsedJson.value);
      if (!parsedManifest.success) {
        console.error('Failed to parse plugin manifest:', parsedManifest.error);
        return [];
      }

      const data = parsedManifest.data;
      return {
        name: data.name,
        version: data.version,
        ...(data.description !== undefined && { description: data.description }),
        capabilities: data.capabilities,
        menuItems: data.menuItems.map((item) => ({
          label: item.label,
          command: item.command,
          ...(item.shortcut !== undefined && { shortcut: item.shortcut }),
        })),
        commands: data.commands.map((command) => ({
          id: command.id,
          title: command.title,
          ...(command.category !== undefined && { category: command.category }),
        })),
      };
    });
  }, [graph]);

  const menuItems = useMemo(() => loadedPlugins.flatMap((p) => p.menuItems), [loadedPlugins]);
  const commands = useMemo(() => loadedPlugins.flatMap((p) => p.commands), [loadedPlugins]);

  const startWizard = async (commandId: string) => {
    if (!parentSession) {
      console.error('No active graph session to start draft session.');
      return;
    }

    // Find the plugin that contributes this command
    const manifest = loadedPlugins.find((p) => p.commands.some((c) => c.id === commandId));
    if (!manifest) {
      console.error(`No loaded plugin found for command ${commandId}`);
      return;
    }

    const pluginModule = STATIC_PLUGINS.get(manifest.name);
    if (!pluginModule) {
      console.error(`Plugin implementation not found in registry: ${manifest.name}`);
      return;
    }

    // Verify capability and exports using reflection.
    if (!manifest.capabilities.includes('wizard')) {
      console.error(`Plugin '${manifest.name}' does not declare capability 'wizard'.`);
      return;
    }

    const startResult = fromThrowable(() => {
      const draft = createDraftSession(parentSession);
      const draftHandle = new DraftSessionHandle(draft, parentSession.graph().metadata.modifiedBy);

      // Instantiate wizard session from plugin
      const wizardInstance = pluginModule.createWizardSession(toWitDraftHandle(draftHandle));

      // Render the initial step schema
      const schemaResult = wizardInstance.renderStepSchema();
      const stepSchema = unwrapStepValue(schemaResult);

      return { draft, wizardInstance, stepSchema };
    });

    if (!startResult.ok) {
      console.error('Failed to start wizard session:', startResult.error);
      return;
    }

    setActiveWizard({
      pluginName: manifest.name,
      commandId,
      stepSchema: startResult.value.stepSchema,
      draftSession: startResult.value.draft,
      wizardSessionInstance: startResult.value.wizardInstance,
      error: null,
    });
  };

  const submitWizardStep = async (inputs: ReadonlyMap<string, unknown>) => {
    if (!activeWizard || !parentSession) return;

    const submissionOutcome = await fromAsyncThrowable(async () => {
      // Map inputs to WIT format
      const witInputs: readonly WitInputEntry[] = [...inputs.entries()].map(
        ([fieldName, value]) => ({
          fieldName,
          value: toWitValue(value),
        }),
      );

      const submissionResult = activeWizard.wizardSessionInstance.handleStepSubmission(witInputs);
      const stepResult = unwrapStepValue(submissionResult);

      // Apply staged events to the draft session
      if (stepResult.eventsToStage && stepResult.eventsToStage.length > 0) {
        const deviceId = parentSession.graph().metadata.modifiedBy;
        const draftEvents: readonly GraphEvent[] = stepResult.eventsToStage.map((event_) => {
          const timestampString = event_.val.timestamp || Temporal.Now.instant().toString();
          const deviceIdString = event_.val.deviceId || deviceId;
          const eventIdString = event_.val.eventId || crypto.randomUUID();

          if (event_.tag === 'node-created') {
            const properties = entriesToPropertyMap(event_.val.properties);
            const shapeId =
              typeof event_.val.shapeId === 'string' && event_.val.shapeId.length > 0
                ? asShapeId(event_.val.shapeId)
                : undefined;
            return {
              type: 'NodeCreated',
              eventId: asEventId(eventIdString),
              id: asNodeId(event_.val.id),
              ...(shapeId !== undefined && { shapeId }),
              properties,
              timestamp: asInstant(timestampString),
              deviceId: asDeviceId(deviceIdString),
              ...(typeof event_.val.batchId === 'string' && {
                batchId: asBatchId(event_.val.batchId),
              }),
            };
          } else if (event_.tag === 'node-properties-updated') {
            const changes = entriesToPropertyMap(event_.val.changes);
            return {
              type: 'NodePropertiesUpdated',
              eventId: asEventId(eventIdString),
              id: asNodeId(event_.val.id),
              changes,
              timestamp: asInstant(timestampString),
              deviceId: asDeviceId(deviceIdString),
              ...(typeof event_.val.batchId === 'string' && {
                batchId: asBatchId(event_.val.batchId),
              }),
            };
          }
          throw new Error(`Unsupported event tag: ${String(event_)}`);
        });

        const applyResult = activeWizard.draftSession.applyEvents(draftEvents);
        if (!applyResult.ok) {
          setActiveWizard((previous) =>
            previous ? { ...previous, error: `Apply error: ${applyResult.error.type}` } : null,
          );
          return;
        }
      }

      // Check next step destination
      const nextStep = stepResult.nextStep;
      if (nextStep.tag === 'form') {
        setActiveWizard((previous) =>
          previous
            ? {
                ...previous,
                stepSchema: nextStep.val,
                error: null,
              }
            : null,
        );
      } else if (nextStep.tag === 'complete') {
        // Commit draft session events to parent graph session
        const currentRevResult = activeWizard.draftSession.getParentRevision();
        if (!currentRevResult.ok) {
          setActiveWizard((previous) =>
            previous ? { ...previous, error: 'Could not resolve parent revision.' } : null,
          );
          return;
        }

        const commitResult = await activeWizard.draftSession.commit(currentRevResult.value);
        if (!commitResult.ok) {
          setActiveWizard((previous) =>
            previous ? { ...previous, error: `Commit error: ${commitResult.error.type}` } : null,
          );
          return;
        }

        setActiveWizard(null);
      } else if (nextStep.tag === 'cancel') {
        activeWizard.draftSession.discard();
        setActiveWizard(null);
      }
    });

    if (!submissionOutcome.ok) {
      console.error('Error during step submission:', submissionOutcome.error);
      setActiveWizard((previous) =>
        previous ? { ...previous, error: submissionOutcome.error.message } : null,
      );
    }
  };

  const cancelWizard = () => {
    if (activeWizard) {
      activeWizard.draftSession.discard();
      setActiveWizard(null);
    }
  };

  return (
    <PluginContext.Provider
      value={{
        loadedPlugins,
        menuItems,
        commands,
        activeWizard,
        startWizard,
        submitWizardStep,
        cancelWizard,
      }}
    >
      {children}
    </PluginContext.Provider>
  );
};

export const usePlugin = () => useContext(PluginContext);
