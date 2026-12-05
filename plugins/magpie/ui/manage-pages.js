// Interactive management pages. All user-controlled values are inserted as text.
const filters = { accounts: 'all', search: '', models: 'enabled', pausedOpen: false };
const enc = encodeURIComponent;
const fmt = new Intl.NumberFormat('en-US');
const pct = value => Number.isFinite(value) ? (value * 100).toFixed(2) + '%' : '—';
const time = value => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : '—';

function node(tag, cls, ...children) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  for (const child of children) if (child !== undefined && child !== null) n.append(child);
  return n;
}
const row = (...children) => node('div', 'mg-actions', ...children);
const text = value => node('span', 'mg-muted', value);
const title = (name, ...buttons) => node('header', 'mg-page-head', node('h1', '', name), row(...buttons));
const kv = (label, value) => node('div', 'mg-kv', text(label), node('b', '', value ?? '—'));
const note = value => node('p', 'mg-note', value);
const itemName = a => a.email || a.emailMasked || a.id;
const proxyName = p => p?.name || p?.id || '未绑定';

function action(ui, label, run, cls = 'mg-btn') {
  const b = ui.button(label, async e => {
    b.disabled = true;
    try { await run(e); } finally { b.disabled = false; }
  }, cls);
  b.type = 'button';
  return b;
}
function toggle(ui, label, on, run) {
  const b = action(ui, '', run, 'mg-switch');
  b.setAttribute('role', 'switch');
  b.setAttribute('aria-label', label);
  b.title = label;
  b.setAttribute('aria-checked', String(on));
  b.append(node('span', 'mg-switch-track'));
  return b;
}
async function finish(ui, promise, message) {
  await promise;
  if (!ui.current()) return;
  ui.close();
  await ui.reload(message);
}
function chips(values, value, select) {
  const group = row();
  for (const [key,label] of values) {
    const b = node('button', 'mg-chip', label);
    b.type = 'button';
    b.setAttribute('aria-pressed', String(key === value));
    b.onclick = () => select(key);
    group.append(b);
  }
  return group;
}
function input(type, value, required = false) {
  const n = document.createElement('input');
  n.type = type;
  n.value = value ?? '';
  n.required = required;
  return n;
}
function select(items, selected) {
  const n = document.createElement('select');
  for (const [v,label] of items) n.add(new Option(label,v));
  if (selected != null) n.value = selected;
  return n;
}
const field = (name,control) => node('label', 'mg-field', node('span','',name), control);

function form(ui, label, run, ...fields) {
  const f = node('div', 'mg-form', ...fields);
  f.setAttribute('role','group');
  const submit = node('button', 'mg-primary', label);
  submit.type = 'button';
  f.append(submit);
  submit.onclick = async () => {
    if (submit.disabled) return;
    for(const control of f.querySelectorAll('input,select,textarea')) if (!control.reportValidity()) return;
    submit.disabled = true;
    err.textContent = '';
    try { await run(); } catch (error) { err.textContent = error.message || '操作失败'; }
    finally { submit.disabled = false; }
  };
  f.onkeydown = e => {
    if (e.key==='Enter' && !e.isComposing && e.target.matches('input:not([type=file])')) { e.preventDefault(); submit.click(); }
  };
  const err = node('p', 'mg-form-error');
  err.setAttribute('role','alert');
  f.append(err);
  return f;
}

