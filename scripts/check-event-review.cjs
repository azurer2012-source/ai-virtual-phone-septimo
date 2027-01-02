const fixture=require('fs').readFileSync(__dirname+'/check-memory-summary.cjs','utf8');
eval(fixture.slice(0,fixture.indexOf('(async()=>{',fixture.indexOf('const prior=')))+`
(async()=>{
const activity=require('../lib/memory-summary-activity.ts');
const chat=require('../lib/chat-storage.ts'),db=require('../lib/chat-db.ts').chatDb;
chat.confirmedChatWrites=async()=>true;db.messages.bulkGet=async ids=>ids.map(id=>({id,content:'ok'}));
let groups=0;mem.recordMemoryEvents=async(id,g)=>groups+=Object.keys(g).length;
activity.beginMemoryChatActivity('failed')(false);
for(const n of [1,2])await summarySource.settlePrivateEvents('failed','r'+n,['u'+n],['a'+n],()=>true);
assert(activity.hasMemoryPersistenceFailure('failed'));
activity.beginMemoryChatActivity('retry','chat:1')(false);
activity.beginMemoryChatActivity('retry','chat:2')();
assert(activity.hasMemoryPersistenceFailure('retry'));
activity.beginMemoryChatActivity('retry','chat:1')();
assert(!activity.hasMemoryPersistenceFailure('retry'));
reset();config.summarizationMode='events';config.shortTermAllowedSources={group_chat:false};counter=0;
const row={characterId:'a'};states.set('a',row);
row.sourceCounts={group_chat:10};
entries.push(...seed(10).map(e=>({...e,id:'group-'+e.id,sourceDetail:'group'})));
await auto();const groupCalls=calls.length;
config.shortTermAllowedSources.group_chat=true;await auto();assert.equal(calls.length,1);
const stale=[];
for(const field of ['timestamp','content']){
 reset();entries=seed(8);const preview=await summary.previewOldestSummary('a','A');
 entries[7][field]=field==='timestamp'?iso(now-H):'edited';
 await summary.runSummarizationPipeline('a','A',{oldestFirst:true,expectedOldestIds:preview.ids,expectedPreview:preview.version});
 stale.push(calls.length);
}
console.log({groups,groupCalls,stale});assert.deepEqual([groups,groupCalls,...stale],[4,0,0,0]);
})()`);
