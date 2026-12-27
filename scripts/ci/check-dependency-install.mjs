import { spawnSync } from 'node:child_process';
import { packageScriptCommand } from '../agents/workflow-gate.mjs';

const { command, args } = packageScriptCommand('check:dependency-install');
const result = spawnSync(command, args, { stdio: 'inherit', windowsHide: true });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
