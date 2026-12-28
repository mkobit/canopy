import type React from 'react';
import { useState } from 'react';
import { fromThrowable, type Node } from '@canopy/graph';

export interface BeadsWorkflowPanelData {
  readonly formulas: readonly Node[];
  readonly isPending: boolean;
  readonly statusMessage?: string | undefined;
  readonly errorMessage?: string | undefined;
}

export interface BeadsWorkflowPanelEvents {
  readonly onPourFormula: (
    formulaId: string,
    variables: Readonly<Record<string, string>>,
  ) => unknown;
}

export type BeadsWorkflowPanelProperties = BeadsWorkflowPanelData & BeadsWorkflowPanelEvents;

const extractPrimaryVariableName = (formula: Node): string => {
  const rawVariables = formula.properties.get('variablesJson');
  if (typeof rawVariables !== 'string') return 'feature';
  const parsed = fromThrowable<unknown>(() => JSON.parse(rawVariables));
  if (!parsed.ok || !Array.isArray(parsed.value) || parsed.value.length === 0) return 'feature';
  const first: unknown = parsed.value[0];
  return typeof first === 'object' &&
    first !== null &&
    'name' in first &&
    typeof first.name === 'string'
    ? first.name
    : 'feature';
};

const readFormulaLabel = (formula: Node): string => {
  const name = formula.properties.get('name');
  return typeof name === 'string' && name.length > 0 ? name : formula.id;
};

export const BeadsWorkflowPanel: React.FC<BeadsWorkflowPanelProperties> = ({
  formulas,
  isPending,
  statusMessage,
  errorMessage,
  onPourFormula,
}) => {
  const [selectedFormulaId, setSelectedFormulaId] = useState<string>(formulas[0]?.id ?? '');
  const [variableValue, setVariableValue] = useState<string>('');

  if (formulas.length === 0) return null;

  const activeFormula = formulas.find((formula) => formula.id === selectedFormulaId) ?? formulas[0];
  if (!activeFormula) return null;
  const primaryVariable = extractPrimaryVariableName(activeFormula);

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    onPourFormula(activeFormula.id, { [primaryVariable]: variableValue.trim() });
  };

  return (
    <div
      data-testid="beads-workflow-panel"
      className="px-6 py-3 bg-slate-50 border-b border-gray-200 flex flex-wrap items-center gap-3"
    >
      <form onSubmit={handleSubmit} className="flex flex-wrap items-center gap-2">
        <label className="text-xs font-medium text-gray-700" htmlFor="beads-formula-select">
          Formula
        </label>
        <select
          id="beads-formula-select"
          data-testid="beads-formula-select"
          value={activeFormula.id}
          onChange={(event) => {
            setSelectedFormulaId(event.target.value);
          }}
          className="text-xs border border-gray-300 rounded px-2 py-1 bg-white text-gray-900"
        >
          {formulas.map((formula) => (
            <option key={formula.id} value={formula.id}>
              {readFormulaLabel(formula)}
            </option>
          ))}
        </select>

        <label className="text-xs font-medium text-gray-700" htmlFor="beads-formula-var">
          {primaryVariable}
        </label>
        <input
          id="beads-formula-var"
          data-testid="beads-formula-var-input"
          type="text"
          value={variableValue}
          onChange={(event) => {
            setVariableValue(event.target.value);
          }}
          placeholder={`Enter ${primaryVariable}`}
          className="text-xs border border-gray-300 rounded px-2 py-1 bg-white text-gray-900 w-48"
        />

        <button
          type="submit"
          disabled={isPending || variableValue.trim().length === 0}
          data-testid="beads-pour-btn"
          className="px-3 py-1 text-xs font-medium rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
        >
          {isPending ? 'Pouring…' : 'Pour molecule'}
        </button>
      </form>

      {statusMessage !== undefined && (
        <span data-testid="beads-workflow-status" className="text-xs text-emerald-700 font-medium">
          {statusMessage}
        </span>
      )}
      {errorMessage !== undefined && (
        <span data-testid="beads-workflow-error" role="alert" className="text-xs text-red-600">
          {errorMessage}
        </span>
      )}
    </div>
  );
};
