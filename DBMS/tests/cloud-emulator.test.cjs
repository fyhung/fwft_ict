// Only runs against a loopback emulator using a demo project, never production.
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path");
const target=process.env.DBMS_TEST_EMULATOR;
test("Firestore: round trip, owner isolation, revision conflicts, chunk cleanup and deletion", {skip:!target},async t=>{
  assert.match(target,/^127\.0\.0\.1:\d+$/);
  const sdk=require("firebase/firestore"),app=require("firebase/app");
  const projectId="demo-ict-dbms", source=fs.readFileSync(path.join(__dirname,"../firebase-cloud.js"),"utf8");
  const body=source.slice(source.indexOf("const configured ="));
  function client(uid) {
    const instance=app.initializeApp({projectId},uid+crypto.randomUUID()),db=sdk.getFirestore(instance);
    sdk.connectFirestoreEmulator(db,"127.0.0.1",Number(target.split(":")[1]),{mockUserToken:{sub:uid}});
    t.after(async()=>{await sdk.terminate(db);await app.deleteApp(instance)});
    const window={dispatchEvent(){}},store=new Map();
    let failOnBatch=0;
    const bindings={...sdk,window,navigator:{},writeBatch:database=>{
      const batch=sdk.writeBatch(database);
      if(failOnBatch && --failOnBatch===0)batch.commit=async()=>{throw Error("simulated interruption")};
      return batch;
    },
      localStorage:{setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)},
      firebaseConfig:{projectId,apiKey:"demo",authDomain:"demo.local",appId:"demo"},allowedEmailDomain:"",
      initializeApp:()=>instance,getFirestore:()=>db,getAuth:()=>({currentUser:{uid}}),
      GoogleAuthProvider:class{setCustomParameters(){}},onAuthStateChanged(){}};
    new Function(...Object.keys(bindings),body)(...Object.values(bindings));
    return {api:window.dbmsCloud,db,interruptAt:n=>{failOnBatch=n}};
  }
  const uid="u"+crypto.randomUUID(), {api,db,interruptAt}=client(uid), stranger=client("other"+uid);
  const bytes=new Uint8Array(800000);bytes[750000]=82;
  const ui={erPositions:[{table:"t",position:{x:25,y:60}}],displayOrders:[{table:"t",columns:["b","a"]}]};
  const saved=await api.saveProject({name:"課堂測試",bytes,ui});
  const ref=sdk.doc(db,"dbmsUsers",uid,"projects",saved.id),chunks=sdk.collection(ref,"chunks");
  assert.equal(saved.chunkCount,2);
  const opened=await api.loadProject(saved.id);assert.deepEqual(opened.bytes,bytes);assert.deepEqual(opened.ui,ui);
  assert.equal((await api.listProjects()).length,1);
  const rev=await api.editMetadata(saved.id,1,{name:"新名稱",ui});
  assert.equal(rev,2);assert.equal((await api.loadProject(saved.id)).snapshotId,saved.snapshotId);
  await assert.rejects(api.saveProject({projectId:saved.id,expectedRevision:1,name:"舊版",bytes,ui}),{code:"dbms/revision-conflict"});
  assert.equal((await sdk.getDocsFromServer(chunks)).size,2);
  const newer=await api.saveProject({projectId:saved.id,expectedRevision:2,name:"新版本",bytes:bytes.slice(0,150),ui});
  assert.equal(newer.revision,3);assert.equal((await sdk.getDocsFromServer(chunks)).size,1);
  interruptAt(2); // First six chunks reach Firestore; the next batch fails.
  await assert.rejects(api.saveProject({projectId:saved.id,expectedRevision:3,name:"未完成",bytes:new Uint8Array(4500000),ui}),/simulated interruption/);
  assert.equal((await api.loadProject(saved.id)).snapshotId,newer.snapshotId);
  assert.equal((await sdk.getDocsFromServer(chunks)).size,1);
  const second=client(uid), writers=await Promise.allSettled([api,second.api].map((tab,i)=>
    tab.saveProject({projectId:saved.id,expectedRevision:3,name:"分頁"+i,bytes:bytes.slice(0,256),ui})));
  assert.equal(writers.filter(r=>r.status==="fulfilled").length,1);
  assert.equal(writers.find(r=>r.status==="rejected").reason.code,"dbms/revision-conflict");
  assert.equal((await sdk.getDocsFromServer(chunks)).size,1);
  await assert.rejects(sdk.getDocFromServer(sdk.doc(stranger.db,ref.path)),{code:"permission-denied"});
  await assert.rejects(sdk.deleteDoc(sdk.doc(stranger.db,ref.path)),{code:"permission-denied"});
  await assert.rejects(api.deleteProject(saved.id,2),{code:"dbms/revision-conflict"});
  interruptAt(1);await assert.rejects(api.deleteProject(saved.id,4),/simulated interruption/);
  assert.equal((await sdk.getDocFromServer(ref)).data().deleting,true);
  await assert.rejects(api.loadProject(saved.id),/刪除/);
  await api.deleteProject(saved.id,4);await api.deleteProject(saved.id,4);
  assert.equal((await sdk.getDocsFromServer(chunks)).size,0);assert.equal((await api.listProjects()).length,0);
});
