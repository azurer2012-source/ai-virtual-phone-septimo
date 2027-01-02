const source=require('fs').readFileSync(__dirname+'/check-memory-summary.cjs','utf8');
eval(source.slice(0,source.indexOf('(async()=>{',source.indexOf('const prior=')))+ `
(async()=>{
 reset();config.summarizationMode='events';entries=seed(10).map(e=>({...e,sourceDetail:'chat_offline'}));counter=0;await auto();assert.equal(calls.length,0);counter=10;await auto();assert.equal(calls.length,1);
 reset();prior(now-80*H);entries=seed(60).map(e=>({...e,content:'文'.repeat(1100)}));counter=0;states.get('a').eventGroups=Object.fromEntries(entries.map(e=>[e.id,['chat:'+e.id]]));
 const p=await summary.previewOldestSummary('a','角色');
 reply=async()=>{entries.push(...seed(2,now).map(e=>({...e,id:'new'+e.id})));counter+=2;return {content:'合成总结'}};
 assert((await run({oldestFirst:true})).success);const left=await summary.inspectTimeSummary('a');const balance=summary.eventBalance(left.progress,left.entries);console.log(p.count,balance);assert.equal(balance,62-p.count);
 assert.equal(left.entries.length,62-p.count);assert.equal(left.progress.coreCount,1);
 reset();prior(now-80*H);entries=seed(60).map(e=>({...e,timestamp:iso(now-H),content:'文'.repeat(1100)}));counter=47;
 const plan=await summary.previewOldestSummary('a','角色');
 states.get('a').eventGroups={split:[plan.ids[0],'chat:e9']};
 assert((await run({oldestFirst:true})).success);
 let rest=await summary.inspectTimeSummary('a');assert.equal(counter,47);assert.equal(rest.progress.frozenEvents,47);
 assert.equal(summary.eventBalance(rest.progress,rest.entries),1);assert.equal(rest.entries.length,60-plan.count);
 assert((await run({oldestFirst:true})).success);assert.equal(counter,0);
 reset();prior(now-80*H);counter=0;entries=seed(8);states.get('a').eventGroups={first:['chat:e0'],last:['chat:e7']};
 assert((await run({sinceTimestamp:entries[3].timestamp})).success);
 rest=await summary.inspectTimeSummary('a');assert.equal(summary.eventBalance(rest.progress,rest.entries),1);
 assert.equal(rest.entries.length,4);
 reset();reply=async()=>{entries[0].content='edited';return {content:'outdated'}};
 assert(!(await run()).success);assert.equal(records.size,0);assert.equal(counter,10);
 console.log('PASS same-time split, frozen legacy, date gap, stale content');
})()`);
