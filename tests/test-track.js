import test from 'tape-six';
import {io, isolated, json, serve, reset} from './helper.js';
import {normalizeTarget as normalizeTargetFor} from '../src/key.js';

test('track dedupes concurrent identical GETs', async t => {
  let calls = 0;
  serve(() => json({n: ++calls}));
  const [a, b] = await Promise.all([
    io.get('https://example.com/dup'),
    io.get('https://example.com/dup')
  ]);
  t.equal(calls, 1, 'transport called once for two concurrent gets');
  t.deepEqual(a, {n: 1}, 'first caller gets data');
  t.deepEqual(b, {n: 1}, 'second caller shares the same response');
  await reset();
});

test('concurrent full gets share one decoded envelope (not cloned + reparsed)', async t => {
  let calls = 0;
  serve(() => json({v: ++calls}));
  const [a, b] = await Promise.all([
    io.full.get('https://example.com/shared'),
    io.full.get('https://example.com/shared')
  ]);
  t.equal(calls, 1, 'one network call');
  t.equal(a, b, 'same envelope object — decoded once at the run level');
  await reset();
});

test('streaming requests are not deduped', async t => {
  let calls = 0;
  serve(() => json({v: ++calls}));
  await Promise.all([
    io.full.get('https://example.com/stream', null, {stream: true}),
    io.full.get('https://example.com/stream', null, {stream: true})
  ]);
  t.equal(calls, 2, 'each streaming caller gets its own response');
  await reset();
});

test('track does not dedupe different keys', async t => {
  let calls = 0;
  serve(() => json({n: ++calls}));
  await Promise.all([io.get('https://example.com/a'), io.get('https://example.com/b')]);
  t.equal(calls, 2, 'distinct urls each hit the transport');
  await reset();
});

test('adopt: a later get adopts an externally issued response', async t => {
  let calls = 0;
  serve(() => json({from: 'network', n: ++calls}));
  io.adopt('https://example.com/me', json({from: 'prelude'}));
  const data = await io.get('https://example.com/me');
  t.equal(calls, 0, 'transport not called — the adopted response was used');
  t.deepEqual(data, {from: 'prelude'}, 'the get resolves to the adopted body');
  await reset();
});

test('track passes non-GET through to the transport', async t => {
  let method;
  serve(request => {
    method = request.method;
    return json({ok: true});
  });
  await io.post('https://example.com/things', {a: 1});
  t.equal(method, 'POST', 'POST is not deduped');
  await reset();
});

test('track is GET-only: track:true does not dedupe POSTs', async t => {
  let calls = 0;
  serve(() => json({n: ++calls}));
  await Promise.all([
    io.post('https://example.com/p', {a: 1}, {track: true}),
    io.post('https://example.com/p', {a: 2}, {track: true})
  ]);
  t.equal(calls, 2, 'each POST hits the transport');
  await reset();
});

