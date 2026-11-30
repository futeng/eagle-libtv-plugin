import { parsePrompt, dumpPrompt } from './prompt-schema.js';

const operations = { parseYaml: parsePrompt, dumpYaml: dumpPrompt, parseJson: JSON.parse };

function processRequest({ id, operation, value }) {
  try {
    const result = operations[operation](value);
    return { id, result };
  } catch (error) { return { id, error: error.message }; }
}
if (typeof self === 'undefined') {
  const { parentPort } = await import('node:worker_threads');
  parentPort.on('message', data => parentPort.postMessage(processRequest(data)));
} else self.onmessage = event => self.postMessage(processRequest(event.data));
