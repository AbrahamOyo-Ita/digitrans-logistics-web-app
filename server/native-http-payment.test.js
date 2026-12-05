import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {parseRequestBody} from './native-http.js';

test('webhook parser preserves raw bytes before touching a platform body getter',async()=>{
  const raw=Buffer.from('{ "event" : "charge.success" }');
  const request=Readable.from([raw]);
  request.method='POST';
  request.path='/api/payments/paystack/webhook';
  request.headers={'content-type':'application/json'};
  Object.defineProperty(request,'body',{
    configurable:true,
    get(){throw new Error('Platform JSON parser was accessed before signature verification');},
  });
  assert.deepEqual(await parseRequestBody(request),raw);
  assert.equal(request.rawBody.toString(),raw.toString());
});
