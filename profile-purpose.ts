export type ProfilePurpose = 'formal' | 'operator' | 'temporary';
const LABELS: Record<ProfilePurpose,string> = {formal:'用途:正式项目',operator:'用途:操控专用',temporary:'用途:临时调用'};
export function profilePurpose(profile?: {tags?:string[];name?:string;group?:string}, registeredTemporary=false): ProfilePurpose {
  if(registeredTemporary)return 'temporary';
  for(const purpose of ['formal','temporary','operator'] as const)if(profile?.tags?.includes(LABELS[purpose]))return purpose;
  // This exact identity is the existing shared temporary-task pool, never a disposable profile.
  if(profile?.name==='普通临时任务共用浏览器'&&profile.group==='临时任务')return 'temporary';
  return 'formal';
}
export function purposeTags(tags:readonly string[]|undefined,purpose:ProfilePurpose):string[]{
  return [...(tags||[]).filter(tag=>!Object.values(LABELS).includes(tag)),LABELS[purpose]];
}
