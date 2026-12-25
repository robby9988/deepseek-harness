// One native call per owned process. The test parent enforces a hard deadline outside this event loop.
import { createRequire } from 'node:module';

function reply(message) {
  process.send(message, error => {
    if (error) process.exitCode = 1;
    process.disconnect();
  });
}

process.once('message', request => {
  process.send({ phase: 'started' }, error => {
    if (error) { process.exitCode = 1; process.disconnect(); return; }
    try {
      if (request.operation === 'fixture-stall') {
        // Negative control: only the parent process can interrupt a synchronous native-style stall.
        for (;;) {}
      }
      const api = createRequire(import.meta.url)(process.argv[2]);
      switch (request.operation) {
        case 'captureSupported': reply({ phase: 'result', value: api.captureSupported() }); break;
        case 'captureWindow': reply({ phase: 'result', value: api.captureWindow(request.args) }); break;
        case 'captureBurst': reply({ phase: 'result', value: api.captureBurst(request.args) }); break;
        default: throw new Error('Unsupported capture test operation.');
      }
    } catch (error) {
      reply({ phase: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  });
});
