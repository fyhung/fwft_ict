/* Shared by the visual designer and its regression tests. */
const StudioSchema = (() => {
  const quote = name => '"' + name.replaceAll('"', '""') + '"';
  const tokenPattern = /--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[\w\u0080-\uFFFF]+|[^\s]/gu;
  const tokens = sql => [...sql.matchAll(tokenPattern)].filter(m => !m[0].startsWith("--") && !m[0].startsWith("/*"));
  const canonical = sql => JSON.stringify(tokens(sql).map(([s]) =>
    s.startsWith("'") ? s : s.replace(/^"|"$/g, "").replaceAll('""', '"').toLowerCase()));

  // Keep original column and table clauses, including nested or quoted commas.
  function clauses(sql) {
    const parts = [], stream = tokens(sql);
    let depth = 0, start, close;
    if (!/^CREATE\s+TABLE\s/i.test(sql)) throw Error("此類資料表請使用 SQL 編輯。");
    for (const match of stream) {
      const value = match[0];
      if (value === "(" && depth++ === 0) start = match.index + 1;
      if ((value === "," && depth === 1) || (value === ")" && --depth === 0)) {
        parts.push(sql.slice(start, match.index).trim());
        start = match.index + 1;
        if (value === ")") { close = start; break; }
      }
    }
    if (!close || sql.slice(close).trim().replace(/;$/, "")) throw Error("此進階資料表請使用 SQL 編輯。");
    return parts;
  }

  function column(field, single, maskClause, rangeClause) {
    let sql = quote(field.name) + " " + field.type;
    if (single && field.pk) sql += " PRIMARY KEY" + (field.type === "INTEGER" ? " AUTOINCREMENT" : "");
    if (field.required && !(single && field.pk && field.type === "INTEGER")) sql += " NOT NULL";
    if (field.unique && !field.pk) sql += " UNIQUE";
    if (String(field.def ?? "").trim()) sql += " DEFAULT " + field.def.trim();
    if (field.mask) sql += " " + maskClause(field);
    if (field.min || field.max) sql += " " + rangeClause(field);
    return sql;
  }

  function keys(fields) {
    const pk = fields.filter(f => f.pk);
    const rules = pk.length > 1 ? ["PRIMARY KEY (" + pk.map(f => quote(f.name)).join(", ") + ")"] : [];
    for (const f of fields.filter(f => f.foreign)) {
      rules.push("FOREIGN KEY (" + quote(f.name) + ") REFERENCES " + quote(f.refTable) + " (" + quote(f.refColumn) + ")");
    }
    return rules;
  }
  const tableRule = s => /^(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK)\b/i.test(s);
  const editableRule = s => /^(?:UNIQUE|CHECK)\s*\(/i.test(s);
  function plan(sql, before, after, definition, extra) {
    const parts = clauses(sql), raw = parts.filter(s => !tableRule(s)), rules = parts.filter(tableRule);
    if (raw.length !== before.length) throw Error("無法完整保留這個資料表的欄位，請使用 SQL 編輯。");
    const single = list => list.filter(f => f.pk).length === 1;
    const defs = after.map(f => {
      const wanted = definition(f, single(after)), i = before.findIndex(b => b.name === f.original);
      if (i < 0) return wanted;
      const old = before[i], prior = definition(old, single(before));
      if (canonical(prior) === canonical(wanted)) {
        if (f.pk && single(after) && f.type !== "INTEGER" && !old.storedRequired) return raw[i] + " NOT NULL";
        return raw[i];
      }
      const legacy = prior.replace(" NOT NULL", "");
      if (canonical(raw[i]) !== canonical(prior) && !(old.pk && !old.storedRequired && canonical(raw[i]) === canonical(legacy))) {
        throw Error("欄位「" + old.name + "」含有自訂 SQL 定義。請在 SQL 頁修改，以保留限制。");
      }
      return wanted;
    });
    const oldKeys = keys(before), newKeys = keys(after);
    // Keep SQL-defined composite key order and foreign-key actions during field moves.
    const sameKeys = before.every(b => {
      const f = after.find(a => a.original === b.name);
      return f ? (!b.pk && !b.foreign && !f.pk && !f.foreign ||
        b.name === f.name && b.pk === f.pk && b.foreign === f.foreign &&
        b.refTable === f.refTable && b.refColumn === f.refColumn) : !b.pk && !b.foreign;
    }) && after.every(f => f.original || !f.pk && !f.foreign);
    let kept = rules.filter(s => !editableRule(s));
    if (!sameKeys) {
      if (raw.some(s => tokens(s).some(([t]) => t.toUpperCase() === "REFERENCES")))
        throw Error("此資料表使用欄位內的 REFERENCES。請在 SQL 頁修改鍵值，以保留原有關係。");
      if (kept.some(s => !oldKeys.some(k => canonical(k) === canonical(s)))) throw Error("請在 SQL 頁修改進階資料表鍵值。");
      kept = newKeys;
    }
    if (extra.some(s => !editableRule(s) || clauses("CREATE TABLE t (" + s + ")").length !== 1)) throw Error("每行請輸入一項 CHECK 或 UNIQUE 限制。");
    const result = [...defs, ...kept, ...extra];
    if (result.some(s => clauses("CREATE TABLE t (" + s + ")").length !== 1))
      throw Error("每個欄位或限制只可包含一項 SQL 定義。");
    return result;
  }
  return { quote, clauses, column, keys, editableRule, plan };
})();
