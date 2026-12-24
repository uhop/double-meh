import test from 'tape-six';
import {io, isolated, json, serve, reset} from './helper.js';

const U = 'https://example.com/search';

test('QUERY sends its criteria as a body and returns the decoded answer', async t => {
  let seen;
  serve(request => {
    seen = {method: request.method, body: request.body, url: request.url};
    return json({hits: 2});
  });
  const data = await io.query(U, {q: 'invoices'});
  t.equal(seen.method, 'QUERY', 'the verb reaches the wire');
  t.deepEqual(JSON.parse(seen.body), {q: 'invoices'}, 'the criteria ride in the body');
  t.equal(seen.url, U, 'and not in the query string');
  t.deepEqual(data, {hits: 2}, 'the response decodes as usual');
  await reset();
});

test('QUERY is cached, and the body is part of the identity', async t => {
  let calls = 0;
  serve(request => json({n: ++calls, for: JSON.parse(request.body).q}));

  t.deepEqual(await io.query(U, {q: 'a'}), {n: 1, for: 'a'}, 'first criteria');
  await io.cache.idle();
  t.deepEqual(await io.query(U, {q: 'a'}), {n: 1, for: 'a'}, 'repeat is served from the cache');
  t.equal(calls, 1, 'no second request');

  t.deepEqual(await io.query(U, {q: 'b'}), {n: 2, for: 'b'}, 'other criteria are a miss');
  t.equal(calls, 2, 'and reach the wire');
  await reset();
});

test('concurrent QUERYs collapse per body, not per URL', async t => {
  let calls = 0;
  serve(async request => {
    ++calls;
    const {q} = JSON.parse(request.body);
    return json({q});
  });
  const [a, b, c] = await Promise.all([
    io.query(U, {q: 'a'}),
    io.query(U, {q: 'a'}),
    io.query(U, {q: 'b'})
  ]);
  t.equal(calls, 2, 'two distinct bodies, two requests');
  t.deepEqual([a, b, c], [{q: 'a'}, {q: 'a'}, {q: 'b'}], 'and every caller got its own answer');
  await reset();
});

test('a QUERY whose body cannot be keyed is not shared', async t => {
  const stream = new ReadableStream({
    start(controller) {
      controller.close();
    }
  });
  t.notOk(io.cache.optIn({method: 'QUERY', url: U, data: stream}), 'an unkeyable body is uncached');
  t.notOk(io.track.optIn({method: 'QUERY', url: U, data: stream}), 'and undeduped');
  t.ok(
    io.cache.optIn({method: 'QUERY', url: U, data: stream, variant: 'invoices'}),
    'a variant restores it'
  );
  t.ok(io.cache.optIn({method: 'QUERY', url: U, data: {q: 'a'}}), 'a stable body needs no variant');
  await reset();
});

test('variant disambiguates a hand-over that the body alone cannot', async t => {
  let calls = 0;
  serve(() => json({from: 'network', n: ++calls}));

  io.adopt({method: 'POST', url: U, variant: 'invoices'}, json({for: 'invoices'}));
  io.adopt({method: 'POST', url: U, variant: 'receipts'}, json({for: 'receipts'}));
  await new Promise(resolve => setTimeout(resolve, 20));

  t.deepEqual(
    await io.post({url: U, variant: 'receipts'}, {q: 'receipts'}),
    {for: 'receipts'},
    'each hand-over is reachable'
  );
  t.deepEqual(
    await io.post({url: U, variant: 'invoices'}, {q: 'invoices'}),
    {for: 'invoices'},
    'and they do not collide'
  );
  t.equal(calls, 0, 'neither reached the wire');
  await reset();
});

test('an unsafe verb is still never shared on its own', async t => {
  let calls = 0;
  serve(() => json({n: ++calls}));
  const three = await Promise.all([io.post(U, {q: 1}), io.post(U, {q: 2}), io.post(U, {q: 1})]);
  t.equal(calls, 3, 'three POSTs stay three requests, variant or no variant');
  t.deepEqual(
    three.map(r => r.n),
    [1, 2, 3],
    'each with its own response'
  );
  await reset();
});

