const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {CharacterTeam}=require('./character-team');
test('real character sender selection has separate accounts, role continuity and no idle identity fallback',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'naung-team-unit-')),accounts=[{id:1}],configured=new Set([1]),names=new Map();let creates=0;
 const dc={rpc:{getAllAccounts:async()=>accounts,addAccount:async()=>{creates++;accounts.push({id:accounts.length+1});},batchSetConfig:async(id,c)=>names.set(id,c.displayname),isConfigured:async id=>configured.has(id),setConfigFromQr:async id=>configured.add(id),listTransports:async id=>[{addr:'test'+id+'@example.test'}],startIoForAllAccounts:async()=>{},secureJoin:async id=>100+id,getFullChatById:async()=>({chatType:'Group',canSend:true})}};
 const t=new CharacterTeam(dir);assert.equal(t.sender('Ironman',{accountId:1}),null);await t.setup(dc,1,'test-invite');assert.equal(creates,2);assert.equal(t.sender('Ironman',{}).accountId,2);assert.equal(t.sender('Deadpool',{}).accountId,3);assert.equal(names.get(2),'Ironman');assert.equal(names.get(3),'Deadpool');assert.equal(t.sender(null,{accountId:1}).accountId,1);assert.equal(t.sender('Unknown',{}),null);
 assert.equal(t.ownsAddress('test2@example.test'),true);assert.equal(t.ownsAddress('human@example.test'),false);assert.equal(t.forAccount(3).name,'Deadpool');
 const again=new CharacterTeam(dir);await again.setup(dc,1,'test-invite');assert.equal(creates,2);assert.equal(again.sender('Ironman',{}).accountId,2);assert.equal(fs.statSync(path.join(dir,'naung-character-roles.json')).mode&0o777,0o600);
});
test('missing saved character identity fails instead of silently substituting an account',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'naung-team-unit-'));fs.writeFileSync(path.join(dir,'naung-character-roles.json'),JSON.stringify({version:1,mainAccountId:1,roles:{Ironman:9}}));const t=new CharacterTeam(dir);await assert.rejects(()=>t.setup({rpc:{getAllAccounts:async()=>[{id:1}]}},1,'test-invite'),/missing/);assert.equal(t.ready,false);
});
test('a character account that will not configure stops the setup',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'naung-team-unit-')),accounts=[{id:1}];
 const dc={rpc:{getAllAccounts:async()=>accounts,addAccount:async()=>{accounts.push({id:accounts.length+1});},batchSetConfig:async()=>{},isConfigured:async()=>false,setConfigFromQr:async()=>{},listTransports:async id=>[{addr:'test'+id+'@example.test'}]}};
 await assert.rejects(()=>new CharacterTeam(dir).setup(dc,1,'invite'),/Character account is not configured/);
});
test('a character account the core gives no address for stops the setup',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'naung-team-unit-')),accounts=[{id:1}],configured=new Set([1]);
 const dc={rpc:{getAllAccounts:async()=>accounts,addAccount:async()=>{accounts.push({id:accounts.length+1});},batchSetConfig:async()=>{},isConfigured:async id=>configured.has(id),setConfigFromQr:async id=>configured.add(id),listTransports:async()=>[]}};
 await assert.rejects(()=>new CharacterTeam(dir).setup(dc,1,'invite'),/Character account has no address/);
});
test('a character that never joins the group stops the setup instead of waiting forever',async(t)=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'naung-team-unit-')),accounts=[{id:1}],configured=new Set([1]);
 const dc={rpc:{getAllAccounts:async()=>accounts,addAccount:async()=>{accounts.push({id:accounts.length+1});},batchSetConfig:async()=>{},isConfigured:async id=>configured.has(id),setConfigFromQr:async id=>configured.add(id),listTransports:async id=>[{addr:'test'+id+'@example.test'}],startIoForAllAccounts:async()=>{},secureJoin:async id=>100+id,getFullChatById:async()=>({chatType:'Group',canSend:false})}};
 const setup=new CharacterTeam(dir).setup(dc,1,'invite');
 let failed=false;setup.catch(()=>{failed=true;});
 for(let i=0;i<120&&!failed;i++){t.mock.timers.tick(250);await new Promise(r=>setImmediate(r));}
 await assert.rejects(setup,/Character group join did not finish/);
});
test('a character whose join poll fails once still joins on the next poll',async(t)=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'naung-team-unit-')),accounts=[{id:1}],configured=new Set([1]);let polls=0;
 const dc={rpc:{getAllAccounts:async()=>accounts,addAccount:async()=>{accounts.push({id:accounts.length+1});},batchSetConfig:async()=>{},isConfigured:async id=>configured.has(id),setConfigFromQr:async id=>configured.add(id),listTransports:async id=>[{addr:'test'+id+'@example.test'}],startIoForAllAccounts:async()=>{},secureJoin:async id=>100+id,getFullChatById:async()=>{polls++;if(polls===1)throw new Error('rpc hiccup');return {chatType:'Group',canSend:true};}}};
 const setup=new CharacterTeam(dir).setup(dc,1,'invite');
 let done=false;setup.then(()=>{done=true;});
 for(let i=0;i<10&&!done;i++){t.mock.timers.tick(250);await new Promise(r=>setImmediate(r));}
 await setup;
 assert.ok(polls>=2);
});
