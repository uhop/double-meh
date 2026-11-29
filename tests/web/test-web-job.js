import test from 'tape-six';

import {create} from '../../src/index.js';

// The engine's own fetch against a monitor that answers 303: whether this browser follows the
// redirect and reports it as redirected is the question, and no mocked transport can answer it.
const scopeOf = () => 'wj-' + Date.now().toString(36) + Math.random().toString(36).slice(2);

test('web: a job whose monitor answers 303 resolves with the result it points at', async t => {
  const io = create();
  const scope = scopeOf();
  const redirected = [];
  const data = await io.job(
    '/--io/job?polls=2&scope=' + scope,
    {requests: [1]},
    {deadline: 4000, onStatus: env => redirected.push(env.response.redirected)}
  );
  t.deepEqual(data, {answers: [42]}, 'the result the 303 pointed at');
  t.deepEqual(redirected, [false, false, true], 'two running polls, then the followed 303');
  const counters = await io.get('/--io/counters?scope=' + scope, null, {cache: false});
  t.equal(counters['job-result'], 1, 'the redirect read the result, and nothing read it again');
});
