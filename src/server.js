import { createApp, readConfig } from './app.js';

try {
  const config = readConfig();
  const app = createApp(config);
  app.server.listen(config.port, config.host, () => {
    console.info(`Figma webhook receiver listening on port ${config.port}`);
    void app.drain();
  });
  let shuttingDown = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await app.close();
  });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
