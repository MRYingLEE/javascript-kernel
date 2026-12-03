# Design: `a2ui_form` Pi tool

Status: final, ready for implementation
Package: `@jupyterlite/pi-coding-agent` (`javascript-kernel/pi-coding-agent`)

## 1. Summary

Add a Pi agent tool, `a2ui_form`, that shows a model-generated A2UI form and returns the user's reply as
the tool result. The tool waits until the user submits, cancels, or Pi aborts the call.

v1 ships the tool contract, result mapping, a display **port**, and one real adapter. The adapter is the
JavaScript kernel's `Jupyter.a2uiInput` (sync mode). When no adapter is available, the tool returns
`display_unavailable`. The xeus-x adapter, with sync and async modes, comes later behind the same port.

## 2. Context

- **Runtime.** `pi-coding-agent` bundles the Pi SDK as one self-contained ESM file for the JavaScript
  kernel. A notebook cell creates a session and awaits `session.prompt()` ([README](../../README.md)).
  Tools run in the same realm, while that cell is executing. Tools are added through `customTools`.
  `src/jupyter-tools.ts` shows the pattern: `defineTool` with typebox schemas, and host calls through
  `src/host.ts` (`callHost`).
- **Kernel API.** The kernel README (`javascript-kernel/README.md`, "Experimental A2UI form input")
  documents `Jupyter.a2uiInput(messages, {prompt, submit, cancel})`. It resolves with
  `{action, context, data}` and rejects with `Jupyter.A2uiInputCancelled` or `Jupyter.A2uiInputError`.
  `runtime_evaluator.ts` implements it with `createA2uiInputRequest`, `_requestInput`, and
  `decodeA2uiInputReply` from `a2ui_input.ts`. `_requestInput` needs an active execution with
  `allow_stdin`. Otherwise it rejects with `Stdin is not allowed for this execution`.
- **Migration target.** [xeus-x enriched input](../../../../xeus-x/docs/design/display/enriched-input.md)
  defines `globalThis.a2uiInput(messages, {prompt, submit, cancel, mode})` with the same result and
  errors. `mode: "sync"` calls the blocking `globalThis.input(request)`. `mode: "async"` displays an
  `@jupyter-widgets/a2ui` surface (`a2uiInputAsync`, which returns `{surface, result}`).
- **Primary reference: [pi-a2ui](../../../../pi-a2ui/).** It uses strict schemas
  (`additionalProperties: false`), bounded limits and `UiError` codes, and validates before rendering.
  Its feedback is asynchronous, through `pi.sendUserMessage(..., {deliverAs: "followUp"})`.
- **Secondary reference: [aethon](../../../../aethon/).** `agent/a2ui-tools.ts` returns `null` when the
  A2UI API is missing and reports results as `{content, details}`.

## 3. Goals and non-goals

Goals

- One tool call renders a model-generated form and returns the user's data, a cancel, or an error.
- Reuse the kernel's A2UI input implementation, including validation, limits, and decoding. The tool
  adds no protocol copy.
- Keep the display behind a port, so the xeus-x adapter can replace the JavaScript kernel adapter
  without changing the tool contract.
- Keep Pi in control of tools and permissions. A form submit expresses user intent, not authority.

Non-goals (v1)

- Async mode. The JavaScript kernel has none. It arrives with the xeus-x adapter (section 15).
- A field-shorthand builder. The model passes raw A2UI v1.0 messages only. A shorthand can be added
  later as a helper that produces the same messages with `a2uiForm`.
- Persistence across reloads and form-state recovery.
- Non-blocking, follow-up style feedback. This is a deliberate difference from pi-a2ui (section 13).

## 4. Tool contract

Name: `a2ui_form`. `executionMode: "sequential"` (section 8).

