// 每个环境一行，保留当前附件和上一版本；只接收已压缩加密的数据。
// 附件写入方式参照金山官方“设置图片与附件类型值”。
var ATT_PROTOCOL = 'account-browser-wps-attachment-v2';
var ATT_FIELDS = ['环境编号', '环境名称', '版本', '来源设备', '保存时间', '环境文件', '上一版本'];
function attReply(ok, code, record) { return {protocol:ATT_PROTOCOL,ok:ok,code:code || '',record:record || null}; }
function attSheet(create) {
  for (var i = 1; i <= Application.Sheets.Count; i++) {
    var s = Application.Sheets.Item(i);
    if (s.Name === '账号附件同步') return s;
  }
  if (!create) return null;
  return Application.Sheets.Add(null, Application.Sheets.Count, 'xlEtDataBaseSheet', {
    name:'账号附件同步', views:[{name:'表格视图',type:'Grid'}],
    fields:ATT_FIELDS.map(function(n) {return {fieldType:n === '环境文件' || n === '上一版本' ? 'Attachment' : 'SingleLineText',args:{fieldName:n,fieldWidth:24}};})
  });
}
function attView(s) {var views = s.Views; return typeof views === 'function' ? views(1) : views.Item(1);}
function attRange(s) {return attView(s).RecordRange;}
function attValues(range, index, fields) {
  var v = range.Item(index, fields.map(function(n) {return '@' + n;})).Value;
  if (Array.isArray(v) && Array.isArray(v[0])) v = v[0];
  return Array.isArray(v) ? v : [v];
}
function attFind(range, id) {
  if (range.Count > 50) throw new Error('isolation');
  var found = null;
  for (var i = 1; i <= range.Count; i++) {
    var v = attValues(range, i, ATT_FIELDS.slice(0,5));
    if (v[0] === id) {if (found) throw new Error('isolation'); found = {index:i,values:v};}
  }
  return found;
}
function attFile(value, depth) {
  if (!value || depth > 6 || typeof value !== 'object') return null;
  var link = value.LinkUrl || value.linkUrl, name = value.FileName || value.fileName;
  if (typeof link === 'string' && link && typeof name === 'string') return {url:link,fileName:name,size:Number(value.Size || value.size || 0)};
  if (value.Value && value.Value !== value) {var nested = attFile(value.Value, depth + 1); if (nested) return nested;}
  var keys = Object.keys(value);
  for (var i = 0; i < keys.length; i++) {
    if (keys[i] === 'Value') continue;
    var result = attFile(value[keys[i]], depth + 1); if (result) return result;
  }
  return null;
}
function attRecord(range, row, id) {
  if (!row || !row.values[2] || row.values[2] === '0') return {profileId:id,version:'0',device:'',savedAt:'',attachment:null};
  var file = attFile(attPublishedValue(range, row, id), 0);
  return {profileId:id,version:String(row.values[2]),device:String(row.values[3] || ''),savedAt:String(row.values[4] || ''),attachment:file};
}
function attPublishedValue(range, row, id) {
  var fields = ['@环境文件','@上一版本'];
  for (var i = 0; i < fields.length; i++) {
    var value = range.Item(row.index, fields[i]).Value, file = attFile(value, 0);
    if (file && (file.fileName === id + '-' + row.values[2] + '.txt' || file.fileName === id + '-' + row.values[2] + '.abpack')) return value;
  }
  throw new Error('read');
}
function attachmentMain() {
  var a = Context.argv || {}, stage = 'format';
  if (a.protocol !== ATT_PROTOCOL || !/^[A-Za-z0-9_-]{1,80}$/.test(a.profileId || '') || ['read','save'].indexOf(a.action) < 0) return attReply(false,'format');
  try {
    stage = 'sheet';
    var sheet = attSheet(a.action === 'save');
    if (!sheet) return attReply(true,'',{profileId:a.profileId,version:'0',device:'',savedAt:'',attachment:null});
    var range = attRange(sheet), row = attFind(range,a.profileId);
    stage = 'read';
    if (a.action === 'read') return attReply(true,'',attRecord(range,row,a.profileId));
    var version = row ? String(row.values[2] || '0') : '0';
    if (a.baseVersion !== version) return attReply(false,'conflict');
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(a.version || '') || a.version === version ||
        a.fileFormat !== 'text-base64-v1' || typeof a.fileBase64 !== 'string' || !a.fileBase64.length || a.fileBase64.length > 3728272 || !/^[A-Za-z0-9+/]*={0,2}$/.test(a.fileBase64) ||
        typeof a.device !== 'string' || a.device.length > 60 || typeof a.name !== 'string' || a.name.length > 200) return attReply(false,'format');
    stage = 'upload';
    var input = [{fileData:'data:text/plain;base64,' + a.fileBase64,fileName:a.profileId + '-' + a.version + '.txt'}];
    // 2.0 访问不存在的旧版全局方法时，连 typeof 检查也可能抛错。
    var legacyUpload;
    try { legacyUpload = DBCellValue; } catch (unavailable) {}
    // 附件必须单独赋值；先保留已发布的文件，最后才提交新版本。
    stage = 'write';
    range = attRange(sheet); row = attFind(range,a.profileId);
    if ((row ? String(row.values[2] || '0') : '0') !== a.baseVersion) return attReply(false,'conflict');
    var previous = row && row.values[2] && row.values[2] !== '0' ? attPublishedValue(range,row,a.profileId) : null;
    if (!row) {
      console.log('附件保存：创建记录');
      range.Add(1,undefined,1); row = {index:1};
      range.Item(row.index, '@环境编号').Value = a.profileId;
    }
    if (previous) range.Item(row.index, '@上一版本').Value = previous;
    console.log('附件保存：写入文件');
    // 按旧版附件示例，直接向可调用的记录范围赋值。
    var view = attView(sheet);
    if (typeof legacyUpload === 'function') view.RecordRange(row.index, '@环境文件').Value = DBCellValue(input);
    else view.RecordRange(row.index, '@环境文件').Value = Application.DBCellValue(input);
    var uploaded = attFile(range.Item(row.index, '@环境文件').Value,0);
    if (!uploaded || uploaded.fileName !== a.profileId + '-' + a.version + '.txt') throw new Error('read');
    console.log('附件保存：提交版本');
    range.Item(row.index,ATT_FIELDS.slice(0,5).map(function(n){return '@' + n;})).Value = [a.profileId,a.name,a.version,a.device,new Date().toISOString()];
    stage = 'read';
    return attReply(true,'',attRecord(attRange(sheet),attFind(attRange(sheet),a.profileId),a.profileId));
  } catch (e) {
    var code = e && (e.message === 'isolation' || e.message === 'read') ? e.message : stage;
    return attReply(false,code);
  }
}
return attachmentMain();
