import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {rateLimitKey} from './distributed-rate-limit.js';

test('rate limit keys are namespaced so limiters never share a counter',()=>{
  assert.notEqual(rateLimitKey('public-tracking','203.0.113.9'),rateLimitKey('public-contact','203.0.113.9'));
  assert.equal(rateLimitKey('payment-start','203.0.113.9'),rateLimitKey('payment-start','203.0.113.9'));
  assert.match(rateLimitKey('auth','x'),/^[a-f0-9]{64}$/);
});

test('every production limiter declares a unique name',()=>{
  const source=fs.readFileSync(new URL('./vercel-app.js',import.meta.url),'utf8');
  const calls=source.match(/distributedRateLimit\(\{[^}]*/g)||[];
  const names=calls.map(call=>/name:"([^"]+)"/.exec(call)?.[1]);
  assert.ok(calls.length>=10);
  assert.ok(names.every(Boolean),'a limiter is missing a name');
  assert.equal(new Set(names).size,names.length,'limiter names must be unique');
});
