import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertSafeProfileId } from './profile-id';
import type { ProfilePurpose } from './profile-purpose';

export function profileDataDirectory(root:string,id:string,purpose:ProfilePurpose):string {
  assertSafeProfileId(id);
  const existing=resolve(root,id),temporary=resolve(root,'.temporary',id);
  // Never abandon an existing identity after a purpose change.
  if(existsSync(existing))return existing;
  if(existsSync(temporary))return temporary;
  return purpose==='temporary'?temporary:existing;
}
