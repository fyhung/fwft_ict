const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { IDBFactory } = require("fake-indexeddb");
const engine = require("sql.js")();
const read = file => readFileSync(path.join(__dirname, "..", file), "utf8");

async function studio(t, storage = new IDBFactory()) {
  const dom = new JSDOM(read("index.html"), {url:"http://localhost", runScripts:"outside-only", pretendToBeVisual:true});
  const w = dom.window, $ = selector => w.document.querySelector(selector);
  const SQL = await engine;
  const open=new Set();
  w.initSqlJs = async () => ({Database: class extends SQL.Database {
    constructor(bytes) { super(bytes); open.add(this); }
    close() { open.delete(this); return super.close(); }
  }});
  w.indexedDB = storage;
  Object.assign(w, {TextEncoder, TextDecoder, confirm:()=>true, CSS:{escape:s=>s}});
  w.HTMLDialogElement.prototype.showModal = function(){ this.open = true };
  w.HTMLDialogElement.prototype.close = function(){ this.open = false };
  const context=dom.getInternalVMContext();
  for(const file of ["schema-tools.js","project-store.js"]) require("node:vm").runInContext(read(file),context);
  require("node:vm").runInContext([...w.document.scripts].find(el=>!el.src).textContent,context);
  for (let i=0;i<100 && !$("#loader.hidden");i++) await new Promise(ok=>setTimeout(ok,10));
  assert.ok($("#loader.hidden"),$("#loader").textContent);
  t.after(()=>{dom.window.close();for(const db of open)db.close()});
  const tab = name => $('[data-view="'+name+'"]').click();
  function sql(input, script = true) {
    tab("sql");
    $("#sqlEditor").value = input;
    $("#sqlEditor").dispatchEvent(new w.Event("input"));
    $(script?"#runScript":"#runSqlBtn").click();
    return $("#resultMessage").textContent;
  }
  return {w,$,tab,sql,db:()=>[...open].at(-1)};
}

test("reordering fields preserves SQL objects, data and required TEXT keys", async t=>{
  const {w,$,db,tab,sql}=await studio(t);
  assert.match(sql("CREATE TABLE items(code TEXT PRIMARY KEY NOT NULL, stock INTEGER CHECK(stock>0)); CREATE INDEX stock_idx ON items(stock); CREATE TRIGGER item_trigger AFTER INSERT ON items BEGIN SELECT 1; END; CREATE VIEW item_names AS SELECT code FROM items; INSERT INTO items VALUES('A',1)"),/完成 5/);
  tab("design");
  $("#designBody [data-a=down]").click(); $("#applyBtn").click();
  assert.equal(db().exec("PRAGMA table_info(items)")[0].values[0][1],"stock");
  assert.equal(db().exec("SELECT count(*) FROM sqlite_schema WHERE name IN ('stock_idx','item_trigger','item_names')")[0].values[0][0],3);
  assert.throws(()=>db().run("INSERT INTO items(code,stock) VALUES(NULL,1)"),/NOT NULL/);
  assert.throws(()=>db().run("INSERT INTO items(code,stock) VALUES('B',0)"),/CHECK/);
  $("#extraRules").value="UNIQUE(stock,code)";$("#applyBtn").click();
  assert.match(db().exec("SELECT sql FROM sqlite_schema WHERE name='items'")[0].values[0][0],/UNIQUE\(stock,code\)/);
  w.prompt=()=>"goods";$("#renameTable").click();
  assert.equal(db().exec("SELECT code FROM item_names")[0].values[0][0],"A");
  const code=[...w.document.querySelectorAll("[data-p=name]")].find(el=>el.value==="code");
  code.value="sku";code.dispatchEvent(new w.Event("input",{bubbles:true}));
  assert.match($("#draftStatus").textContent,/尚未套用/);$("#applyBtn").click();
  assert.equal(db().exec("SELECT sku FROM item_names")[0].values[0][0],"A");
});

test("field moves preserve empty AUTOINCREMENT history and compound foreign keys",async t=>{
  const {sql,db,$,tab,w}=await studio(t);
  assert.match(sql("CREATE TABLE p(a TEXT,b TEXT,PRIMARY KEY(a,b)); CREATE TABLE c(id INTEGER PRIMARY KEY AUTOINCREMENT,a TEXT,b TEXT,FOREIGN KEY(a,b) REFERENCES p(a,b) ON DELETE CASCADE); INSERT INTO p VALUES('A','B');INSERT INTO c VALUES(37,'A','B'); DELETE FROM c"),/完成 5/);
  tab("design");[...w.document.querySelectorAll(".table-item")].find(el=>el.dataset.table==="c").click();
  $("#designBody [data-a=down]").click();$("#applyBtn").click();
  assert.equal(db().exec("PRAGMA table_info(c)")[0].values[0][1],"a");
  assert.equal(db().exec("PRAGMA foreign_key_list(c)")[0].values.length,2);
  db().run("INSERT INTO c(a,b) VALUES('A','B')");
  assert.equal(db().exec("SELECT id FROM c")[0].values[0][0],38);
  assert.throws(()=>db().run("INSERT INTO c(a,b) VALUES('A','C')"),/FOREIGN KEY/);
  db().run("DELETE FROM p");assert.equal(db().exec("SELECT COUNT(*) FROM c")[0].values[0][0],0);
});

