import { initializeApp } from "https://www.gstatic.com/firebasejs/12.16.0/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut
} from "https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js";
import {
  Bytes,
  collection,
  doc,
  getDoc,
  getDocFromServer,
  limit,
  getDocs,
  getDocsFromServer,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  writeBatch
} from "https://www.gstatic.com/firebasejs/12.16.0/firebase-firestore.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/12.16.0/firebase-firestore.js";
import { firebaseConfig, allowedEmailDomain } from "./firebase-config.js";

const configured = Boolean(
  firebaseConfig.apiKey &&
  firebaseConfig.authDomain &&
  firebaseConfig.projectId &&
  firebaseConfig.appId
);

const CHUNK_SIZE = 700 * 1024;
const MAX_DATABASE_SIZE = 10 * 1024 * 1024;

function announce(detail) {
  window.dispatchEvent(new CustomEvent("dbms-cloud-state", { detail }));
}

if (!configured) {
  announce({ configured: false, user: null, api: null });
} else {
  try {
    const app = initializeApp(firebaseConfig);
    const auth = getAuth(app);
    const firestore = getFirestore(app);
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
    if (allowedEmailDomain) provider.setCustomParameters({ prompt: "select_account", hd: allowedEmailDomain });

    const assertDomain = user => {
      if (!allowedEmailDomain) return;
      const domain = String(user?.email || "").split("@")[1]?.toLowerCase();
      if (domain !== allowedEmailDomain.toLowerCase()) {
        const error = new Error(`請使用你的 ${allowedEmailDomain} Google 帳戶。`);
        error.code = "auth/domain-not-allowed";
        throw error;
      }
    };

    const requireUser = () => {
      const user = auth.currentUser;
      if (!user) throw new Error("請先使用 Google 登入。");
      assertDomain(user);
      return user;
    };

    const chunkRef = (uid, projectId, snapshotId, index) =>
      doc(firestore, "dbmsUsers", uid, "projects", projectId, "chunks", `${snapshotId}_${String(index).padStart(3, "0")}`);

    const deleteSnapshot = async (uid, projectId, snapshotId, chunkCount) => {
      if (!snapshotId || !Number.isInteger(chunkCount) || chunkCount < 1) return;
      for (let start = 0; start < chunkCount; start += 400) {
        const batch = writeBatch(firestore);
        for (let index = start; index < Math.min(start + 400, chunkCount); index++) {
          batch.delete(chunkRef(uid, projectId, snapshotId, index));
        }
        await batch.commit();
      }
    };

    const projectDoc = (uid, id) => doc(firestore, "dbmsUsers", uid, "projects", id);
    const conflict = () => Object.assign(Error("雲端版本已變更，請重新開啟或另存專案。"), {code:"dbms/revision-conflict"});
    function assertRevision(snapshot, revision) {
      if (!snapshot.exists() || snapshot.data().deleting || snapshot.data().revision !== revision) throw conflict();
    }
    // Recover abandoned uploads on this device. Locks exclude other active tabs.
    const journalPrefix = uid => "dbms-upload:"+firebaseConfig.projectId+":"+uid+":";
    function remember(uid, entry) {
      try { localStorage.setItem(journalPrefix(uid)+entry.snapshotId, JSON.stringify(entry)); } catch {}
    }
    function forget(uid, snapshotId) {
      try {localStorage.removeItem(journalPrefix(uid)+snapshotId)}catch{}
    }
    async function recover(uid) {
      if (!navigator.locks) return;
      for (const key of Object.keys(localStorage).filter(k=>k.startsWith(journalPrefix(uid)))) {
        await navigator.locks.request(key,{ifAvailable:true},async lock=>{
          if (!lock || auth.currentUser?.uid!==uid) return;
          const entry=JSON.parse(localStorage.getItem(key)||"null");
          if (!entry) return;
          const metadata=await getDocFromServer(projectDoc(uid,entry.id));
          if (metadata.data()?.snapshotId!==entry.snapshotId) await deleteSnapshot(uid,entry.id,entry.snapshotId,entry.chunkCount);
          forget(uid,entry.snapshotId);
        });
      }
    }
    const api = {
      async signIn() {
        const result = await signInWithPopup(auth, provider);
        try {
          assertDomain(result.user);
        } catch (error) {
          await signOut(auth);
          throw error;
        }
        return result.user;
      },

      signOut() {
        return signOut(auth);
      },

      async listProjects() {
        const user = requireUser();
        void recover(user.uid).catch(()=>{});
        const projects = collection(firestore, "dbmsUsers", user.uid, "projects");
        const snapshot = await getDocs(query(projects, orderBy("updatedAt", "desc")));
        return snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
      },

      async loadProject(projectId) {
        const user = requireUser();
        const projectRef = doc(firestore, "dbmsUsers", user.uid, "projects", projectId);
        const projectSnapshot = await getDoc(projectRef);
        if (!projectSnapshot.exists()) throw new Error("此雲端專案已不存在。");
        const metadata = projectSnapshot.data();
        if(metadata.deleting)throw Error("這個專案正在刪除。");
        const chunkCount = Number(metadata.chunkCount || 0);
        if (!metadata.snapshotId || !Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > 16) {
          throw new Error("此雲端專案的 database snapshot 無效。");
        }
        const chunks = await Promise.all(Array.from({ length: chunkCount }, async (_, index) => {
          const chunkSnapshot = await getDoc(chunkRef(user.uid, projectId, metadata.snapshotId, index));
          if (!chunkSnapshot.exists()) throw new Error(`缺少 database chunk ${index + 1}。`);
          const value = chunkSnapshot.data().data;
          const bytes = value?.toUint8Array?.();
          if (!bytes) throw new Error(`資料庫 chunk ${index + 1} 無效。`);
          return bytes;
        }));
        const totalSize = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
        if (totalSize > MAX_DATABASE_SIZE) throw new Error("雲端資料庫超出 10 MB 上限。");
        const bytes = new Uint8Array(totalSize);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        return { id: projectId, ...metadata, bytes };
      },

      async editMetadata(id, revision, changes) {
        const user=requireUser(), ref=projectDoc(user.uid,id);
        return runTransaction(firestore,async tx=>{
          const snap=await tx.get(ref);assertRevision(snap,revision);
          tx.update(ref,{...changes,revision:revision+1,updatedAt:serverTimestamp()});
          return revision+1;
        });
      },
      async deleteProject(id, revision) {
        const user=requireUser(), ref=projectDoc(user.uid,id);
        const marker=await runTransaction(firestore,async tx=>{
          const snap=await tx.get(ref);
          if (!snap.exists()) return null;
          if (snap.data().deleting) return snap.data().revision;
          assertRevision(snap,revision);
          tx.update(ref,{deleting:true,revision:revision+1});
          return revision+1;
        });
        if (marker===null) return;
        const chunks=collection(ref,"chunks");
        for (;;) {
          const group=await getDocsFromServer(query(chunks,limit(200)));
          if (group.empty) break;
          const batch=writeBatch(firestore);
          group.forEach(entry=>batch.delete(entry.ref));
          await batch.commit();
        }
        await runTransaction(firestore,async tx=>{
          const snap=await tx.get(ref);
          if(!snap.exists())return;
          if(!snap.data().deleting || snap.data().revision!==marker)throw conflict();
          tx.delete(ref);
        });
      },
      async saveProject({ projectId, expectedRevision, name, bytes, ui }) {
        const user = requireUser();
        if (bytes.byteLength > MAX_DATABASE_SIZE) {
          throw new Error("雲端儲存支援最多 10 MB 的資料庫。較大的專案請下載 JSON 備份。");
        }
        const id = projectId || crypto.randomUUID();
        const snapshotId = crypto.randomUUID();
        const chunkCount = Math.max(1, Math.ceil(bytes.byteLength / CHUNK_SIZE));
        const upload=async()=>{
          const projectRef = projectDoc(user.uid,id);
          remember(user.uid,{id,snapshotId,chunkCount});
          try {
            // Keep each commit comfortably below Firestore's 10 MiB API request
            // limit; a full 10 MB database therefore uses several small commits.
            for (let start = 0; start < chunkCount; start += 6) {
              const chunkBatch = writeBatch(firestore);
              for (let index = start; index < Math.min(start + 6, chunkCount); index++) {
                const chunk = bytes.slice(index * CHUNK_SIZE, Math.min((index + 1) * CHUNK_SIZE, bytes.byteLength));
                chunkBatch.set(chunkRef(user.uid, id, snapshotId, index), {
                  ownerId: user.uid,
                  snapshotId,
                  index,
                  data: Bytes.fromUint8Array(chunk)
                });
              }
              await chunkBatch.commit();
            }

            let previousSnapshotId = null;
            let previousChunkCount = 0;
            const revision = await runTransaction(firestore, async transaction => {
              const snapshot = await transaction.get(projectRef);
              const existing = snapshot.exists() ? snapshot.data() : null;
              if(existing?.deleting)throw conflict();
              previousSnapshotId = existing?.snapshotId || null;
              previousChunkCount = Number(existing?.chunkCount || 0);
              const currentRevision = Number(existing?.revision || 0);
              if ((existing && expectedRevision == null) ||
                  (expectedRevision != null && currentRevision !== Number(expectedRevision))) {
                throw conflict();
              }
              const nextRevision = currentRevision + 1;
              const data = {
                ownerId: user.uid,
                name: String(name || "未命名資料庫").slice(0, 120),
                snapshotId,
                chunkCount,
                revision: nextRevision,
                sizeBytes: bytes.byteLength,
                updatedAt: serverTimestamp(),
                ui
              };
              if (!existing) data.createdAt = serverTimestamp();
              transaction.set(projectRef, data, { merge: true });
              return nextRevision;
            });
            if (previousSnapshotId && previousSnapshotId !== snapshotId) {
              remember(user.uid,{id,snapshotId:previousSnapshotId,chunkCount:previousChunkCount});
              await deleteSnapshot(user.uid,id,previousSnapshotId,previousChunkCount).then(()=>forget(user.uid,previousSnapshotId)).catch(()=>{});
            }
            forget(user.uid,snapshotId);
            return { id, revision, snapshotId, chunkCount };
          } catch (error) {
            // The new chunks are not referenced when metadata fails. Remove them
            // when possible; a failed cleanup may leave a small orphan snapshot.
            try {
              const published=await getDocFromServer(projectRef);
              if(published.data()?.snapshotId!==snapshotId) await deleteSnapshot(user.uid,id,snapshotId,chunkCount);
              forget(user.uid,snapshotId);
            }catch{}
            throw error;
          }
        };
        return navigator.locks ? navigator.locks.request(journalPrefix(user.uid)+snapshotId,upload) : upload();
      }
    };

    window.dbmsCloud = api;
    onAuthStateChanged(auth, async user => {
      if (user && allowedEmailDomain) {
        try {
          assertDomain(user);
        } catch (error) {
          await signOut(auth);
          announce({ configured: true, user: null, api, error });
          return;
        }
      }
      announce({ configured: true, user, api });
    });
  } catch (error) {
    announce({ configured: true, user: null, api: null, error });
  }
}
