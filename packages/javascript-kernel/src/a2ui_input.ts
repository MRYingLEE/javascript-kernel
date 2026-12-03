/*
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// The A2UI input protocol (v1) and form builder for kernels: a copy of a2ui
// typescript/renderers/form/src/protocol.ts and builder.ts. Keep it in sync;
// the shared fixture form-builder.json pins the builder across languages.

/* eslint-disable */

/**
 * The A2UI input protocol (v1): a kernel sends A2UI v1.0 messages through a
 * Jupyter stdin request, and the frontend replies with the action that ended
 * the form and the surface data model. This module has no dependencies so it
 * can be copied into kernels that cannot import the rendering bundle.
 */

export const A2UI_INPUT_MARKER = 'jupyterlite-a2ui-input:v1:';

export const A2UI_INPUT_LIMITS = Object.freeze({
  requestBytes: 262144,
  replyBytes: 65536,
  messages: 256,
  actions: 16,
  requestDepth: 32,
  replyDepth: 16,
});

const ACTION_NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}(?![\s\S])/;
const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}(?![\s\S])/;
const OPERATIONS = ['createSurface', 'updateComponents', 'updateDataModel'] as const;

export type JsonValue = null | boolean | number | string | JsonValue[] | {[key: string]: JsonValue};

export type JsonObject = {[key: string]: JsonValue};

/** A validated A2UI input request. */
export interface A2uiInputRequest {
  messages: JsonObject[];
  prompt: string;
  submit: string[];
  cancel: string[];
}

export interface A2uiInputRequestOptions {
  /** Accessible label shown with the form. */
  prompt?: string;
  /** Action names that submit the form. Defaults to `['submit']`. */
  submit?: readonly string[];
  /** Action names that cancel the form. Defaults to `['cancel']`. */
  cancel?: readonly string[];
}

/** The submitted form: the ending action and the surface data model. */
export interface A2uiInputResult {
  action: string;
  context: JsonObject;
  data: JsonObject;
}

export type A2uiInputErrorReason =
  | 'invalid_request'
  | 'request_too_large'
  | 'invalid_reply'
  | 'frontend_error';

/** An A2UI input request or reply was invalid or could not be completed. */
export class A2uiInputError extends Error {
  reason?: A2uiInputErrorReason;
  code?: string;

  constructor(
    message: string,
    reason: A2uiInputErrorReason = 'invalid_request',
    code?: string
  ) {
    super(message);
    this.name = 'A2uiInputError';
    this.reason = reason;
    if (code !== undefined) {
      this.code = code;
    }
  }
}

/** The user cancelled the A2UI input form. */
export class A2uiInputCancelled extends A2uiInputError {
  constructor(message = 'A2UI input cancelled') {
    super(message);
    this.name = 'A2uiInputCancelled';
    this.reason = undefined;
  }
}

export function utf8Size(
  value: string,
  reason: A2uiInputErrorReason = 'invalid_request'
): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new A2uiInputError('Invalid Unicode', reason);
      }
      bytes += 4;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new A2uiInputError('Invalid Unicode', reason);
    } else {
      bytes += unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3;
    }
  }
  return bytes;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  // Accept plain objects from other realms (iframes, vm contexts) too: their
  // prototype is that realm's Object.prototype, whose prototype is null.
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/**
 * Copy a value as plain JSON. Object properties that are `undefined` are
 * dropped, as `JSON.stringify` would; anything else that JSON cannot
 * represent exactly is rejected.
 */
