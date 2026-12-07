"""Decide whether an existing account needs its reviewed login restored."""
def needs_session_restore(info, seed, browser_running, saved_cookie_names, saved_cookie_mtime_ms=0):
 if not info.get('initialized') or seed.get('restoreSession'):
  return True
 revision=seed.get('originalLoginRevision')
 if not revision:
  return False
 required=set(seed.get('loginCookieNames') or [])
 captured=seed.get('reviewedLoginCapturedAt') or 0
 if not browser_running and captured>0 and saved_cookie_mtime_ms>=captured and required.intersection(saved_cookie_names):
  return False
 if info.get('originalLoginRevision')!=revision:
  return True
 return not browser_running and bool(required) and not required.intersection(saved_cookie_names)
