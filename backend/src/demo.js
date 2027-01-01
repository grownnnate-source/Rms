// Start a disposable classroom shop. Never seed an existing database.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { MongoMemoryServer } from 'mongodb-memory-server-core';

const frontend = new URL('../../frontend/', import.meta.url);
const vitePath = createRequire(new URL('package.json', frontend)).resolve('vite');
const host = '127.0.0.1';
const apiPort = 37182;
const apiUrl = `http://${host}:${apiPort}`;
dotenv.config({ path: '.env.demo.local', quiet: true });
const database = await MongoMemoryServer.create();
Object.assign(process.env, {
  NODE_ENV: 'development',
  MONGO_URI: database.getUri('campus_scoop_demo'),
  JWT_SECRET: randomUUID(),
  RMS_DEMO_PAYMENTS: 'true',
  RMS_HOST: host,
  PORT: String(apiPort),
  VITE_API_URL: apiUrl + '/api',
  VITE_SOCKET_URL: apiUrl,
});

try {
  execFileSync(process.execPath, [fileURLToPath(new URL('config/seed.js', import.meta.url))], { stdio: 'inherit' });
  await import('./server.js');
  const { createServer } = await import(pathToFileURL(vitePath));
  const app = await createServer({
    root: fileURLToPath(frontend),
    server: { host, port: 5180, strictPort: true },
  });
  await app.listen();
  console.log('Classroom demo • temporary data • simulated payments only');
  app.printUrls();
  const stop = async () => {
    await app.close();
    await database.stop();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch (error) {
  await database.stop();
  throw error;
}