export function copyJson(
  value: unknown,
  maxDepth: number,
  depth = 0,
  reason: A2uiInputErrorReason = 'invalid_request'
): JsonValue {
  if (depth > maxDepth) {
    throw new A2uiInputError('Value is nested too deeply', reason);
  }
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    utf8Size(value, reason);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      throw new A2uiInputError('Unsupported number', reason);
    }
    return value;
  }
  if (Array.isArray(value)) {
    const result: JsonValue[] = [];
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) {
        throw new A2uiInputError('Unsupported sparse array', reason);
      }
      result.push(copyJson(value[i], maxDepth, depth + 1, reason));
    }
    return result;
  }
  if (!isPlainObject(value) || Object.getOwnPropertySymbols(value).length) {
    throw new A2uiInputError('Unsupported value', reason);
  }
  const result: JsonObject = {};
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!descriptor.enumerable || !('value' in descriptor)) {
      throw new A2uiInputError('Unsupported object property', reason);
    }
    if (descriptor.value === undefined) {
      continue;
    }
    utf8Size(key, reason);
    Object.defineProperty(result, key, {
      value: copyJson(descriptor.value, maxDepth, depth + 1, reason),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

/** JSON.parse accepts duplicate keys, so check the valid JSON text for them. */
function rejectDuplicateKeys(
  text: string,
  reason: A2uiInputErrorReason
): void {
  const stack: Array<{keys: Set<string>; expectingKey: boolean} | null> = [];
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      const start = i;
      while (++i < text.length) {
        if (text[i] === '\\') {
          i++;
        } else if (text[i] === '"') {
          break;
        }
      }
      const object = stack[stack.length - 1];
      if (object?.expectingKey) {
        const key: string = JSON.parse(text.slice(start, i + 1));
        if (object.keys.has(key)) {
          throw new A2uiInputError('Duplicate JSON key', reason);
        }
        object.keys.add(key);
        object.expectingKey = false;
      }
    } else if (char === '{') {
      stack.push({keys: new Set(), expectingKey: true});
    } else if (char === '[') {
      stack.push(null);
    } else if (char === '}' || char === ']') {
      stack.pop();
    } else if (char === ',') {
      const object = stack[stack.length - 1];
      if (object) {
        object.expectingKey = true;
      }
    }
  }
}

function parseJson(
  text: string,
  description: string,
  reason: A2uiInputErrorReason
): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new A2uiInputError(`Invalid JSON ${description}`, reason);
    }
    throw error;
  }
  rejectDuplicateKeys(text, reason);
  return value;
}

function validActionNames(names: unknown, min: number): names is string[] {
  return (
    Array.isArray(names) &&
    names.length >= min &&
    names.length <= A2UI_INPUT_LIMITS.actions &&
    names.every(name => typeof name === 'string' && ACTION_NAME.test(name)) &&
    new Set(names).size === names.length
  );
}

/**
 * Check the structure the input protocol depends on: one surface, created by
 * the first message and never deleted. Full A2UI schema validation is left to
 * the renderer.
 */
function validateMessages(messages: unknown): JsonObject[] {
  if (
    !Array.isArray(messages) ||
    messages.length < 1 ||
    messages.length > A2UI_INPUT_LIMITS.messages
  ) {
    throw new A2uiInputError(
      `messages must be a list of 1 to ${A2UI_INPUT_LIMITS.messages} A2UI messages`,
    );
  }
  const copied = copyJson(
    messages,
    A2UI_INPUT_LIMITS.requestDepth,
    0,
    'invalid_request'
  ) as JsonValue[];
  let surfaceId: string | undefined;
  copied.forEach((message, index) => {
    if (!isPlainObject(message) || message['version'] !== '1.0') {
      throw new A2uiInputError('Each message must be an A2UI v1.0 message object');
    }
    const keys = Object.keys(message);
    const operation = OPERATIONS.find(name => name in message);
    if (keys.length !== 2 || !operation) {
      throw new A2uiInputError(
        'Each message must contain one createSurface, updateComponents or updateDataModel operation',
      );
    }
    if ((operation === 'createSurface') !== (index === 0)) {
      throw new A2uiInputError('The first message, and only the first, must be createSurface');
    }
    const body = message[operation];
    const id = isPlainObject(body) ? body['surfaceId'] : undefined;
    if (typeof id !== 'string' || !id) {
      throw new A2uiInputError('Each message must name a surfaceId');
    }
    surfaceId ??= id;
    if (id !== surfaceId) {
      throw new A2uiInputError('All messages must target the created surface');
    }
  });
  return copied as JsonObject[];
}

