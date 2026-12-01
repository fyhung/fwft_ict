const StudioStore = (() => {
  let connection, pending = Promise.resolve();
  function open() {
    if (!connection) connection = new Promise((resolve, reject) => {
      const request = indexedDB.open("ict-browser-db", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("state");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => { connection = null; reject(request.error); };
    });
    return connection;
  }
  function write(state) {
    pending = pending.catch(() => {}).then(async () => {
      const database = await open();
      await new Promise((resolve, reject) => {
        const tx = database.transaction("state", "readwrite");
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error || Error("本機儲存已中止。"));
        tx.objectStore("state").put(state, "current");
      });
    });
    return pending;
  }
  async function read() {
    const database = await open();
    return new Promise((resolve, reject) => {
      const request = database.transaction("state").objectStore("state").get("current");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  return { write, read };
})();
