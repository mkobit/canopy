import type React from 'react';
import type { PropertyValue, PropertyValueKind, ScalarValue } from '@canopy/graph';
import { asInstant, asPlainDate, asNodeId, asGraphId } from '@canopy/graph';
import { cn } from '../../utils/cn';

interface PropertyInputData {
  readonly value: PropertyValue;
  readonly className?: string | undefined;
  readonly kind?: PropertyValueKind | undefined; // Required for unambiguous editing of string-based types
}

interface PropertyInputEvents {
  readonly onChange: (value: PropertyValue) => unknown;
}

type PropertyInputProperties = PropertyInputData & PropertyInputEvents;

const getDefaultItem = (kind?: PropertyValueKind): ScalarValue => {
  switch (kind) {
    case 'text':
    case 'url': {
      return '';
    }
    case 'number':
    case 'integer': {
      return 0;
    }
    case 'boolean': {
      return false;
    }
    case 'instant': {
      return asInstant(Temporal.Now.instant().toString());
    }
    case 'plain-date': {
      return asPlainDate(Temporal.Now.plainDateISO().toString());
    }
    case 'reference': {
      return asNodeId('');
    }
    case 'external-reference': {
      return { graph: asGraphId(''), target: asNodeId('') };
    }
    case undefined: {
      return '';
    }
    case 'list': {
      return '';
    }
    default: {
      return '';
    }
  }
};

function isScalar(v: PropertyValue): v is ScalarValue {
  return !Array.isArray(v);
}

export const PropertyInput: React.FC<PropertyInputProperties> = ({
  value,
  onChange,
  className,
  kind,
}) => {
  if (isScalar(value)) {
    return (
      <ScalarInput
        value={value}
        onChange={onChange}
        className={className}
        {...(kind ? { kind } : {})}
      />
    );
  }

  return (
    <div className={cn('space-y-2', className)}>
      {value.map((item, index) => (
        <div key={index} className="flex gap-2">
          <ScalarInput
            value={item}
            {...(kind && kind !== 'list' ? { kind } : {})}
            onChange={(newItem) => {
              const newItems = value.map((existing, existingIndex) =>
                existingIndex === index ? newItem : existing,
              );
              onChange(newItems);
              return undefined;
            }}
          />
          <button
            type="button"
            onClick={() => {
              const newItems = value.filter((_, index_) => index_ !== index);
              onChange(newItems);
              return undefined;
            }}
            className="text-red-500 hover:bg-red-50 px-2 rounded"
          >
            Remove
          </button>
        </div>
      ))}
      <button
        type="button"
        onClick={() => {
          const firstItem = value[0];
          const itemKind =
            kind && kind !== 'list'
              ? kind
              : firstItem === undefined
                ? 'text'
                : inferKind(firstItem);
          const newItem = getDefaultItem(itemKind);
          onChange([...value, newItem]);
          return undefined;
        }}
        className="text-blue-500 hover:bg-blue-50 px-2 py-1 rounded text-sm border border-dashed border-blue-200 w-full"
      >
        + Add Item
      </button>
    </div>
  );
};

const ScalarInput: React.FC<
  Readonly<{
    value: ScalarValue;
    onChange: (value: ScalarValue) => unknown;
    className?: string | undefined;
    kind?: PropertyValueKind;
  }>
  // eslint-disable-next-line max-lines-per-function
> = ({ value, onChange, className, kind }) => {
  const baseInputClass = cn('border rounded px-2 py-1 w-full text-sm', className);

  // Use provided kind or infer
  const activeKind = kind || inferKind(value);

  switch (activeKind) {
    case 'text':
    case 'url': {
      return (
        <input
          type="text"
          value={String(value ?? '')}
          onChange={(event_) => {
            onChange(event_.target.value);
            return undefined;
          }}
          className={baseInputClass}
        />
      );
    }
    case 'number':
    case 'integer': {
      return (
        <input
          type="number"
          value={Number(value ?? 0)}
          onChange={(event_) => {
            onChange(Number(event_.target.value));
            return undefined;
          }}
          className={baseInputClass}
        />
      );
    }
    case 'boolean': {
      return (
        <input
          type="checkbox"
          checked={Boolean(value)}
          onChange={(event_) => {
            onChange(event_.target.checked);
            return undefined;
          }}
          className={cn('h-4 w-4', className)}
        />
      );
    }
    case 'instant': {
      return (
        <input
          type="text"
          value={String(value ?? '')}
          onChange={(event_) => {
            onChange(asInstant(event_.target.value));
            return undefined;
          }}
          className={baseInputClass}
          placeholder="ISO 8601 Timestamp"
        />
      );
    }
    case 'plain-date': {
      return (
        <input
          type="date"
          value={String(value ?? '')}
          onChange={(event_) => {
            onChange(asPlainDate(event_.target.value));
            return undefined;
          }}
          className={baseInputClass}
        />
      );
    }
    case 'reference': {
      return (
        <input
          type="text"
          value={String(value ?? '')}
          onChange={(event_) => {
            onChange(asNodeId(event_.target.value));
            return undefined;
          }}
          className={baseInputClass}
          placeholder="Node ID"
        />
      );
    }
    case 'external-reference': {
      const extensionValue =
        typeof value === 'object' && value !== null && 'graph' in value
          ? value
          : { graph: asGraphId(''), target: asNodeId('') };
      return (
        <div className={cn('space-y-1', className)}>
          <input
            type="text"
            value={extensionValue.graph}
            onChange={(event_) => {
              onChange({ ...extensionValue, graph: asGraphId(event_.target.value) });
              return undefined;
            }}
            className={baseInputClass}
            placeholder="Graph ID"
          />
          <input
            type="text"
            value={extensionValue.target}
            onChange={(event_) => {
              onChange({ ...extensionValue, target: asNodeId(event_.target.value) });
              return undefined;
            }}
            className={baseInputClass}
            placeholder="Target Node ID"
          />
        </div>
      );
    }
    case 'list': {
      return null;
    }
    default: {
      return (
        <input
          type="text"
          value={String(value ?? '')}
          onChange={(event_) => {
            onChange(event_.target.value);
            return undefined;
          }}
          className={baseInputClass}
        />
      );
    }
  }
};

function inferKind(value: ScalarValue): PropertyValueKind {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  return typeof value === 'object' && value !== null && 'graph' in value
    ? 'external-reference'
    : 'text';
}
