import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

function localDocker(...args) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  }).trim();
}

// Never attach to a developer's compose services, even when they are healthy.
export async function withStorage(run, docker = localDocker) {
  const owned = [];
  function start(image, port, ...options) {
    const id = docker('run', '--rm', '-d', '-p', '127.0.0.1::' + port, ...options, image);
    if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Unexpected container identity');
    owned.push(id);
    const address = docker('port', id, port);
    if (!/^127\.0\.0\.1:\d+$/.test(address)) throw Error('Unsafe port mapping');
    return address;
  }
  try {
    const password = randomBytes(24).toString('hex');
    const pg = start(
      'postgres:16-alpine',
      '5432',
      '--tmpfs',
      '/var/lib/postgresql/data',
      '-e',
      'POSTGRES_DB=quality032',
      '-e',
      'POSTGRES_PASSWORD=' + password,
    );
    const redis = start('redis:7-alpine', '6379');
    const until = Date.now() + 180000;
    for (;;) {
      try {
        docker(
          'exec',
          owned[0],
          'pg_isready',
          '-h',
          '127.0.0.1',
          '-U',
          'postgres',
          '-d',
          'quality032',
        );
        if (docker('exec', owned[1], 'redis-cli', 'ping') !== 'PONG')
          throw Error('Redis not ready');
        break;
      } catch (cause) {
        if (Date.now() >= until) throw Error('Storage did not become ready', { cause });
        await delay(500);
      }
    }
    return await run({
      DATABASE_URL: 'postgresql://postgres:' + password + '@' + pg + '/quality032',
      REDIS_URL: 'redis://' + redis + '/1',
    });
  } finally {
    const failures = [];
    for (const id of owned.reverse()) {
      try {
        docker('stop', '--time', '5', id);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Storage cleanup failed');
  }
}
