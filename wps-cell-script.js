// 每个环境一行；附件由本机下载核对后发布，旧单格与分段只读兼容。
var CELL_PROTOCOL='account-browser-wps-cell-v1';
var CELL_PART_SIZE=26000,CELL_MAX_PARTS=8;
var CELL_MAX_TXT=2097152;
var CELL_FIELDS=['环境编号','环境名称','版本','来源设备','保存时间','压缩数据','上一版本'];
function cellReply(ok,code,record){return {protocol:CELL_PROTOCOL,lockSupported:true,segmentedSupported:true,txtSupported:true,clientVerifySupported:true,ok:ok,code:code||'',record:record||null};}
function cellSheet(create){
  for(var i=1;i<=Application.Sheets.Count;i++){var s=Application.Sheets.Item(i);if(s.Name==='账号单格同步')return s;}
  if(!create)return null;
  return Application.Sheets.Add(null,Application.Sheets.Count,'xlEtDataBaseSheet',{
    name:'账号单格同步',views:[{name:'表格视图',type:'Grid'}],fields:CELL_FIELDS.map(function(n){
      return {fieldType:n==='压缩数据'||n==='上一版本'?'MultiLineText':'SingleLineText',args:{fieldName:n,fieldWidth:24}};
    })});
}
function cellRange(sheet){var views=sheet.Views;return (typeof views==='function'?views(1):views.Item(1)).RecordRange;}
function cellMeta(range,index){return CELL_FIELDS.slice(0,5).map(function(n){var v=range.Item(index,'@'+n).Value;while(Array.isArray(v))v=v[0];return v;});}
function cellFind(range,id){
  var found=null;
  for(var i=1;i<=range.Count;i++){
    var values=cellMeta(range,i);
    if(Array.isArray(values)&&Array.isArray(values[0]))values=values[0];
    if(values[0]===id){if(found)throw new Error('isolation');found={index:i,values:values};}
  }
  return found;
}
function cellPublished(range,row,id,metadataOnly){
  var fields=['@压缩数据','@上一版本'];
  for(var i=0;i<fields.length;i++){
    var text=range.Item(row.index,fields[i]).Value,value=null;
    if(typeof text==='string'){try{value=JSON.parse(text);}catch(e){}}
    if(value&&value.profileId===id&&value.version===row.values[2]){
      var packed=value.packed;
      if(value.format==='txt-v1'){
        if(!Number.isInteger(value.length)||value.length<1||value.length>CELL_MAX_TXT||typeof value.sha256!=='string'||!/^[a-f0-9]{64}$/.test(value.sha256))throw new Error('read');
        packed=metadataOnly?'':cellReadTxt(range,row.index,fields[i],id,value.version,value.length);
      }else if(typeof packed!=='string'){
        if(!Number.isInteger(value.parts)||value.parts<1||value.parts>CELL_MAX_PARTS||!Number.isInteger(value.length)||value.length<1||value.length>CELL_PART_SIZE*CELL_MAX_PARTS||value.parts!==Math.ceil(value.length/CELL_PART_SIZE)||typeof value.sha256!=='string'||!/^[a-f0-9]{64}$/.test(value.sha256))throw new Error('read');
        packed='';
        for(var p=1;p<=value.parts;p++){
          var part;try{part=JSON.parse(range.Item(row.index,fields[i]+'_'+p).Value);}catch(e){throw new Error('read');}
          if(!part||part.profileId!==id||part.version!==value.version||part.index!==p||part.total!==value.parts||typeof part.data!=='string'||part.data.length!==Math.min(CELL_PART_SIZE,value.length-(p-1)*CELL_PART_SIZE))throw new Error('read');
          packed+=part.data;
        }
        if(packed.length!==value.length)throw new Error('read');
      }
      return {field:fields[i],text:text,packed:packed,sha256:value.sha256,locked:value.locked===true,length:value.length,format:value.format};
    }
  }
  throw new Error('read');
}
function cellRecord(range,row,id,clientVerify){
  if(!row||!row.values[2])return {profileId:id,version:'0',device:'',savedAt:'',packed:''};
  var published=cellPublished(range,row,id,clientVerify);
  var record={profileId:id,version:String(row.values[2]),device:String(row.values[3]||''),savedAt:String(row.values[4]||''),packed:published.packed,sha256:published.sha256,locked:published.locked};
  if(clientVerify&&published.format==='txt-v1'){record.attachment=cellTxtMeta(range,row.index,published.field,id,record.version,published.length);record.length=published.length;}
  return record;
}
function cellEnsureTxt(sheet,bank){
  var descriptors=sheet.FieldDescriptors;
    var name=bank.slice(1)+'文本附件',exists=false;
    for(var i=1;i<=descriptors.Count;i++)if(descriptors.Item(i).Name===name){exists=true;break;}
    if(!exists){var result=descriptors.AddField(descriptors.FieldDescriptor('Attachment',name));if(!result||result.Code!==0)throw new Error('schema');}
}
function cellBase64(text){
  var abc='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/',out='';
  for(var i=0;i<text.length;i+=3){var x=text.charCodeAt(i),y=text.charCodeAt(i+1),z=text.charCodeAt(i+2);out+=abc[x>>2]+abc[((x&3)<<4)|(isNaN(y)?0:y>>4)]+(isNaN(y)?'=':abc[((y&15)<<2)|(isNaN(z)?0:z>>6)])+(isNaN(z)?'=':abc[z&63]);}
  return out;
}
function cellFile(value,depth){
  if(!value||typeof value!=='object'||depth>6)return null;
  var name=value.FileName||value.fileName,url=value.LinkUrl||value.linkUrl;
  if(typeof name==='string'&&typeof url==='string')return {name:name,url:url,size:Number(value.Size||value.size||value.FileSize||value.fileSize||0)};
  var keys=Object.keys(value);
  for(var i=0;i<keys.length;i++){var file=cellFile(value[keys[i]],depth+1);if(file)return file;}
  return null;
}
function cellTxtMeta(range,index,bank,id,version,length){
  var file=cellFile(range.Item(index,bank+'文本附件').Value,0);
  if(!file||file.name!==id+'-'+version+'.txt'||file.size&&file.size!==length||!/^https:\/\/(?:[A-Za-z0-9-]+\.)*(?:kdocs\.cn|wps\.cn|wpscdn\.cn|wpscdn\.com|kingsoft\.com|ksyun\.com|kdocscloud\.com)\//.test(file.url))throw new Error('read');
  return file;
}
function cellReadTxt(range,index,bank,id,version,length){
  var file=cellTxtMeta(range,index,bank,id,version,length);
  var response=HTTP.get(file.url,{timeout:10000});
  if(response.status!==200)throw new Error('read');
  var packed=response.text();
  if(typeof packed!=='string'||packed.length!==length||packed.length%4||!/^[A-Za-z0-9+/]*={0,2}$/.test(packed))throw new Error('read');
  return packed;
}
function cellUploadTxt(sheet,index,bank,a){
  var views=sheet.Views,view=typeof views==='function'?views(1):views.Item(1);
  view.RecordRange(index,bank+'文本附件').Value=DBCellValue([{fileData:'data:text/plain;base64,'+cellBase64(a.packed),fileName:a.profileId+'-'+a.version+'.txt'}]);
  return cellTxtMeta(cellRange(sheet),index,bank,a.profileId,a.version,a.packed.length);
}
function cellWrite(range,index,field,body){
  if(body.length>27000)throw new Error('size');
  range.Item(index,field).Value=body;
  if(range.Item(index,field).Value!==body)throw new Error('write');
}
function cellCatalog(range,offset){
  if(!Number.isInteger(offset)||offset<0||offset>range.Count)return cellReply(false,'format');
  var profiles=[],end=Math.min(offset+100,range.Count),seen={};
  for(var i=offset+1;i<=end;i++){
    var values=cellMeta(range,i);
    if(Array.isArray(values)&&Array.isArray(values[0]))values=values[0];
    if(!values[2])continue;
    var id=String(values[0]||'');
    if(!/^[A-Za-z0-9_-]{1,80}$/.test(id)||Object.prototype.hasOwnProperty.call(seen,id))throw new Error('isolation');
    seen[id]=true;
    profiles.push({profileId:id,name:String(values[1]||id),version:String(values[2]),device:String(values[3]||''),savedAt:String(values[4]||'')});
  }
  return {protocol:CELL_PROTOCOL,ok:true,catalogSupported:true,profiles:profiles,nextOffset:end<range.Count?end:null};
}
function cellMain(){
  var a=Context.argv||{},stage='format';
  if(a.protocol!==CELL_PROTOCOL||['list','read','save','commit'].indexOf(a.action)<0||(a.action!=='list'&&!/^[A-Za-z0-9_-]{1,80}$/.test(a.profileId||'')))return cellReply(false,'format');
  try{
    stage='sheet';var sheet=cellSheet(a.action==='save');
    if(a.action==='list')return sheet?cellCatalog(cellRange(sheet),a.offset||0):{protocol:CELL_PROTOCOL,ok:true,catalogSupported:true,profiles:[],nextOffset:null};
    if(!sheet)return cellReply(true,'',{profileId:a.profileId,version:'0',device:'',savedAt:'',packed:''});
    var range=cellRange(sheet),row=cellFind(range,a.profileId);stage='read';
    if(a.action==='read')return cellReply(true,'',cellRecord(range,row,a.profileId,a.clientVerify===true));
    if(a.clientVerify!==true)return cellReply(false,'upgrade');
    if(row&&row.values[2]&&cellPublished(range,row,a.profileId,true).locked&&a.lock!==true)return cellReply(false,'locked');
    var version=row?String(row.values[2]||'0'):'0';
    if(a.baseVersion!==version)return cellReply(false,'conflict');
    if(a.action==='commit'){
      if(!row||['@压缩数据','@上一版本'].indexOf(a.bank)<0)return cellReply(false,'format');
      var live=row.values[2]?cellPublished(range,row,a.profileId,true):null;
      if(live&&live.field===a.bank)return cellReply(false,'conflict');
      var pending=JSON.parse(range.Item(row.index,a.bank).Value);
      if(pending.profileId!==a.profileId||pending.version!==a.version||pending.baseVersion!==a.baseVersion||pending.sha256!==a.sha256||pending.format!=='txt-v1')return cellReply(false,'conflict');
      cellTxtMeta(range,row.index,a.bank,a.profileId,a.version,pending.length);
      stage='write';
      range.Item(row.index,'@环境名称').Value=pending.name;
      range.Item(row.index,'@来源设备').Value=pending.device;
      range.Item(row.index,'@保存时间').Value=pending.savedAt;
      range.Item(row.index,'@版本').Value=pending.version;
      return cellReply(true,'',cellRecord(range,cellFind(range,a.profileId),a.profileId,true));
    }
    if(!/^[A-Za-z0-9_-]{1,80}$/.test(a.version||'')||a.version===version||typeof a.packed!=='string'||!a.packed.length||a.packed.length%4||!/^[A-Za-z0-9+/]*={0,2}$/.test(a.packed)||typeof a.name!=='string'||a.name.length>200||typeof a.device!=='string'||a.device.length>60)return cellReply(false,'format');
    if(a.packed.length>CELL_MAX_TXT)return cellReply(false,'size');
    if(typeof a.sha256!=='string'||!/^[a-f0-9]{64}$/.test(a.sha256))return cellReply(false,'format');
    var previous=row&&row.values[2]?cellPublished(range,row,a.profileId,true):null;
    var bank=previous&&previous.field==='@压缩数据'?'@上一版本':'@压缩数据';
    var savedAt=new Date().toISOString();
    var body=JSON.stringify({profileId:a.profileId,version:a.version,baseVersion:a.baseVersion,name:a.name,device:a.device,savedAt:savedAt,locked:a.lock===true,sha256:a.sha256,format:'txt-v1',length:a.packed.length});
    stage='schema';cellEnsureTxt(sheet,bank);range=cellRange(sheet);
    stage='write';
    if(!row){range.Add(1,undefined,1);row={index:1};range.Item(row.index,'@环境编号').Value=a.profileId;}
    var attachment=cellUploadTxt(sheet,row.index,bank,a);
    row=cellFind(cellRange(sheet),a.profileId);
    if(!row||String(row.values[2]||'0')!==a.baseVersion)return cellReply(false,'conflict');
    cellWrite(range,row.index,bank,body);
    var prepared=cellReply(true,'',{profileId:a.profileId,version:a.version,device:a.device,savedAt:savedAt,packed:'',sha256:a.sha256,locked:a.lock===true,length:a.packed.length,attachment:attachment});
    prepared.prepared=true;prepared.bank=bank;return prepared;
  }catch(e){return cellReply(false,e&&(e.message==='read'||e.message==='isolation')?e.message:stage);}
}
return cellMain();
