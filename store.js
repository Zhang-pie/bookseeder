/* ============================================================
 * store.js —— 本机进度仓库（IndexedDB）
 *
 * 只存「状态」，不复制电子书文件本体。
 * 早期版本把整包字节复制进浏览器存储，会持续读写硬盘（几百 MB/秒的磁盘活动）、
 * 占掉几 GB 空间，大包更是在复制完成前根本来不及写状态 —— 所以 v2 起彻底去掉。
 *
 * 两张表：
 *   · files —— { id, name, rel, relPath, size, mtime, ext, parsed }
 *              每个文件一行「小记录」（几百字节），刷新后用来还原文件清单
 *   · meta  —— 一条 { k:'session', v:{ step, groups, source, … } }
 *              分组、标题、简介、种子字节（Uint8Array）、查重/已发布标记、
 *              以及文件来源（目录句柄 FileSystemDirectoryHandle 可直接存）
 *
 * 文件本体的找回方式：目录句柄重新遍历（不复制字节），或让用户重选文件夹后按
 * 「相对路径 + 大小」把旧记录接回去。
 * ============================================================ */
(function () {
  'use strict';

  var DB_NAME = 'lyclub.workspace.v1';   // 沿用旧库名，升级时把历史 blobs 清掉
  var DB_VER = 2;
  var ST_FILES = 'files';
  var ST_META = 'meta';
  var LEGACY_BLOBS = 'blobs';

  var dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      var req;
      try {
        if (!window.indexedDB) throw new Error('浏览器不支持 IndexedDB');
        req = indexedDB.open(DB_NAME, DB_VER);
      } catch (e) { reject(e); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        /* 老版本存过整包文件字节：直接删表，升级即释放空间 */
        if (db.objectStoreNames.contains(LEGACY_BLOBS)) db.deleteObjectStore(LEGACY_BLOBS);
        if (!db.objectStoreNames.contains(ST_FILES)) db.createObjectStore(ST_FILES, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(ST_META)) db.createObjectStore(ST_META, { keyPath: 'k' });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('无法打开本地存储')); };
      req.onblocked = function () { reject(new Error('本地存储被其它标签页占用，请关掉多余的本工具页面')); };
    });
    return dbPromise;
  }

  function run(storeNames, mode, fn) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(storeNames, mode);
        var stores = Array.isArray(storeNames)
          ? storeNames.map(function (n) { return tx.objectStore(n); })
          : tx.objectStore(storeNames);
        try { fn(stores); }
        catch (e) { reject(e); return; }
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error || new Error('本地存储写入失败')); };
        tx.onabort = function () { reject(tx.error || new Error('本地存储写入被中断')); };
      });
    });
  }

  function isQuota(err) {
    if (!err) return false;
    return err.name === 'QuotaExceededError' || err.code === 22 ||
      /quota/i.test(String(err.message || err.name || ''));
  }

  var LYStore = {
    ready: function () {
      return openDb().then(function () { return true; }, function () { return false; });
    },

    persist: function () {
      try {
        if (navigator.storage && navigator.storage.persist) {
          return navigator.storage.persist().catch(function () { return false; });
        }
      } catch (e) { /* 忽略 */ }
      return Promise.resolve(false);
    },

    estimate: function () {
      try {
        if (navigator.storage && navigator.storage.estimate) {
          return navigator.storage.estimate().catch(function () { return null; });
        }
      } catch (e) { /* 忽略 */ }
      return Promise.resolve(null);
    },

    load: function () {
      return openDb().then(function (db) {
        return new Promise(function (resolve, reject) {
          var tx = db.transaction([ST_FILES, ST_META], 'readonly');
          var filesReq = tx.objectStore(ST_FILES).getAll();
          var metaReq = tx.objectStore(ST_META).get('session');
          tx.oncomplete = function () {
            resolve({
              files: filesReq.result || [],
              meta: (metaReq.result && metaReq.result.v) || null
            });
          };
          tx.onerror = function () { reject(tx.error); };
          tx.onabort = function () { reject(tx.error); };
        });
      });
    },

    putFiles: function (list) {
      if (!list || !list.length) return Promise.resolve();
      return run(ST_FILES, 'readwrite', function (store) {
        list.forEach(function (rec) { store.put(rec); });
      });
    },

    dropFiles: function (ids) {
      if (!ids || !ids.length) return Promise.resolve();
      return run(ST_FILES, 'readwrite', function (store) {
        ids.forEach(function (id) { store.delete(id); });
      });
    },

    saveMeta: function (obj) {
      return run(ST_META, 'readwrite', function (store) {
        store.put({ k: 'session', v: obj });
      });
    },

    clear: function () {
      return openDb().then(function (db) {
        return new Promise(function (resolve, reject) {
          var tx = db.transaction([ST_FILES, ST_META], 'readwrite');
          tx.objectStore(ST_FILES).clear();
          tx.objectStore(ST_META).clear();
          tx.oncomplete = function () { resolve(); };
          tx.onerror = function () { reject(tx.error); };
        });
      });
    },

    isQuota: isQuota
  };

  window.LYStore = LYStore;
})();
