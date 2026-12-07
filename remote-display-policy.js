// Same sizing rule for generated clients and the isolated regression check.
function accountRemoteDisplayPlan(clientWidth, clientHeight, maxWidth, maxHeight) {
  const scale=Math.min(1,maxWidth/clientWidth,maxHeight/Math.max(400,clientHeight-48));
  return {width:Math.max(640,Math.floor(clientWidth*scale/2)*2),height:Math.max(400,Math.floor((clientHeight-48)*scale/2)*2),two:false};
}

function accountRemoteSurface() {
  let fallback = null;
  for (const id of ['videoStream', 'videoWorkerCanvas', 'videoCanvas']) {
    const el = document.getElementById(id);
    if (!el) continue;
    const w = el.videoWidth || el.width || 0;
    const h = el.videoHeight || el.height || 0;
    if (w > 0 && h > 0) {
      if (el.clientWidth > 0 && el.clientHeight > 0) return { el, w, h };
      if (!fallback) fallback = { el, w, h };
    }
  }
  return fallback;
}

function accountRemoteTargetSurface() {
  const v = document.getElementById('videoStream');
  if (v && v.videoWidth > 0 && v.videoHeight > 0 && v.clientWidth > 0) return { el: v, w: v.videoWidth, h: v.videoHeight };
  const c = document.getElementById('videoCanvas');
  if (c && c.width > 0 && c.height > 0) return { el: c, w: c.width, h: c.height };
  return accountRemoteSurface();
}
