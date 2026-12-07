import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHmac} from 'node:crypto';
import {IDLE_CONTENT,IDLE_MAIN,IDLE_SLEEP_HTML} from './page-idle-extension.mjs';
export function installPageIdleFiles(directory,profileId,configFile=process.env.PAGE_IDLE_CONFIG || join(process.env.ACCOUNT_BROWSER_DATA || '/data/account-browser', 'page-idle-config.json')){
 let cfg;try{cfg=JSON.parse(readFileSync(configFile,'utf8'));}catch{cfg={enabled:false};}
 const binding={enabled:cfg.enabled===true,profileId,url:`http://127.0.0.1:${cfg.port??5191}/page-idle`,token:cfg.secret?createHmac('sha256',cfg.secret).update(profileId).digest('hex'):''};
 writeFileSync(join(directory,'page-idle.json'),JSON.stringify(binding),{mode:0o600});
 writeFileSync(join(directory,'page-idle-content.js'),IDLE_CONTENT);
 writeFileSync(join(directory,'page-idle-main.js'),IDLE_MAIN);
 writeFileSync(join(directory,'idle-sleep.html'),IDLE_SLEEP_HTML);
}
