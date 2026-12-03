# jupyterlite-javascript-kernel

[![Github Actions Status](https://github.com/jupyterlite/javascript-kernel/workflows/Build/badge.svg)](https://github.com/jupyterlite/javascript-kernel/actions/workflows/build.yml)
[![lite-badge](https://jupyterlite.rtfd.io/en/latest/_static/badge.svg)](https://jupyterlite.github.io/javascript-kernel/lab/index.html)

A JavaScript kernel for JupyterLite.

This repository was inspired by [jupyter-ai-pi-lite](https://github.com/jupyter-ai-contrib/jupyter-ai-pi-lite).

![a screenshot showing a notebook with the JavaScript kernel in JupyterLite](https://github.com/jupyterlite/javascript-kernel/assets/591645/c9085a6e-452e-4f77-8553-36133ee32389)

## Requirements

- JupyterLite >=0.3.0

This kernel was originally maintained as part of the main JupyterLite repository, and was moved to its own repository for the JupyterLite 0.3.0 release.

## Install

To install the extension, execute:

```bash
pip install jupyterlite-javascript-kernel
```

## Uninstall

To remove the extension, execute:

```bash
pip uninstall jupyterlite-javascript-kernel
```

## Runtime modes

The extension currently registers two JavaScript kernelspecs:

- `JavaScript (IFrame)`:
  Runs code in a hidden runtime `iframe` on the main page thread. Use this when your code needs browser DOM APIs like `document`, `window`, or canvas access through the page context.
- `JavaScript (Web Worker)`:
  Runs code in a dedicated Web Worker. Use this for stronger isolation and to avoid blocking the main UI thread.

Pick either kernel from the notebook kernel selector in JupyterLite.

### Experimental widget snapshots

The development version exposes `await Jupyter.input(prompt, password)` and
`Jupyter.widgets.AnyWidget`. Widget snapshots additionally require the
experimental widget-input frontend bridge, a patched JupyterLab output-area
seam, and the anywidget 0.11 frontend extension; they are not included in the
published package. Without the bridge, the protocol marker appears as an
ordinary input prompt.

```javascript
const widget = new Jupyter.widgets.AnyWidget({
  _esm: `export default {
    render({ model, el }) {
      const button = document.createElement('button');
      button.textContent = 'Choose 2';
      button.onclick = () => {
        model.set('value', 2);
        model.save_changes();
      };
      el.appendChild(button);
    }
  }`,
  value: 0
});
display(widget);
const snapshot = await Jupyter.widgetInput(widget, {
  fields: ['value'],
  prompt: 'Confirm selection'
});
```

`widgetInput` returns selected frontend state without changing kernel-side
widget state. The frontend must commit pending edits before submission; comm
messages can be delayed until execution finishes. Only request fields the
caller is permitted to disclose. Cancel rejects with
`Jupyter.WidgetInputCancelled`; malformed requests and frontend errors reject
with `Jupyter.WidgetInputError`. The v1 protocol rejects widget references,
binary data, unsafe integers, invalid Unicode and excessive nesting or size.
Requests for fields holding widget references or binary data are rejected
before they are sent. Cancellation does not revert edits. Active interruption
also requires a JupyterLite services build with the optional kernel interrupt
hook. `packages/javascript-kernel/test/fixtures/widget-input-v1.json` is a
copy of the cross-language conformance fixture kept in xeus-x
(`test/wasm/fixtures/`); update it there first.

### Experimental A2UI form input

With the same frontend bridge, `Jupyter.a2uiFormInput` (alias
`Jupyter.a2ui_form_input`) shows an [A2UI](https://github.com/MRYingLEE/a2ui/tree/a2ui-form)
form below the cell and resolves with its data:

```javascript
try {
  const answer = await Jupyter.a2uiFormInput(
    [
      { name: 'name', required: true },
      { name: 'age', type: 'number' },
      { name: 'level', type: 'choice', options: ['low', 'high'] }
    ],
    { title: 'About you' }
  );
  console.log(answer); // { name: 'Ada', age: 36, level: ['high'] }
} catch (e) {
  if (!(e instanceof Jupyter.A2uiInputCancelled)) throw e;
}
```

Number and slider fields resolve as numbers. Cancel (or Escape) rejects with
`Jupyter.A2uiInputCancelled`; invalid forms and replies reject with
`Jupyter.A2uiInputError`. `Jupyter.a2uiForm` builds the A2UI messages without
showing them, and `Jupyter.a2uiInput` shows arbitrary A2UI v1.0 messages. The
codec in `src/a2ui_input.ts` is a hand-maintained copy of the common
`@a2ui/form` package's protocol and builder; update that package first when
the protocol changes, then copy the change here. A2UI input options also accept
an `AbortSignal` to cancel only that pending request; `Jupyter.input` accepts
it as its third argument.

### Kernel startup extensions

Frontend extensions can register startup work that runs before user code in
both runtime modes. Use this to preload runtime modules and register comm
targets without sending bootstrap code through `requestExecute`.

```typescript
import type { JupyterFrontEndPlugin } from '@jupyterlab/application';
import { IJavaScriptKernelStartupRegistry } from '@jupyterlite/javascript-kernel';

const plugin: JupyterFrontEndPlugin<void> = {
  id: 'my-extension:javascript-startup',
  autoStart: true,
  requires: [IJavaScriptKernelStartupRegistry],
  activate: (app, startup) => {
    const runtimeBootstrap = new URL(
      './runtime-bootstrap.js',
      import.meta.url
    ).toString();
    const lspCommTarget = new URL(
      './lsp-comm-target.js',
      import.meta.url
    ).toString();

    startup.registerStartupExtension({
      id: 'my-extension:lsp',
      activate: async context => {
        await context.preloadModule(runtimeBootstrap);
        await context.registerCommTarget({
          targetName: 'my-extension:lsp',
          module: lspCommTarget,
          exportName: 'registerLspTarget'
        });
      },
      deactivate: async context => {
        await context.unregisterCommTarget('my-extension:lsp');
      }
    });
  }
};
```

`context.registerCommTarget()` imports the module in the kernel runtime and
passes the exported handler to `Jupyter.comm.registerTarget(targetName,
handler)`. The default export is used when `exportName` is omitted. Disposing
a startup registration calls its optional `deactivate` callback for active
kernels.

### Worker mode limitations

Web Workers do not expose DOM APIs. In `JavaScript (Web Worker)`, APIs such as `document`, direct element access, and other main-thread-only browser APIs are unavailable.

### Import side effects in iframe mode

In `JavaScript (IFrame)`, user code and imports execute in the runtime iframe scope.

By default, module-level side effects stay in the runtime iframe. To intentionally affect the main page (`window.parent`), access it directly.

Cell declarations like `var`, `let`, `const`, `function`, and `class` remain in the runtime scope. Host-page mutations happen when your code (or imported code) explicitly reaches `window.parent`.

#### Example: canvas-confetti

```javascript
import confetti from 'canvas-confetti';

const canvas = window.parent.document.createElement('canvas');
Object.assign(canvas.style, {
  position: 'fixed',
  inset: '0',
  width: '100%',
  height: '100%',
  pointerEvents: 'none',
  zIndex: '2147483647'
});
window.parent.document.body.appendChild(canvas);

const fire = confetti.create(canvas, { resize: true, useWorker: true });

fire({ particleCount: 20, spread: 70 });
```

#### Example: p5.js

```javascript
import p5 from 'p5';

const mount = window.parent.document.createElement('div');
Object.assign(mount.style, {
  position: 'fixed',
  right: '16px',
  bottom: '16px',
  zIndex: '1000'
});
window.parent.document.body.appendChild(mount);

const sketch = new p5(p => {
  p.setup = () => {
    p.createCanvas(120, 80);
    p.noLoop();
  };
}, mount);
```

#### Can side effects be auto-detected and cleaned up?

Partially, yes, but not perfectly. This project currently does not provide automatic side-effect cleanup for host-page mutations.

Limits of automatic cleanup:

- It will not reliably undo monkey-patched globals.
- It will not automatically remove all event listeners or timers.
- It cannot safely revert all stateful third-party module internals.

## Jupyter Widgets

The kernel provides built-in support for [Jupyter Widgets](https://ipywidgets.readthedocs.io/) (`ipywidgets`-compatible). Widget classes and helpers are available under `Jupyter.widgets`; destructure the ones you need before using them:

```javascript
const { IntSlider, IntProgress, jslink } = Jupyter.widgets;

const slider = new IntSlider({
  value: 50,
  min: 0,
  max: 100,
  description: 'My Slider'
});
const progress = new IntProgress({
  value: 50,
  min: 0,
  max: 100,
  description: 'Mirror'
});
display(slider);
display(progress);

slider.observe(({ new: value }) => {
  console.log('Slider value:', value);
}, 'value');

jslink([slider, 'value'], [progress, 'value']);
```

Widgets auto-display when they are the last expression in a cell. Use the global `display()` function to display a widget explicitly, for example when assigning to a variable.

### Available widgets

- **Numeric**: `IntSlider`, `FloatSlider`, `FloatLogSlider`, `IntRangeSlider`, `FloatRangeSlider`, `Play`, `IntProgress`, `FloatProgress`, `IntText`, `FloatText`, `BoundedIntText`, `BoundedFloatText`
- **Boolean**: `Checkbox`, `ToggleButton`, `Valid`
- **Selection**: `Dropdown`, `RadioButtons`, `Select`, `SelectMultiple`, `ToggleButtons`, `SelectionSlider`, `SelectionRangeSlider`
- **String**: `Text`, `Textarea`, `Password`, `Combobox`
- **Display**: `Label`, `HTML`, `HTMLMath`, `Output`
- **Button**: `Button` (with `.onClick()` handler)
- **Color**: `ColorPicker`
- **Layout / Style**: `Layout`, `DescriptionStyle`, `SliderStyle`, `ProgressStyle`, `ButtonStyle`, `CheckboxStyle`, `ToggleButtonStyle`, `ToggleButtonsStyle`, `TextStyle`, `HTMLStyle`, `HTMLMathStyle`, `LabelStyle`
- **Containers**: `Box`, `HBox`, `VBox`, `GridBox`, `Accordion`, `Tab`, `Stack`
- **Helpers**: `jslink`, `jsdlink`

### Ported widget modules

The widget runtime is split into files that roughly follow the upstream `ipywidgets` package structure so it is easier to track what has been ported.

| Upstream `ipywidgets` file                           | Local file                                                            | Status  | Notes                                                                |
| ---------------------------------------------------- | --------------------------------------------------------------------- | ------- | -------------------------------------------------------------------- |
| `packages/base/src/widget.ts`                        | `packages/javascript-kernel/src/widgets/widget.ts`                    | Ported  | Kernel-side `Widget` and `DOMWidget` equivalents                     |
| `packages/base/src/widget_layout.ts`                 | `packages/javascript-kernel/src/widgets/widget_layout.ts`             | Ported  | Layout models                                                        |
| `packages/base/src/widget_style.ts`                  | `packages/javascript-kernel/src/widgets/widget_style.ts`              | Ported  | Shared style models, plus control-specific styles gathered here      |
| `packages/controls/src/widget_int.ts`                | `packages/javascript-kernel/src/widgets/widget_int.ts`                | Ported  | Integer widgets, play, progress, and text inputs                     |
| `packages/controls/src/widget_float.ts`              | `packages/javascript-kernel/src/widgets/widget_float.ts`              | Ported  | Float widgets                                                        |
| `packages/controls/src/widget_bool.ts`               | `packages/javascript-kernel/src/widgets/widget_bool.ts`               | Ported  | Boolean widgets; related styles live in `widget_style.ts`            |
| `packages/controls/src/widget_selection.ts`          | `packages/javascript-kernel/src/widgets/widget_selection.ts`          | Partial | Selection semantics still differ from `ipywidgets` in some cases     |
| `packages/controls/src/widget_string.ts`             | `packages/javascript-kernel/src/widgets/widget_string.ts`             | Ported  | String and display widgets; related styles live in `widget_style.ts` |
| `packages/output/src/output.ts`                      | `packages/javascript-kernel/src/widgets/widget_output.ts`             | Partial | Output capture is supported but not feature-complete                 |
| `packages/controls/src/widget_button.ts`             | `packages/javascript-kernel/src/widgets/widget_button.ts`             | Partial | Button widget is present, but callback behavior differs slightly     |
| `packages/controls/src/widget_color.ts`              | `packages/javascript-kernel/src/widgets/widget_color.ts`              | Ported  | Color picker                                                         |
| `packages/controls/src/widget_box.ts`                | `packages/javascript-kernel/src/widgets/widget_box.ts`                | Ported  | Box, HBox, VBox, GridBox                                             |
| `packages/controls/src/widget_selectioncontainer.ts` | `packages/javascript-kernel/src/widgets/widget_selectioncontainer.ts` | Ported  | Accordion, Tab, Stack                                                |
| `packages/controls/src/widget_link.ts`               | `packages/javascript-kernel/src/widgets/widget_link.ts`               | Ported  | `jslink`, `jsdlink`, `Link`, and `DirectionalLink`                   |

> **Note:** `jupyterlab-widgets`, `@jupyter-widgets/controls`, and `@jupyter-widgets/output` must be available in the JupyterLite deployment for the full widget set to render.

See the [example notebook](examples/widgets.ipynb) for more usage examples.

### Enable or disable specific modes

The two runtime modes are registered by separate plugins:

- `@jupyterlite/javascript-kernel-extension:kernel-iframe`
- `@jupyterlite/javascript-kernel-extension:kernel-worker`

You can disable either one using `disabledExtensions` in `jupyter-config-data`.

Disable worker mode:

```json
{
  "jupyter-config-data": {
    "disabledExtensions": [
      "@jupyterlite/javascript-kernel-extension:kernel-worker"
    ]
  }
}
```

Disable iframe mode:

```json
{
  "jupyter-config-data": {
    "disabledExtensions": [
      "@jupyterlite/javascript-kernel-extension:kernel-iframe"
    ]
  }
}
```

## JupyterLab command host

The JavaScript kernel extension registers the `jupyter-ai-command-tools` host
handler, which notebook code reaches through `JupyterKernelHost.call`. It lets
a kernel discover and run JupyterLab commands:

- `commands.discover` takes `{ query }` and returns the matching command `id`s
  with their `label`, `caption`, and `args`. Every word of `query` must appear
  in the id, label, or caption.
- `commands.execute` takes `{ commandId, args }`. It shows a dialog with the
  command and its arguments, and runs the command only if the user clicks
  Allow. Cancelling rejects the call. The result is returned as JSON.

```javascript
const found = await JupyterKernelHost.call(
  'jupyter-ai-command-tools',
  'commands.discover',
  { query: 'kernel' }
);
await JupyterKernelHost.call('jupyter-ai-command-tools', 'commands.execute', {
  commandId: 'jupyterlab-ai-commands:list-kernels',
  args: {}
});
```

The handler exposes every command that JupyterLab has registered. The Pi
notebook in `pi-coding-agent/` uses the `jupyterlab-ai-commands:*`
commands, so install the `jupyterlab_ai_commands` extension as well. This was
tested with `jupyterlab-ai-commands` 0.2.1 on JupyterLab 4.6 in JupyterLite
0.8.7. To turn the handler off, add
`@jupyterlite/javascript-kernel-extension:command-tools` to
`disabledExtensions`.

## Test site with a Pyodide kernel

To test the JavaScript kernel next to Python, add the Pyodide kernel to the
JupyterLite test site. Install it in the same environment that builds the
site, pinned to the `jupyterlite-core` version:

```bash
pip install "jupyterlite-core==0.8.7" "jupyterlite-pyodide-kernel==0.8.7" "jupyterlite-terminal==1.8.0"
```

The `jupyterlite-terminal` extension provides the shell command that the Pi
`bash` tool uses in the browser. The `build_lite` job in
`.github/workflows/build.yml` installs the same packages, so the deployed test
site includes the Pyodide kernel.

Then build the site with `yarn run build:test-site` (it runs
`jupyter lite build` with `examples/` and stages the Pi bundle, see
[Pi coding agent](#pi-coding-agent)) and serve it with `jupyter lite serve`.
The Pyodide runtime (v314.0.6) loads from the jsDelivr
CDN in the browser, so the browser needs network access to start a Python
kernel.

## Pi coding agent

`pi-coding-agent/` is the browser build of the
[Pi coding agent SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)
for this kernel. It was merged from the `pi-for-javascript-kernel` repository
with its history. It has its own npm toolchain (`npm ci`, `npm test`,
`npm run build`) and its own [README](pi-coding-agent/README.md). Its manual
test notebook is [examples/pi-agent-tools-manual-test.ipynb](examples/pi-agent-tools-manual-test.ipynb),
and the SDK examples are in [examples/pi-sdk/](examples/pi-sdk/). Its files
are Apache-2.0 (see `pi-coding-agent/LICENSE`); the kernel code stays
BSD-3-Clause. The kernel's Lerna, Yarn, and Python build do not touch this
folder, and its Prettier and ESLint runs skip it.

## Contributing

### Development install

Note: You will need NodeJS to build the extension package.

The `jlpm` command is JupyterLab's pinned version of
[yarn](https://yarnpkg.com/) that is installed with JupyterLab. You may use
`yarn` or `npm` in lieu of `jlpm` below.

```bash
# Clone the repo to your local environment
# Change directory to the jupyterlite-javascript-kernel directory
# Install package in development mode
pip install -e ".[dev]"
# Link your development version of the extension with JupyterLab
jupyter-builder develop . --overwrite
# Rebuild extension Typescript source after making changes
jlpm build
```

You can watch the source directory and run JupyterLab at the same time in different terminals to watch for changes in the extension's source and automatically rebuild the extension.

```bash
# Watch the source directory in one terminal, automatically rebuilding when needed
jlpm watch
# Run JupyterLab in another terminal
jupyter lab
```

With the watch command running, every saved change will immediately be built locally and available in your running JupyterLab. Refresh JupyterLab to load the change in your browser (you may need to wait several seconds for the extension to be rebuilt).

By default, the `jlpm build` command generates the source maps for this extension to make it easier to debug using the browser dev tools. To also generate source maps for the JupyterLab core extensions, you can run the following command:

```bash
jupyter lab build --minimize=False
```

### Development uninstall

```bash
pip uninstall jupyterlite-javascript-kernel
```

In development mode, you will also need to remove the symlink created by `jupyter-builder develop`
command. To find its location, you can run `jupyter labextension list` to figure out where the `labextensions`
folder is located. Then you can remove the symlink named `@jupyterlite/javascript-kernel` within that folder.

### Packaging the extension

See [RELEASE](RELEASE.md)