function validateRequest(value: unknown): A2uiInputRequest {
  if (!isPlainObject(value)) {
    throw new A2uiInputError('Invalid request envelope');
  }
  const keys = Object.keys(value).sort();
  if (keys.join(',') !== 'cancel,messages,prompt,submit') {
    throw new A2uiInputError('Invalid request envelope');
  }
  if (typeof value['prompt'] !== 'string') {
    throw new A2uiInputError('prompt must be a string');
  }
  utf8Size(value['prompt'], 'invalid_request');
  const submit = value['submit'];
  const cancel = value['cancel'];
  if (!validActionNames(submit, 1) || !validActionNames(cancel, 0)) {
    throw new A2uiInputError(
      `submit and cancel must list up to ${A2UI_INPUT_LIMITS.actions} unique, valid action names`,
    );
  }
  if (submit.some(name => cancel.includes(name))) {
    throw new A2uiInputError('An action cannot both submit and cancel');
  }
  return {
    messages: validateMessages(value['messages']),
    prompt: value['prompt'],
    submit: [...submit],
    cancel: [...cancel],
  };
}

/** Build a marked request for the frontend (kernel side). */
export function createA2uiInputRequest(
  messages: readonly unknown[],
  options: A2uiInputRequestOptions = {},
): string {
  const request = validateRequest({
    messages,
    prompt: options.prompt ?? '',
    submit: options.submit ? [...options.submit] : ['submit'],
    cancel: options.cancel ? [...options.cancel] : ['cancel'],
  });
  const text = A2UI_INPUT_MARKER + JSON.stringify(request);
  if (utf8Size(text, 'invalid_request') > A2UI_INPUT_LIMITS.requestBytes) {
    throw new A2uiInputError('Request is too large', 'request_too_large');
  }
  return text;
}

/**
 * Parse a marked request (frontend side). Unmarked prompts return undefined
 * so normal stdin can handle them; marked but malformed prompts throw.
 */
export function parseA2uiInputRequest(prompt: string): A2uiInputRequest | undefined {
  if (typeof prompt !== 'string' || !prompt.startsWith(A2UI_INPUT_MARKER)) {
    return undefined;
  }
  if (utf8Size(prompt) > A2UI_INPUT_LIMITS.requestBytes) {
    throw new A2uiInputError('Request is too large', 'request_too_large');
  }
  return validateRequest(
    parseJson(
      prompt.slice(A2UI_INPUT_MARKER.length),
      'request',
      'invalid_request'
    )
  );
}

function validateResult(
  value: unknown,
  reason: A2uiInputErrorReason = 'invalid_reply'
): A2uiInputResult {
  if (!isPlainObject(value)) {
    throw new A2uiInputError('Invalid result', reason);
  }
  const {action, context, data} = value;
  if (typeof action !== 'string' || !ACTION_NAME.test(action)) {
    throw new A2uiInputError('Invalid action name', reason);
  }
  if (!isPlainObject(context) || !isPlainObject(data)) {
    throw new A2uiInputError('Action context and data must be objects', reason);
  }
  return {
    action,
    context: copyJson(
      context,
      A2UI_INPUT_LIMITS.replyDepth - 1,
      0,
      reason
    ) as JsonObject,
    data: copyJson(
      data,
      A2UI_INPUT_LIMITS.replyDepth - 1,
      0,
      reason
    ) as JsonObject,
  };
}

/** Serialize a submitted form (frontend side). */
export function encodeA2uiInputResult(result: A2uiInputResult): string {
  const safe = validateResult(result);
  const reply = JSON.stringify({status: 'ok', ...safe});
  if (utf8Size(reply, 'invalid_reply') > A2UI_INPUT_LIMITS.replyBytes) {
    throw new A2uiInputError('Reply is too large', 'invalid_reply');
  }
  return reply;
}

/** Serialize a cancellation or a bounded, machine-readable error. */
export function encodeA2uiInputFailure(code?: string): string {
  if (code === undefined) {
    return '{"status":"cancelled"}';
  }
  if (!ERROR_CODE.test(code)) {
    throw new A2uiInputError('Invalid error code', 'invalid_request');
  }
  return `{"status":"error","code":"${code}"}`;
}

/**
 * Decode a reply (kernel side). Throws `A2uiInputCancelled` on cancellation
 * and `A2uiInputError` on errors or when the action is not a submit action.
 */
