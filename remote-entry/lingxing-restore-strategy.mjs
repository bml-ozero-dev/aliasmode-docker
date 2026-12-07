export function lingxingRestoreStrategy(pages){
 const targets=pages.filter(page=>page.lingxing);
 if(targets.some(page=>page.authenticated))return 'keep-current';
 if(pages.some(page=>page.dirty))return 'blocked-input';
 if(targets.some(page=>!page.login))return 'blocked-unknown';
 return 'restore';
}
