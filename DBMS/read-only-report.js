/* Self-contained teacher report; project text is escaped in the static preview. */
const StudioReport = (() => {
  const entities = {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"};
  const escape = value => String(value).replace(/[&<>"']/g, c=>entities[c]);
  const quote = name => '"' + name.replaceAll('"','""') + '"';
  const format = value => {
    if (value===null) return '<span class="null">NULL</span>';
    if (ArrayBuffer.isView(value)) return '<code class="blob">X\''+
      Array.from(value,b=>b.toString(16).padStart(2,"0")).join("")+"'</code>";
    return escape(value);
  };
  const header = names => "<thead><tr>"+names.map(n=>'<th scope="col">'+escape(n)+"</th>").join("")+"</tr></thead>";
  const row = values => "<tr>"+values.map(v=>"<td>"+format(v)+"</td>").join("")+"</tr>";

  // Shared by the static saved-query previews and the exported worker.
  function readQuery(copy, sql, limit) {
    const results=[];
    let statements;
    try {
      copy.run("PRAGMA query_only=ON");
      statements=copy.iterateStatements(sql);
      for(const stmt of statements){
        if(results.length>=12)throw Error("每次最多執行 12 個陳述式，請分段查詢。");
        const text=stmt.getSQL();
        const code=text.replace(/--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|\x60(?:\x60\x60|[^\x60])*\x60|\[[^\]]*\]/g," ");
        if(!/^\s*;*\s*(SELECT|WITH|VALUES|EXPLAIN)\b/i.test(code))
          throw Error("唯讀報告不執行修改資料或設定的 SQL。");
        if(/\?|[:@$][\w\u0080-\uFFFF]/.test(code))
          throw Error("此查詢需要輸入參數；已儲存的 SQL 不包含參數值。");
        const columns=stmt.getColumnNames(), rows=[];
        let truncated=false;
        while(stmt.step()){
          if(rows.length===limit){truncated=true;break}
          rows.push(stmt.get(null,{useBigInt:true}));
        }
        results.push({columns, rows, truncated});
      }
    }catch(error){
      const message=/readonly|read.only/i.test(error.message)
        ?"唯讀報告不執行修改資料或設定的 SQL。":error.message;
      results.push({error:message});
    }finally{
      if(statements)try{while(!statements.next().done){/* release without stepping */}}catch{}
    }
    return results;
  }

  function queryResults(openSnapshot, sql, limit) {
    let copy;
    try { copy=openSnapshot(); return readQuery(copy, sql, limit); }
    catch(error) { return [{error:error.message}]; }
    finally { copy?.close(); }
  }

  function workerMain() {
    self.onmessage=async ({data:{wasm,bytes,sql}})=>{
      let copy;
      try {
        const SQL=await initSqlJs({wasmBinary:wasm});
        copy=new SQL.Database(bytes);
        self.postMessage(readQuery(copy,sql,5000));
      } catch(error) { self.postMessage([{error:error.message}]); }
      finally { copy?.close(); }
    };
  }

  // Serialized into the export. Use textContent when showing query results.
  function consoleMain() {
    const $=selector=>document.querySelector(selector);
    const editor=$("#teacher-sql"),run=$("#teacher-run"),status=$("#teacher-status"),output=$("#teacher-results");
    const blobText=id=>atob($("#"+id).textContent);
    const bytes=id=>Uint8Array.from(blobText(id),c=>c.charCodeAt(0));
    function element(tag,text){
      const node=document.createElement(tag);
      if(text!==undefined)node.textContent=text;
      return node;
    }
    function render(results){
      const fragment=document.createDocumentFragment();
      results.forEach(({columns,rows,truncated,error},i)=>{
        const title="結果 "+(i+1);
        if(error){fragment.append(element("p",title+"未產生："+error));return}
        const table=element("table"), header=table.createTHead().insertRow(), body=table.createTBody();
        for(const name of columns){const th=element("th",name);th.scope="col";header.append(th)}
        for(const row of rows){
          const tr=body.insertRow();
          for(const value of row){
            const td=tr.insertCell();
            td.textContent=value===null?"NULL":ArrayBuffer.isView(value)?"X'"+Array.from(value,b=>b.toString(16).padStart(2,"0")).join("")+"'":String(value);
            if(value===null)td.className="null";
          }
        }
        const wrap=element("div");wrap.className="scroll";wrap.tabIndex=0;
        wrap.setAttribute("role","region");wrap.setAttribute("aria-label",title);wrap.append(table);
        fragment.append(element("h3",title+"（"+rows.length+" 列"+(truncated?"，只列前 5,000 列":"")+"）"),wrap);
      });
      output.replaceChildren(fragment);
      status.textContent=results.some(r=>r.error)?"有陳述式未能執行。":results.length?"查詢完成。":"沒有可執行的陳述式。";
    }
    async function execute(){
      if(run.disabled || !editor.value.trim())return;
      run.disabled=true;status.textContent="正在執行唯讀查詢…";output.replaceChildren();
      let worker,url,timer;
      try {
        url=URL.createObjectURL(new Blob([bytes("teacher-worker")],{type:"text/javascript;charset=utf-8"}));
        worker=new Worker(url);
        const wasm=bytes("teacher-wasm"),snapshot=bytes("teacher-db");
        const results=await new Promise((resolve,reject)=>{
          worker.onmessage=e=>resolve(e.data);
          worker.onerror=()=>reject(Error("無法啟動離線查詢引擎。"));
          timer=setTimeout(()=>reject(Error("查詢超過 8 秒，已停止。請縮小查詢範圍再試。")),8000);
          worker.postMessage({wasm,bytes:snapshot,sql:editor.value},[wasm.buffer,snapshot.buffer]);
        });
        render(results);
      }catch(error){status.textContent=error.message}
      finally{
        clearTimeout(timer);worker?.terminate();if(url)URL.revokeObjectURL(url);run.disabled=false;
      }
    }
    run.disabled=false;
    run.onclick=execute;
    editor.onkeydown=e=>{if(e.key==="Enter" && (e.ctrlKey||e.metaKey)){e.preventDefault();execute()}};
    for(const button of document.querySelectorAll("[data-load-sql]")){
      button.hidden=false;
      button.onclick=()=>{editor.value=button.dataset.loadSql;editor.focus();};
    }
  }

  function base64(bytes){
    let text="";
    for(let i=0;i<bytes.length;i+=32768)text+=String.fromCharCode(...bytes.subarray(i,i+32768));
    return btoa(text);
  }
  const resultLimit=5000;
  function build(db, {name, order, queries, validation=()=>new Map(), openSnapshot, runtime}) {
    const nonce=runtime?crypto.randomUUID():"";
    const scriptPolicy=runtime?`script-src 'nonce-${nonce}' 'wasm-unsafe-eval'; worker-src blob:; `:"";
    const data = (sql, args=[]) => db.exec(sql,args)[0]?.values || [];
    const tables = new Map(data(`SELECT s.name,s.sql FROM main.sqlite_schema AS s
      JOIN pragma_table_list AS t ON t.schema='main' AND t.name=s.name
      WHERE t.type IN ('table','virtual') AND s.name NOT GLOB 'sqlite_*' ORDER BY s.name`));
    const names = [...new Set([...order.filter(t=>tables.has(t)), ...tables.keys()])];
    const parts = [`<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; ${scriptPolicy}style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${escape(name)} — ICT Browser Database Studio</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f7f4fa;color:#271933;font:15px/1.6 system-ui,sans-serif;overflow-wrap:anywhere}
main{max-width:1240px;margin:auto;padding:24px 16px}h1,h2,h3{line-height:1.25;margin:0 0 12px}p{margin:0 0 12px}a{color:#56317e}
nav,section{background:white;border:1px solid #ded4e7;border-radius:10px;padding:16px;margin-bottom:18px}
nav ul{display:flex;gap:6px 20px;flex-wrap:wrap;padding-left:20px;margin:0}
details{margin-top:10px}summary{cursor:pointer;font-weight:650}pre{white-space:pre-wrap;margin:8px 0;background:#f5f0f8;padding:10px;border-radius:6px}
.scroll{overflow:auto;max-height:64vh;margin:8px 0;border:1px solid #ded4e7}.scroll:focus-visible{outline:2px solid #653590}
table{border-collapse:separate;border-spacing:0;width:100%;text-align:left}th,td{padding:5px 10px;border-bottom:1px solid #ded4e7;vertical-align:top}
th{position:sticky;top:0;white-space:nowrap;background:#ede5f4}td{min-width:70px;max-width:440px;white-space:pre-wrap}tbody tr:nth-child(even){background:#faf8fb}
.report-about{margin:0 0 14px;padding-left:10px;border-left:2px solid #ded4e7}.report-about p{margin:0}.report-about .credit{color:#695d72;font-size:.88rem}
#teacher-sql{display:block;width:100%;min-height:100px;resize:vertical;padding:10px;font:14px/1.5 monospace;border:1px solid #cfc0df;border-radius:8px;margin:4px 0 8px}
#teacher-console button,[data-load-sql]{padding:5px 10px;border:1px solid #cfc0df;border-radius:7px;background:#f5f0f8;color:#392353;font:inherit;cursor:pointer}
#teacher-console button:disabled{opacity:.55;cursor:default}#teacher-status{margin-top:8px;color:#5d496c}
.null{color:#695d72;font-style:italic}.blob{word-break:break-all}
@media print{body{background:white}.scroll{max-height:none;overflow:visible}th{position:static}nav,.jump{display:none}}
</style></head><body><main id="top">
<h1>${escape(name)}</h1><p>ICT Browser Database Studio · 唯讀快照 · ${escape(new Date().toLocaleString("zh-HK"))}</p>
<aside class="report-about" aria-label="關於本專案">
<p>ICT SBA 資料庫工具 · Microsoft Access 的瀏覽器替代選擇</p>
<p class="credit">fyhung 製作（ChatGPT 6.2 sol 協助） · 東華三院馮黃鳳亭中學 · 2026 Christmas</p>
</aside>
<p>${runtime?"此檔包含完整資料，頁尾可離線執行 SQL 查詢，但不能修改資料或表設計。":"此頁只供閱覽，列出完整資料、表設計及已儲存的 SQL 結果；不能編輯或執行新查詢。"}</p>
<nav aria-label="目錄"><h2>目錄</h2><ul>${names.map((t,i)=>`<li><a href="#table-${i+1}">${escape(t)}</a></li>`).join("")}<li><a href="#saved-sql">已儲存的 SQL</a></li>${runtime?'<li><a href="#teacher-console">SQL 查詢 ↓</a></li>':""}</ul></nav>`];
    if(!names.length)parts.push("<p>沒有資料表。</p>");
    names.forEach((table,i)=>{
      const fields = data("SELECT name,type,\"notnull\",dflt_value,pk,hidden FROM pragma_table_xinfo(?, 'main')",[table]);
      const links = data('SELECT "from","table","to" FROM pragma_foreign_key_list(?, \'main\')',[table]);
      const unique = data('SELECT name FROM pragma_index_list(?, \'main\') WHERE "unique"=1 AND partial=0',[table])
        .map(([idx])=>data("SELECT name FROM pragma_index_info(?, 'main')",[idx]).map(([key])=>key));
      const rules=validation(table);
      const design=fields.map(([field,type,required,def,pk,hidden])=>[
        field, type||"—",pk||"—",required?"是":"—",unique.some(k=>k.length===1 && k[0]===field)?"是":"—",def??"—",
        links.filter(([source])=>source===field).map(([,parent,target])=>target===null?parent+"（主鍵）":parent+"."+target).join("、")||"—",
        rules.get(field)||"—",hidden===1?"隱藏":hidden?"產生欄位":"—"
      ]);
      const extras=data("SELECT sql FROM main.sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name",[table]);
      parts.push(`<section id="table-${i+1}"><h2>${escape(table)}</h2><a class="jump" href="#top">返回目錄</a>
${runtime?` <button type="button" hidden data-load-sql="${escape("SELECT * FROM "+quote(table)+";")}">查詢此表</button>`:""}
<details><summary>資料表設計</summary>
<div class="scroll" tabindex="0" role="region" aria-label="資料表設計"><table>${header(["欄位","類型","主鍵次序","NOT NULL","唯一","預設值","外鍵","輸入驗證","備註"])}<tbody>${design.map(row).join("")}</tbody></table></div>
<h3>SQLite 定義</h3><pre>${escape([tables.get(table),...extras.flat()].filter(Boolean).join(";\n\n"))}</pre></details>`);
      const stmt=db.prepare("SELECT * FROM main."+quote(table));
      try{
        const columns=stmt.getColumnNames(),rows=[];
        while(stmt.step()){
          rows.push(row(stmt.get(null,{useBigInt:true})));
        }
        parts.push(`<details open><summary>完整資料（${rows.length} 列）</summary><div class="scroll" tabindex="0" role="region" aria-label="完整資料"><table>${header(columns)}<tbody>`);
        for(const html of rows)parts.push(html);
        parts.push("</tbody></table></div></details></section>");
      } finally{stmt.free()}
    });
    parts.push('<section id="saved-sql"><h2>已儲存的 SQL</h2><a class="jump" href="#top">返回目錄</a>');
    if(!queries.length)parts.push("<p>沒有已儲存的 SQL。</p>");
    for(const query of queries){
      parts.push("<details><summary>"+escape(query.name)+"</summary><pre>"+escape(query.sql)+"</pre>");
      if(runtime)parts.push(`<button type="button" hidden data-load-sql="${escape(query.sql)}">載入到 SQL 查詢</button>`);
      if(openSnapshot)for(const [i,result] of queryResults(openSnapshot,query.sql,resultLimit).entries()){
        const title="結果 "+(i+1);
        if(result.error){parts.push("<p>"+title+"未產生："+escape(result.error)+"</p>");continue}
        if(!result.columns.length){parts.push("<p>"+title+"沒有結果表。</p>");continue}
        parts.push("<h3>"+title+"（"+result.rows.length+" 列"+(result.truncated?"，只列前 5,000 列":"")+"）</h3>",
          '<div class="scroll" tabindex="0" role="region" aria-label="'+title+'"><table>'+header(result.columns)+"<tbody>",
          ...result.rows.map(row),"</tbody></table></div>");
      }
      parts.push("</details>");
    }
    parts.push("</section>");
    if(runtime)parts.push(`<section id="teacher-console"><h2>SQL 查詢</h2>
<p>可跨表執行 JOIN、子查詢等唯讀查詢。每個結果最多顯示 5,000 列。</p>
<label for="teacher-sql">SQL 陳述式</label>
<textarea id="teacher-sql" spellcheck="false" placeholder="輸入 SELECT 查詢">${names.length?escape("SELECT * FROM "+quote(names[0])+" LIMIT 100;"):""}</textarea>
<button type="button" id="teacher-run" disabled>執行查詢</button>
<p id="teacher-status" role="status"></p><div id="teacher-results"></div>
<noscript><p>請用支援 JavaScript 的瀏覽器開啟本檔以執行 SQL。上方的完整報告不需 JavaScript。</p></noscript></section>`);
    parts.push("</main>");
    if(runtime){
      const worker=runtime.loader+"\n;"+readQuery.toString()+"\n;("+workerMain.toString()+")();";
      parts.push(`<script type="application/octet-stream" id="teacher-worker">${base64(new TextEncoder().encode(worker))}</script>`,
        `<script type="application/octet-stream" id="teacher-wasm">${base64(runtime.wasm)}</script>`,
        `<script type="application/octet-stream" id="teacher-db">${base64(runtime.snapshot)}</script>`,
        `<script nonce="${nonce}">(${consoleMain.toString()})();</script>`);
    }
    parts.push("</body></html>");
    return new Blob(parts,{type:"text/html;charset=utf-8"});
  }
  return {build};
})();