export function decodeA2uiInputReply(raw: string, submit: readonly string[]): A2uiInputResult {
  if (
    typeof raw !== 'string' ||
    utf8Size(raw, 'invalid_reply') > A2UI_INPUT_LIMITS.replyBytes
  ) {
    throw new A2uiInputError('Invalid or oversized reply', 'invalid_reply');
  }
  const reply = parseJson(raw, 'reply', 'invalid_reply');
  if (!isPlainObject(reply)) {
    throw new A2uiInputError('Invalid reply envelope', 'invalid_reply');
  }
  const keys = Object.keys(reply).sort().join(',');
  if (keys === 'status' && reply['status'] === 'cancelled') {
    throw new A2uiInputCancelled();
  }
  if (
    keys === 'code,status' &&
    reply['status'] === 'error' &&
    typeof reply['code'] === 'string' &&
    ERROR_CODE.test(reply['code'])
  ) {
    throw new A2uiInputError(
      `Frontend A2UI input error: ${reply['code']}`,
      'frontend_error',
      reply['code']
    );
  }
  if (keys !== 'action,context,data,status' || reply['status'] !== 'ok') {
    throw new A2uiInputError('Invalid reply envelope', 'invalid_reply');
  }
  const result = validateResult({
    action: reply['action'],
    context: reply['context'],
    data: reply['data'],
  }, 'invalid_reply');
  if (!submit.includes(result.action)) {
    throw new A2uiInputError('Reply action was not requested', 'invalid_reply');
  }
  return result;
}

/**
 * A small form builder that turns a list of field specifications into one
 * A2UI v1.0 `createSurface` message for the basic catalog. The Python, R and
 * JavaScript kernel helpers implement the same mapping; the shared fixture in
 * `tests/fixtures/form-builder.json` pins it.
 */

export const BASIC_CATALOG_ID = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json';

export const FIELD_TYPES = [
  'text',
  'longText',
  'password',
  'number',
  'checkbox',
  'choice',
  'multiChoice',
  'slider',
  'date',
  'time',
  'datetime',
] as const;

export type A2uiFieldType = (typeof FIELD_TYPES)[number];

export interface A2uiChoiceOption {
  label: string;
  value: string;
}

export interface A2uiFormField {
  name: string;
  type?: A2uiFieldType;
  label?: string;
  value?: JsonValue;
  placeholder?: string;
  options?: Array<string | A2uiChoiceOption>;
  min?: number;
  max?: number;
  steps?: number;
  required?: boolean;
}

export interface A2uiFormOptions {
  title?: string;
  surfaceId?: string;
  submitLabel?: string;
  /** Label of the cancel button; `null` leaves the button out. */
  cancelLabel?: string | null;
  submitAction?: string;
  cancelAction?: string;
}

export interface A2uiFormInputOptions extends A2uiFormOptions {
  /** Accessible label shown with the form. */
  prompt?: string;
}

const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}(?![\s\S])/;
// The same decimal syntax is accepted by the Python and R helpers.
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const TEXT_VARIANTS: Partial<Record<A2uiFieldType, string>> = {
  text: 'shortText',
  longText: 'longText',
  password: 'obscured',
  number: 'number',
};

function fail(message: string): never {
  throw new A2uiInputError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value: unknown, description: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`${description} must be a finite number`);
  }
  return value;
}

function normalizeOptions(field: A2uiFormField): A2uiChoiceOption[] {
  if (!Array.isArray(field.options) || field.options.length === 0) {
    fail(`Field "${field.name}" needs a non-empty options list`);
  }
  const options = field.options.map(option => {
    if (typeof option === 'string') {
      return {label: option, value: option};
    }
    if (isRecord(option) && typeof option.label === 'string' && typeof option.value === 'string') {
      return {label: option.label, value: option.value};
    }
    return fail(`Field "${field.name}" has an invalid option`);
  });
  if (new Set(options.map(option => option.value)).size !== options.length) {
    fail(`Field "${field.name}" has duplicate option values`);
  }
  return options;
}

