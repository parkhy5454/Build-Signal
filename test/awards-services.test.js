const {test}=require('node:test'),assert=require('node:assert/strict');
const {OPERATION_CFG,ENDPOINT,ENDPOINT_SERVICES,fetchAwardPage}=require('../src/awards');

test('services award operation uses its own endpoint, source key and scan table',()=>{
 assert.match(ENDPOINT,/getScsbidListSttusCnstwk$/);
 assert.match(ENDPOINT_SERVICES,/getScsbidListSttusServc$/);
 assert.deepEqual(OPERATION_CFG.works,{kind:'works',source:'awards',scanTable:'award_scan',endpoint:ENDPOINT});
 assert.deepEqual(OPERATION_CFG.services,{kind:'services',source:'awards_services',scanTable:'award_scan_services',endpoint:ENDPOINT_SERVICES});
});

test('fetchAwardPage calls the endpoint supplied by the operation',async()=>{
 const urls=[];
 const fetcher=async url=>{urls.push(String(url));return {ok:true,text:async()=>JSON.stringify({response:{header:{resultCode:'00'},body:{totalCount:0,pageNo:1,items:''}}})};};
 const result=await fetchAwardPage({from:'2026-12-01T00:00:00.000Z',to:'2026-12-01T23:59:00.000Z',page:1,key:'test-key',endpoint:ENDPOINT_SERVICES},fetcher);
 assert.equal(result.total,0);
 assert.ok(urls[0].startsWith(ENDPOINT_SERVICES+'?'),urls[0]);
 assert.ok(!urls[0].includes('Cnstwk'));
});
