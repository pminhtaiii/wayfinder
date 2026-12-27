import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('new work routes through the repository ticket graph even with GitHub issues', () => {
  const guide = readFileSync(new URL('../../.agents/skills/ask-matt/SKILL.md', import.meta.url), 'utf8');
  const flow = guide.split('## The main flow')[1].split('\n## ')[0];
  assert.match(flow, /\/to-spec.*\/to-tickets.*specs\/<feature>\/tickets\/.*\/implement-spec/s);
  assert.doesNotMatch(guide, /\.scratch\/<feature>\/issues|\/implement\x60/);
});
