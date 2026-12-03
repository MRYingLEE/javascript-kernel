/**
 * Loads dist/index.js in headless Chrome, in a page (the kernel's iframe
 * mode) and in a module worker (its worker mode), with the Anthropic API
 * mocked by the browser's network layer. Set CHROME_PATH to use a Chrome or
 * Chromium other than /usr/bin/google-chrome.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'http://pi.test';
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'POST, OPTIONS'
};

function sse(events) {
  return events
    .map(data => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');
}

function anthropicStream(blocks) {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg', type: 'message', role: 'assistant', model: 'mock',
        content: [], stop_reason: null, usage
      }
    }
  ];
  blocks.forEach((block, index) => {
    if (block.type === 'text') {
      events.push(
        { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } }
      );
    } else {
      events.push(
        {
          type: 'content_block_start', index,
          content_block: { type: 'tool_use', id: 'toolu_1', name: block.name, input: {} }
        },
        {
          type: 'content_block_delta', index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
        }
      );
    }
    events.push({ type: 'content_block_stop', index });
  });
  const stop = blocks.some(block => block.type === 'tool_use') ? 'tool_use' : 'end_turn';
  events.push(
    { type: 'message_delta', delta: { stop_reason: stop }, usage },
    { type: 'message_stop' }
  );
  return sse(events);
}

const requests = [];

async function route(context) {
  await context.route(`${ORIGIN}/**`, routeRequest => {
    const path = new URL(routeRequest.request().url()).pathname;
    if (path === '/') {
      return routeRequest.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    }
    return routeRequest.fulfill({
      contentType: 'text/javascript',
      body: readFileSync(join(root, path))
    });
  });
  await context.route('https://api.anthropic.com/**', routeRequest => {
    const request = routeRequest.request();
    if (request.method() === 'OPTIONS') {
      return routeRequest.fulfill({ status: 204, headers: CORS });
    }
    const body = request.postDataJSON();
    if (JSON.stringify(body.messages).includes('"slow"')) {
      // Never answers: only abort() can end this request.
      return;
    }
    requests.push(body);
    const last = body.messages.findLast(message => message.role !== 'system');
    const toolResult = Array.isArray(last.content)
      ? last.content.find(part => part.type === 'tool_result')
      : undefined;
    const blocks = toolResult
      ? [{ type: 'text', text: `Tool said ${JSON.stringify(toolResult.content)}` }]
      : body.tools?.some(tool => tool.name === 'a2ui_form')
        ? [{
            type: 'tool_use',
            name: 'a2ui_form',
            input: {
              messages: [{
                version: '1.0',
                createSurface: { surfaceId: 'form', dataModel: { name: '' } }
              }]
            }
          }]
      : body.messages.some(message => message.role === 'assistant')
        ? [{ type: 'text', text: `Seen ${body.messages.length} messages` }]
        : [{ type: 'tool_use', name: 'echo', input: { text: 'hello' } }];
    return routeRequest.fulfill({
      headers: { ...CORS, 'content-type': 'text/event-stream' },
      body: anthropicStream(blocks)
    });
  });
}

const PAGE = `
  const { run, runA2uiForm, runWithoutCredentials } = await import('${ORIGIN}/test/scenario.js');
  return {
    ...(await run()),
    a2uiSubmit: await runA2uiForm('submit'),
    a2uiCancel: await runA2uiForm('cancel'),
    noCredentials: await runWithoutCredentials()
  };
`;

const WORKER = `
  const source = "import { run, runA2uiForm, runWithoutCredentials } from '${ORIGIN}/test/scenario.js';" +
    "(async () => ({ ...(await run()), a2uiSubmit: await runA2uiForm('submit'), " +
    "a2uiCancel: await runA2uiForm('cancel'), noCredentials: await runWithoutCredentials() }))()" +
    ".then(r => postMessage({ r }), e => postMessage({ e: String(e?.stack ?? e) }));";
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  const worker = new Worker(url, { type: 'module' });
  const message = await new Promise((resolve, reject) => {
    worker.onmessage = event => resolve(event.data);
    worker.onerror = event => reject(new Error(event.message));
  });
  if (message.e) throw new Error(message.e);
  return message.r;
`;

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome'
});
let failed = false;
try {
  for (const [mode, body] of [['iframe/page', PAGE], ['worker', WORKER]]) {
    requests.length = 0;
    const context = await browser.newContext();
    await route(context);
    const page = await context.newPage();
    const errors = [];
    page.on('console', message => message.type() === 'error' && errors.push(message.text()));
    await page.goto(`${ORIGIN}/`);
    try {
      const result = await page.evaluate(`(async () => { ${body} })()`);
      const checks = {
        'only custom tools': JSON.stringify(result.activeTools) === '["echo"]',
        'tool ran': result.toolEnded && result.first.includes('echo:hello'),
        'context kept': /^Seen \d+ messages$/.test(result.second) &&
          requests.some(request =>
            request.messages.some(message => JSON.stringify(message).includes('echo:hello'))),
        'agent_settled seen': result.settled,
        'abort stops a hanging request': result.abortMs < 3000 && result.lastStopReason === 'aborted',
        'missing credentials are visible':
          result.noCredentials.outcome.startsWith('rejected') &&
          Boolean(result.noCredentials.modelFallbackMessage),
        'A2UI form submit reaches the model':
          result.a2uiSubmit.includes('Ada') && result.a2uiSubmit.includes('submit'),
        'A2UI form cancel is normal':
          result.a2uiCancel.includes('cancelled the form'),
        // Pi adds a deferred placeholder that the model can never call.
        'only echo sent to provider':
          requests[0].tools.filter(tool => !tool.defer_loading).map(tool => tool.name).join() === 'echo'
      };
      console.log(`\n[${mode}]`, JSON.stringify(result));
      for (const [name, ok] of Object.entries(checks)) {
        console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}`);
        failed ||= !ok;
      }
    } catch (error) {
      failed = true;
      console.log(`\n[${mode}] FAIL ${error.message}`);
      errors.forEach(error => console.log('  console:', error));
    }
    await context.close();
  }
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
