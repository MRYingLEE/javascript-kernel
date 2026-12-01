// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { UUID } from '@lumino/coreutils';

/**
 * Return a random UUID. `crypto.randomUUID` exists only in secure contexts,
 * so fall back to Lumino's `getRandomValues`-based UUID elsewhere.
 */
export function randomId(): string {
  const cryptoRef = (globalThis as { crypto?: { randomUUID?: () => string } })
    .crypto;
  return typeof cryptoRef?.randomUUID === 'function'
    ? cryptoRef.randomUUID()
    : UUID.uuid4();
}
