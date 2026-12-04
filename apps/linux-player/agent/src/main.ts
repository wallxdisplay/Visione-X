/** Entry point: `node agent.cjs` (systemd service wallx-player-agent). */
import { Agent } from './agent';
import { loadConfig } from './config';
import { createLocalServer } from './server';

const config = loadConfig();
const agent = new Agent(config);
const server = createLocalServer(agent);

server.listen(config.port, '127.0.0.1', () => {
  console.log(`WallX Play agent ${config.appVersion} on http://127.0.0.1:${config.port} (API ${config.apiBase}, data ${config.dataDir})`);
  agent.start();
});

const shutdown = () => {
  agent.stop();
  server.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
