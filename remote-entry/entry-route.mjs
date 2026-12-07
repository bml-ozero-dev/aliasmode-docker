// Reuse the existing startup address. Existing sessions and Claude are untouched.
const shared=new Set(['3vga43ad','5k1rh9r8','c5u6rjhi','gzt8c50q','gr0cl03y','ui2zv6mz','d6upjbtu']);
export function entryRoute(path){const u=new URL(path,'http://127.0.0.1');const id=u.searchParams.get('id');return u.pathname==='/uploaded/start'&&shared.has(id)?{kind:'shared',path:'/uploaded/start?id='+encodeURIComponent(id)}:{kind:'legacy',path:u.pathname+u.search};}
