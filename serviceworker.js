/* serviceworker.js — Bar Focus offline cache (cache-first, versioned).
   Precaches the explicit asset list below. The CACHE name carries a content
   hash of those assets, so re-running the build after any file changes bumps
   the cache automatically and the SW re-precaches on next load.
   Registered only over http(s); on file:// the app runs without a SW. */
var CACHE='bar-focus-v1-4fc1aeaabfb7';
var ASSETS=["./", "./index.html", "./theme.css", "./plan.js", "./fsrs.js", "./cards.seed.js", "./cards.seed.json", "./app.js", "./anki.js", "./focus.js", "./manifest.webmanifest", "./offline-help.html", "./icons/icon-180.png", "./icons/icon-192.png", "./icons/icon-512.png", "./icons/icon-512-maskable.png"];
self.addEventListener('install',function(e){
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(function(c){
    // add individually so one missing optional file can't fail the whole install
    return Promise.all(ASSETS.map(function(u){
      return c.add(new Request(u,{cache:'reload'})).catch(function(){});
    }));
  }));
});
self.addEventListener('activate',function(e){
  e.waitUntil(caches.keys().then(function(keys){
    return Promise.all(keys.map(function(k){if(k!==CACHE)return caches.delete(k);}));
  }).then(function(){return self.clients.claim();}));
});
self.addEventListener('fetch',function(e){
  var req=e.request;
  if(req.method!=='GET'){return;}
  var url;try{url=new URL(req.url);}catch(_e){return;}
  if(url.origin!==self.location.origin){return;}        // never touch cross-origin
  e.respondWith(
    caches.match(req).then(function(hit){
      if(hit)return hit;                                  // cache-first
      return fetch(req).then(function(res){
        if(res&&res.ok&&res.type==='basic'){var copy=res.clone();caches.open(CACHE).then(function(c){c.put(req,copy);});}
        return res;
      }).catch(function(){
        // offline & uncached: fall back to the app shell for navigations
        if(req.mode==='navigate')return caches.match('./index.html');
        return new Response('',{status:504,statusText:'offline'});
      });
    })
  );
});
