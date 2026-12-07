// 账号同步专用云端脚本：只保存加密分片，不接触解密口令。
var SYNC_PROTOCOL = 'account-browser-wps-v1';
var SYNC_FIELDS = ['标记', '类型', '版本', '序号', '数据', '来源设备', '保存时间'];
function syncReply(ok, code, record) { return { protocol: SYNC_PROTOCOL, ok: ok, code: code || '', record: record || null }; }
function syncSheet(id, create) {
  var name = '账号加密同步_' + id;
  if (Application.Sheet && Application.Record) {
    var sheets = Application.Sheet.GetSheets() || [];
    for (var i = 0; i < sheets.length; i++) if ((sheets[i].name || sheets[i].Name) === name)
      return { id: sheets[i].id || sheets[i].Id, raw: null };
    if (!create) return null;
    var meta = Application.Sheet.CreateSheet({ Name: name, Views: [{ name: '表格视图', type: 'Grid' }],
      Fields: SYNC_FIELDS.map(function(n) { return { name: n, type: n === '数据' ? 'MultiLineText' : 'SingleLineText' }; }) });
    return { id: meta.id || meta.Id, raw: null };
  }
  for (var j = 1; j <= Application.Sheets.Count; j++) {
    var raw = Application.Sheets.Item(j);
    if (raw.Name === name) return { id: raw.Id, raw: raw };
  }
  if (!create) return null;
  var raw = Application.Sheets.Add(null, Application.Sheets.Count, 'xlEtDataBaseSheet', {
    name: name, views: [{ name: '表格视图', type: 'Grid' }],
    fields: SYNC_FIELDS.map(function(n) { return { fieldType: n === '数据' ? 'MultiLineText' : 'SingleLineText', args: { fieldName: n, fieldWidth: 24 } }; })
  });
  return { id: raw.Id, raw: raw };
}
function syncRange(sheet) { var views = sheet.raw.Views; return (typeof views === 'function' ? views(1) : views.Item(1)).RecordRange; }
function syncRows(sheet) {
  if (!sheet) return [];
  if (sheet.raw) {
    var range = syncRange(sheet), rows = [];
    if (range.Count > 1000) throw new Error('history');
    for (var i = 1; i <= range.Count; i++) {
      var values = range.Item(i, SYNC_FIELDS.map(function(n) { return '@' + n; })).Value;
      if (Array.isArray(values) && Array.isArray(values[0])) values = values[0];
      if (!Array.isArray(values)) throw new Error('format');
      var fields = {};
      for (var j = 0; j < SYNC_FIELDS.length; j++) fields[SYNC_FIELDS[j]] = values[j] == null ? '' : String(values[j]);
      rows.push({ id: i, fields: fields });
    }
    return rows;
  }
  var response = Application.Record.GetRecords({ SheetId: sheet.id, MaxRecords: 1001, PageSize: 1001 });
  var rows = Array.isArray(response) ? response : response && (response.records || response.Records);
  if (!Array.isArray(rows) || rows.length > 1000 || response.has_more || response.hasMore || response.HasMore) throw new Error('history');
  return rows;
}
function syncWrite(sheet, rows, create) {
  if (sheet.raw) {
    for (var i = 0; i < rows.length; i++) {
      var range = syncRange(sheet), row = rows[i];
      if (create) { range.Add(1, undefined, 1); row.id = 1; }
      var keys = Object.keys(row.fields);
      range.Item(row.id, keys.map(function(n) { return '@' + n; })).Value = keys.map(function(n) { return row.fields[n]; });
    }
  } else if (create) Application.Record.CreateRecords({ SheetId: sheet.id, Records: rows });
  else Application.Record.UpdateRecords({ SheetId: sheet.id, Records: rows });
}
function syncManifest(rows, id) {
  var matches = rows.filter(function(r) { var f = r.fields || r.Fields || {}; return f['类型'] === '清单'; });
  if (matches.length > 1) throw new Error('isolation');
  if (!matches.length) return null;
  var row = matches[0], f = row.fields || row.Fields;
  if (f['标记'] !== SYNC_PROTOCOL + ':' + id || !f['版本']) throw new Error('isolation');
  return row;
}
function syncRead(rows, id) {
  var row = syncManifest(rows, id);
  if (!row) return { profileId: id, version: '0', device: '', savedAt: '', chunks: [] };
  var f = row.fields || row.Fields, count = Number(f['数据']);
  if (!Number.isInteger(count) || count < 1 || count > 256) throw new Error('chunks');
  var parts = rows.filter(function(r) { var p = r.fields || r.Fields; return p['标记'] === SYNC_PROTOCOL + ':' + id && p['类型'] === '分片' && p['版本'] === f['版本']; });
  if (parts.length !== count) throw new Error('chunks');
  var chunks = new Array(count);
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i].fields || parts[i].Fields, index = Number(p['序号']);
    if (!Number.isInteger(index) || index < 0 || index >= count || chunks[index] !== undefined ||
        typeof p['数据'] !== 'string' || !p['数据'].length || p['数据'].length > 1800) throw new Error('chunks');
    chunks[index] = p['数据'];
  }
  return { profileId: id, version: f['版本'], device: f['来源设备'] || '', savedAt: f['保存时间'] || '', chunks: chunks };
}
function syncMain() {
  var a = Context.argv || {};
  if (a.protocol !== SYNC_PROTOCOL || !/^[A-Za-z0-9_-]{1,80}$/.test(a.profileId || '')) return syncReply(false, 'protocol');
  if (['read', 'save'].indexOf(a.action) === -1) return syncReply(false, 'action');
  try {
    var sheet = syncSheet(a.profileId, a.action === 'save'), rows = syncRows(sheet), current = syncRead(rows, a.profileId);
    if (a.action === 'read') return syncReply(true, '', current);
    if (a.baseVersion !== current.version) return syncReply(false, 'conflict');
    if (!Array.isArray(a.chunks) || !a.chunks.length || a.chunks.length > 256 ||
        a.chunks.some(function(c) { return typeof c !== 'string' || !c.length || c.length > 1800; }) ||
        typeof a.version !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(a.version) || a.version === current.version ||
        typeof a.device !== 'string' || !a.device.trim() || a.device.length > 60) return syncReply(false, 'content');
    if (rows.length + a.chunks.length + 1 > 1000) return syncReply(false, 'history');
    var marker = SYNC_PROTOCOL + ':' + a.profileId;
    syncWrite(sheet, a.chunks.map(function(c, i) { return { fields: { '标记': marker, '类型': '分片', '版本': a.version, '序号': String(i), '数据': c } }; }), true);
    // Publish the manifest only after all immutable encrypted chunks exist.
    rows = syncRows(sheet);
    if (syncRead(rows, a.profileId).version !== a.baseVersion) return syncReply(false, 'conflict');
    var manifest = syncManifest(rows, a.profileId), savedAt = new Date().toISOString();
    syncWrite(sheet, [{ id: manifest && (manifest.id || manifest.Id), fields: { '标记': marker, '类型': '清单', '版本': a.version,
      '序号': '', '数据': String(a.chunks.length), '来源设备': a.device, '保存时间': savedAt } }], !manifest);
    var result = syncRead(syncRows(sheet), a.profileId);
    if (result.version !== a.version || result.chunks.join('') !== a.chunks.join('')) return syncReply(false, 'write');
    return syncReply(true, '', result);
  } catch (e) { return syncReply(false, 'script'); }
}
return syncMain();
