// Offline browser smoke test; use an installed Chrome/Edge via DBMS_CHROME.
const {chromium}=require("playwright-core");
const assert=require("node:assert/strict");
const fs=require("node:fs/promises"),path=require("node:path");
const {tmpdir}=require("node:os"),{pathToFileURL}=require("node:url");

async function checkQueryableReport(browser,download){
  const folder=await fs.mkdtemp(path.join(tmpdir(),"dbms-report-"));
  const file=path.join(folder,"teacher.html");
  try{
    await download.saveAs(file);
    const url=pathToFileURL(file).href;
    const preview=await browser.newPage({offline:true,javaScriptEnabled:false});
    await preview.goto(url);
    assert.match(await preview.locator("main").textContent(),/小明/);
    assert.match(await preview.locator("#saved-sql table").first().textContent(),/小明.*1A/);
    assert.match(await preview.locator("main").textContent(),/完整資料（25 列）/);
    assert.match(await preview.locator("main").textContent(),/row-25/);
    assert.equal(await preview.locator("main > section").last().getAttribute("id"),"teacher-console");
    await preview.close();

    const report=await browser.newPage({offline:true}), errors=[];
    report.on("pageerror",e=>errors.push(e.message));
    report.on("console",e=>{if(e.type()==="error") errors.push(e.text())});
    await report.goto(url);
    const results=report.locator("#teacher-results");
    async function run(sql,expected){
      await report.fill("#teacher-sql",sql);
      await report.click("#teacher-run");
      await results.getByText(expected,{exact:false}).first().waitFor({timeout:10000}).catch(async e=>{
        throw Error((await report.locator("#teacher-status").textContent())+"; "+(await results.textContent())+"; "+errors.join("; "),{cause:e});
      });
    }
    await run("SELECT label FROM review_rows WHERE id=25","row-25");
    await run("SELECT students.name || '：' || classes.name FROM students JOIN classes ON classes.id=students.class_id","小明：1A");
    await run("DELETE FROM review_rows","不執行修改資料");
    await run("WITH t AS (SELECT 1) DELETE FROM review_rows","不執行修改資料");
    await run("SELECT count(*) AS total FROM review_rows","25");
    assert.deepEqual(errors,[]);
    await report.close();
  }finally{
    await fs.unlink(file).catch(()=>{});
    await fs.rmdir(folder);
  }
}
async function run(){
  const browser=await chromium.launch({executablePath:process.env.DBMS_CHROME,headless:true});
  try {
    const page=await browser.newPage({viewport:{width:1280,height:800}}),errors=[];
    page.on("pageerror",e=>errors.push(e.message));page.on("dialog",d=>d.accept());
    const assets=path.resolve(__dirname,"..");
    // Fulfil from disk only; even Firebase requests cannot reach a real project.
    await page.route("**/*",async r=>{
      const u=new URL(r.request().url()),file=path.basename(u.pathname);
      if(file==="firebase-cloud.js")return r.fulfill({contentType:"application/javascript",body:""});
      if(u.hostname==="cdn.jsdelivr.net"&&["sql-wasm.js","sql-wasm.wasm"].includes(file))
        return r.fulfill({path:require.resolve("sql.js/dist/"+file),contentType:file.endsWith(".wasm")?"application/wasm":"application/javascript",headers:{"Access-Control-Allow-Origin":"*"}});
      if(u.hostname==="studio.test"&&["index.html","project-store.js","schema-tools.js","read-only-report.js"].includes(file))
        return r.fulfill({path:path.join(assets,file),contentType:file.endsWith(".html")?"text/html; charset=utf-8":"application/javascript"});
      return r.abort();
    });
    await page.context().grantPermissions(["clipboard-read","clipboard-write"],{origin:"https://studio.test"});
    await page.goto("https://studio.test/index.html");await page.locator("#loader").waitFor({state:"hidden"});
    await page.click("#sampleDb");
    const tabBounds=await page.locator(".workspace .tabs").boundingBox(), viewBounds=await page.locator("#dataView").boundingBox();
    assert.ok(viewBounds.y-tabBounds.y-tabBounds.height<=1,"No vertical gap below tabs");
    await page.click('[data-view="er"]');
    const card=page.locator(".er-card").first(),name=await card.getAttribute("data-er-table");
    await card.click({trial:true,position:{x:25,y:20}});
    const pos=await card.boundingBox();
    const diamond=page.locator(".er-diamond").first(), beforeDrag=await diamond.getAttribute("points");
    await page.mouse.move(pos.x+25,pos.y+20);await page.mouse.down();await page.mouse.move(pos.x+95,pos.y+50,{steps:6});await page.mouse.up();
    assert.notEqual(await diamond.getAttribute("points"),beforeDrag,"The relationship diamond must move with its entity");
    await page.click("#erToggleFieldsBtn");
    await page.click('[data-view="data"]');await page.click("#columnOrder");await page.locator("#orderFields div button").nth(1).click();
    await page.keyboard.press("Escape");
    const result=page.waitForEvent("download");await page.click("#downloadBtn");await page.click("#downloadJson");
    const file=await (await result).path(),backup=JSON.parse(await fs.readFile(file,"utf8"));
    assert.ok(backup.ui.erPositions.some(p=>p.table===name));assert.ok(backup.ui.displayOrders[0].columns.length>=2);
    await page.click("#newBtn");await page.locator("#fileInput").setInputFiles({name:"lesson.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(backup))});
    await page.waitForFunction(()=>document.querySelector("#projectName").value==="班別與學生");
    await page.click('[data-view="er"]');
    assert.ok(Math.abs(parseFloat(await card.evaluate(e=>e.style.left))-backup.ui.erPositions[0].position.x)<0.01);
    await page.click('[data-view="sql"]');await page.fill("#sqlEditor","SELECT count(*) FROM students;");await page.click("#runSqlBtn");
    assert.match(await page.locator("#resultsWrap").innerText(),/3/);
    await page.click("#toggleTableFields");assert.equal(await page.locator(".table-fields").count(),2);
    assert.ok((await page.locator("#sqlNames option").allTextContents()).includes("students.class_id"));
    const editor=page.locator("#sqlEditor"),resultGrid=page.locator("#resultsWrap");
    await editor.fill("SELECT 1; SELECT 2;");
    await editor.evaluate(el=>el.setSelectionRange(10,el.value.length));await page.click("#runSqlBtn");
    assert.match(await resultGrid.innerText(),/2/);assert.equal(await page.locator("#sqlResultList option").count(),1);
    await editor.fill("SELECT 1; SELECT 2;");
    await editor.evaluate(el=>el.setSelectionRange(0,0));await editor.press("Control+Enter");
    assert.equal(await page.locator("#sqlResultList option").count(),2);
    const normal=(await resultGrid.boundingBox()).height;
    assert.ok(normal>(await editor.boundingBox()).height,"SQL results should get more height than the editor");
    await page.click("#expandResults");
    assert.equal(await page.locator("#resultsDialog[open] #resultsWrap").count(),1);
    assert.ok((await resultGrid.boundingBox()).height>normal);
    await page.selectOption("#sqlResultList","0");assert.match(await resultGrid.innerText(),/1/);
    await page.keyboard.press("Escape");await page.locator("#sqlView #resultsWrap").waitFor();
    assert.equal(await page.locator("#resultsDialog[open]").count(),0);
    await page.click("#expandResults");await page.click("#closeResults");await page.locator("#sqlView #resultsWrap").waitFor();
    await editor.fill("CREATE TABLE STD(SID INTEGER PRIMARY KEY); CREATE TABLE ELE(EID INTEGER PRIMARY KEY); CREATE TABLE ENROLL(SID INTEGER REFERENCES STD, EID INTEGER REFERENCES ELE, PRIMARY KEY(SID,EID));");
    await page.click("#runSqlBtn");
    await page.click('[data-view="er"]');
    await page.click("#erToggleJunctionsBtn");
    const junction=page.locator('[data-cardinality="M-N"]');
    assert.equal(await junction.locator(".er-relation-name").textContent(),"ENROLL");
    assert.equal(await junction.locator("circle.er-participation").count(),2);
    const rects=await Promise.all(["STD","ELE"].map(name=>page.locator('.er-card[data-er-table="'+name+'"]').boundingBox()));
    rects.sort((a,b)=>a.x-b.x);
    const center=await junction.locator("polygon").boundingBox();
    assert.ok(rects[0].x+rects[0].width<center.x && center.x+center.width<rects[1].x);
    await page.click('[data-view="sql"]');
    await editor.fill("CREATE TABLE review_rows(id INTEGER PRIMARY KEY,label TEXT); WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<25) INSERT INTO review_rows SELECT n, 'row-'||n FROM nums;");
    await page.click("#runSqlBtn");
    const newTab=page.waitForEvent("popup");
    await page.click("#downloadBtn");await page.click("#previewReport");
    const readOnly=await newTab;
    assert.match(await readOnly.locator("main").textContent(),/row-25/);
    assert.match(await readOnly.locator("#saved-sql table").first().textContent(),/小明.*1A/);
    assert.equal(await readOnly.locator("script,textarea,input,[contenteditable]").count(),0);
    await readOnly.close();await page.bringToFront();
    const htmlDownload=page.waitForEvent("download");
    await page.click("#downloadBtn");await page.click("#downloadReport");
    const reportFile=await htmlDownload;
    assert.match(reportFile.suggestedFilename(),/\.html$/);
    await checkQueryableReport(browser,reportFile);
    await editor.fill("CREATE TABLE clipboard_case(sid TEXT NOT NULL,eid TEXT NOT NULL,note TEXT,PRIMARY KEY(sid,eid));");
    await page.click("#runSqlBtn");await page.click('[data-table="clipboard_case"]');await page.click('[data-view="data"]');
    await page.click("#addRowBtn");await page.locator("#addRowForm button[value=save]").click();
    assert.match(await page.locator("#newRowError").innerText(),/sid/);
    await page.locator("#newRowFields input").nth(0).fill("s01");
    await page.locator("#newRowFields input").nth(1).fill("e01");await page.locator("#addRowForm button[value=save]").click();
    await page.click("#addRowBtn");await page.locator("#addSingleTab").press("ArrowRight");
    assert.equal(await page.locator("#addMultipleTab").getAttribute("aria-selected"),"true");
    await page.locator("#newRowFields").waitFor({state:"hidden"});
    const tsv='s02\te02\t"一行\n二行"\r\ns03\te03\t"含""引號"""';
    await page.evaluate(text=>navigator.clipboard.writeText(text),tsv);
    await page.locator("#newRowsPaste").press("Control+V");
    await page.locator("#addRowForm button[value=paste]").click();
    assert.match(await page.locator("#pageRange").innerText(),/3 列/);
    await page.click("#copyTableBtn");
    await page.waitForFunction(async()=> (await navigator.clipboard.readText()).startsWith("sid\teid\tnote"));
    const copied=(await page.evaluate(()=>navigator.clipboard.readText())).replace(/\r\n/g,"\n");
    assert.ok(copied.includes('"一行\n二行"') && copied.includes('"含""引號"""'));
    await page.evaluate(()=>navigator.clipboard.writeText("s03\te03\tupdate\ns04\te04\tappend"));
    await page.locator('.cell[data-row="2"][data-col="0"]').press("Control+V");
    assert.match(await page.locator("#pageRange").innerText(),/4 列/);
    assert.equal(await page.locator('.cell[data-row="2"][data-col="2"]').textContent(),"update");
    await page.setViewportSize({width:390,height:844});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth), "Mobile viewport must not scroll sideways");
    assert.deepEqual(errors,[]);console.log("Chrome: tab spacing, DSE ER, JSON/HTML downloads, SQL and full-screen controls passed.");
  }finally{await browser.close()}
}
run().catch(e=>{console.error(e);process.exitCode=1});
