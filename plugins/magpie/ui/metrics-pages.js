// The chart renders aggregate numbers and escapes all labels. Account, model and log strings use DOM text nodes.
function trendChart(buckets, mode) {
  const usage = mode === 'usage';
  const escapeText = v => String(v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const numberKnown = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const integer = v => numberKnown(v) ? v.toLocaleString('en-US') : '—';
  const compact = v => new Intl.NumberFormat('en', { notation:'compact', maximumFractionDigits:2 }).format(v);
  const ratioName = usage ? '缓存命中率' : '成功率';
  const sumName = usage ? 'Token' : '请求数';
  const points = buckets.map((b,i) => {
    const future = b.future === true || b.isFuture === true;
    const denominator = usage ? b.input : b.requests;
    const numerator = usage ? b.cached : b.success;
    const rate = !future && numberKnown(denominator) && denominator > 0 && numberKnown(numerator) && numerator <= denominator ? numerator / denominator : null;
    const total = usage ? (numberKnown(b.input) && numberKnown(b.output) ? b.input + b.output : null) : (numberKnown(b.requests) ? b.requests : null);
    return { ...b, future, rate, total, label:String(b.label ?? i + 1) };
  });
  const legend = (color, title, line = false) => '<span class="tc-key"><i class="' + color + (line ? ' is-line' : '') + '"></i>' + title + '</span>';
  const keys = usage ? legend('tc-input','输入') + legend('tc-output','输出') : legend('tc-volume','请求数');
  const title = usage ? 'Token 用量趋势' : '请求趋势';
  const chartHead = '<header class="tc-head"><h2>' + title + '</h2><div class="tc-keys">' + keys + legend('tc-rate',ratioName,true) + '</div></header>';
  if (!points.length) return '<section class="tc">' + chartHead + '<p class="empty">所选时段暂无数据</p></section>';
  const width = 720, height = 124, padding = 6;
  const y = fraction => height - padding - (height - 2 * padding) * fraction;
  const step = width / points.length, bar = Math.min(10, step * .48);
  const x = i => (i + .5) * step;
  const maximum = Math.max(1,...points.filter(b => !b.future).map(b => b.total || 0));
  const order = 10 ** Math.floor(Math.log10(maximum));
  const top = ([1,2,4,5,8,10].find(v => v >= maximum / order) || 10) * order;
  const successColor = 'tc-rate-stroke';
  const grid = [0,.25,.5,.75,1].map(v => '<line class="tc-grid" x1="0" x2="720" y1="' + y(v) + '" y2="' + y(v) + '"/>').join('');
  const bars = points.map((b,i) => {
    if (b.future || b.total === null || b.total === 0) return '';
    const rect = (low,high,cls) => '<rect class="' + cls + '" x="' + (x(i) - bar / 2) + '" y="' + y(high / top) + '" width="' + bar + '" height="' + (y(low / top) - y(high / top)) + '" rx="1.2"/>';
    return usage ? rect(0,b.input,'tc-input') + rect(b.input,b.total,'tc-output') : rect(0,b.total,'tc-volume');
  }).join('');
  const runs = [];
  let run = [];
  for (let i=0; i<=points.length; i++) {
    const rate = points[i]?.rate;
    if (rate != null) { run.push([x(i),y(rate)]); continue; }
    if (run.length) runs.push(run);
    run = [];
  }
  const lines = runs.map(r => {
    if (r.length === 1) return '<circle class="tc-rate-point" cx="'+r[0][0]+'" cy="'+r[0][1]+'" r="2.5"/>';
    let d = 'M' + r[0].join(',');
    for(let i=1;i<r.length;i++) {
      const [px,py] = r[i-1], [nx,ny] = r[i], middle = (px+nx)/2;
      d += ' C'+middle+','+py+' '+middle+','+ny+' '+nx+','+ny;
    }
    return '<path class="'+successColor+'" d="'+d+'"/>';
  }).join('');
  const svg = '<svg class="tc-svg" viewBox="0 0 '+width+' '+height+'" preserveAspectRatio="none" aria-hidden="true">'+grid+bars+lines+'</svg>';
  const hitTargets = points.map((b,i) => {
    const values = b.future ? [['时段','尚未开始']] : (
      usage ? [['输入 Token',integer(b.input)],['输出 Token',integer(b.output)],['缓存读取',integer(b.cached)]] :
        [['请求数',integer(b.requests)],['成功',integer(b.success)]]
    ).concat([[ratioName,b.rate==null?'—':(b.rate*100).toFixed(2)+'%']]);
    const summary = b.label+'，'+values.map(kv=>kv.join(' ')).join('，');
    const details = '<strong>'+escapeText(b.label)+'</strong>'+values.map(([k,v])=>'<small><span>'+k+'</span><b>'+escapeText(v)+'</b></small>').join('');
    return '<button type="button" class="tc-hit" data-time-index="'+i+'" tabindex="'+(i===0?0:-1)+'" aria-label="'+escapeText(summary)+'"><span hidden class="tc-tip-body">'+details+'</span></button>';
  }).join('');
  const stride = Math.ceil(points.length / 6);
  const labels = points.map((b,i) => {
    if (i!==0 && i!==points.length-1 && (i%stride!==0 || points.length-1-i<stride*.7)) return '';
    return '<span class="'+(i===0?'tc-first':i===points.length-1?'tc-last':'')+'" style="left:'+100*x(i)/width+'%">'+escapeText(b.label)+'</span>';
  }).join('');
  const axes = labels => '<div class="tc-y" aria-hidden="true">'+labels.map(l=>'<span>'+l+'</span>').join('')+'</div>';
  const topLabel=compact(top),midLabel=top>=2?compact(top/2):'';
  const scrollWidth = Math.max(220,Math.min(1100,points.length*16));
  return '<section class="tc" aria-label="'+title+'">'+chartHead+'<div class="tc-units"><span>'+sumName+'</span><span>'+ratioName+'</span></div><div class="tc-axis-layout">'+axes([topLabel,midLabel,'0'])+'<div class="tc-scroll"><div class="tc-inner" style="min-width:'+scrollWidth+'px"><div class="tc-plot">'+svg+'<div class="tc-hits">'+hitTargets+'</div><div class="tc-cursor" hidden></div><div class="tc-tip" aria-hidden="true" hidden></div></div><div class="tc-x" aria-hidden="true">'+labels+'</div></div></div>'+axes(['100%','50%','0%'])+'</div></section>';
}
(function installTrendInteractions(){
  const hitFrom = e => e.target.closest?.('.tc-hit');
  function show(hit) {
    if (!hit) return;
    const plot=hit.closest('.tc-plot'), tip=plot.querySelector('.tc-tip'), cursor=plot.querySelector('.tc-cursor'), scroll=plot.closest('.tc-scroll');
    const left=hit.offsetLeft+hit.offsetWidth/2;
    cursor.hidden=false; cursor.style.left=left+'px';
    tip.replaceChildren(...Array.from(hit.querySelector('.tc-tip-body').children,node=>node.cloneNode(true)));
    tip.hidden=false;
    const lo=scroll.scrollLeft+3,hi=scroll.scrollLeft+scroll.clientWidth-tip.offsetWidth-3;
    tip.style.left=Math.max(lo,Math.min(hi,left>scroll.scrollLeft+scroll.clientWidth/2?left-tip.offsetWidth-8:left+8))+'px';
  }
  function hide(plot){
    if(!plot)return;
    plot.querySelector('.tc-tip').hidden=true;
    plot.querySelector('.tc-cursor').hidden=true;
  }
  function focusHit(hit){
    hit.parentNode.querySelector('[tabindex="0"]')?.setAttribute('tabindex','-1');
    hit.tabIndex=0;
    hit.focus({preventScroll:true});
    const scroll=hit.closest('.tc-scroll');
    if(hit.offsetLeft<scroll.scrollLeft)scroll.scrollLeft=hit.offsetLeft;
    if(hit.offsetLeft+hit.offsetWidth>scroll.scrollLeft+scroll.clientWidth)scroll.scrollLeft=hit.offsetLeft+hit.offsetWidth-scroll.clientWidth;
    show(hit);
  }
  document.addEventListener('pointerover',e=>{if(e.pointerType!=='touch')show(hitFrom(e));});
  document.addEventListener('pointerout',e=>{
    const hit=hitFrom(e), plot=hit?.closest('.tc-plot');
    if(plot&&!plot.contains(e.relatedTarget)&&!plot.contains(document.activeElement))hide(plot);
  });
  document.addEventListener('focusin',e=>show(hitFrom(e)));
  document.addEventListener('focusout',e=>{
    const plot=hitFrom(e)?.closest('.tc-plot');
    if(plot&&!plot.contains(e.relatedTarget))hide(plot);
  });
  document.addEventListener('click',e=>{
    const hit=hitFrom(e);
    if(hit)focusHit(hit);
    else document.querySelectorAll('.tc-plot').forEach(hide);
  });
  document.addEventListener('keydown',e=>{
    const hit=hitFrom(e);
    if(!hit)return;
    if(e.key==='Escape'){hide(hit.closest('.tc-plot'));return;}
    const next={ArrowLeft:hit.previousElementSibling,ArrowRight:hit.nextElementSibling,Home:hit.parentNode.firstElementChild,End:hit.parentNode.lastElementChild};
    if(e.key in next){e.preventDefault();if(next[e.key])focusHit(next[e.key]);}
  });
})();

const format = new Intl.NumberFormat('en', {notation:'compact',minimumFractionDigits:2,maximumFractionDigits:2});
const counters = n => Number.isFinite(n) ? n.toLocaleString('en-US') : '—';
const volume = n => Number.isFinite(n) ? (n < 1000 ? counters(n) : format.format(n)) : '—';
const percent = (part,total) => total ? (100*part/total).toFixed(2)+'%' : '—';
const duration = ms => !Number.isFinite(ms) || ms<0 ? '—' : ms<1000 ? Math.round(ms)+' ms' : (ms/1000).toFixed(2)+' s';
const dateFormat = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
const clock = value => Number.isFinite(Number(value)) ? dateFormat.format(new Date(Number(value))) : '—';
const bucketLabel = (ts,hourly) => new Date(ts+8*3600000).toISOString().slice(hourly?11:5,hourly?16:10);
function group(ui, cls, ...nodes) {
  const div=ui.el('div',undefined,cls); div.append(...nodes); return div;
}
function stats(ui, metrics) {
  return group(ui,'mx-tiles',...metrics.map(([label,value,foot,cls])=>
    group(ui,'mx-tile',ui.el('span',label),ui.el('strong',value,cls),ui.el('small',foot))));
}
function segment(ui,label,value,options,onChange) {
  const wrap=group(ui,'mx-segments');
  wrap.setAttribute('role','group');wrap.setAttribute('aria-label',label);
  for (const [key,title] of options) {
    const btn=ui.button(title,()=>onChange(key));
    btn.setAttribute('aria-pressed',String(value===key));wrap.append(btn);
  }
  return wrap;
}
function details(ui,row) {
  const kv=(label,value)=>group(ui,'mx-kv',ui.el('span',label),ui.el('b',value));
  const nodes=[
    kv('请求 ID',row.id),kv('时间 · 上海',clock(row.ts)),kv('执行账号',row.accountLabel),kv('模型',row.model),
    kv('HTTP 状态',String(row.status)),kv('首字耗时',duration(row.ttftMs)),kv('总耗时',duration(row.latencyMs)),
    ui.el('p',row.ttftMs==null?'未记录首个可见文本。':'从插件收到请求至解析到首个上游可见文本片段。','mx-muted'),
    kv('输入 Token',counters(row.input)),kv('输出 Token（含思考）',counters(row.output+row.thinking)),kv('缓存读取 Token',counters(row.cached)),
  ];
  if(row.code)nodes.push(kv('错误代码',row.code));
  const first=row.upstreamFailures?.[0] || row.upstream429;
  if(first) {
    const reason=first.reasons?.join('、') || first.details?.map(x=>x.reason).filter(Boolean).join('、');
    nodes.push(kv('首个上游响应',[first.httpStatus,first.rpcStatus,reason].filter(Boolean).join(' · ') || '未记录'));
    if(first.retryAfter!=null)nodes.push(kv('Retry-After',String(first.retryAfter)));
  } else if(row.status>=400) nodes.push(kv('上游错误原因','未记录'));
  if(row.upstreamGenerationAttempts!=null)nodes.push(kv('上游尝试',String(row.upstreamGenerationAttempts)));
  ui.panel('请求详情',...nodes);
}
function tableLogs(ui,rows) {
  if(!rows.length)return ui.el('p','这个范围内没有匹配的请求。','mx-empty');
  const tbl=ui.table(['时间 · 上海','执行账号','模型','HTTP / 详情','首字耗时','总耗时'],rows.map(row=>{
    const b=ui.button(String(row.status)+' ›',()=>details(ui,row),'mx-status '+(row.status>=200&&row.status<300?'mx-good':'mx-warn'));
    b.setAttribute('aria-label','查看 '+row.accountLabel+' '+clock(row.ts)+' 的请求详情');
    return [clock(row.ts),row.accountLabel,row.model||'—',b,duration(row.ttftMs),duration(row.latencyMs)];
  }));
  const tbodyRows=tbl.querySelector('table')?.rows || tbl.rows;
  if(tbodyRows) for(const [i,row] of rows.entries()) {
    const tr=tbodyRows[i+1]; if(!tr)continue;
    tr.classList.add('mx-log-row');
    tr.addEventListener('click',e=>{
      if(e.target.closest('button')||window.getSelection()?.toString())return;
      tr.querySelector('button')?.focus({preventScroll:true}); details(ui,row);
    });
  }
  return tbl;
}
function chart(ui,s,days,mode) {
  const holder=ui.el('div');
  holder.innerHTML=trendChart(s.trend.map(p=>({...p,label:bucketLabel(p.at,days===1)})),mode);
  return holder.firstElementChild;
}
function modelRanking(ui,s,view,days) {
  const isModel=view==='model', records=isModel?s.models:s.accounts;
  if(!records.length)return ui.el('p','所选时段暂无用量。','mx-empty');
  return ui.table([isModel?'模型':'执行账号','总 Token','占比','请求','输入','输出（含思考）','缓存命中率'],records.map(r=>[
    isModel?(r.id||'其他 / 未归属'):r.id?ui.button(r.name,()=>ui.goto('logs',{account:r.id,days}),'mx-link'):r.name,
    volume(r.tokens),percent(r.tokens,s.totals.tokens),counters(r.requests),volume(r.input),volume(r.output),percent(r.cached,r.input)
  ]));
}
export async function renderMetrics(page,ui) {
  const params=ui.params||{};
  const days=page==='overview'?1:[1,7,30].includes(Number(params.days))?Number(params.days):1;
  const cursor=Math.max(1,Math.floor(Number(params.page)||1));
  const grouped=params.group==='account'?'account':'model';
  const account=page==='logs'?(params.account||''):'';
  const failed=page==='overview'||(page==='logs'&&(params.failed==='1'||params.failed===true));
  const query=new URLSearchParams({days:String(days),account,failed:failed?'1':'0',page:String(cursor),size:page==='overview'?'3':'12'});
  if(params.until && Date.now()-Number(params.until)<3600000)query.set('until',String(params.until));
  const payload=await ui.api('logs/activity?'+query);
  if(!ui.current())return;
  const {summary:s,items}=payload, t=s.totals;
  const wrap=ui.el('div',undefined,'mx-page');
  const titles={overview:'运行看板',usage:'用量统计',logs:'请求日志'};
  const update=(key,value)=>ui.goto(page,{...params,[key]:value,page:1,until:key==='days'?undefined:s.until});
  const period=segment(ui,'时间范围',days,[[1,'今天'],[7,'近 7 天'],[30,'近 30 天']],d=>update('days',d));
  wrap.append(group(ui,'mx-heading',ui.el('h1',titles[page]),page==='overview'?ui.el('small',clock(s.until)+' · 上海时间','mx-muted'):period));
  if(page==='overview'){
    wrap.append(stats(ui,[
      ['今日请求',counters(t.requests),'成功 '+counters(t.success)+' · 失败 '+counters(t.requests-t.success)],
      ['总 Token',volume(t.tokens),'输入 '+volume(t.input)+' · 输出 '+volume(t.output)],
      ['缓存命中率',percent(t.cached,t.input),'读取 '+volume(t.cached)+' Token'],
      ['请求成功率',percent(t.success,t.requests),'HTTP 2xx / 已记录请求','mx-good']
    ]),chart(ui,s,days,'overview'));
    const state=await ui.api('overview');
    if(!ui.current())return;
    const monitor=group(ui,'mx-surface',ui.el('h2','账号与调度'));
    monitor.append(group(ui,'mx-kv',ui.el('span','可用 / 总账号'),ui.button(state.accounts.available+' / '+state.accounts.total,()=>ui.goto('accounts'),'mx-link')),
      group(ui,'mx-kv',ui.el('span','执行中 / 排队'),ui.el('b',state.concurrency.active+' / '+state.concurrency.queued)));
    const recent=group(ui,'mx-surface',group(ui,'mx-heading',ui.el('h2','最近失败请求'),ui.button('查看日志',()=>ui.goto('logs',{failed:'1',days:1}),'mx-link')));
    if(!items.length)recent.append(ui.el('p','今天没有失败请求。','mx-muted'));
    for(const row of items)recent.append(group(ui,'mx-kv',ui.button('HTTP '+row.status+' · '+(row.model||'—'),()=>details(ui,row),'mx-link'),ui.el('span',clock(row.ts).split(' ').pop())));
    wrap.append(group(ui,'mx-digest',monitor,recent));
  } else if(page==='usage') {
    wrap.append(stats(ui,[
      ['总 Token',volume(t.tokens),counters(t.requests)+' 次请求'],
      ['输入 Token',volume(t.input),'含缓存读取'],['输出 Token',volume(t.output),'含思考 Token'],
      ['缓存命中率',percent(t.cached,t.input),'缓存读取 '+volume(t.cached)+' Token']
    ]),chart(ui,s,days,'usage'),group(ui,'mx-heading',ui.el('h2','用量分布'),
      segment(ui,'分组',grouped,[['model','按模型'],['account','按执行账号']],g=>update('group',g))),modelRanking(ui,s,grouped,days));
  } else {
    const current=failed?s.failures:t;
    const avg=current.ttftSamples?duration(current.ttftSumMs/current.ttftSamples):'—';
    wrap.append(stats(ui,[
      ['请求数',counters(t.requests),'选定范围内的请求'],['整体成功率',percent(t.success,t.requests),'成功请求 ÷ 全部请求','mx-good'],
      ['成功次数',counters(t.success),'HTTP 2xx'],['失败次数',counters(t.requests-t.success),'非 2xx',t.requests>t.success?'mx-warn':'']
    ]));
    if(account)wrap.append(ui.button((s.accounts.find(a=>a.id===account)?.name||'当前账号')+' ×',()=>update('account',''),'mx-link'));
    wrap.append(group(ui,'mx-heading',segment(ui,'请求状态',failed,[[false,'全部 '+t.requests],[true,'失败 '+s.failures.requests]],f=>update('failed',f?'1':'0')),
      ui.el('small','平均首字 '+avg+' · '+current.ttftSamples+' 个样本','mx-muted')),tableLogs(ui,items));
    const previous=ui.button('上一页',()=>ui.goto('logs',{...params,until:s.until,page:cursor-1}));
    const next=ui.button('下一页',()=>ui.goto('logs',{...params,until:s.until,page:cursor+1}));
    previous.disabled=cursor<=1; next.disabled=cursor*12>=current.requests;
    wrap.append(group(ui,'mx-pager',ui.el('small','第 '+cursor+' 页 · 共 '+counters(current.requests)+' 条 · 按日志写入倒序','mx-muted'),group(ui,'mx-toolbar',previous,next)));
  }
  ui.content.replaceChildren(wrap);
}
