"""Protect only the explicitly maintained Lingxing browser during its restart."""
import hmac
def blocks_save(account_id, lease, now_ms, supplied_key):
 if account_id!='d6upjbtu' or not isinstance(lease,dict):return False
 key=lease.get('key')
 if lease.get('accountId')!=account_id or not isinstance(key,str) or len(key)!=64:return False
 if not isinstance(lease.get('expires'),(int,float)) or lease['expires']<=now_ms:return False
 return not hmac.compare_digest(key,str(supplied_key or ''))
