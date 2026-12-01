// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Widget } from './widgets';

const MARKER = 'jupyterlite-widget-input:v1:';
const FIELD = /^[A-Za-z][A-Za-z0-9_]{0,127}(?![\s\S])/;
const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}(?![\s\S])/;
const MAX_REQUEST_BYTES = 8192;
const MAX_REPLY_BYTES = 65536;
const MAX_DEPTH = 16;

/** A widget-input request or reply was invalid or could not be completed. */
export class WidgetInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WidgetInputError';
  }
}

/** The user cancelled widget input. */
export class WidgetInputCancelled extends WidgetInputError {
  constructor() {
    super('Widget input cancelled');
    this.name = 'WidgetInputCancelled';
  }
}

function utf8Size(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new WidgetInputError('Invalid Unicode');
      }
      bytes += 4;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new WidgetInputError('Invalid Unicode');
    } else {
      bytes += unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3;
    }
  }
  return bytes;
}

// A reply would reject these values only after the user submits.
function isUnsupportedState(value: unknown, depth: number): boolean {
  if (depth > MAX_DEPTH) {
    return false;
  }
  if (typeof value === 'string') {
    return value.startsWith('IPY_MODEL_');
  }
  if (
    value instanceof Widget ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value)
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some(item => isUnsupportedState(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    return Object.values(value).some(item =>
      isUnsupportedState(item, depth + 1)
    );
  }
  return false;
}

/** Build the bounded v1 request for selected widget fields. */
export function createWidgetInputRequest(
  widget: Widget,
  fields: readonly string[],
  prompt: string
): string {
  if (
    !Array.isArray(fields) ||
    fields.length < 1 ||
    fields.length > 32 ||
    fields.some(field => typeof field !== 'string' || !FIELD.test(field)) ||
    new Set(fields).size !== fields.length ||
    fields.some(field => !widget.has(field))
  ) {
    throw new WidgetInputError('Invalid or unavailable widget fields');
  }
  if (fields.some(field => isUnsupportedState(widget.get(field), 0))) {
    throw new WidgetInputError(
      'Widget references and binary buffers are not supported'
    );
  }
  if (
    typeof widget.commId !== 'string' ||
    !widget.commId ||
    utf8Size(widget.commId) > 256 ||
    typeof prompt !== 'string'
  ) {
    throw new WidgetInputError('Invalid widget ID or prompt');
  }
  utf8Size(prompt);
  const request =
    MARKER +
    JSON.stringify({ model_id: widget.commId, fields: [...fields], prompt });
  if (utf8Size(request) > MAX_REQUEST_BYTES) {
    throw new WidgetInputError('Request is too large');
  }
  return request;
}

// JSON.parse itself accepts duplicate keys, including escaped duplicates.
function rejectDuplicateKeys(text: string): void {
  const stack: Array<{ keys: Set<string>; expectingKey: boolean } | null> = [];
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
          throw new WidgetInputError('Duplicate JSON key');
        }
        object.keys.add(key);
        object.expectingKey = false;
      }
    } else if (char === '{') {
      stack.push({ keys: new Set(), expectingKey: true });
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

function validateValue(value: unknown, depth: number): void {
  if (depth > MAX_DEPTH) {
    throw new WidgetInputError('Reply state is nested too deeply');
  }
  if (value === null || typeof value === 'boolean') {
    return;
  }
  if (typeof value === 'string') {
    utf8Size(value);
    if (value.startsWith('IPY_MODEL_')) {
      throw new WidgetInputError('Widget references are not supported');
    }
    return;
  }
  if (typeof value === 'number') {
    if (
      !Number.isFinite(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value))
    ) {
      throw new WidgetInputError('Unsupported number');
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach(item => validateValue(item, depth + 1));
    return;
  }
  if (typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      utf8Size(key);
      validateValue(item, depth + 1);
    }
    return;
  }
  throw new WidgetInputError('Unsupported reply value');
}

/** Decode an exact v1 reply, returning a snapshot without changing the widget. */
export function decodeWidgetInputReply(
  raw: string,
  fields: readonly string[]
): Record<string, unknown> {
  if (typeof raw !== 'string' || utf8Size(raw) > MAX_REPLY_BYTES) {
    throw new WidgetInputError('Invalid or oversized reply');
  }
  let reply: unknown;
  try {
    reply = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new WidgetInputError('Invalid JSON reply');
    }
    throw error;
  }
  rejectDuplicateKeys(raw);
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) {
    throw new WidgetInputError('Invalid reply envelope');
  }
  const envelope = reply as Record<string, unknown>;
  const keys = Object.keys(envelope);
  if (
    envelope.status === 'cancelled' &&
    keys.length === 1 &&
    keys.includes('status')
  ) {
    throw new WidgetInputCancelled();
  }
  if (
    envelope.status === 'error' &&
    keys.length === 2 &&
    keys.includes('status') &&
    keys.includes('code') &&
    typeof envelope.code === 'string' &&
    ERROR_CODE.test(envelope.code)
  ) {
    throw new WidgetInputError(`Frontend widget input error: ${envelope.code}`);
  }
  const state = envelope.state;
  if (
    envelope.status !== 'ok' ||
    keys.length !== 2 ||
    !keys.includes('status') ||
    !keys.includes('state') ||
    !state ||
    typeof state !== 'object' ||
    Array.isArray(state) ||
    Object.keys(state).length !== fields.length ||
    fields.some(field => !Object.prototype.hasOwnProperty.call(state, field))
  ) {
    throw new WidgetInputError('Invalid reply envelope or state fields');
  }
  validateValue(state, 0);
  return state as Record<string, unknown>;
}
