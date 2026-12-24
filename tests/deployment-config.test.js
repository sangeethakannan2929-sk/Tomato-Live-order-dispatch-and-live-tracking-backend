import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

test('Vercel proxies API routes to Render and sends a usable tile referrer',async()=>{
  const config=JSON.parse(await readFile(new URL('../vercel.json',import.meta.url),'utf8'));
  const destinations=config.rewrites.map(rewrite=>rewrite.destination);
  assert.ok(destinations.includes('https://tomato-live-order-dispatch-and-live.onrender.com/api/:path*'));
  assert.ok(destinations.includes('https://tomato-live-order-dispatch-and-live.onrender.com/sandbox/:path*'));
  assert.ok(config.headers.some(rule=>rule.headers.some(header=>
    header.key==='Referrer-Policy'&&header.value==='strict-origin-when-cross-origin'
  )));
});