Parameters (typebox, `additionalProperties: false`, same style as `jupyter-tools.ts`):

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `messages` | array of objects, 1 to 256 | yes | Raw A2UI v1.0 messages. Exactly one `createSurface` first, then `updateComponents` / `updateDataModel` for that surface. `deleteSurface` is rejected. The kernel codec checks this. |
| `prompt` | string, up to 200 characters | no | Label shown with the form. The tool always adds the prefix `Agent form: ` (section 10), and uses `Agent form` alone when `prompt` is omitted. |
| `submit` | array of action names, 1 to 16, unique | no, default `["submit"]` | Actions that submit the form. |
| `cancel` | array of action names, 0 to 16, unique | no, default `["cancel"]` | Actions that cancel the form. `[]` removes cancel and Escape. Must not overlap `submit`. |
| `mode` | `"sync"` or `"async"` | no, default `"sync"` | Present **only when the adapter supports async**, which means xeus-x. The schema is built from `display.modes`, so the model never sees an option it cannot use. |

Action names match `^[A-Za-z][A-Za-z0-9_.:-]{0,127}$` (typebox `pattern`). The model names the actions.
A button whose `action.event.name` is in `submit` or `cancel` ends the form. Escape cancels when
`cancel` is non-empty. Other actions are ignored.

Pi validates arguments against this schema before `execute` runs (`validateToolArguments` in
pi-agent-core). Failures become Pi error results and never reach the tool. Rules the schema cannot
express, such as message sequence, `submit`/`cancel` overlap, and byte or depth limits, are checked by
the kernel codec. The tool maps those errors to `invalid_arguments` (section 7).

Result details:

```ts
type A2uiFormToolDetails =
  | { status: "submitted"; action: string; context: JsonObject; data: JsonObject }
  | { status: "cancelled" }
  | { status: "error"; code: A2uiFormErrorCode; message: string; protocolCode?: string };
```

- `submitted`: the content is one text block, `JSON.stringify({action, context, data})`. `data` is the
  raw surface data model. The tool does not coerce values. A2UI text fields store numbers as strings,
  and `coerceA2uiFormData` applies only to the field builder.
- `cancelled`: a normal outcome, not an error. The content is a short sentence, for example "The user
  cancelled the form. Do not ask again unless they request it."
- `error`: the result sets `isError: true`, so Pi and the model treat it as a failed call. The content is
  a short sentence the model can act on, and `details` carries the code.

The tool does not throw, except to let Pi's own abort handling run (section 8).

## 5. Flow

1. Pi validates the arguments and calls `execute(toolCallId, params, signal)`.
2. The tool resolves the display adapter (section 6). If none is available, it returns
   `display_unavailable`. If `mode` is unsupported (only possible if the schema and adapter disagree), it
   returns `mode_unsupported`.
3. The tool takes the per-realm form slot for the mode (section 8). If the slot is full, it returns
   `form_busy`.
4. The tool calls `display.show(messages, {prompt, submit, cancel, mode, signal})`, with the labelled
   prompt (section 10), and races the call against `signal`.
5. The tool maps the outcome to the result (section 7), releases the slot, and returns.

## 6. Display port

```ts
interface IA2uiFormDisplay {
  /** Modes this adapter supports. Drives the `mode` schema field. */
  readonly modes: readonly ("sync" | "async")[];
  /**
   * Show the form. Resolve with the submitted result. Reject with an error named
   * `A2uiInputCancelled` on cancel, `A2uiInputError` on protocol errors, or the abort reason.
   */
  show(messages: readonly unknown[], options: IA2uiFormShowOptions): Promise<A2uiInputResult>;
}

interface IA2uiFormShowOptions {
  prompt?: string;
  submit: readonly string[];
  cancel: readonly string[];
  mode: "sync" | "async";
  signal?: AbortSignal;
}
```

The tool reads errors by `error.name`, not `instanceof`. The error classes belong to the kernel realm,
and pi-coding-agent cannot import them.

Adapters, resolved at call time (not at tool creation, so the tool works when the kernel global appears
later):