function periods(account, family) {
  const groups = account.quota?.groups || [];
  const kind = g => String(g.id || '').trim().toLowerCase();
  const group = family === 'gemini' ? groups.find(g => kind(g) === 'gemini') :
    groups.find(g => ['3p','claude-gpt','claude_gpt','claude','gpt'].includes(kind(g)));
  const bucket = window => group?.buckets?.find(b => b.window === window || b.id?.endsWith('-'+window));
  return [bucket('5h'), bucket('weekly')];
}
function fraction(b) {
  const v = b?.remainingFraction;
  return Number.isFinite(v) && v >= 0 && v <= 1 ? v : null;
}
function accountStatus(a, proxy) {
  if (!a.enabled) return ['已暂停','off'];
  if (!proxy) return ['未绑定出口','warn'];
  const status = { cooldown:'冷却中', verification_required:'需核验', authentication_error:'凭据失效', access_denied:'访问受限', unknown:'待核验' };
  if (a.state !== 'available') return [status[a.state] || '异常','warn'];
  const [h,w] = periods(a,'gemini');
  if (a.quota?.stale || Date.parse(a.quota?.expiresAt) <= Date.now() ||
      [h,w].some(b => b && Date.parse(b.resetTime) <= Date.now())) return ['快照过期','warn'];
  const hv=fraction(h), wv=fraction(w);
  if (hv === null && wv === null) return ['待更新额度','warn'];
  if ((hv !== null && hv <= .1000001) || (wv !== null && wv <= .0500001)) return ['触及保留线','warn'];
  return ['健康','good'];
}
function plan(a) {
  const value = a.quota?.plan || a.planName || '';
  return ({'g1-pro-tier':'Google AI Pro', 'g1-ultra-tier':'Google AI Ultra', 'free-tier':'Starter'})[value.toLowerCase()] || value || '套餐未知';
}
function ring(buckets) {
  const rings = node('span','mg-rings');
  buckets.forEach((b,i) => {
    const arc = node('i',i ? 'mg-inner' : '');
    arc.style.setProperty('--fill',(fraction(b) ?? 0)*100+'%');
    rings.append(arc);
  });
  rings.setAttribute('aria-hidden','true');
  return rings;
}
function miniBar(label, value) {
  const bar=node('span','mg-track'+(value === null ? ' mg-missing':''));
  const fill=node('i','');
  fill.style.width=(value ?? 0)*100+'%';
  bar.append(fill);
  return node('span','mg-mini',text(label),bar,node('span','',pct(value)));
}
function summary(items) {
  return node('div','mg-stats',...items.map(([k,v]) =>
    node('div','mg-stat',text(k),node('strong','',String(v)))));
}
function accountCard(ui,a,p,onDetail) {
  const [label,col]=accountStatus(a,p), name=itemName(a);
  const card=action(ui,'',onDetail,'mg-card');
  card.setAttribute('aria-label','查看 '+name+' 的账号详情');
  const email=node('strong','mg-email',name);
  email.title=name;
  const [h,w]=periods(a,'gemini'), [ch,cw]=periods(a,'claude-gpt');
  card.append(
    node('span','mg-card-top',email,node('span','mg-state '+col,label)),
    node('span','mg-reading',ring([h,w]),node('span','mg-times',text('5 小时'),text('7 天')),
      node('span','mg-amounts',node('b','',pct(fraction(h))),node('b','',pct(fraction(w)))),
      node('span','mg-meta',node('span','',proxyName(p)),text(plan(a)))),
    node('span','mg-third',node('b','','Claude/GPT'),miniBar('5h',fraction(ch)),miniBar('7d',fraction(cw)))
  );
  const switcher=toggle(ui,name+' 启用状态',a.enabled,async()=>{
    await ui.api('accounts/'+enc(a.id),{enabled:!a.enabled},'PATCH');
    if(ui.current())await ui.reload(name+(a.enabled?' 已暂停':' 已启用'));
  });
  const previous = a.note || '';
  const edit = action(ui, previous || '添加备注', () => {
    const editor = node('textarea', 'mg-note-editor');
    editor.value = previous;
    editor.maxLength = 500;
    editor.rows = 4;
    ui.panel('编辑账号备注', text(name), form(ui, '保存备注', () =>
      finish(ui, ui.api('accounts/'+enc(a.id)+'/note', {note:editor.value, previous}, 'PUT'), '账号备注已保存'),
      field('备注（最多 500 字）', editor)));
    editor.focus();
  }, 'mg-card-note');
  edit.title = previous || '添加备注';
  edit.setAttribute('aria-label', '编辑 '+name+' 的备注');
  return node('article','mg-account',card,switcher,edit);
}
function importAccount(ui,proxies) {
  const picker=select(proxies.map(p=>[p.id,proxyName(p)]));
  const file=input('file',null,true);
  file.accept='.json,application/json';
  const importer=form(ui,'导入并绑定',async()=>{
    if(!picker.value)throw Error('请先添加固定出口。');
    const f=file.files[0];
    if(!f || f.size>65536)throw Error('请选择小于 64 KB 的账号 JSON。');
    let account;
    try { account=JSON.parse(await f.text()); } catch {throw Error('无法读取账号 JSON。');}
    await finish(ui,ui.api('accounts/import',{proxyId:picker.value,account}),'已导入并绑定账号');
  },field('绑定出口',picker),field('账号 JSON 文件',file));
  ui.panel('添加账号',note('Google 授权请在 Magpie 的 AGY 供应商内完成。已有账号可导入后在供应商中关联。'),proxies.length?importer:action(ui,'前往添加出口',()=>{ui.close();ui.goto('proxies');}));
}
function rebind(ui,a,proxies,oldId,newId) {
  const old=proxies.find(p=>p.id===oldId), next=proxies.find(p=>p.id===newId);
  if(!next || oldId === newId){ui.notify('请选一个不同的出口');return;}
  ui.panel('确认更换固定出口',kv('账号',itemName(a)),kv('当前出口',proxyName(old)),kv('新出口',proxyName(next)),
    action(ui,'确认换绑',()=>finish(ui,ui.api('accounts/'+enc(a.id)+'/proxy',{proxyId:next.id},'PUT'),'已更新固定出口'),'mg-primary'));
}
function chooseProxy(ui,a,proxies,oldId) {
  const pickup=select(proxies.map(p=>[p.id,proxyName(p)]),oldId);
  ui.panel('更换固定出口',kv('账号',itemName(a)),form(ui,'核对绑定',()=>rebind(ui,a,proxies,oldId,pickup.value),field('新出口',pickup)));
}
function accountDetails(ui,a,proxies,bindings) {
  const p=proxies.find(p=>p.id===bindings[a.id]);
  const rows=[kv('状态',accountStatus(a,p)[0]),kv('套餐',plan(a)),kv('固定出口',proxyName(p)),
    kv('最近额度数据',time(a.quota?.observedAt || a.quota?.updatedAt))];
  for(const [family,label] of [['gemini','Gemini'],['claude-gpt','Claude/GPT']]){
    rows.push(node('h3','mg-subhead',label+' 剩余额度'));
    periods(a,family).forEach((b,i)=>rows.push(kv(i?'7 天':'5 小时',pct(fraction(b))+(b?.resetTime?' · '+time(b.resetTime)+' 重置':''))));
  }
  const change=action(ui,'改绑出口',()=>chooseProxy(ui,a,proxies,bindings[a.id]));
  change.disabled=!proxies.length;
  const confirmDelete=()=>ui.panel('删除账号？',kv('账号',itemName(a)),kv('固定出口',proxyName(p)),
    note('删除后需要重新导入或授权此账号。'),action(ui,'确认删除',()=>finish(ui,ui.api('accounts/'+enc(a.id),{},'DELETE'),'已删除账号'),'mg-danger'));
  ui.panel(itemName(a),...rows,node('div','mg-detail-actions',
    action(ui,'查看请求日志',()=>{ui.close();ui.goto('logs',{account:a.id});}),change,action(ui,'删除账号',confirmDelete,'mg-danger')));
}
async function renderAccounts(ui,root) {
  const [data,net,models]=await Promise.all([ui.api('accounts'),ui.api('plugin/proxies'),ui.api('plugin/models')]);
  if(!ui.current())return;
  const {proxies,bindings}=net;
  const byId=new Map(proxies.map(p=>[p.id,p]));
  const getProxy=a=>byId.get(bindings[a.id]);
  const items=data.items;
  const enabled=items.filter(a=>a.enabled), paused=items.filter(a=>!a.enabled);
  const watch=enabled.filter(a=>accountStatus(a,getProxy(a))[1]==='warn');
  root.append(title('账号额度',action(ui,'添加账号',()=>importAccount(ui,proxies)),action(ui,'更新额度',async()=>{
    await ui.api('accounts/refresh',{}); if(ui.current())await ui.reload('额度刷新已完成');
  },'mg-primary')),summary([['账号总数',items.length],['已启用',enabled.length],['需关注',watch.length],
    ['已开放模型',models.items.filter(m=>m.enabled).length]]));
  const toolbar=node('div','mg-toolbar'), space=node('div','');
  const search=input('search',filters.search);
  search.className='mg-search';search.placeholder='搜索邮箱或出口';search.setAttribute('aria-label','搜索邮箱或出口');
  const modes=[['all','全部 '+items.length],['enabled','已启用 '+enabled.length],['watch','需关注 '+watch.length],['paused','已暂停 '+paused.length]];
  const makeCard=a=>accountCard(ui,a,getProxy(a),()=>accountDetails(ui,a,proxies,bindings));
  function draw(){
    toolbar.replaceChildren(chips(modes,filters.accounts,value=>{filters.accounts=value;draw();toolbar.querySelector('[aria-pressed=true]')?.focus();}),search);
    const q=filters.search.toLowerCase().trim();
    const candidates=({all:items,enabled,watch,paused})[filters.accounts].filter(a=>
      (itemName(a)+' '+proxyName(getProxy(a))).toLowerCase().includes(q));
    const fold=filters.accounts==='all'&&!q;
    const visible=fold?candidates.filter(a=>a.enabled):candidates;
    const visibleTitle=filters.accounts==='paused'?'已暂停账号':'Gemini 剩余额度';
    space.replaceChildren(node('div','mg-list-head',node('h2','',visibleTitle),text('外圈 5 小时 · 内圈 7 天')));
    if(visible.length)space.append(node('div','mg-grid',...visible.map(makeCard)));
    if(fold&&paused.length){
      const group=node('details','mg-collapse',node('summary','','已暂停 · '+paused.length+' 个账号'));
      group.open=filters.pausedOpen;
      const paint=()=>{if(group.open&&!group.querySelector('.mg-grid'))group.append(node('div','mg-grid',...paused.map(makeCard)));};
      group.ontoggle=()=>{if(group.isConnected){filters.pausedOpen=group.open;paint();}};
      paint();space.append(group);
    }
    if(!candidates.length)space.append(note('没有匹配的账号'));
  }
  search.oninput=()=>{const at=search.selectionStart;filters.search=search.value;draw();search.focus();if(at!=null)search.setSelectionRange(at,at);};
  root.append(toolbar,space);draw();
}