test("a QUERY's content type is part of its identity", async t => {
  let calls = 0;
  serve(request => (++calls, json({type: request.headers.get('content-type')})));
  const typed = type => io.query(U, 'name = z', {headers: {'Content-Type': type}});

  const [plain, other] = await Promise.all([typed('text/plain'), typed('application/x-other')]);
  t.equal(calls, 2, 'one body under two types, two requests');
  t.deepEqual([plain, other], [{type: 'text/plain'}, {type: 'application/x-other'}]);
  await io.cache.idle();

  t.deepEqual(await typed('text/csv'), {type: 'text/csv'}, 'a third type is a cache miss');
  t.equal(calls, 3, 'and reaches the wire');
  t.deepEqual(await typed('text/plain'), {type: 'text/plain'}, 'a repeated type is a hit');
  t.equal(calls, 3, 'with no request');
  await reset();
});

test('the request path and io.makeKey agree on a QUERY key', async t => {
  const dm = isolated();
  const keys = [];
  dm.attach({
    name: 'spy',
    priority: 100,
    handle: (_request, ctx, next) => (keys.push(ctx.key), next())
  });
  dm.mock(
    () => true,
    () => json({ok: true})
  );
  const keyOf = async (data, opts) => {
    await dm.query(U, data, {cache: false, ...opts});
    const sent = keys.pop();
    t.equal(dm.makeKey({method: 'QUERY', url: U, data, ...opts}), sent, 'makeKey agrees');
    return sent;
  };

  const bare = await keyOf({q: 'a'});
  t.equal(await keyOf({q: 'a'}, {headers: {'Content-Type': 'application/json'}}), bare, 'JSON');
  const other = await keyOf({q: 'a'}, {headers: {'Content-Type': 'application/x-other'}});
  t.notEqual(other, bare, 'another type is another key');
  t.equal(await keyOf({q: 'a'}, {headers: {'content-type': 'application/x-other'}}), other);
  const headers = new Headers({'Content-Type': 'application/x-other'});
  t.equal(await keyOf({q: 'a'}, {headers}), other, 'a Headers instance');
  t.notEqual(await keyOf({q: 'a'}, {as: 'text'}), bare, '`as` names a type too');
  const text = await keyOf('q = a');
  t.notEqual(await keyOf('q = a', {headers: {'Content-Type': 'text/csv'}}), text, 'a typed string');
});

test('a string QUERY and an object that serializes to it go out as two types, so they share nothing', async t => {
  const types = [];
  serve(request => {
    types.push(request.headers.get('content-type'));
    return json({n: types.length});
  });
  const text = '{"q":"a"}';
  const both = await Promise.all([io.query(U, {q: 'a'}), io.query(U, text)]);
  t.deepEqual(both.map(({n}) => n).sort(), [1, 2], 'each got its own answer');
  t.deepEqual([(await io.query(U, text)).n, types.length], [both[1].n, 2], 'the string is cached');
  const keyOf = (data, more) => io.makeKey({method: 'QUERY', url: U, data, ...more});
  const headers = {'Content-Type': 'text/plain;charset=UTF-8'};
  t.equal(keyOf(text), keyOf(text, {headers}), 'the type fetch gives a string, named or not');
  t.notEqual(keyOf('q=a'), keyOf(new URLSearchParams({q: 'a'})), 'nor a string and a form');
  t.equal(keyOf(5), keyOf('5'), 'a number goes out as its text');
  await reset();
});

test('an untyped structured QUERY keeps the key 1.3.0 stored', t => {
  t.equal(
    io.makeKey({method: 'QUERY', url: 'https://api.example.com/x', data: {q: 'a'}}),
    'QUERY https://api.example.com/x body=1hq304j'
  );
});

test('a typed QUERY hand-over is taken by the call that names the same type', async t => {
  let calls = 0;
  serve(() => (++calls, json({from: 'network'})));
  const headers = {'Content-Type': 'application/x-filter+json'};
  io.adopt({method: 'QUERY', url: U, data: {q: 'h'}, headers}, json({from: 'prelude'}));
  t.deepEqual(await io.query(U, {q: 'h'}, {headers}), {from: 'prelude'}, 'the hand-over answered');
  t.equal(calls, 0, 'nothing reached the wire');
  await reset();
});
