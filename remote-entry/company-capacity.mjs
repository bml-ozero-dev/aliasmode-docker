import os from 'node:os';

export function createCapacityGate({ contexts, total = 20, perOwner = 2, reserveBytes = 24 * 1024 ** 3, freeMemory = () => os.freemem() }) {
  const maxTotal = Number.isFinite(total) && total >= 1 ? Math.floor(total) : 20;
  const maxPerOwner = Number.isFinite(perOwner) && perOwner >= 1 ? Math.floor(perOwner) : 2;
  const minReserve = Number.isFinite(reserveBytes) && reserveBytes >= 0 ? reserveBytes : 24 * 1024 ** 3;
  const pending = new Map();

  function acquire(id, owner) {
    if (typeof id !== 'string' || !id) throw Error('启动环境编号无效');
    if (typeof owner !== 'string' || !owner) throw Error('当前浏览器身份无效');
    if (pending.has(id)) throw Error('这个环境正在启动，请等待原请求完成');
    const warm = [...contexts.values()].filter(c => !c.retired && c.id !== id);
    const inFlight = [...pending].filter(([key]) => !warm.some(c => c.id === key));
    if (warm.length + inFlight.length >= maxTotal) {
      throw Error('服务器当前运行环境已达上限，请先关闭不用的页面再试');
    }
    const ownerWarm = warm.filter(c => c.owner === owner).length;
    const ownerInFlight = inFlight.filter(([, value]) => value === owner).length;
    if (ownerWarm + ownerInFlight >= maxPerOwner) {
      throw Error(maxPerOwner === 2
        ? '当前浏览器已打开两个环境，请先关闭不用的页面'
        : `当前浏览器已打开 ${maxPerOwner} 个环境，请先关闭不用的页面`);
    }
    const free = Number(freeMemory());
    if (!Number.isFinite(free) || free < minReserve) {
      throw Error('服务器可用内存不足，已暂停新启动，正在使用的页面不受影响');
    }
    pending.set(id, owner);
    let released = false;
    return () => {
      if (!released) {
        released = true;
        pending.delete(id);
      }
    };
  }

  return {
    acquire,
    pending,
    limits: { total: maxTotal, perOwner: maxPerOwner, reserveBytes: minReserve },
  };
}