test("track: 'wait' on a non-GET throws", async t => {
  try {
    await io.post('https://example.com/w', null, {track: 'wait'});
    t.fail('expected a throw');
  } catch (error) {
    t.ok(error instanceof TypeError, 'TypeError for a non-trackable wait');
  }
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('the leader’s abort detaches only the leader; a follower survives', async t => {
  let calls = 0;
  serve(async () => {
    ++calls;
    await sleep(30);
    return json({ok: true});
  });
  const leader = new AbortController();
  const a = io.get('https://example.com/refcount1', null, {signal: leader.signal});
  const b = io.get('https://example.com/refcount1');
  await sleep(5);
  leader.abort();
  const [ra, rb] = await Promise.allSettled([a, b]);
  t.equal(ra.status, 'rejected', 'the aborting caller rejects');
  t.equal(rb.status, 'fulfilled', 'the follower still gets the response');
  t.deepEqual(rb.value, {ok: true}, 'with the real body');
  t.equal(calls, 1, 'one deduped request served the survivor');
  await reset();
});

test('the wire aborts only when the last waiter leaves', async t => {
  let seen;
  serve(async request => {
    seen = request;
    await sleep(30);
    return json({ok: true});
  });
  const one = new AbortController();
  const two = new AbortController();
  const a = io.get('https://example.com/refcount2', null, {signal: one.signal});
  const b = io.get('https://example.com/refcount2', null, {signal: two.signal});
  await sleep(5);
  one.abort();
  t.notOk(seen.signal.aborted, 'the wire survives the first abort');
  two.abort();
  const [ra, rb] = await Promise.allSettled([a, b]);
  t.equal(ra.status, 'rejected', 'first caller rejected');
  t.equal(rb.status, 'rejected', 'second caller rejected');
  t.ok(seen.signal.aborted, 'the wire aborted when the last waiter left');
  await reset();
});

test('a follower’s abort never touches the leader', async t => {
  let seen;
  serve(async request => {
    seen = request;
    await sleep(30);
    return json({ok: true});
  });
  const follower = new AbortController();
  const a = io.get('https://example.com/refcount3');
  const b = io.get('https://example.com/refcount3', null, {signal: follower.signal});
  await sleep(5);
  follower.abort();
  const [ra, rb] = await Promise.allSettled([a, b]);
  t.equal(ra.status, 'fulfilled', 'the leader completes');
  t.equal(rb.status, 'rejected', 'the aborting follower rejects');
  t.notOk(seen.signal.aborted, 'the wire was never aborted');
  await reset();
});

test('fly holds the key: no request fires, and a later adopt delivers it', async t => {
  let calls = 0;
  serve(() => json({from: 'network', n: ++calls}));
  const url = 'https://example.com/fly-holds';
  io.track.fly(url);
  setTimeout(() => io.adopt(url, json({from: 'elsewhere'})), 5);
  const [a, b] = await Promise.all([io.get(url), io.get(url)]);
  t.equal(calls, 0, 'fly suppressed the request: the response came from elsewhere');
  t.deepEqual(a, {from: 'elsewhere'}, 'the first waiter got the adopted response');
  t.deepEqual(b, {from: 'elsewhere'}, 'the second waiter shared it');
  await reset();
});

test('an adopted key is honored whatever the verb', async t => {
  let calls = 0;
  serve(() => json({from: 'network', n: ++calls}));
  const url = 'https://example.com/verb-put';
  io.adopt({method: 'PUT', url}, json({from: 'prelude'}));
  const data = await io.put({url}, {layout: 'compact'});
  t.equal(calls, 0, 'the PUT resolved from the hand-over');
  t.deepEqual(data, {from: 'prelude'}, 'the adopted body came through');
  await reset();
});

test('a reserved POST waits for its delivery instead of requesting', async t => {
  let calls = 0;
  serve(() => json({from: 'network', n: ++calls}));
  const url = 'https://example.com/verb-post';
  io.track.fly({method: 'POST', url});
  setTimeout(() => io.adopt({method: 'POST', url}, json({from: 'elsewhere'})), 5);
  const data = await io.post({url}, {x: 1});
  t.equal(calls, 0, 'no request fired for the reserved key');
  t.deepEqual(data, {from: 'elsewhere'}, 'the late delivery resolved the POST');
  await reset();
});

test('an unreserved non-GET is never shared', async t => {
  let calls = 0;
  serve(() => json({n: ++calls}));
  const url = 'https://example.com/verb-unreserved';
  const [a, b] = await Promise.all([io.post({url}, {x: 1}), io.post({url}, {x: 2})]);
  t.equal(calls, 2, 'two concurrent POSTs stay two requests');
  t.deepEqual([a, b], [{n: 1}, {n: 2}], 'each caller got its own response');
  await reset();
});

test('a hand-over is consumed once, and the method is part of the key', async t => {
  let calls = 0;
  serve(() => json({from: 'network', n: ++calls}));
  const once = 'https://example.com/verb-once';
  io.adopt({method: 'PUT', url: once}, json({from: 'prelude'}));
  t.deepEqual(await io.put({url: once}, {x: 1}), {from: 'prelude'}, 'the first call is adopted');
  t.deepEqual(await io.put({url: once}, {x: 2}), {from: 'network', n: 1}, 'the second requests');

  const cross = 'https://example.com/verb-cross';
  io.adopt(cross, json({from: 'get-prelude'}));
  t.deepEqual(
    await io.put({url: cross}, {x: 1}),
    {from: 'network', n: 2},
    'a GET key is not a PUT key'
  );
  await reset();
});

test('a non-GET hand-over is held for an application that has not loaded yet', async t => {
  let calls = 0;
  serve(() => json({from: 'network', n: ++calls}));
  const url = 'https://example.com/held-post';
  io.adopt({method: 'POST', url}, json({from: 'prelude'}));
  await new Promise(resolve => setTimeout(resolve, 30)); // the response lands with no receiver
  t.deepEqual(await io.post({url}, {q: 1}), {from: 'prelude'}, 'the late caller got it');
  t.equal(calls, 0, 'no request fired');
  t.deepEqual(await io.post({url}, {q: 2}), {from: 'network', n: 1}, 'and it is gone after one');
  await reset();
});

test('a held hand-over expires', async t => {
  let calls = 0;
  serve(() => json({from: 'network', n: ++calls}));
  const saved = io.track.retainMs;
  io.track.retainMs = 10;
  const url = 'https://example.com/held-expires';
  io.adopt({method: 'POST', url}, json({from: 'prelude'}));
  await new Promise(resolve => setTimeout(resolve, 40));
  t.deepEqual(await io.post({url}, {q: 1}), {from: 'network', n: 1}, 'a stale hold is not served');
  io.track.retainMs = saved;
  await reset();
});

test('a GET hand-over is not held: the cache is its durable copy', async t => {
  serve(() => json({from: 'network'}));
  const url = 'https://example.com/held-get';
  io.adopt(url, json({from: 'prelude'}));
  await io.cache.idle();
  await new Promise(resolve => setTimeout(resolve, 10));
  t.notOk(io.track.deferred[io.makeKey({url})], 'the in-flight table is clean');
  t.deepEqual(await io.get(url), {from: 'prelude'}, 'and the cache still serves it');
  await reset();
});

test('a Request is a first-class target, and so is a URL', async t => {
  let calls = 0;
  serve(() => json({from: 'network', n: ++calls}));

  const post = 'https://example.com/target-request';
  const request = new Request(post, {method: 'POST', body: JSON.stringify({q: 1})});
  io.adopt(request, json({from: 'prelude'}));
  t.deepEqual(await io.post({url: post}, {q: 1}), {from: 'prelude'}, 'a Request target matches');

  const withAccept = new Request('https://example.com/t-key?b=2&a=1', {
    method: 'PUT',
    headers: {Accept: 'application/vnd.api+json'}
  });
  t.equal(
    io.makeKey(withAccept),
    io.makeKey({
      method: 'PUT',
      url: 'https://example.com/t-key?b=2&a=1',
      accept: 'application/vnd.api+json'
    }),
    'a Request keys exactly as the object form'
  );

  const viaUrl = 'https://example.com/target-url';
  io.adopt(new URL(viaUrl), json({from: 'prelude'}));
  t.deepEqual(await io.get(viaUrl), {from: 'prelude'}, 'a URL target matches');
  await reset();
});

test('a Request never contributes its own options: cache is not one of ours', async t => {
  const saved = io.cache.theDefault;
  io.cache.theDefault = () => false;
  const url = 'https://example.com/target-cache';
  t.notOk(io.cache.optIn({url}), 'the object form opts out');
  t.notOk(
    io.cache.optIn(normalizeTargetFor(new Request(url))),
    "a Request's own `cache` does not read as an opt-in"
  );
  t.notOk(
    io.cache.optIn(normalizeTargetFor(new Request(url, {cache: 'no-store'}))),
    'not even when the page asked for no-store'
  );
  io.cache.theDefault = saved;
  await reset();
});

test('a GET hand-over is held when the cache cannot keep it', async t => {
  let calls = 0;
  serve(() => json({from: 'network', n: ++calls}));
  io.cache.detach();
  const url = 'https://example.com/held-get-nocache';
  io.adopt(url, json({from: 'prelude'}));
  await new Promise(resolve => setTimeout(resolve, 30)); // lands with no receiver, no cache
  t.deepEqual(await io.get(url), {from: 'prelude'}, 'the hold covered for the cache');
  t.equal(calls, 0, 'no request fired');
  io.cache.attach();
  await reset();
});

test('holding is keyed, and ordinary traffic is never shared', async t => {
  let calls = 0;
  serve(() => json({from: 'network', n: ++calls}));

  const open = 'https://example.com/held-overlap';
  const three = await Promise.all([
    io.post({url: open}, {x: 1}),
    io.post({url: open}, {x: 2}),
    io.post({url: open}, {x: 3})
  ]);
  t.equal(calls, 3, 'three overlapping POSTs stay three requests');
  t.deepEqual(
    three.map(r => r.n),
    [1, 2, 3],
    'each caller got its own response'
  );

  // a handed-over key is body-blind: the first matching call takes it, whatever it was sending
  calls = 0;
  const handed = 'https://example.com/held-payload';
  io.adopt({method: 'POST', url: handed}, json({from: 'prelude'}));
  await new Promise(resolve => setTimeout(resolve, 20));
  t.deepEqual(await io.post({url: handed}, {x: 999}), {from: 'prelude'}, 'the hold is taken');
  t.deepEqual(await io.post({url: handed}, {x: 998}), {from: 'network', n: 1}, 'then released');
  await reset();
});

/** An instance whose network is a mock counting its calls, with a service that sends a 503 again. */
const pipelined = () => {
  const dm = isolated();
  const sent = [];
  dm.mock(
    () => true,
    request => {
      sent.push([request.method, request.headers.get('authorization')]);
      return json({from: 'network'});
    }
  );
  dm.attach({
    name: 'again',
    priority: 60,
    handle: async (_request, _ctx, next) => {
      const response = await next();
      return response.status === 503 ? next() : response;
    }
  });
  return {dm, sent};
};

test('adopt runs the request inspectors on the handed-over request', async t => {
  const {dm, sent} = pipelined();
  dm.inspect.request(request => void request.headers.set('Authorization', 'Bearer k'));
  const url = 'https://example.com/adopt-inspected';
  dm.adopt(url, json({from: 'prelude'}, {status: 503}));
  t.deepEqual(await dm.get(url), {from: 'network'}, 'sent again with what the inspector set');
  t.deepEqual(sent, [['GET', 'Bearer k']]);
});

test('adopt runs the services: one that sends again reaches the network', async t => {
  const {dm, sent} = pipelined();
  const url = 'https://example.com/adopt-again';
  dm.adopt(url, json({from: 'prelude'}, {status: 503}));
  t.deepEqual(await dm.get(url), {from: 'network'}, "the service's second attempt answered");
  t.equal(sent.length, 1, 'one request after the hand-over');
});

test('adopt over a fresh cache entry: the hand-over answers and replaces it', async t => {
  const {dm, sent} = pipelined();
  const url = 'https://example.com/adopt-fresh';
  t.deepEqual(await dm.get(url), {from: 'network'}, 'cached');
  dm.adopt(url, json({from: 'prelude'}));
  await dm.cache.idle();
  t.deepEqual(await dm.get(url), {from: 'prelude'}, 'the cache now holds the hand-over');
  t.equal(sent.length, 1, 'nothing sent for the hand-over');
});

test('a failed hand-over is never stored', async t => {
  const dm = isolated();
  let sent = 0;
  dm.mock(
    () => true,
    () => (++sent, json({from: 'network'}))
  );
  const url = 'https://example.com/adopt-failed';
  dm.adopt(url, json({error: 'busy'}, {status: 503}));
  await t.rejects(dm.get(url), dm.BadStatus, 'the waiter gets the refusal');
  await dm.cache.idle();
  t.deepEqual(await dm.get(url), {from: 'network'}, 'the next read goes to the network');
  t.equal(sent, 1);
});

test('a hand-over on an instance with no transport: a second attempt is refused as any call is', async t => {
  const {dm} = pipelined();
  dm.mock.clear();
  dm.defaultTransport = null;
  dm.transports = {};
  const url = 'https://example.com/adopt-no-transport';
  dm.adopt(url, json({error: 'busy'}, {status: 503}));
  await t.rejects(
    dm.get(url),
    e => e instanceof dm.FailedIO && e.message === 'No transport configured'
  );
});

/** An instance with its own cache and window, a counting mock network, and a cache that is off if asked. */
const handedTo = ({retainMs = 60000, cache = true} = {}) => {
  const dm = isolated();
  if (!cache) dm.cache.detach();
  dm.track.retainMs = retainMs;
  const sent = [];
  dm.mock(
    () => true,
    request => {
      sent.push(request.body ?? request.method);
      return json({from: 'network', n: sent.length});
    }
  );
  return {dm, sent};
};

const later = (ms, value) => new Promise(resolve => setTimeout(() => resolve(value), ms));

test('untaken: a hand-over is listed until a call takes it, whether the cache or memory keeps it', async t => {
  for (const cache of [true, false]) {
    const {dm, sent} = handedTo({cache});
    const kept = cache ? 'cached' : 'held';
    const get = 'https://example.com/untaken-get';
    const post = {method: 'POST', url: 'https://example.com/untaken-post'};
    t.deepEqual(dm.track.untaken(), [], 'none at first');
    dm.adopt(get, json({from: 'head'}));
    dm.adopt(post, json({from: 'head'}));
    const keys = [dm.makeKey({url: get}), dm.makeKey(post)];
    t.deepEqual(dm.track.untaken().sort(), keys, kept + ': on the way');
    await later(10);
    t.deepEqual(dm.track.untaken().sort(), keys, kept + ': landed');
    t.deepEqual(await dm.get(get), {from: 'head'});
    t.deepEqual(dm.track.untaken(), [keys[1]], kept + ': the GET is taken');
    t.deepEqual(await dm.post({url: post.url}, {q: 1}), {from: 'head'});
    t.deepEqual(dm.track.untaken(), [], kept + ': the POST is taken');
    t.equal(sent.length, 0, 'nothing went to the network');
  }
});

test('untaken: a reserved key is listed until a call joins it, and an ordinary call never is', async t => {
  const {dm} = handedTo();
  const url = 'https://example.com/untaken-fly';
  dm.track.fly(url);
  t.deepEqual(dm.track.untaken(), [dm.makeKey({url})], 'reserved');
  const waiting = dm.get(url);
  await later(0);
  t.deepEqual(dm.track.untaken(), [], 'a call waits for it');
  dm.adopt(url, json({from: 'head'}));
  t.deepEqual(dm.track.untaken(), [], 'so its answer is spoken for');
  t.deepEqual(await waiting, {from: 'head'});
  const plain = dm.get('https://example.com/untaken-plain');
  await later(0);
  t.deepEqual(dm.track.untaken(), [], 'a call of its own is no hand-over');
  await plain;
});

test('untaken: a call that cannot take a hand-over leaves it listed', async t => {
  const {dm} = handedTo();
  const url = 'https://example.com/untaken-decode';
  dm.adopt(url, json({from: 'head'}));
  await later(10);
  await dm.get(url, null, {decode: 'text'});
  await dm.get(url, null, {track: false});
  await (await dm.stream.get(url)).cancel();
  t.deepEqual(dm.track.untaken(), [dm.makeKey({url})]);
  await dm.get(url);
  t.deepEqual(dm.track.untaken(), []);
});

test('untaken: a hand-over leaves the list retainMs after its answer lands', async t => {
  for (const cache of [true, false]) {
    const {dm} = handedTo({cache, retainMs: 20});
    const url = 'https://example.com/untaken-window';
    const source = Promise.withResolvers();
    dm.adopt(url, source.promise);
    await later(30);
    t.deepEqual(dm.track.untaken(), [dm.makeKey({url})], 'still on the way past retainMs');
    source.resolve(json({from: 'head'}));
    await later(60);
    t.deepEqual(dm.track.untaken(), [], 'gone');
  }
});

test('a call that waits on a reserved key gets an answer that comes past retainMs', async t => {
  for (const [cache, method] of [
    [false, 'GET'],
    [true, 'POST']
  ]) {
    const {dm, sent} = handedTo({cache, retainMs: 5});
    const target = {method, url: 'https://example.com/slow-reserved'};
    dm.track.fly(target);
    const waiting = dm.run(target).then(envelope => envelope.data);
    await later(30);
    dm.adopt(target, json({from: 'head'}));
    const answer = await Promise.race([waiting, later(500, 'still pending')]);
    t.deepEqual(answer, {from: 'head'}, method);
    t.equal(sent.length, 0, 'no request of its own');
  }
});

test('a call joins a hand-over still on the way, however long it takes', async t => {
  for (const retainMs of [5, 0]) {
    const {dm, sent} = handedTo({retainMs});
    const target = {method: 'POST', url: 'https://example.com/slow-adopted'};
    const source = Promise.withResolvers();
    dm.adopt(target, source.promise);
    await later(20);
    const joined = dm.run(target);
    await later(0);
    source.resolve(json({from: 'head'}));
    t.deepEqual((await joined).data, {from: 'head'}, 'retainMs ' + retainMs);
    t.equal(sent.length, 0, 'the request is not sent twice');
  }
});

test('retainMs 0 holds nothing once the answer lands', async t => {
  const {dm} = handedTo({retainMs: 0});
  const target = {method: 'POST', url: 'https://example.com/hold-off'};
  dm.adopt(target, json({from: 'head'}));
  await later(10);
  t.deepEqual((await dm.run(target)).data, {from: 'network', n: 1});
});

test('POSTs that overlap after a hold expired stay separate requests', async t => {
  const {dm, sent} = handedTo({retainMs: 5});
  const url = 'https://example.com/expired-overlap';
  dm.adopt({method: 'POST', url}, json({from: 'head'}));
  await later(30);
  t.equal(dm.track.isFlying({method: 'POST', url}), undefined, 'the hold is over');
  await Promise.all([dm.post({url}, {x: 1}), dm.post({url}, {x: 2})]);
  t.deepEqual(sent.sort(), ['{"x":1}', '{"x":2}'], 'both writes went out');
});

test('an expired hold is released by the next hand-over, though nobody asks for its key', async t => {
  const {dm} = handedTo({retainMs: 5});
  const post = name => ({method: 'POST', url: 'https://example.com/released-' + name});
  for (let i = 0; i < 50; ++i) dm.adopt(post(i), json({i}));
  await later(30);
  dm.adopt(post('last'), json({}));
  t.deepEqual(Object.keys(dm.track.deferred), [dm.makeKey(post('last'))]);
});

test('a second hand-over of a key replaces the answer still held', async t => {
  const {dm, sent} = handedTo();
  const target = {method: 'POST', url: 'https://example.com/handed-twice'};
  dm.adopt(target, json({from: 'first'}));
  await later(10);
  dm.adopt(target, json({from: 'second'}));
  t.deepEqual((await dm.run(target)).data, {from: 'second'});
  t.equal(sent.length, 0, 'nothing went to the network');
});

test('fly on a key already handed over keeps the hand-over', async t => {
  const target = {method: 'POST', url: 'https://example.com/fly-after'};
  const holding = handedTo();
  holding.dm.adopt(target, json({from: 'held'}));
  await later(5);
  holding.dm.track.fly(target);
  t.deepEqual((await holding.dm.run(target)).data, {from: 'held'}, 'one whose answer is held');
  const slow = handedTo({retainMs: 5});
  const source = Promise.withResolvers();
  slow.dm.adopt(target, source.promise);
  slow.dm.track.fly(target);
  await later(20);
  const joined = slow.dm.run(target);
  await later(0);
  source.resolve(json({from: 'slow'}));
  t.deepEqual((await joined).data, {from: 'slow'}, 'one on its way past retainMs');
  t.equal(holding.sent.length + slow.sent.length, 0, 'nothing went to the network');
});

test('untaken: a reservation that nothing comes for leaves the list after retainMs', async t => {
  const {dm, sent} = handedTo({retainMs: 50});
  const target = {method: 'POST', url: 'https://example.com/lost'};
  dm.track.fly(target);
  t.deepEqual(dm.track.untaken(), [dm.makeKey(target)]);
  await later(80);
  t.deepEqual(dm.track.untaken(), []);
  t.deepEqual((await dm.run(target)).data, {from: 'network', n: 1}, 'so a call sends its own');
  t.equal(sent.length, 1);
});

const answerOf = (dm, target, options) =>
  Promise.race([
    dm.run({...target, ...options}).then(
      envelope => envelope.data,
      error => error
    ),
    later(500, 'still pending')
  ]);

test('a reserved key that nobody adopts is asked for by the first call past retainMs, for every waiter', async t => {
  for (const [cache, method] of [
    [true, 'GET'],
    [false, 'GET'],
    [true, 'POST']
  ]) {
    const {dm, sent} = handedTo({cache, retainMs: 30});
    const target = {method, url: 'https://example.com/lost-reserved'};
    dm.track.fly(target);
    const early = answerOf(dm, target);
    await later(60);
    const answers = await Promise.all([answerOf(dm, target), early]);
    const network = {from: 'network', n: 1};
    t.deepEqual(answers, [network, network], method + ', cache ' + cache);
    t.equal(sent.length, 1, 'one request');
  }
});

test('a late request for a reserved key outlives the waiters that left before it', async t => {
  const {dm} = handedTo({retainMs: 100});
  const target = {url: 'https://example.com/lost-left'};
  const controller = new AbortController();
  dm.track.fly(target);
  const left = answerOf(dm, target, {signal: controller.signal});
  await later(5);
  controller.abort();
  t.equal((await left).name, 'AbortError', 'the waiter left');
  const stayed = answerOf(dm, target);
  await later(120);
  t.deepEqual(await answerOf(dm, target), {from: 'network', n: 1});
  t.deepEqual(await stayed, {from: 'network', n: 1}, 'one that stayed');
});

test('POSTs that overlap past a lost reservation stay separate requests', async t => {
  const {dm, sent} = handedTo({retainMs: 30});
  const url = 'https://example.com/lost-overlap';
  dm.track.fly({method: 'POST', url});
  const early = answerOf(dm, {method: 'POST', url});
  await later(60);
  const write = x => answerOf(dm, {method: 'POST', url, data: {x}});
  await Promise.all([early, write(1), write(2)]);
  t.deepEqual(sent.sort(), ['{"x":1}', '{"x":2}'], 'both writes went out');
});

test('a call that only waits leaves a lost key to a call that sends', async t => {
  const {dm, sent} = handedTo({retainMs: 30});
  const target = {method: 'POST', url: 'https://example.com/lost-wait'};
  dm.track.fly(target);
  const early = answerOf(dm, target);
  await later(60);
  const waiting = answerOf(dm, target, {track: 'wait'});
  t.equal(sent.length, 0, 'it sends nothing');
  const network = {from: 'network', n: 1};
  t.deepEqual(await Promise.all([answerOf(dm, target), early, waiting]), [
    network,
    network,
    network
  ]);
});

test('a key adopted in time never lapses', async t => {
  for (const method of ['GET', 'POST']) {
    const {dm, sent} = handedTo({retainMs: 10});
    const target = {method, url: 'https://example.com/slow-taken'};
    dm.track.fly(target);
    const source = Promise.withResolvers();
    dm.adopt(target, source.promise);
    const early = answerOf(dm, target);
    await later(40);
    const late = answerOf(dm, target);
    await later(0);
    source.resolve(json({from: 'head'}));
    t.deepEqual(await Promise.all([late, early]), [{from: 'head'}, {from: 'head'}]);
    t.equal(sent.length, 0, method + ': nothing was sent');
  }
});

test('a reserved key that the page answers itself is not lost', async t => {
  const {dm, sent} = handedTo({retainMs: 10});
  const target = {method: 'POST', url: 'https://example.com/self-answered'};
  const reserved = dm.track.fly(target);
  dm.track.retainMs = 60000;
  reserved.resolve({data: {from: 'page'}});
  await later(30);
  t.deepEqual(await answerOf(dm, target), {from: 'page'}, 'past the reservation, within the hold');
  t.equal(sent.length, 0);
});

test('retainMs 0: a reserved GET waits for its delivery', async t => {
  const {dm, sent} = handedTo({retainMs: 0});
  const target = {url: 'https://example.com/reserved-no-hold'};
  dm.track.fly(target);
  await later(10);
  const waiting = answerOf(dm, target);
  dm.adopt(target, json({from: 'head'}));
  t.deepEqual(await waiting, {from: 'head'});
  t.equal(sent.length, 0);
});

/** An instance whose network answers once `answer()` is called, with the requests it was sent. */
const slowNetwork = ({retainMs = 60000} = {}) => {
  const dm = isolated();
  dm.track.retainMs = retainMs;
  const sent = [];
  const gate = Promise.withResolvers();
  dm.mock(
    () => true,
    async request => {
      const n = sent.push(request);
      await gate.promise;
      return json({from: 'network', n});
    }
  );
  return {dm, sent, answer: gate.resolve};
};

test('a call made as the last waiter leaves sends a request of its own', async t => {
  for (const lost of [false, true]) {
    const {dm, sent, answer} = slowNetwork({retainMs: 10});
    const target = {url: 'https://example.com/left-' + lost};
    if (lost) {
      dm.track.fly(target);
      await later(30);
    }
    const controller = new AbortController();
    const left = answerOf(dm, target, {signal: controller.signal});
    await later(5);
    controller.abort(new Error('mine'));
    t.notOk(dm.track.isFlying(target), 'nothing is under way');
    const next = answerOf(dm, target);
    t.equal((await left).message, 'mine', 'the waiter that left gets its own error');
    answer();
    t.deepEqual(await next, {from: 'network', n: 2}, 'and the next call an answer');
    t.deepEqual(
      sent.map(request => request.signal.aborted),
      [true, false],
      'only the first request was aborted'
    );
  }
});

test("a 'wait' call that leaves takes its key along", async t => {
  const {dm, sent, answer} = slowNetwork();
  answer();
  const target = {url: 'https://example.com/left-wait'};
  const controller = new AbortController();
  const left = answerOf(dm, target, {track: 'wait', signal: controller.signal});
  await later(5);
  controller.abort();
  t.equal((await left).name, 'AbortError');
  await later(5);
  t.notOk(dm.track.isFlying(target), 'no entry is left behind');
  t.deepEqual(await answerOf(dm, target), {from: 'network', n: 1});
  t.equal(sent.length, 1);
});

test('a hand-over given as the last waiter leaves is neither lost nor cut short', async t => {
  const {dm, sent} = slowNetwork({retainMs: 10});
  const target = {url: 'https://example.com/left-adopt'};
  const controller = new AbortController();
  const left = answerOf(dm, target, {signal: controller.signal});
  await later(5);
  controller.abort();
  const source = Promise.withResolvers();
  dm.adopt(target, source.promise).catch(() => {});
  t.equal((await left).name, 'AbortError');
  await later(35);
  t.deepEqual(dm.track.untaken(), [dm.makeKey(target)], 'still on its way past retainMs');
  const next = answerOf(dm, target);
  await later(0);
  source.resolve(json({from: 'head'}));
  t.deepEqual(await next, {from: 'head'});
  t.equal(sent.length, 1, 'the one that was aborted');
});

test('a reserved key outlives its waiters', async t => {
  const {dm, sent} = slowNetwork();
  const target = {method: 'POST', url: 'https://example.com/left-reserved'};
  dm.track.fly(target);
  const controller = new AbortController();
  const left = answerOf(dm, target, {signal: controller.signal});
  await later(5);
  controller.abort();
  t.equal((await left).name, 'AbortError');
  dm.adopt(target, json({from: 'head'}));
  t.deepEqual(await answerOf(dm, target), {from: 'head'});
  t.equal(sent.length, 0);
});

/** An instance on a slow network, with a second transport that answers at once. */
const twoWays = () => {
  const {dm, sent, answer} = slowNetwork();
  dm.cache.detach();
  dm.registerTransport('other', () => json({from: 'other'}));
  return {dm, sent, answer, viaOther: {transport: 'other', mock: false}};
};

test('a request in flight is shared only with calls that opt in to tracking', async t => {
  const {dm, sent, answer, viaOther} = twoWays();
  const target = {url: 'https://example.com/own-way'};
  const {theDefault} = dm.track;
  dm.track.theDefault = options => !options.fresh && theDefault(options);
  const first = answerOf(dm, target);
  await later(5);
  const asked = answerOf(dm, target, {...viaOther, track: true});
  t.deepEqual(await answerOf(dm, target, viaOther), {from: 'other'}, 'a transport of its own');
  const fresh = answerOf(dm, target, {fresh: true});
  await later(0);
  answer();
  t.deepEqual(await fresh, {from: 'network', n: 2}, 'theDefault');
  t.deepEqual(await first, {from: 'network', n: 1});
  t.deepEqual(await asked, {from: 'network', n: 1}, 'track: true shares');
  t.equal(sent.length, 2);
});

test("a call answers a 'wait' on its key, one with its own transport too", async t => {
  const {dm, viaOther} = twoWays();
  const target = {url: 'https://example.com/waited'};
  const waiting = answerOf(dm, target, {track: 'wait'});
  await later(5);
  t.deepEqual(await answerOf(dm, target, viaOther), {from: 'other'});
  t.deepEqual(await waiting, {from: 'other'});
});

test('an adopted answer outlives our own request, once its waiters have left', async t => {
  for (const cache of [true, false]) {
    for (const asked of ['before it lands', 'after it landed']) {
      const {dm, sent} = slowNetwork();
      if (!cache) dm.cache.detach();
      const target = {url: 'https://example.com/given-up'};
      const controller = new AbortController();
      const left = answerOf(dm, target, {signal: controller.signal});
      await later(5);
      const source = Promise.withResolvers();
      const adopted = dm.adopt(target, source.promise).catch(error => error);
      controller.abort();
      t.equal((await left).name, 'AbortError', 'the waiter left');
      t.ok(sent[0].signal.aborted, 'and its request was aborted');
      const name = 'asked ' + asked + ', cache ' + cache;
      if (asked === 'after it landed') {
        source.resolve(json({from: 'head'}));
        await adopted;
        await dm.cache.idle();
        t.deepEqual(dm.track.untaken(), [dm.makeKey(target)], name + ': no call has it');
      }
      const next = answerOf(dm, target);
      await later(0);
      source.resolve(json({from: 'head'}));
      t.deepEqual(await next, {from: 'head'}, name);
      t.deepEqual(dm.track.untaken(), [], 'now one does');
      t.deepEqual((await adopted).data, {from: 'head'}, 'adopt gives the answer too');
      t.equal(sent.length, 1, 'nothing else was sent');
    }
  }
});

test('a key reserved over our own request waits for its delivery, once the waiters have left', async t => {
  const {dm, sent} = slowNetwork();
  const target = {url: 'https://example.com/reserved-over'};
  const controller = new AbortController();
  const left = answerOf(dm, target, {signal: controller.signal});
  await later(5);
  dm.track.fly(target);
  controller.abort();
  t.equal((await left).name, 'AbortError');
  const next = answerOf(dm, target);
  await later(5);
  dm.adopt(target, json({from: 'head'}));
  t.deepEqual(await next, {from: 'head'});
  t.equal(sent.length, 1);
});

test('a key reserved over our own slow request does not send it again', async t => {
  const {dm, sent, answer} = slowNetwork({retainMs: 10});
  const target = {url: 'https://example.com/reserved-slow'};
  const first = answerOf(dm, target);
  await later(5);
  dm.track.fly(target);
  await later(25);
  const second = answerOf(dm, target);
  await later(0);
  answer();
  const network = {from: 'network', n: 1};
  t.deepEqual(await Promise.all([second, first]), [network, network]);
  t.equal(sent.length, 1);
});

test('a hand-over that lands after its only waiter left is held for the next call', async t => {
  const {dm, sent} = slowNetwork();
  const handedLate = async (url, retainMs) => {
    const target = {method: 'POST', url};
    const controller = new AbortController();
    dm.track.fly(target);
    const left = answerOf(dm, target, {signal: controller.signal});
    await later(5);
    controller.abort();
    await left;
    dm.track.retainMs = retainMs;
    await dm.adopt(target, json({from: 'head'}));
    return target;
  };
  const target = await handedLate('https://example.com/left-then-landed', 60000);
  t.deepEqual(await answerOf(dm, target), {from: 'head'});
  t.equal(sent.length, 0);
  const unasked = await handedLate('https://example.com/left-for-good', 10);
  await later(30);
  dm.track.fly({url: 'https://example.com/another'});
  t.notOk(dm.makeKey(unasked) in dm.track.deferred, 'and let go when its window ends');
});

test('a write reserved while another one is in flight does not get its answer', async t => {
  const {dm, sent, answer} = slowNetwork({retainMs: 10});
  const target = {method: 'POST', url: 'https://example.com/reserved-again'};
  dm.track.fly(target);
  const early = answerOf(dm, target);
  await later(20);
  const first = answerOf(dm, target);
  await later(5);
  dm.track.fly(target);
  const second = answerOf(dm, target);
  await later(5);
  dm.adopt(target, json({from: 'head'}));
  t.deepEqual(await second, {from: 'head'});
  answer();
  const network = {from: 'network', n: 1};
  t.deepEqual(await Promise.all([early, first]), [network, network]);
  t.equal(sent.length, 1);
});