test("selected statements, parameterised scripts, atomic failures and read-only mode", async t=>{
  const {$,sql,db}=await studio(t);
  assert.match(sql("CREATE TABLE t(id INTEGER PRIMARY KEY);INSERT INTO t VALUES(1);INSERT INTO t VALUES(1)"),/已復原/);
  assert.equal(db().exec("SELECT * FROM sqlite_schema WHERE name='t'").length,0);
  assert.match(sql("SELECT ';' AS x; SELECT 2 AS y"),/完成 2/);
  assert.equal($("#sqlResultList").options.length,2);
  assert.match(sql("SELECT 1;SELECT 2",false),/請選取/);
  $("#sqlEditor").setSelectionRange(9,17);$("#runSqlBtn").click();
  assert.match($("#resultsWrap").textContent,/2/);
  sql("SELECT ?; SELECT ?");
  const inputs=[...$("#paramList").querySelectorAll("input")];
  inputs[0].value="one";inputs[1].value="two";$("#runScript").click();
  assert.match($("#resultsWrap").textContent,/two/);
  $("#readOnlySql").checked=true;
  assert.match(sql("CREATE TABLE blocked(x)"),/唯讀/);
  assert.equal(db().exec("SELECT * FROM sqlite_schema WHERE name='blocked'").length,0);
});

test("pagination, filtering, custom create, display order, local and legacy JSON restore",async t=>{
  const storage=new IDBFactory(), a=await studio(t,storage), {$,w,sql,tab,db}=a;
  $("#addTableBtn").click();$("#createMode").value="custom";$("#tableName").value="students";
  $("#fieldRows input").value="sid";$("#fieldRows select").value="INTEGER";$("#fieldRows [type=checkbox]").checked=true;
  $("#anotherField").click();$("#fieldRows").lastElementChild.querySelector("input").value="name";
  $("#confirmCreate").click();
  assert.deepEqual(db().exec("PRAGMA table_info(students)")[0].values.map(r=>r[1]),["sid","name"]);
  sql("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<105) INSERT INTO students SELECT x, 'student-'||x FROM n");
  tab("data");assert.equal($("#pageRange").textContent,"1–100 / 105 列");
  $("#nextPage").click();assert.equal($("#pageRange").textContent,"101–105 / 105 列");
  $("#gridSearch").value="student-105";$("#gridSearch").dispatchEvent(new w.Event("input"));
  assert.equal($("#pageRange").textContent,"1–1 / 1 列");
  $("#columnOrder").click();$("#orderFields div button:nth-of-type(2)").click();
  assert.equal($(".sort-btn").dataset.sort,"name");
  await new Promise(ok=>setTimeout(ok,600));
  const restored=await studio(t,storage);assert.equal(restored.db().exec("SELECT count(*) FROM students")[0].values[0][0],105);
  const file={name:"legacy.json",text:async()=>JSON.stringify({format:"browser-db-studio",database:Buffer.from(db().export()).toString("base64"),project:{name:"legacy"},ui:{activeView:"data",currentTable:"students"}})};
  Object.defineProperty($("#fileInput"),"files",{value:[file]});await $("#fileInput").onchange({target:$("#fileInput")});
  assert.equal($("#projectName").value,"legacy");assert.equal($(".sort-btn").dataset.sort,"sid");
});

test("late cloud completions and failed saves respect the visible workspace",async t=>{
  const {w,$}=await studio(t);let resolve;
  const api={saveProject:()=>new Promise(ok=>{resolve=ok}),editMetadata:async()=>{throw Error("offline")}};
  w.dispatchEvent(new w.CustomEvent("dbms-cloud-state",{detail:{configured:true,api,user:{uid:"teacher"}}}));
  const old=$("#cloudSaveBtn").onclick();$("#newBtn").click();resolve({id:"old",revision:1});await old;
  assert.equal($("#cloudSaveBtn").textContent,"儲存至雲端");
  api.saveProject=async()=>({id:"new",revision:1});await $("#cloudSaveBtn").onclick();
  await $("#cloudSaveBtn").onclick();assert.match($("#cloudSaveBtn").textContent,/失敗.*重試/);
});

test("grid edits target one physical row even if a user field is called rowid",async t=>{
  const {$,tab,db,sql}=await studio(t);
  sql("CREATE TABLE r(rowid TEXT, label TEXT);INSERT INTO r VALUES('same','one'),('same','two')");
  tab("data");const cell=$('.cell[data-name=label]');cell.textContent="changed";cell.onblur();
  assert.deepEqual(db().exec("SELECT label FROM r ORDER BY _rowid_")[0].values,[["changed"],["two"]]);
});

test("invalid existing foreign-key values block the change and show the offending value",async t=>{
  const {$,w,tab,db,sql}=await studio(t);
  sql("CREATE TABLE parents(id INTEGER PRIMARY KEY);CREATE TABLE children(parent_id INTEGER);INSERT INTO children VALUES(77)");
  tab("design");w.document.querySelector('[data-table="children"]').click();
  $('[data-p=foreign]').click();$("#applyBtn").click();
  assert.ok($("#fkWarningDialog").open);assert.match($("#fkWarningDialog").textContent,/77/);
  assert.equal(db().exec("PRAGMA foreign_key_list(children)").length,0);
});
