import type { JsonObject, JsonValue, Schema, SchemaField } from '@nerax-ai/plugin';
import {
  contributionDescriptorsFromCatalog,
  inspectSynaxPluginSource,
  type SynaxContributionDescriptorView,
} from '@synax-ai/core';
import type { SynaxContributionType } from '@synax-ai/sdk';
import { input, confirm, select, password } from '@inquirer/prompts';

export async function inspectPluginContributions(
  sources: readonly string[],
  type: SynaxContributionType,
): Promise<SynaxContributionDescriptorView[]> {
  const inspected = await Promise.all(sources.map((source) => inspectSynaxPluginSource(source)));
  return contributionDescriptorsFromCatalog(
    inspected.map((entry) => ({
      id: entry.id,
      packageName: entry.packageName,
      version: entry.version,
      manifest: entry.manifest,
    })),
    type,
  );
}

type NormalizedField = {
  name: string;
  type: 'string' | 'number' | 'boolean';
  label?: string;
  description?: string;
  required?: boolean;
  default?: JsonValue;
  placeholder?: string;
  secret?: boolean;
  multiline?: boolean;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  step?: number;
  enum?: Array<{ value: string; label: string; description?: string }>;
};

function normalizeField(field: SchemaField): NormalizedField {
  const normalized: NormalizedField = {
    name: field.name,
    type: field.type,
    label: field.label || field.name,
    description: field.description,
    required: field.required,
    default: field.default,
    placeholder: field.placeholder,
  };

  if (field.type === 'string') {
    normalized.secret = field.secret;
    normalized.multiline = field.multiline;
    normalized.minLength = field.minLength;
    normalized.maxLength = field.maxLength;
    normalized.enum = field.enum?.map((opt) =>
      typeof opt === 'string'
        ? { value: opt, label: opt }
        : { value: opt.value, label: opt.label || opt.value, description: opt.description },
    );
  } else if (field.type === 'number') {
    normalized.minimum = field.minimum;
    normalized.maximum = field.maximum;
    normalized.step = field.step;
  }

  return normalized;
}

function getFieldLabel(field: NormalizedField): string {
  return field.label || field.name;
}

async function promptStringField(field: NormalizedField): Promise<string> {
  const label = getFieldLabel(field);
  const message = field.description ? `${label} - ${field.description}` : label;

  if (field.enum && field.enum.length > 0) {
    const choices = field.enum.map((opt) => ({
      name: opt.label,
      value: opt.value,
      description: opt.description,
    }));

    return select({
      message,
      choices,
      default: field.default as string,
    });
  }

  if (field.secret) {
    return password({
      message,
      mask: '*',
      validate: (v) => {
        if (field.required && !v) return `${label} is required`;
        if (field.minLength && v.length < field.minLength) return `Minimum ${field.minLength} characters`;
        if (field.maxLength && v.length > field.maxLength) return `Maximum ${field.maxLength} characters`;
        return true;
      },
    });
  }

  const messageWithPlaceholder = field.placeholder ? `${message} (${field.placeholder})` : message;

  return input({
    message: messageWithPlaceholder,
    default: field.default as string,
    validate: (v) => {
      if (field.required && !v) return `${label} is required`;
      if (field.minLength && v.length < field.minLength) return `Minimum ${field.minLength} characters`;
      if (field.maxLength && v.length > field.maxLength) return `Maximum ${field.maxLength} characters`;
      return true;
    },
  });
}

async function promptNumberField(field: NormalizedField): Promise<number> {
  const label = getFieldLabel(field);
  const messageBase = field.description ? `${label} - ${field.description}` : label;
  const message = field.placeholder ? `${messageBase} (${field.placeholder})` : messageBase;

  const answer = await input({
    message,
    default: field.default?.toString(),
    validate: (v) => {
      if (field.required && !v) return `${label} is required`;

      const num = parseFloat(v);
      if (isNaN(num)) return 'Please enter a valid number';
      if (field.minimum !== undefined && num < field.minimum) return `Minimum value is ${field.minimum}`;
      if (field.maximum !== undefined && num > field.maximum) return `Maximum value is ${field.maximum}`;
      if (field.step !== undefined) {
        const decimals = (field.step.toString().split('.')[1] || '').length;
        const rounded = Math.round(num / field.step) * field.step;
        if (Math.abs(num - rounded) > Math.pow(10, -decimals - 1)) {
          return `Value must be a multiple of ${field.step}`;
        }
      }
      return true;
    },
  });

  return parseFloat(answer);
}

async function promptBooleanField(field: NormalizedField): Promise<boolean> {
  const label = getFieldLabel(field);
  const message = field.description ? `${label} - ${field.description}` : label;

  const defaultVal = typeof field.default === 'boolean' ? field.default : false;

  return confirm({
    message,
    default: defaultVal,
  });
}

export async function promptSchema(schema: Schema | undefined): Promise<JsonObject> {
  if (!schema?.fields) return {};

  const answers: JsonObject = {};
  const normalizedFields = schema.fields.map(normalizeField);

  for (const field of normalizedFields) {
    if (field.default !== undefined) {
      answers[field.name] = field.default;
    }
  }

  for (const field of normalizedFields) {
    let value: JsonValue;

    switch (field.type) {
      case 'number':
        value = await promptNumberField(field);
        break;
      case 'boolean':
        value = await promptBooleanField(field);
        break;
      case 'string':
      default:
        value = await promptStringField(field);
        break;
    }

    answers[field.name] = value;
  }

  return answers;
}
