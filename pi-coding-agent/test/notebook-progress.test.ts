import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

describe('Pi tools manual-test notebook progress', () => {
  it('renders tool calls in a live, updating HTML widget', async () => {
    const notebookPath = fileURLToPath(
      new URL('../../examples/pi-agent-tools-manual-test.ipynb', import.meta.url)
    );
    const notebook = JSON.parse(await readFile(notebookPath, 'utf8'));
    const cell = notebook.cells.find(
      (candidate: { cell_type: string; source: string | string[] }) =>
        candidate.cell_type === 'code' &&
        (Array.isArray(candidate.source)
          ? candidate.source.join('')
          : candidate.source
        ).includes(
          "Plot the sine and cosine functions."
        )
    );
    expect(cell).toBeDefined();

    const widgetValues: string[] = [];
    const displayed: unknown[] = [];
    const logs: unknown[][] = [];
    const widgetView = (value: unknown) =>
      (value as { _toMime?: () => Record<string, unknown> })._toMime?.()[
        'application/vnd.jupyter.widget-view+json'
      ];
    class HTMLWidget {
      readonly commId = 'widget-1';
      private _value = '';

      constructor(options: { value: string }) {
        this.value = options.value;
      }

      set value(value: string) {
        this._value = value;
        widgetValues.push(value);
      }

      get value(): string {
        return this._value;
      }
    }

    let onEvent:
      | ((event: Record<string, unknown>) => void)
      | undefined;
    const session = {
      subscribe(callback: typeof onEvent) {
        onEvent = callback;
        return () => {
          onEvent = undefined;
        };
      },
      getToolDefinition: () => ({ label: 'Execute Command' }),
      async prompt() {
        expect(
          displayed.some(value => widgetView(value) !== undefined)
        ).toBe(true);
        onEvent?.({
          type: 'tool_execution_start',
          toolCallId: 'call-1',
          toolName: 'execute_command',
          args: { commandId: 'jupyterlab-ai-commands:start-kernel' }
        });
        expect(widgetValues.at(-1)).toContain('in progress');
        onEvent?.({
          type: 'tool_execution_end',
          toolCallId: 'call-1',
          toolName: 'execute_command',
          isError: false,
          result: {
            content: [{ type: 'text', text: 'Kernel started.' }],
            details: {
              mimeBundles: [
                { 'text/markdown': 'Kernel is ready.' },
                {
                  'text/html': '<svg id="chart"></svg>',
                  'image/svg+xml': '<svg></svg>'
                }
              ]
            }
          }
        });
      },
      getLastAssistantText: () => 'The plot is ready.'
    };

    await runInNewContext(
      `(async () => { ${
        Array.isArray(cell.source) ? cell.source.join('') : cell.source
      } })()`,
      {
        Jupyter: { widgets: { HTML: HTMLWidget } },
        piSession: session,
        display: (value: unknown) => displayed.push(value),
        console: { log: (...args: unknown[]) => logs.push(args) }
      }
    );

    expect(displayed.map(widgetView).filter(Boolean)).toEqual([
      { version_major: 2, version_minor: 0, model_id: 'widget-1' }
    ]);
    expect(widgetValues.at(-1)).toContain('completed');
    expect(widgetValues.at(-1)).toContain('Execute Command');
    expect(widgetValues.at(-1)).toContain('Kernel started.');
    expect(widgetValues.some(value => String(value).includes('in progress'))).toBe(
      true
    );
    expect(logs.flat().join(' ')).not.toContain('Starting tool:');
    expect(displayed).toContainEqual(
      expect.objectContaining({
        _toMime: expect.any(Function)
      })
    );
    const chart = displayed.find(
      value => typeof (value as { _toMime?: unknown })._toMime === 'function' &&
        'text/html' in ((value as { _toMime: () => object })._toMime() as object)
    ) as { _toMime: () => Record<string, string> } | undefined;
    expect(chart?._toMime()).toEqual({
      'text/html': '<svg id="chart"></svg>',
      'image/svg+xml': '<svg></svg>'
    });
  });
});
