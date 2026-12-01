// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { randomId } from '../random_id';
import { DOMWidget } from './widget';

/**
 * An anywidget 0.11 model backed by a JavaScript kernel comm.
 *
 * Pass an `_esm` module string and any initial synchronized state. The
 * corresponding anywidget frontend extension must be installed separately.
 */
export class AnyWidget extends DOMWidget {
  static override modelName = 'AnyModel';
  static override viewName = 'AnyView';
  static override modelModule = 'anywidget';
  static override modelModuleVersion = '~0.11.*';
  static override viewModule = 'anywidget';
  static override viewModuleVersion = '~0.11.*';

  constructor(state: Record<string, unknown>) {
    if (
      !state ||
      typeof state._esm !== 'string' ||
      !state._esm ||
      (state._css !== undefined && typeof state._css !== 'string') ||
      (state._anywidget_id !== undefined &&
        (typeof state._anywidget_id !== 'string' || !state._anywidget_id))
    ) {
      throw new TypeError(
        'AnyWidget requires an _esm string and valid metadata'
      );
    }
    super(state);
  }

  protected override _defaults(): Record<string, unknown> {
    return {
      ...super._defaults(),
      _view_count: null,
      _anywidget_id: `javascript-kernel-${randomId()}`
    };
  }
}