function defaultValue(field: A2uiFormField, type: A2uiFieldType): JsonValue {
  const value = field.value;
  switch (type) {
    case 'checkbox':
      if (value === undefined) return false;
      if (typeof value !== 'boolean') fail(`Field "${field.name}" value must be a boolean`);
      return value;
    case 'choice':
    case 'multiChoice': {
      if (value === undefined || value === null) return [];
      const list = typeof value === 'string' ? [value] : value;
      if (!Array.isArray(list) || !list.every(item => typeof item === 'string')) {
        fail(`Field "${field.name}" value must be a string or a list of strings`);
      }
      return list;
    }
    case 'slider':
      if (value === undefined) return field.min ?? 0;
      return finite(value, `Field "${field.name}" value`);
    case 'number':
      if (value === undefined || value === null) return '';
      if (typeof value === 'number') return String(finite(value, `Field "${field.name}" value`));
      if (typeof value !== 'string') fail(`Field "${field.name}" value must be a number or string`);
      return value;
    default:
      if (value === undefined || value === null) return '';
      if (typeof value !== 'string') fail(`Field "${field.name}" value must be a string`);
      return value;
  }
}

function requiredCheck(name: string): JsonObject {
  return {'@call': 'required', 'args': {'value': {'@path': `/${name}`}}};
}

function fieldComponent(field: A2uiFormField, type: A2uiFieldType, label: string): JsonObject {
  const id = `field_${field.name}`;
  const value = {'@path': `/${field.name}`};
  const textVariant = TEXT_VARIANTS[type];
  if (textVariant) {
    const component: JsonObject = {id, component: 'TextField', label, value, variant: textVariant};
    if (field.placeholder !== undefined) {
      if (typeof field.placeholder !== 'string') {
        fail(`Field "${field.name}" placeholder must be a string`);
      }
      component['placeholder'] = field.placeholder;
    }
    return component;
  }
  switch (type) {
    case 'checkbox':
      return {id, component: 'CheckBox', label, value};
    case 'choice':
    case 'multiChoice':
      return {
        id,
        component: 'ChoicePicker',
        label,
        variant: type === 'choice' ? 'mutuallyExclusive' : 'multipleSelection',
        options: normalizeOptions(field) as unknown as JsonValue[],
        value,
      };
    case 'slider': {
      const component: JsonObject = {
        id,
        component: 'Slider',
        label,
        min: field.min === undefined ? 0 : finite(field.min, `Field "${field.name}" min`),
        max: finite(field.max, `Field "${field.name}" max`),
        value,
      };
      if (field.steps !== undefined) {
        if (!Number.isSafeInteger(field.steps) || field.steps < 1) {
          fail(`Field "${field.name}" steps must be a positive integer`);
        }
        component['steps'] = field.steps;
      }
      return component;
    }
    default:
      return {
        id,
        component: 'DateTimeInput',
        label,
        value,
        enableDate: type !== 'time',
        enableTime: type !== 'date',
      };
  }
}