const count = n => Number.isFinite(n) ? fmt.format(n) : '—';
function modelSettings(ui,m) {
  if(m.kind==='image'){
    ui.panel('生图模型',kv('模型 ID',m.id),kv('生成入口','/v1/images/generations'),
      kv('输入类型',m.inputTypes.join('、')),kv('输出类型','图片'));
    return;
  }
  const limit=input('number',m.defaultMaxTokens);
  limit.min='1';limit.max=String(m.maxOutputTokens || 1000000);limit.step='1';limit.placeholder='继承上游默认';
  const temperature=input('number',m.defaultTemperature);
  temperature.min='0';temperature.max='2';temperature.step='any';temperature.placeholder='继承上游默认';
  const save=async()=>finish(ui,ui.api('models/'+enc(m.id),{
    defaultMaxTokens:limit.value===''?null:limit.valueAsNumber,
    defaultTemperature:temperature.value===''?null:temperature.valueAsNumber
  },'PATCH'),'模型参数已保存');
  ui.panel('模型参数',kv('模型 ID',m.id),kv('输入类型',m.inputTypes.join('、')),kv('上下文窗口',count(m.contextWindow)),
    kv('最大输出',count(m.maxOutputTokens)),
    form(ui,'保存参数',save,field('默认最大输出 Token',limit),field('默认温度',temperature)));
}
async function renderModels(ui,root) {
  const data=await ui.api('plugin/models');
  if(!ui.current())return;
  const refresh=action(ui,'重新发现模型',async()=>{
    await ui.api('models/discover',{}); if(ui.current())await ui.reload();
  });
  const body=node('div','mg-model-list');
  function draw(){
    const enabled=data.items.filter(m=>m.enabled);
    const values=filters.models==='enabled'?enabled:data.items;
    const tabs=chips([['enabled','已启用 '+enabled.length],['all','全部 '+data.items.length]],filters.models,
      v=>{filters.models=v;draw();body.querySelector('[aria-pressed=true]')?.focus();});
    const rows=values.map(m=>{
      const on=toggle(ui,m.id+' 启用状态',m.enabled,async()=>{
        await ui.api('models/'+enc(m.id),{enabled:!m.enabled},'PATCH');
        if(ui.current())await ui.reload();
      });
      const image=m.kind==='image';
      return [m.id,image?'生图':'对话',m.inputTypes.join('、'),count(m.contextWindow),
        image?'图片':count(m.maxOutputTokens),on,action(ui,image?'详情':'设置',()=>modelSettings(ui,m),'mg-link')];
    });
    body.replaceChildren(node('div','mg-toolbar',tabs),rows.length?ui.table(['模型 ID','用途','输入类型','上下文窗口','最大输出','启用','参数'],rows):
      note(data.items.length?'暂无启用模型，切换到「全部」可查看。':'暂无已发现的模型，点击「重新发现模型」读取目录。'));
  }
  root.append(title('模型',refresh),body);draw();
}
function proxyEditor(ui,proxy) {
  const name=input('text',proxy?.name,true);name.maxLength=120;
  const endpoint=input('password','',!proxy);endpoint.autocomplete='new-password';
  endpoint.placeholder=proxy?'留空保留当前连接信息':'http://host:port';
  const submit=async()=>{
    const address=endpoint.value.trim();
    if(address) {
      let url;
      try { url=new URL(address); } catch { throw Error('请输入有效的 HTTP 或 HTTPS 代理 URL。'); }
      if(!['http:','https:'].includes(url.protocol)||url.pathname!=='/'||url.search||url.hash)
        throw Error('仅支持 HTTP 或 HTTPS 代理地址，不含路径、查询参数或片段。');
    }
    const value={name:name.value.trim()};
    if(!value.name)throw Error('请填写代理名称。');
    if(proxy)value.id=proxy.id;
    if(address)value.url=address;
    await finish(ui,ui.api('proxies',value),'已保存代理');
  };
  ui.panel(proxy?'编辑代理':'添加代理',...(proxy?[kv('当前入口',proxy.endpoint)]:[]),
    form(ui,'保存代理',submit,field('代理名称',name),field(proxy?'替换代理入口地址':'代理入口地址',endpoint),
      note('可使用含认证信息的 HTTP/HTTPS 地址。已保存的凭据不会回显。')));
}
function proxyDetails(ui,p,proxies,bindings,accounts) {
  const members=accounts.filter(a=>bindings[a.id]===p.id);
  const status=node('p','mg-note');status.setAttribute('role','status');
  const ip=kv('公网出口 IP',p.publicIpCheck?.ip || '未检测');
  const checked=kv('IP 检测时间',time(p.publicIpCheck?.checkedAt));
  const health=kv('连通性',healthText(p.health)), last=kv('上次连通检测',time(p.health?.checkedAt));
  const membersUI=node('div','');
  for(const a of members)membersUI.append(kv(itemName(a),action(ui,'改绑',()=>chooseProxy(ui,a,proxies,p.id),'mg-link')));
  const bind=action(ui,'绑定已有账号',()=>{
    const others=accounts.filter(a=>bindings[a.id]!==p.id);
    if(!others.length){ui.panel('绑定已有账号',note('没有其他可绑定账号'));return;}
    const list=select(others.map(a=>[a.id,itemName(a)]));
    ui.panel('绑定已有账号',kv('目标出口',proxyName(p)),form(ui,'核对绑定',()=>{
      const a=others.find(x=>x.id===list.value);rebind(ui,a,proxies,bindings[a.id],p.id);
    },field('账号',list)));
  });
  const remove=action(ui,'删除出口',()=>ui.panel('删除出口？',kv('出口名称',proxyName(p)),kv('代理入口',p.endpoint),
    action(ui,'确认删除',()=>finish(ui,ui.api('proxies/'+enc(p.id),{},'DELETE'),'已删除出口'),'mg-danger')),'mg-danger');
  remove.disabled=members.length>0 || p.activeRequests>0;
  const check=action(ui,'检测连通性',async()=>{
    const updated=await ui.api('proxies/'+enc(p.id)+'/check',{});
    if(!ui.current())return;
    p.health=updated;health.lastElementChild.textContent=healthText(updated);last.lastElementChild.textContent=time(updated.checkedAt);
    status.textContent='连通性已更新';syncProxyRow(p);
  });
  const checkIp=action(ui,'检测公网 IP',async()=>{
    const v=await ui.api('plugin/proxies/'+enc(p.id)+'/ip',{});
    if(!ui.current())return;
    p.publicIpCheck=v;ip.lastElementChild.textContent=v.ip;checked.lastElementChild.textContent=time(v.checkedAt);
    status.textContent='公网出口 IP 已更新';syncProxyRow(p);
  });
  checkIp.title='经此代理向 ipify 查询公网 IP';
  ui.panel(proxyName(p),kv('出口 ID',p.id),kv('代理入口',p.endpoint),kv('代理认证',p.authenticated?'已配置':'无'),
    ip,checked,health,last,row(check,checkIp,action(ui,'编辑代理',()=>proxyEditor(ui,p))),status,
    node('h3','mg-subhead','固定绑定 · '+members.length+' 个账号'),membersUI,bind,
    node('div','mg-delete',remove,remove.disabled?note('绑定已移走且无请求在途时可删除。'):null));
}
function healthText(h){return h?(h.ok?'可达':'不可达')+(Number.isFinite(h.latencyMs)?' · '+h.latencyMs+' ms':''):'未检测';}
function syncProxyRow(p) {
  for (const n of document.querySelectorAll('[data-proxy-row]')) {
    if(n.dataset.proxyRow===p.id)n.textContent=n.dataset.field==='ip'?(p.publicIpCheck?.ip||'未检测'):healthText(p.health);
  }
}
async function renderProxies(ui,root) {
  const [{proxies,bindings},{items}]=await Promise.all([ui.api('plugin/proxies'),ui.api('accounts')]);
  if(!ui.current())return;
  const rows=proxies.map(p=>{
    const members=items.filter(a=>bindings[a.id]===p.id);
    const ips=node('span','mg-address',p.publicIpCheck?.ip||'未检测'), health=node('span','',healthText(p.health));
    for(const [n,field] of [[ips,'ip'],[health,'health']]){n.dataset.proxyRow=p.id;n.dataset.field=field;}
    const show=()=>proxyDetails(ui,p,proxies,bindings,items);
    const bound=action(ui,members.length+' 个',()=>ui.panel('绑定账号',kv('固定出口',proxyName(p)),
      ...members.map(a=>kv(itemName(a),action(ui,'查看详情',()=>accountDetails(ui,a,proxies,bindings),'mg-link'))),
      members.length?'':note('暂无绑定账号'),action(ui,'管理绑定',show)),'mg-link');
    return [proxyName(p),node('span','mg-address',p.endpoint),ips,health,bound,action(ui,'管理',show,'mg-link')];
  });
  root.append(title('出口管理',action(ui,'添加代理',()=>proxyEditor(ui,null),'mg-primary')),
    rows.length?ui.table(['名称','代理入口地址','公网出口 IP','连通性','绑定账号','操作'],rows):note('暂无代理出口'));
}
export async function renderManagement(page,ui) {
  const root=node('section','mg-page mg-'+page);
  ui.content.append(root);
  await ({accounts:renderAccounts,models:renderModels,proxies:renderProxies})[page](ui,root);
}
