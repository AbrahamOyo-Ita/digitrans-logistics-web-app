import test from 'node:test';
import assert from 'node:assert/strict';
import {formatKobo,koboToNaira,nairaToKobo} from '../shared/money.js';

test('money boundaries store integer Kobo and display Naira without floating-point drift',()=>{
  assert.equal(nairaToKobo(1000),100000);
  assert.equal(nairaToKobo('19.99'),1999);
  assert.equal(nairaToKobo(0,{allowZero:true}),0);
  assert.equal(koboToNaira(1999),19.99);
  assert.match(formatKobo(100000),/₦1,000/);
  assert.throws(()=>nairaToKobo(Number.NaN),/finite/);
  assert.throws(()=>nairaToKobo(-1),/supported range/);
});
