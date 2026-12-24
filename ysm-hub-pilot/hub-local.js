/*
 * Browser-side replacement for the Claude artifact storage API that hub.js expects.
 * Provides window.claude.use('db' | 'downloads' | 'user' | 'mcp') backed by localStorage,
 * so the hub runs on a normal static host with no accounts or external services.
 */
(function () {
  if (window.claude && typeof window.claude.use === 'function') return;

  var PREFIX = 'ysm-hub-db:';
  var SEED_FLAG = 'ysm-hub-seeded';
  var memoryStore = new Map();

  var storage = (function () {
    try {
      var probe = PREFIX + '__probe';
      localStorage.setItem(probe, '1');
      localStorage.removeItem(probe);
      return localStorage;
    } catch (e) {
      return null;
    }
  })();

  function getItem(key) {
    return storage ? storage.getItem(key) : memoryStore.has(key) ? memoryStore.get(key) : null;
  }

  function setItem(key, value) {
    if (storage) storage.setItem(key, value);
    else memoryStore.set(key, value);
  }

  function readCollection(col) {
    var raw = getItem(PREFIX + col);
    if (!raw) return {};
    try {
      var value = JSON.parse(raw);
      return value && typeof value === 'object' ? value : {};
    } catch (e) {
      return {};
    }
  }

  function writeCollection(col, map) {
    setItem(PREFIX + col, JSON.stringify(map));
  }

  function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  }

  /* One set of listeners per "c:<collection>" (all docs) or "d:<collection>/<id>" (single doc). */
  var listeners = new Map();
  var pending = new Set();

  function addListener(key, listener) {
    if (!listeners.has(key)) listeners.set(key, new Set());
    listeners.get(key).add(listener);
    queueDelivery(key);
    return function unsubscribe() {
      var set = listeners.get(key);
      if (set) set.delete(listener);
    };
  }

  function queueDelivery(key) {
    if (pending.has(key)) return;
    pending.add(key);
    queueMicrotask(function () {
      pending.delete(key);
      var set = listeners.get(key);
      if (!set) return;
      Array.from(set).forEach(function (listener) {
        try {
          listener.snapshot(listener.build());
        } catch (e) {
          console.error('[ysm-hub] snapshot listener failed', e);
        }
      });
    });
  }

  function collectionSnapshot(col) {
    var map = readCollection(col);
    return {
      docs: Object.keys(map).map(function (id) {
        return { id: id, data: function () { return clone(map[id]); } };
      })
    };
  }

  function docSnapshot(col, id) {
    var map = readCollection(col);
    var exists = Object.prototype.hasOwnProperty.call(map, id);
    return { exists: exists, data: function () { return exists ? clone(map[id]) : undefined; } };
  }

  function notifyCollection(col) {
    queueDelivery('c:' + col);
    listeners.forEach(function (_set, key) {
      if (key.indexOf('d:' + col + '/') === 0) queueDelivery(key);
    });
  }

  function notifyDoc(col, id) {
    queueDelivery('c:' + col);
    queueDelivery('d:' + col + '/' + id);
  }

  function splitPath(path) {
    var parts = String(path).split('/');
    return { col: parts[0], id: parts.slice(1).join('/') };
  }

  var db = {
    collection: function (col) {
      return {
        onSnapshot: function (cb) {
          return addListener('c:' + col, {
            build: function () { return collectionSnapshot(col); },
            snapshot: function (value) { cb(value); }
          });
        }
      };
    },
    doc: function (path) {
      var ref = splitPath(path);
      return {
        onSnapshot: function (cb) {
          return addListener('d:' + ref.col + '/' + ref.id, {
            build: function () { return docSnapshot(ref.col, ref.id); },
            snapshot: function (value) { cb(value); }
          });
        },
        set: async function (data) {
          var map = readCollection(ref.col);
          map[ref.id] = clone(data);
          writeCollection(ref.col, map);
          notifyDoc(ref.col, ref.id);
        },
        delete: async function () {
          var map = readCollection(ref.col);
          if (!Object.prototype.hasOwnProperty.call(map, ref.id)) return;
          delete map[ref.id];
          writeCollection(ref.col, map);
          notifyDoc(ref.col, ref.id);
        }
      };
    }
  };

  var seeding = null;

  function seedSamples() {
    if (seeding) return seeding;
    seeding = (async function () {
      if (getItem(SEED_FLAG)) return;
      try {
        var res = await fetch('sample-data.json', { cache: 'no-store' });
        if (!res.ok) return;
        var data = await res.json();
        if (!data || typeof data !== 'object') return;
        var map = readCollection('samples');
        if (!map.pack) {
          map.pack = data;
          writeCollection('samples', map);
        }
        setItem(SEED_FLAG, '1');
      } catch (e) {
        console.warn('[ysm-hub] Sample data could not be loaded yet.', e);
      }
    })();
    return seeding;
  }

  var downloads = {
    save: async function (file) {
      var blob = file.data instanceof Blob
        ? file.data
        : new Blob([file.data], { type: 'text/csv;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var link = document.createElement('a');
      link.href = url;
      link.download = file.filename || 'download';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    }
  };

  var LOCAL_USER_ID = 'ysm-office';

  var localUser = {
    id: async function () { return LOCAL_USER_ID; },
    canEdit: async function () { return true; },
    profiles: async function (ids) {
      var out = {};
      (ids || []).forEach(function (id) {
        out[id] = { name: id === LOCAL_USER_ID ? 'YSM office' : id };
      });
      return out;
    }
  };

  window.claude = {
    use: async function (name) {
      if (name === 'db') {
        await seedSamples();
        return db;
      }
      if (name === 'downloads') return downloads;
      if (name === 'user') return localUser;
      if (name === 'mcp') return null;
      return null;
    }
  };

  /* Keep other open hub tabs in sync when records change. */
  window.addEventListener('storage', function (e) {
    if (!e.key || e.key.indexOf(PREFIX) !== 0) return;
    if (storage && e.storageArea !== storage) return;
    notifyCollection(e.key.slice(PREFIX.length));
  });
})();