| Adapter | Detect | `modes` | Calls |
| --- | --- | --- | --- |
| JavaScript kernel (v1 default) | `typeof globalThis.Jupyter?.a2uiInput === "function"` | `["sync"]` | `Jupyter.a2uiInput(messages, {prompt, submit, cancel, signal})` |
| xeus-x (migration) | `typeof globalThis.a2uiInput === "function"` and no `Jupyter.a2uiInput` | `["sync", "async"]` | `a2uiInput(messages, {prompt, submit, cancel, mode, signal})` |
| Unavailable | neither | `[]` | `display_unavailable` |
| Test fake | injected | any | canned result or error |

`createA2uiFormTool({display?})` accepts an injected adapter for tests and embedders. The default adapter
is the detection above. Because the `mode` field depends on `modes`, a detecting default adapter declares
`["sync"]` in the schema. An embedder that knows it runs in xeus-x injects the xeus-x adapter, and the
schema then includes `mode`.

The JavaScript kernel and xeus-x globals take the same arguments and return the same shape. The port is
the only seam between them. Tool schema, result mapping, and tests do not change.

## 7. Errors

| Code | When | Result |
| --- | --- | --- |
| `display_unavailable` | No adapter. Also stdin is not allowed (the cell was run without `allow_stdin`, or the agent's cell already finished). | `isError` |
| `mode_unsupported` | `mode` is not in `display.modes` | `isError` |
| `invalid_arguments` | Kernel request validation failed (sequence, overlap, depth, Unicode, size) | `isError`, with the codec message |
| `request_too_large` | Request above 262144 bytes | `isError`. The message tells the model to shrink the form. |
| `form_busy` | The form slot for the mode is full (section 8) | `isError` |
| `aborted` | Pi aborted the call | Abort path (section 8) |
| `reply_invalid` | Reply rejected: bad JSON, duplicate keys, action not in `submit`, too large or too deep | `isError` |
| `reply_error` | The frontend replied `{"status":"error","code"}`. `protocolCode` is one of `invalid_request`, `owner_unavailable`, `render_failed`, `invalid_state`. | `isError` |
| `input_failed` | Anything else, for example `Input reply failed`, `Execution interrupted`, or `Runtime disposed` | `isError`, with the message |
| (cancel) | Error named `A2uiInputCancelled` | `cancelled` |

Codes are lowercase snake_case, matching the kernel codec.

**Codec change (required).** `A2uiInputError` cannot tell the tool which phase failed today, because
every codec error is the same class with a free-text message. Add two optional fields, set where the
codec throws:

```ts
class A2uiInputError extends Error {
  reason?: "invalid_request" | "request_too_large" | "invalid_reply" | "frontend_error";
  code?: string; // the frontend protocol code, only when reason is "frontend_error"
}
```

Mapping: `invalid_request` to `invalid_arguments`, `request_too_large` to `request_too_large`,
`invalid_reply` to `reply_invalid`, and `frontend_error` to `reply_error` with `protocolCode = code`. An
`A2uiInputError` without `reason` (an older kernel) maps to `input_failed`. Make the change in
`@a2ui/form` first, then refresh the JavaScript kernel and xeus-x copies (enriched-input.md,
Implementation).

**Stdin unavailable.** `_requestInput` rejects with a plain `Error`. Give it a stable name, for example
`InputUnavailableError`, so the tool can map it to `display_unavailable` without matching message text.

## 8. Cancellation, abort, and concurrency

**Abort, tool side.** The tool races `show()` against `signal`. On abort it settles at once and lets
Pi's abort handling produce the result. It never waits for the form. It settles only once, so a reply
that arrives after the abort is ignored. Each call awaits its own promise, so a late reply cannot reach
another call. No epoch or token bookkeeping is needed.

**Abort, kernel side (cleanup).** The tool also passes `signal` to the kernel, so the pending request is
removed instead of waiting for the cell to end:

- **JavaScript kernel.** `a2uiInput` (and `a2uiFormInput` and `input`, for symmetry) accept
  `options.signal`. `_requestInput(prompt, password, signal?)` calls the existing
  `cancelInput(requestId, "aborted")` on abort, which deletes that `_pendingInputs` entry. It does not
  use `interrupt()`, because that clears every pending input and would cancel other agents' forms.
- **xeus-x async.** `a2uiInput` passes `signal` to `a2uiInputAsync`, and abort calls `surface.close()`.
- **xeus-x sync.** Abort cannot take effect: `globalThis.input(request)` blocks the JavaScript thread, so
  no abort handler runs until the user replies. Pi streaming and widget comms also stop while it blocks.
  When the xeus-x adapter lands, it should use async by default when Pi runs there (section 15).
- **Older kernels.** Both runtimes currently ignore an unknown `signal` option. The JavaScript kernel's
  `_a2uiOptions` passes options through, and xeus-x drops the `rest` keys it does not read. The tool
  still settles at once. The request stays pending until the user answers or the cell ends.

**Frontend dismiss (gap).** No protocol message tells the sync frontend to close a form the kernel has
cancelled. An aborted sync form can stay visible. A late submit is dropped, because `replyInput` returns
`false` for an unknown request id. See section 16.

**Concurrency.**

- The form slot is **per realm**: a module-level map keyed by mode, stored on `globalThis` under a
  `Symbol.for` key so separate bundle copies share it. It is not per tool instance. Several Pi sessions in
  one kernel share one stdin channel, and a per-instance lock would not see the other sessions.
- **Sync:** one open form per realm. A second call gets `form_busy`.
- **Async (xeus-x):** up to 16 open forms per realm (`MAX_ASYNC_FORMS = 16`), then `form_busy`. An async
  form costs one widget model and comm, with no timers or workers, so the cap only guards against
  runaway agents.
- The tool sets `executionMode: "sequential"`. When the model emits several `a2ui_form` calls in one
  turn, Pi runs them one after another instead of letting the second fail with `form_busy`. `form_busy`
  remains for calls from other sessions.

**Cell blocking.** In both modes the agent's cell stays running, because it awaits `session.prompt()`.
Later cells queue behind it either way. Mode changes the transport, not the cell's lifetime:

- Sync uses the single stdin channel. In xeus-x it also blocks the thread.
- Async uses widget comms, so several forms can be open and the kernel stays responsive.

## 9. Model guidance

Models do not reliably know A2UI v1.0. The tool `description` (and `promptGuidelines`) should be short
and include:

- When to use the tool: to collect structured input or a choice from the user mid-task. Do not use it for
  yes/no questions that chat can handle, or for information already given.
- The required shape, with one minimal example in the basic catalog. This example matches what `a2uiForm`
  emits:

  ```json
  [{"version": "1.0", "createSurface": {
    "surfaceId": "form",
    "catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
    "dataModel": {"name": ""},
    "components": [
      {"id": "root", "component": "Card", "child": "col"},
      {"id": "col", "component": "Column", "children": ["name", "actions"]},
      {"id": "name", "component": "TextField", "label": "Name", "value": {"@path": "/name"}},
      {"id": "actions", "component": "Row", "justify": "end", "children": ["cancel", "ok"]},
      {"id": "cancel", "component": "Button", "child": "cancel_t", "action": {"event": {"name": "cancel"}}},
      {"id": "cancel_t", "component": "Text", "text": "Cancel"},
      {"id": "ok", "component": "Button", "child": "ok_t", "variant": "primary", "action": {"event": {"name": "submit"}}},
      {"id": "ok_t", "component": "Text", "text": "Submit"}
    ]}}]
  ```

- Values are read from `data` by their `@path`. Number fields come back as strings.
- Never ask for passwords, API keys, or other secrets (section 10).

Keep the example in one constant shared by the description and a test. The test passes the example
through the codec's `createA2uiInputRequest` (from the kernel package, in the test only), so the
documentation cannot drift from the protocol.

## 10. Security and trust

- The model's messages are untrusted input to the renderer. The kernel codec checks count, size, depth,
  and sequence, and the renderer uses only the basic catalog. The tool runs no model-supplied code.
- The user's reply is data. The tool returns it as a tool result. It does not change permissions, call
  other tools, or run code.
- **Secret entry.** A model-authored form can imitate a trusted prompt and ask for a password or API key.
  Whatever the user enters is sent to the model provider. Mitigations:
  - The description forbids it (section 9).
  - The tool labels every form as agent-generated. It always sends the prompt as
    `Agent form: <prompt>`, or `Agent form` when the model gives none. The model cannot remove the
    prefix, and no renderer change is needed, because the prompt is already shown with the form.
  - The pi-coding-agent README rule "Get the key at run time, and never write it in notebook source"
    should mention that agent forms are not a safe place for keys.
- The tool adds no filesystem or network access. The host keeps all capabilities.

## 11. Reuse plan

| Module | Source | Use |
| --- | --- | --- |
| Validation, limits, request and reply codec | kernel `a2ui_input.ts`, through `Jupyter.a2uiInput` | Called at run time. Not imported, not copied. |
| `defineTool` and the typebox pattern; `isRecord`, `errorMessage` | `pi-coding-agent/src/jupyter-tools.ts`, `src/host.ts` | Tool definition and helpers. |
| Strict schemas, `UiError`-style codes | pi-a2ui `extension.ts`, `src/protocol.ts` | Schema strictness and error vocabulary. |
| Graceful unavailability and the `{content, details}` result | aethon `agent/a2ui-tools.ts` | Unavailable adapter and result helper. |

pi-a2ui's epoch isolation (`src/session.ts`) is not needed. Each call owns one promise (section 8).

## 12. Implementation outline

- `src/a2ui-form-tool.ts`: `createA2uiFormTool({display?})`, the adapters, the slot map, and result
  mapping. Export it from `src/index.ts` next to `createJupyterTools`. It is opt-in, like the Jupyter
  tools.
- README: a short section with usage, the `allow_stdin` requirement, and the rule that the cell must
  await `session.prompt()`. If the cell does not await it, the execution ends and `_requestInput` rejects
  every form.
- Kernel (`javascript-kernel` package): the `signal` option, the `reason` and `code` fields, and the named
  stdin-unavailable error (sections 7 and 8).

## 13. Differences from pi-a2ui

pi-a2ui renders a surface and returns at once. Browser actions come back later as follow-up user
messages. This tool waits, because the form result is the tool result.

- Pro: the model gets the answer in the same turn, with no follow-up plumbing.
- Con: the tool call stays open while the user works, so abort must work (section 8).

If long-running forms are needed later, a non-blocking mode can reuse pi-a2ui's follow-up delivery.

## 14. Testing

Tests go in `test/a2ui-form-tool.test.ts`, run with `npm test` (vitest). Keep the set small. Use a fake
adapter unless noted.

- Submit: the fake resolves `{action, context, data}`. Details are `submitted` with raw `data` (no
  coercion), and the content is the JSON text.
- Cancel: the fake rejects with an error named `A2uiInputCancelled`. The result is `cancelled`, not an
  error.
- Error mapping: one case per `reason`, with `protocolCode` copied for `frontend_error`. A reason-less
  `A2uiInputError` maps to `input_failed`.
- Unavailable: with no `Jupyter.a2uiInput` and no `a2uiInput` global, the result is
  `display_unavailable`.
- Abort: aborting a pending call settles it at once, passes `signal` to the adapter, and a later fake
  resolve has no effect.
- Busy: two concurrent sync calls from two tool instances. The second gets `form_busy`, which shows the
  slot is per realm. Async calls up to the cap succeed, and the next gets `form_busy`.
- Schema: with `modes: ["sync"]` the schema has no `mode`. With `["sync", "async"]` it does.
- Label: the adapter receives `Agent form: <prompt>`, or `Agent form` when `prompt` is omitted.
- The model-guidance example (section 9) is accepted by `createA2uiInputRequest`.

Kernel-side tests (in `javascript-kernel`): `signal` cancels only its own request id, and the new
`reason` values. Browser end to end: extend `npm run test:browser`, or the existing
`ipywidgets/ui-tests/tests/a2ui-input-lite.test.ts`, with one agent run that submits and one that
cancels.

## 15. Migration to xeus-x

The tool contract does not change. Only the adapter does.

1. **Same realm (preferred).** If Pi runs inside xeus-x's JavaScript runtime, the xeus-x adapter calls
   `globalThis.a2uiInput` directly. No new cell and no host call are needed. The agent's cell is the
   running cell.
2. **Mode default.** Use `async` by default in xeus-x. Sync blocks the JavaScript thread, which stalls
   Pi's streaming and makes abort impossible (section 8). Keep `sync` for frontends without the
   ipywidgets A2UI surface.
3. **Cross-kernel (fallback, for testing).** If Pi stays in the JavaScript kernel and the form must show
   in a xeus-x cell, an adapter can run `a2uiInput` there through `execute-in-kernel` on the command
   host. This relies on `execute-in-kernel` returning the cell's value, which has been reported but not
   verified for this design. That is acceptable for testing. Confirm it before relying on this path in
   production.
4. **One codec.** The kernel copies stay hand-synced copies of `@a2ui/form` (enriched-input.md,
   Implementation). The tool adds none.

## 16. Decisions and known gaps

Decided:

1. **Runtime.** The browser `pi-coding-agent` package. The Node pi-a2ui route is out of scope.
2. **Input.** Raw A2UI messages only. A field shorthand may come later.
3. **v1 adapter.** `Jupyter.a2uiInput` from the JavaScript kernel, falling back to `display_unavailable`.
4. **Errors.** `isError: true` results with the code in `details`. A cancel is not an error.
5. **Abort.** The tool settles at once. The kernel's per-request `signal` cleans up. Never `interrupt()`.
6. **Modes.** `sync` everywhere. `async` only where the adapter supports it, which means xeus-x, and it
   is the preferred default there.
7. **Async cap.** 16 open async forms per realm (section 8).
8. **Agent label.** The tool adds the `Agent form: ` prefix to every prompt (section 10).
9. **Testing scope.** The missing capability handshake and the unverified cross-kernel path are
   acceptable for testing (below and section 15).

Known gaps (deferred):

- **No capability handshake.** Without the frontend bridge, the request marker appears as a plain stdin
  prompt. The user sees JSON text, and anything they type becomes `reply_invalid`. The tool cannot detect
  this in advance (enriched-input.md, Limitations). This is acceptable for testing.

- **First click lost in DataX.** When another cell above is active, the first click on Submit or Cancel
  can be lost. On mouse-down the running cell becomes active, the DataX cell toolbar pushes its output
  down by about 24 px, and the mouse-up lands off the button. A second click works. This affects any
  button in a cell output, and the fix belongs in the DataX layout
  ([enriched-input.md](../../../../xeus-x/docs/design/display/enriched-input.md), Limitations).
- **Abort dismissal.** The sync frontend has no dismiss message, so an aborted form can stay visible
  (section 8).
- **Lifecycle coverage.** Disconnect, interrupt during a pending request, reconnect, and kernel disposal
  are not fully covered by tests.
- **Reply routing.** The ipywidgets bridge does not compare the parent header with the original
  `input_request`. The JavaScript kernel checks sessions in `kernel.ts` `handleMessage`.
