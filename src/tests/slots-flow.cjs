const assert = require('node:assert/strict');
const {slotRequest} = require('../services/slotsService.js');
const one = {id: 1, ids: '1,2', title: 'Available', start: '2026-10-18T12:00:00+09:00', end: '2026-10-18T13:00:00+09:00'};
let rows, posts, fail;
global.document = {querySelector:()=>({content:'fixture-csrf'})};
global.fetch = async (url, options) => {
 if (options.method === 'POST') {
  posts.push({url,options});
  if (fail) return {status:403};
  rows=rows.filter(row=>`/slots/${row.id}.json`!==url);
  return {status:204};
 }
 return {ok:true,json:async()=>rows};
};
(async()=>{
 rows=[one,{...one,id:3,title:'Booked'}];posts=[];
 let result=await slotRequest('list',[]);assert.equal(result.rows.length,1);assert.equal(posts.length,0);
 const snapshot=result.rows;
 result=await slotRequest('close',snapshot);assert.equal(posts.length,1);assert.equal(result.rows.length,0);
 assert.equal(posts[0].url,'/slots/1.json');assert.equal(new URLSearchParams(posts[0].options.body).get('ids'),'1,2');
 rows=[{...one,ids:'1,2,4'}];posts=[];result=await slotRequest('all',snapshot);assert.equal(posts.length,0);assert.ok(result.error);
 rows=[one,{...one,id:4,ids:'4'}];posts=[];result=await slotRequest('all',snapshot);assert.equal(posts.length,1);assert.equal(result.rows[0].id,'4');
 rows=[one];posts=[];fail=true;result=await slotRequest('close',snapshot);assert.ok(result.error);assert.equal(result.rows.length,1);
 global.document.querySelector=()=>null;await assert.rejects(()=>slotRequest('all',snapshot),/expired/);
 // Test create 30m slot
 global.document.querySelector=()=>({content:'fixture-csrf'});
 fail=false;
 const newSlot = {id: 99, ids: '99', title: 'Available', start: '2026-10-18T14:00:00+09:00', end: '2026-10-18T14:30:00+09:00'};
 global.fetch = async (url, options) => {
  if (options.method === 'POST') {
   posts.push({url,options});
   rows.push(newSlot);
   return {ok:true,status:200,json:async()=>({status:200,message:'Slot has been created'})};
  }
  return {ok:true,json:async()=>rows};
 };
 result=await slotRequest('create',[],{begin:'2026-10-18T14:00:00',end:'2026-10-18T14:30:00'});
 assert.equal(result.created,true);
 assert.equal(posts[posts.length-1].url,'/slots.json');
 assert.equal(new URLSearchParams(posts[posts.length-1].options.body).get('slot[begin_at]'),'2026-10-18T14:00:00');
 assert.equal(new URLSearchParams(posts[posts.length-1].options.body).get('slot[end_at]'),'2026-10-18T14:30:00');
 console.log('PASS: read-only list; individual close; grouped ids; fresh availability check; Close All scoped to displayed snapshot; partial failure; missing CSRF; create 30m slot');
})().catch(error=>{console.error(error);process.exit(1);});
