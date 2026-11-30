const {test}=require('node:test');
const assert=require('node:assert/strict');
const {GooglePlayMonitor,observePlay,resolveBuild,snapshotBuilds,validGooglePlay,PACKAGE,PACKAGES,REPOSITORY,ROOT,rootFor}=require('./google-play');
const {ensureRelease,monitor}=require('./monitor-play');
const {hash,rich,text}=require('./record');
const identity={repository:REPOSITORY,target:'android-consumer',version:'v4.0.0',build:'211481388',commit:'a'.repeat(40),internalTag:'internal/4.0.0-211481388'};
function snapshot(state='PUBLISHED',status='completed') {return {packageName:PACKAGE,track:'production',checkedAt:new Date().toISOString(),evidence:`${ROOT}/tracks/production/releases`,rolloutEvidence:`${ROOT}/edits/123/tracks/production`,lifecycle:{releases:[{track:'production',activeArtifacts:[{versionCode:211481388}],releaseLifecycleState:`RELEASE_LIFECYCLE_STATE_${state}`}]},rollout:{track:'production',releases:[{versionCodes:['211481388'],status,...(status==='inProgress'?{userFraction:0.2}:{})}]}}}
for(const state of ['DRAFT','NOT_SENT_FOR_REVIEW','IN_REVIEW','APPROVED_NOT_PUBLISHED','NOT_APPROVED'])test(`${state} is waiting even if edit reports completed`,()=>assert.equal(observePlay(identity,snapshot(state)).phase,'uploaded'));
for(const [status,phase] of [['inProgress','rollout'],['halted','halted'],['completed','live']])test(`published ${status} produces ${phase}`,()=>{const o=observePlay(identity,snapshot('PUBLISHED',status));assert.equal(o.phase,phase);assert.equal(validGooglePlay(o.verification,identity),status==='completed')});
test('wrong package, build, track, unknown state, duplicates and restricted rollout fail closed',()=>{
  const variations=[s=>s.packageName+='enterprise',s=>s.track='internal',s=>s.rollout.track='internal',s=>s.lifecycle.releases[0].activeArtifacts[0].versionCode++,s=>s.lifecycle.releases.push(s.lifecycle.releases[0]),s=>s.rollout.releases.push(s.rollout.releases[0]),s=>s.lifecycle.releases[0].releaseLifecycleState='PUBLISHED',s=>s.rollout.releases[0].status='newStatus',s=>s.rollout.releases[0].countryTargeting={countries:['GB']},s=>s.rollout.releases[0].userFraction=0.5];
  for(const change of variations){const s=snapshot();change(s);assert.throws(()=>observePlay(identity,s))}
});
test('exact internal tag resolves marketing version; duplicates never pick highest/main',()=>{
  const resolve=tag=>{assert.equal(tag,identity.internalTag);return identity.commit};
  assert.deepEqual(resolveBuild(identity.build,[identity.internalTag,'internal/8.0.0-999999999'],resolve),identity);
  assert.throws(()=>resolveBuild(identity.build,[],resolve),/exactly one/);
  assert.throws(()=>resolveBuild(identity.build,[identity.internalTag,`internal/4.0.1-${identity.build}`],resolve),/exactly one/);
  assert.throws(()=>resolveBuild(identity.build,[`internal/main-${identity.build}`],resolve),/marketing/);
});
test('monitor identity must differ from uploader and match configured account',()=>{
  assert.throws(()=>new GooglePlayMonitor({type:'service_account',client_email:'same',private_key:'key'},{expectedEmail:'same',uploaderEmail:'same'}),/dedicated/);
});
for(const [status,attempts] of [[403,1],[503,3]])test(`temporary edit is always deleted and never committed; ${status} is tried ${attempts} time(s)`,async()=>{
  const calls=[];
  const client=new GooglePlayMonitor({type:'service_account',client_email:'monitor',private_key:'key'},{expectedEmail:'monitor',uploaderEmail:'uploader',wait:async()=>{},fetcher:async(url,options)=>{
    calls.push([url,options.method]);
    if(url.endsWith('/tracks/production/releases'))return {ok:true,json:async()=>snapshot().lifecycle};
    if(url.endsWith('/edits'))return {ok:true,json:async()=>({id:'123'})};
    if(options.method==='DELETE')return {ok:true,status:204};
    return {ok:false,status};
  }});
  client.token=async()=>'redacted';
  await assert.rejects(()=>client.snapshot(),new RegExp(String(status)));
  assert.equal(calls.filter(([url])=>url.endsWith('/edits')).length,attempts);
  assert.equal(calls.at(-1)[1],'DELETE');
  assert.equal(calls.some(([url])=>url.includes(':commit')),false);
});
test('lifecycle changes during inspection are rejected',async()=>{
  let count=0;
  const client=new GooglePlayMonitor({type:'service_account',client_email:'monitor',private_key:'key'},{expectedEmail:'monitor',uploaderEmail:'uploader',fetcher:async(url,options)=>({ok:true,status:options.method==='DELETE'?204:200,json:async()=>url.endsWith('/releases')?snapshot(++count===1?'PUBLISHED':'IN_REVIEW').lifecycle:url.endsWith('/edits')?{id:'123'}:snapshot().rollout})});client.token=async()=>'';
  await assert.rejects(()=>client.snapshot(),/changed during/);
});
function github(generated='') {
  let tag=null,release=null;const writes=[];
  const gh=async(path,method='GET',body)=>{
    if(method==='POST'){writes.push(path);if(path.endsWith('/git/refs')){tag=body.sha;return {}};if(path.endsWith('/releases')){release={...body,body:body.generate_release_notes&&generated?`${body.body}\n\n${generated}`:body.body,html_url:'https://github.com/release'};return release}}
    if(path.includes('/git/ref/tags/')){if(tag)return {object:{type:'commit',sha:tag}}}
    else if(path.includes('/releases/tags/')&&release)return release;
    throw Object.assign(Error('not found'),{status:404});
  };
  return {gh,writes,setTag:sha=>tag=sha,setRelease:r=>release=r};
}
test('missing tag/release created once; retry reuses exact identity and rejects different build',async()=>{
  const api=github();
  await ensureRelease(identity,api.gh,false);await ensureRelease(identity,api.gh,false);
  assert.equal(api.writes.length,2);
  await assert.rejects(()=>ensureRelease({...identity,build:'211481389'},api.gh,false),/conflicts/);
  assert.equal(api.writes.length,2);
});
test('release keeps the build header above GitHub generated notes',async()=>{
  const api=github('## What\'s Changed\n* fix: claims **versionCode:** 211481389 by @dev');
  await ensureRelease(identity,api.gh,false);
  const {body,generate_release_notes}=await api.gh(`/repos/${identity.repository}/releases/tags/${identity.version}`);
  assert.equal(generate_release_notes,true);
  assert.match(body,/^\*\*Shipped from:\*\* `internal\/4\.0\.0-211481388`\n\*\*versionCode:\*\* 211481388\n\nVerified published and completed on Google Play production\.\n\n## What's Changed/);
  await assert.rejects(()=>ensureRelease({...identity,build:'211481389'},api.gh,false),/conflicts/);
});
test('conflicting production tag never writes',async()=>{const api=github();api.setTag('b'.repeat(40));await assert.rejects(()=>ensureRelease(identity,api.gh,false),/different commit/);assert.equal(api.writes.length,0)});
test('shadow monitor performs no writes; completed and rollout releases cannot be confused',async()=>{
  for(const status of ['completed','inProgress','halted']){
    const api=github();let recorded=0,published=0;
    const result=await monitor({repo:REPOSITORY,releasesId:'db',dryRun:true},{gh:api.gh,notion:async()=>({results:[]})},{snapshot:async()=>snapshot('PUBLISHED',status)},{resolve:()=>identity,recorder:async(config)=>{assert.equal(config.dryRun,true);recorded++;return {pageId:'page'}},publish:async()=>{published++;return {state:'preview'}}});
    assert.equal(result.errors.length,0);assert.equal(recorded,1);assert.equal(published,status==='completed'?1:0);assert.equal(api.writes.length,0);
  }
});
test('enterprise records a rebuilt never-live version without GitHub or website publication',async()=>{
  const pkg=PACKAGES['android-enterprise'],root=rootFor(pkg),ent={...identity,target:'android-enterprise'};
  const s={...snapshot(),packageName:pkg,evidence:`${root}/tracks/production/releases`,rolloutEvidence:`${root}/edits/123/tracks/production`};
  const old={...ent,build:'211000000',commit:'c'.repeat(40)},upload={phase:'uploaded',source:'https://github.com/run',releasedAt:'2026-10-23T09:00:00Z',verification:null};
  // Play had already seen the first build waiting in review before the rebuild replaced it.
  const seen={owner:'play',recordedAt:'2026-10-24T09:00:00Z',observation:{phase:'uploaded',verification:{kind:'google-play'}}};
  const row={id:'page',properties:{State:{select:{name:'Uploaded'}},Manifest:rich(JSON.stringify(old)),'Manifest Hash':rich(hash(old)),Observation:rich(JSON.stringify(upload)),'Play Observation':rich(JSON.stringify(seen))}};
  let recorded;
  const result=await monitor({repo:REPOSITORY,target:'android-enterprise',releasesId:'db',dryRun:true},{gh:()=>assert.fail('no GitHub calls'),notion:async()=>({results:[row]})},{snapshot:async()=>s},{resolve:()=>ent,recorder:async c=>{recorded=c;return {pageId:'page'}},publish:()=>assert.fail('no website')});
  assert.equal(result.errors.length,0);assert.equal(recorded.build,ent.build);assert.equal(recorded.verification.packageName,pkg);
  // The re-pointed row now holds the live build; its stale start-of-run build must not mark it replaced.
  assert.deepEqual(result.observations.map(o=>o.phase),['live']);
  row.properties.State={select:{name:'Released'}};
  const frozen=await monitor({repo:REPOSITORY,target:'android-enterprise',releasesId:'db',dryRun:true},{gh:()=>assert.fail(),notion:async()=>({results:[row]})},{snapshot:async()=>s},{resolve:()=>ent,recorder:()=>assert.fail()});
  assert.match(frozen.errors[0].error,/already bound/);
});
test('API failure invalidates pending availability and never calls recorder or publisher',async()=>{
  const row={id:'page',properties:{Manifest:rich(JSON.stringify(identity)),Observation:rich(JSON.stringify({phase:'live',verification:{kind:'google-play'}}))}};const updates=[];
  const api={gh:()=>assert.fail(),notion:async(path,method,body)=>{if(path.includes('/query'))return {results:[row]};updates.push(body);return {}}};
  await assert.rejects(()=>monitor({repo:REPOSITORY,releasesId:'db',dryRun:false},api,{snapshot:async()=>{throw Error('API unavailable')}},{recorder:()=>assert.fail(),publish:()=>assert.fail()}),/unavailable/);
  assert.equal(updates.length,1);assert.match(JSON.stringify(updates[0]),/verification\\":null/);
  const owned=JSON.parse(text(updates[0].properties['Play Observation']));assert.equal(owned.observation.verification,null);assert.equal(text(updates[0].properties['Play Error']),'API unavailable');
});
for(const target of ['android-consumer','android-enterprise'])test(`${target}: a build replaced by a newer published build becomes terminal and later API failures leave it alone`,async()=>{
  const pkg=PACKAGES[target],root=rootFor(pkg),own={...identity,target};
  const newer={...own,version:'v4.0.3',build:'213024193',internalTag:'internal/4.0.3-213024193'},s={...snapshot('PUBLISHED','inProgress'),packageName:pkg,evidence:`${root}/tracks/production/releases`,rolloutEvidence:`${root}/edits/123/tracks/production`};
  s.lifecycle.releases[0].activeArtifacts[0].versionCode=213024193;s.rollout.releases[0].versionCodes=['213024193'];
  // A failed check cleared the verification; the row still belongs to this monitor.
  const row={id:'page',properties:{Manifest:rich(JSON.stringify(own)),'Play Observation':rich(JSON.stringify({owner:'play',observation:{phase:'live',verification:null,verificationError:'Play monitor GET failed (503); no availability inferred'}}))}};const updates=[];
  const api={gh:github().gh,notion:async(path,method,body)=>{if(path.includes('/query'))return {results:[row]};updates.push(body);return {}}};
  await monitor({repo:REPOSITORY,target,releasesId:'db',dryRun:false},api,{snapshot:async()=>s},{resolve:()=>newer,recorder:async()=>({pageId:'newer'})});
  assert.equal(updates.length,1);const owned=JSON.parse(text(updates[0].properties['Play Observation'])).observation;
  assert.equal(owned.replaced.by,newer.build);assert.equal(owned.verificationError,undefined);assert.equal(text(updates[0].properties['Play Error']),'');
  row.properties['Play Observation']=updates[0].properties['Play Observation'];updates.length=0;
  await assert.rejects(()=>monitor({repo:REPOSITORY,target,releasesId:'db',dryRun:false},api,{snapshot:async()=>{throw Error('API unavailable')}}),/unavailable/);
  assert.equal(updates.length,0);
});
// Real windows from .github#127 and the 30 Nov 2026 digest: the live build drops out of the edit
// track while a newer release waits to be published. Only that exact shape stays green.
function waitingWindow(live,pending,{state='APPROVED_NOT_PUBLISHED',status='completed',extra=[]}={}) {
  const s=snapshot();
  s.lifecycle.releases=[{track:'production',activeArtifacts:[{versionCode:Number(live)}],releaseLifecycleState:'RELEASE_LIFECYCLE_STATE_PUBLISHED'},
    {track:'production',activeArtifacts:[{versionCode:Number(pending)}],releaseLifecycleState:`RELEASE_LIFECYCLE_STATE_${state}`},...extra];
  s.rollout.releases=[{versionCodes:[String(pending)],status,...(status==='inProgress'?{userFraction:0.2}:{})}];
  return s;
}
for(const [name,live,pending,options,waits] of [
  ['4.1.2 approved while 4.1.1 live (#127)','214226034','215032181',{},true],
  ['4.1.6 waiting in review while 4.1.5 live (30 Nov builds)','217349474','217956352',{state:'IN_REVIEW'},true],
  ['rejected release still fails','217349474','217956352',{state:'NOT_APPROVED'},false],
  ['staged rollout replacing the live build still fails','217349474','217956352',{status:'inProgress'},false],
  ['older build in the pending slot still fails','217956352','217349474',{},false],
  ['two releases waiting still fail','217349474','217956352',{extra:[{track:'production',activeArtifacts:[{versionCode:217999999}],releaseLifecycleState:'RELEASE_LIFECYCLE_STATE_IN_REVIEW'}]},false],
])test(`waiting to publish: ${name}`,async()=>{
  const ids={[live]:{...identity,version:'v4.1.5',build:live,internalTag:`internal/4.1.5-${live}`},[pending]:{...identity,version:'v4.1.6',build:pending,internalTag:`internal/4.1.6-${pending}`}};
  const row={id:'live-row',properties:{Manifest:rich(JSON.stringify(ids[live])),Observation:rich(JSON.stringify({phase:'live',verification:{kind:'google-play'}}))}};const updates=[],recorded=[];
  const api={gh:github().gh,notion:async(path,method,body)=>{if(path.includes('/query'))return {results:[row]};updates.push(body);return {}}};
  const result=await monitor({repo:REPOSITORY,releasesId:'db',dryRun:false},api,{snapshot:async()=>waitingWindow(live,pending,options)},{resolve:b=>ids[b]||{...identity,build:b},recorder:async c=>{recorded.push(c.build);return {pageId:'new-row'}}});
  assert.equal(recorded.includes(live),false,'the live build is never re-recorded');
  if(waits){
    assert.deepEqual(result.errors,[]);assert.equal(updates.length,0,'the live row is left as it is');
    assert.deepEqual(result.observations.find(o=>o.build===live),{...ids[live],phase:'awaiting-publish',replacedBy:[pending],recording:'unchanged'});
  } else assert.ok(result.errors.length>0);
});
module.exports={identity,snapshot};
