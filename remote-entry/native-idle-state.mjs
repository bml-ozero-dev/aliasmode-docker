// Serialized into the remote extension; keep this function self-contained.
export function remoteIdleState(s,workspace,now=Date.now()){
 if(!s||s.workspace!==workspace||!Number.isFinite(s.at)||now-s.at>45000||s.at>now+5000||!Number.isFinite(s.lastActivity)||typeof s.visible!=='boolean'||typeof s.blocked!=='boolean')return{enabled:false,blocked:true,viewerVisible:true,lastActivity:now,protectedUrls:[],wakeEpoch:0};
 return{enabled:true,blocked:s.blocked,active:false,viewerVisible:s.visible,lastActivity:s.lastActivity,protectedUrls:Array.isArray(s.protectedUrls)?s.protectedUrls:[],wakeEpoch:0};
}
