// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type {
  JupyterFrontEnd,
  JupyterFrontEndPlugin
} from '@jupyterlab/application';
import { IJavaScriptKernelStartupRegistry } from '@jupyterlite/javascript-kernel';
import type { JavaScriptKernel } from '@jupyterlite/javascript-kernel';
import { requestApproval } from './approval';

const HOST_ID = 'jupyter-ai-command-tools';
const MAX_APPROVAL_INPUT = 2000;
const COMMAND_APPROVAL_GROUP = 'jupyterlab-commands';

interface ICommandDescription {
  id: string;
  label: string;
  caption: string;
  args: unknown;
}

const commandTools: JupyterFrontEndPlugin<void> = {
  id: '@jupyterlite/javascript-kernel-extension:command-tools',
  autoStart: true,
  requires: [IJavaScriptKernelStartupRegistry],
  activate: (
    app: JupyterFrontEnd,
    registry: IJavaScriptKernelStartupRegistry
  ) => {
    const extension: JavaScriptKernel.IStartupExtension = {
      id: '@jupyterlite/javascript-kernel-extension:command-tools',
      activate: context => {
        context.registerHostCallHandler(HOST_ID, (method, args, signal) =>
          dispatchCommandCall(app, method, args, signal)
        );
      },
      deactivate: context => {
        context.unregisterHostCallHandler(HOST_ID);
      }
    };
    registry.registerStartupExtension(extension);
  }
};

export default commandTools;

async function dispatchCommandCall(
  app: JupyterFrontEnd,
  method: string,
  args: unknown,
  signal: AbortSignal
): Promise<unknown> {
  throwIfAborted(signal);
  const input = asRecord(args);
  switch (method) {
    case 'commands.discover':
      return discoverCommands(
        app,
        typeof input.query === 'string' ? input.query : ''
      );
    case 'commands.execute': {
      const commandId = requiredString(input.commandId, 'commandId');
      if (!app.commands.hasCommand(commandId)) {
        throw new Error(`Unknown JupyterLab command: ${commandId}`);
      }
      const commandArgs = input.args === undefined ? {} : asRecord(input.args);
      await requestApproval({
        title: 'Allow Pi to execute a JupyterLab command?',
        detail: approvalDetail(commandId, commandArgs),
        deniedMessage: 'The JupyterLab command was not approved',
        key: `command:${commandId}`,
        group: COMMAND_APPROVAL_GROUP
      });
      throwIfAborted(signal);
      const result = await app.commands.execute(
        commandId,
        commandArgs as Parameters<JupyterFrontEnd['commands']['execute']>[1]
      );
      return { success: true, commandId, result: toJsonValue(result) };
    }
    default:
      throw new Error(`Unsupported Jupyter command bridge method: ${method}`);
  }
}

/**
 * Commands whose id, label and caption contain every word of the query.
 */
async function discoverCommands(
  app: JupyterFrontEnd,
  query: string
): Promise<{ commands: ICommandDescription[] }> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = app.commands.listCommands().filter(id => {
    const text = [id, app.commands.label(id), app.commands.caption(id)]
      .join(' ')
      .toLowerCase();
    return words.every(word => text.includes(word));
  });
  const commands = await Promise.all(
    matches.map(async (id): Promise<ICommandDescription> => {
      const description = await app.commands.describedBy(id);
      return {
        id,
        label: app.commands.label(id),
        caption: app.commands.caption(id),
        args: description.args ?? {}
      };
    })
  );
  return { commands };
}

function approvalDetail(
  commandId: string,
  args: Record<string, unknown>
): string {
  const details = JSON.stringify(args, null, 2);
  return `${commandId}\n\n${details.slice(0, MAX_APPROVAL_INPUT)}${details.length > MAX_APPROVAL_INPUT ? '\n…' : ''}`;
}

/**
 * Command results can hold live objects, so keep only their JSON form.
 */
function toJsonValue(value: unknown): unknown {
  if (value === undefined) {
    return null;
  }
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Host call arguments must be an object');
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value) {
    throw new Error(`Host call requires a string ${name}`);
  }
  return value;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason ?? new Error('Host call aborted');
  }
}
