const { parentPort, workerData } = require('node:worker_threads');
const { extractChunks } = require('../documents');

extractChunks(workerData.filename, Buffer.from(workerData.buffer)).then(
  (chunks) => parentPort.postMessage(chunks),
  () => parentPort.postMessage(null)
);
