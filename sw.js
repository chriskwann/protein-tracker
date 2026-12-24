// Keeps the app working offline. Raise the number after changing any file.
const C='protein-6',F=['./','index.html','foods-kcal.json','font.woff2','zbar.js','manifest.webmanifest','icon-192.png','icon-512.png'];
addEventListener('install',e=>e.waitUntil(caches.open(C).then(c=>c.addAll(F)).then(()=>skipWaiting())));
addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!=C).map(x=>caches.delete(x)))).then(()=>clients.claim())));
addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.method!='GET'||u.origin!=location.origin)return;
  e.respondWith(caches.open(C).then(async c=>{const hit=await c.match(e.request,{ignoreSearch:true}),net=fetch(e.request).then(r=>{if(r.ok&&!u.search)c.put(e.request,r.clone());return r});if(hit){net.catch(()=>{});return hit}return net}))});
