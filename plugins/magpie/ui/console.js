import { renderManagement } from './manage-pages.js';
import { renderMetrics } from './metrics-pages.js';

const pages = {
  overview: ['看板', 'layout-dashboard'], accounts: ['账号额度', 'users-round'],
  models: ['模型', 'layers'], proxies: ['出口', 'waypoints'],
  usage: ['用量', 'chart-column'], logs: ['日志', 'scroll-text']
};
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = String(text);
  if (cls) node.className = cls;
  return node;
}
function table(headers, rows) {
  const wrap = el('div', null, 'list table'), t = el('table'), head = t.createTHead().insertRow(), body = t.createTBody();
  for (const label of headers) {const th = el('th', label); th.scope = 'col'; head.append(th);}
  for (const values of rows) {
    const row = body.insertRow();
    for (const value of values) row.insertCell().append(value instanceof Node ? value : String(value ?? '—'));
  }
  wrap.append(t);
  return wrap;
}

export function startConsole(token) {
  const nav = document.querySelector('#nav'), dialog = document.querySelector('#detail');
  const view = document.querySelector('#view'), notice = document.querySelector('#notice');
  let seq = 0, active = 'accounts', params = {};
  function notify(message) {notice.textContent = String(message ?? '');}
  async function api(route, body, method) {
    const res = await fetch(new URL('_admin/v1/' + route, location.href), {
      method: method || (body === undefined ? 'GET' : 'POST'),
      headers: {'x-agy-admin-token':token, ...(body === undefined ? {} : {'content-type':'application/json'})},
      body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store'
    });
    const envelope = await res.json().catch(() => ({}));
    if (!res.ok || envelope.ok === false) throw Error(envelope.error?.message || '请求失败（HTTP ' + res.status + '）');
    return envelope.data;
  }
  function button(label, fn, cls) {
    const b = el('button', label, cls); b.type = 'button';
    b.addEventListener('click', async e => {
      if (b.disabled) return;
      try {
        const job = fn(e);
        if (job && typeof job.then === 'function') {
          b.disabled = true;
          try {await job;} finally {b.disabled = false;}
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (dialog.open) {
          let feedback = dialog.querySelector('[data-feedback]');
          if (!feedback) {feedback=el('p',null,'notice');feedback.dataset.feedback='';feedback.setAttribute('role','alert');dialog.prepend(feedback);}
          feedback.textContent=message;
        } else notify(message);
      }
    });
    return b;
  }
  function panel(title,...nodes) {
    dialog.querySelector('[data-feedback]')?.remove();
    document.querySelector('#detail-title').textContent=title;
    document.querySelector('#detail-body').replaceChildren(...nodes);
    if (!dialog.open) dialog.showModal();
  }
  function close(){if(dialog.open)dialog.close();}
  async function reload(message){
    const run=++seq, current=()=>run===seq, content=el('div');
    view.replaceChildren(content); view.setAttribute('aria-busy','true');notify('');
    document.querySelector('#crumb').textContent=pages[active][0];
    for(const b of nav.children) b.setAttribute('aria-current',b.dataset.page===active?'page':'false');
    const ui={api,button,el,table,panel:(...args)=>current()&&panel(...args),close,reload,notify:msg=>current()&&notify(msg),goto,current,params,content};
    try{
      await (['overview','usage','logs'].includes(active)?renderMetrics:renderManagement)(active,ui);
      if(current() && typeof message==='string') notify(message);
    }catch(err){if(current()) {content.replaceChildren(el('p',err.message||'读取失败','empty'),button('重新读取',reload));}}
    finally{if(current())view.setAttribute('aria-busy','false');}
  }
  function goto(page, options={}){
    if(!Object.hasOwn(pages,page))return;
    close(); active=page; params=options; window.scrollTo(0,0);return reload();
  }
  for(const [page,[label,symbol]] of Object.entries(pages)){
    const b=button(label,()=>goto(page),'navbtn');b.dataset.page=page;
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg'), use=document.createElementNS(svg.namespaceURI,'use');
    use.setAttribute('href','#i-'+symbol);svg.setAttribute('aria-hidden','true');svg.append(use);b.prepend(svg);nav.append(b);
  }
  document.querySelector('#close').addEventListener('click',close);
  reload();
}
