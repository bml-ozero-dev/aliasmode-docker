export type BrowserViewMode='video'|'native';
export const BROWSER_VIEW_MODE_KEY='account-browser.view-mode';
export function readBrowserViewMode(value:string|null):BrowserViewMode{return value==='native'?'native':'video'}
export function browserOpenTarget(mode:BrowserViewMode,row:{local?:{running?:boolean};sync?:{cloudSaved?:boolean|null}}){
 if(row.local?.running)return 'running';
 if(mode==='native')return row.local?'native':'receive';
 return row.sync?.cloudSaved===true?'video':'upload';
}
