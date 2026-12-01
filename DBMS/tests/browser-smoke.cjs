// Offline browser smoke test; use an installed Chrome/Edge via DBMS_CHROME.
const {chromium}=require("playwright-core");
const assert=require("node:assert/strict");
const fs=require("node:fs/promises"),path=require("node:path");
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
      if(u.hostname==="studio.test"&&["index.html","project-store.js","schema-tools.js"].includes(file))
        return r.fulfill({path:path.join(assets,file),contentType:file.endsWith(".html")?"text/html; charset=utf-8":"application/javascript"});
      return r.abort();
    });
    await page.goto("http://studio.test/index.html");await page.locator("#loader").waitFor({state:"hidden"});
    await page.click("#sampleDb");await page.click('[data-view="er"]');
    const card=page.locator(".er-card").first(),name=await card.getAttribute("data-er-table");
    await card.click({trial:true,position:{x:25,y:20}});
    const pos=await card.boundingBox();
    await page.mouse.move(pos.x+25,pos.y+20);await page.mouse.down();await page.mouse.move(pos.x+95,pos.y+50,{steps:6});await page.mouse.up();
    await page.click("#erToggleFieldsBtn");
    await page.click('[data-view="data"]');await page.click("#columnOrder");await page.locator("#orderFields div button").nth(1).click();
    await page.keyboard.press("Escape");
    const result=page.waitForEvent("download");await page.click("#downloadBtn");
    const file=await (await result).path(),backup=JSON.parse(await fs.readFile(file,"utf8"));
    assert.ok(backup.ui.erPositions.some(p=>p.table===name));assert.ok(backup.ui.displayOrders[0].columns.length>=2);
    await page.click("#newBtn");await page.locator("#fileInput").setInputFiles({name:"lesson.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(backup))});
    await page.waitForFunction(()=>document.querySelector("#projectName").value==="班別與學生");
    await page.click('[data-view="er"]');
    assert.ok(Math.abs(parseFloat(await card.evaluate(e=>e.style.left))-backup.ui.erPositions[0].position.x)<0.01);
    await page.click('[data-view="sql"]');await page.fill("#sqlEditor","SELECT count(*) FROM students;");await page.click("#runSqlBtn");
    assert.match(await page.locator("#resultsWrap").innerText(),/3/);
    assert.deepEqual(errors,[]);console.log("Chrome: ER drag, JSON export/import, display order and restored SQL passed.");
  }finally{await browser.close()}
}
run().catch(e=>{console.error(e);process.exitCode=1});