/** Build an A2UI v1.0 message list for a simple form. */
export function a2uiForm(
  fields: readonly A2uiFormField[],
  options: A2uiFormOptions = {},
): JsonObject[] {
  if (!Array.isArray(fields) || fields.length < 1 || fields.length > 64) {
    fail('fields must be a list of 1 to 64 field specifications');
  }
  const {
    title,
    surfaceId = 'a2ui-form',
    submitLabel = 'Submit',
    cancelLabel = 'Cancel',
    submitAction = 'submit',
    cancelAction = 'cancel',
  } = options;
  for (const [name, value] of Object.entries({surfaceId, submitLabel, submitAction})) {
    if (typeof value !== 'string' || !value) fail(`${name} must be a non-empty string`);
  }
  if (title !== undefined && typeof title !== 'string') fail('title must be a string');
  if (cancelLabel !== null && (typeof cancelLabel !== 'string' || !cancelLabel)) {
    fail('cancelLabel must be a non-empty string or null');
  }
  if (cancelLabel !== null && (typeof cancelAction !== 'string' || !cancelAction)) {
    fail('cancelAction must be a non-empty string');
  }

  const names = new Set<string>();
  const dataModel: JsonObject = {};
  const fieldComponents: JsonObject[] = [];
  const required: string[] = [];
  for (const field of fields as readonly unknown[] as A2uiFormField[]) {
    if (
      !isRecord(field as unknown) ||
      typeof field.name !== 'string' ||
      !FIELD_NAME.test(field.name)
    ) {
      fail('Each field needs a name of letters, digits and underscores starting with a letter');
    }
    if (names.has(field.name)) fail(`Duplicate field name "${field.name}"`);
    names.add(field.name);
    const type = field.type ?? 'text';
    if (!(FIELD_TYPES as readonly string[]).includes(type)) {
      fail(`Field "${field.name}" has unknown type "${String(type)}"`);
    }
    const label = field.label ?? field.name;
    if (typeof label !== 'string') fail(`Field "${field.name}" label must be a string`);
    dataModel[field.name] = defaultValue(field, type);
    const component = fieldComponent(field, type, label);
    if (field.required) {
      component['@checks'] = [
        {condition: requiredCheck(field.name), message: `${label} is required`},
      ];
      required.push(field.name);
    }
    fieldComponents.push(component);
  }

  const submit: JsonObject = {
    id: 'form_submit',
    component: 'Button',
    child: 'form_submit_label',
    variant: 'primary',
    action: {event: {name: submitAction}},
  };
  if (required.length) {
    submit['@checks'] = [
      {
        condition:
          required.length === 1
            ? requiredCheck(required[0]!)
            : {'@call': 'and', 'args': {'values': required.map(requiredCheck)}},
        message: 'Complete the required fields',
      },
    ];
  }
  const buttons: JsonObject[] = [];
  const buttonIds: string[] = [];
  if (cancelLabel !== null) {
    buttonIds.push('form_cancel');
    buttons.push(
      {
        id: 'form_cancel',
        component: 'Button',
        child: 'form_cancel_label',
        action: {event: {name: cancelAction}},
      },
      {id: 'form_cancel_label', component: 'Text', text: cancelLabel},
    );
  }
  buttonIds.push('form_submit');
  buttons.push(submit, {id: 'form_submit_label', component: 'Text', text: submitLabel});

  const children: string[] = [];
  const components: JsonObject[] = [
    {id: 'root', component: 'Card', child: 'form_column'},
    {id: 'form_column', component: 'Column', children},
  ];
  if (title !== undefined) {
    children.push('form_title');
    components.push({id: 'form_title', component: 'Text', text: `### ${title}`});
  }
  children.push(...fieldComponents.map(component => component['id'] as string), 'form_actions');
  components.push(...fieldComponents, {
    id: 'form_actions',
    component: 'Row',
    justify: 'end',
    children: buttonIds,
  });
  components.push(...buttons);

  return [
    {
      version: '1.0',
      createSurface: {surfaceId, catalogId: BASIC_CATALOG_ID, components, dataModel},
    },
  ];
}

/**
 * Convert `number` fields, which A2UI text fields store as strings, to numbers.
 * Empty values become `null`; text that is not a number raises an error.
 */
export function coerceA2uiFormData(fields: readonly A2uiFormField[], data: JsonObject): JsonObject {
  const result: JsonObject = {...data};
  for (const field of fields) {
    if (field.type !== 'number' || !(field.name in result)) continue;
    const value = result[field.name];
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (!text) {
      result[field.name] = null;
      continue;
    }
    const number = Number(text);
    if (!DECIMAL.test(text) || !Number.isFinite(number)) {
      fail(`Field "${field.name}" is not a number`);
    }
    result[field.name] = number;
  }
  return result;
}

/** Build the marked stdin prompt that shows `a2uiForm(fields, options)`. */
export function createA2uiFormInputRequest(
  fields: readonly A2uiFormField[],
  options: A2uiFormInputOptions = {},
): string {
  const {prompt, ...form} = options;
  return createA2uiInputRequest(a2uiForm(fields, form), {
    prompt,
    submit: [form.submitAction ?? 'submit'],
    cancel: form.cancelLabel === null ? [] : [form.cancelAction ?? 'cancel'],
  });
}

/** Decode the reply to `createA2uiFormInputRequest` into coerced form data. */
export function decodeA2uiFormInputReply(
  fields: readonly A2uiFormField[],
  raw: string,
  options: A2uiFormInputOptions = {},
): JsonObject {
  const result = decodeA2uiInputReply(raw, [options.submitAction ?? 'submit']);
  return coerceA2uiFormData(fields, result.data);
}
