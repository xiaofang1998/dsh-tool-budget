import test from 'node:test'
import assert from 'node:assert/strict'
import { previewProgram, compactSdk, compactAssembly, malformedText, installStreamGuard } from '../src/ptc.js'
import { resolveConfig } from '../src/config.js'
const sdk = 'intro\n\nAvailable `run_code` tool `read`:\n\nRead lines\n```ts\ntools.read: (args: {\n  /** x */\n  x?: "a  b";\n}) => Promise<{ lines: string[]; }>\n```'
test('PTC SDK keeps literal spaces, inputs and result types, descriptions and unknown forms',()=>{
  const full = sdk.replace('x */','x'.repeat(400)+' */')
  const short = compactSdk(full)
  assert.ok(short.length < full.length)
  assert.ok(short.includes('x?: "a  b"') && short.includes('lines: string[]') && short.includes('Read lines'))
  assert.equal(compactSdk(short),short)
  const novel = full.replace('tools.read:', 'tools.other:')
  assert.equal(compactSdk(novel),novel)
  assert.throws(()=>resolveConfig({compact_ptc_sdk:'yes'}))
  assert.equal(resolveConfig({retry_malformed_text:false}).retry_malformed_text,false)
})
test('PTC assembly respects downstream changes and ignores Native',async()=>{
  const base = {sections:[{name:'other',text:sdk}]}
  assert.equal(await compactAssembly(null,null,async()=>base),base)
  const text = sdk.replace('string[]','string[]'.repeat(400))
  const ptc = {sections:[...base.sections,{name:'tools:sdk',text}],contexts:['ok']}
  const result = await compactAssembly(null,null,async()=>ptc)
  assert.deepEqual(result.contexts,['ok'])
  assert.equal(result.sections[0],base.sections[0])
  assert.ok(result.sections[1].text.includes('Promise<unknown>'))
  assert.equal(ptc.sections[1].text,text)
})
const repeated='</thinking>\n'.repeat(80)
test('guard restricts retries to obvious corruption',()=>{
  assert.equal(malformedText('ok'),false)
  assert.equal(malformedText('</thinking>'.repeat(2)),false)
  assert.equal(malformedText('```xml\n'+repeated+'<parameter name="code">\n```'),false)
  assert.equal(malformedText('x'+repeated+'<parameter name="description">'),true)
  assert.equal(malformedText(repeated),true)
})
test('tool call, cancellation, normal text and upstream retry take precedence',async()=>{
  const hooks={}, agent={}
  installStreamGuard({on:(n,f)=>hooks[n]=f},()=>{})
  const emit=frame=>hooks['agent/assistant-stream']({agent,frame:{attemptId:1,...frame}})
  const finish=(aborted=false,action)=>hooks['agent/request-finish']({agent,attemptId:1,turn:1,step:1,reason:{kind:'stop'},signal:{aborted}},async()=>action)
  emit({type:'start'})
  emit({chunk:{type:'block-end',block:{type:'reasoning',text:repeated}}})
  assert.equal(await finish(),undefined)
  emit({chunk:{type:'block-end',block:{type:'text',text:repeated}}})
  assert.equal(await finish(true),undefined)
  const retry={kind:'retry'}
  assert.equal(await finish(false,retry),retry)
  emit({chunk:{type:'block-start',blockType:'tool-call'}})
  assert.equal(await finish(),undefined)
})
test('preview keeps the original in host storage and preserves a middle error', async () => {
  const exec={name:'run_code',callId:'id',agent:{session:{header:{id:'s'}}}}
  const text='a'.repeat(1600)+'\nerror: missing file\n'+'z'.repeat(1600)
  const result={content:[{type:'text',text}],value:{original:true}}
  const decision={kind:'accept',additionalContexts:['context']}
  let saved
  const ctx={get:()=>({saveText:async args=>{saved=args;return {locator:'example.txt',retrievalHint:'Use read'}}})}
  const shown=await previewProgram(ctx,exec,result,decision,1200,()=>{})
  assert.equal(saved.content,text)
  assert.equal(saved.owner.sessionId,'s')
  assert.equal(result.content[0].text,text)
  assert.equal(shown.additionalContexts,decision.additionalContexts)
  assert.match(shown.content[0].text,/error: missing file/)
  assert.match(shown.content[0].text,/example.txt/)
  assert.ok(shown.content[0].text.length<=1200)
  for (const [e,r,d] of [[{...exec,parent:{}},result,decision],[exec,{...result,isError:true},decision],
      [exec,{content:[{type:'image'}]},decision],[exec,result,{kind:'reject'}],[exec,result,{...decision,value:1}]]) {
    assert.equal(await previewProgram(ctx,e,r,d,1200,()=>{}),d)
  }
  assert.equal(await previewProgram({get:()=>null},exec,result,decision,1200,()=>{}),decision)
  assert.equal(await previewProgram({get:()=>{throw Error()}},exec,result,decision,1200,()=>{}),decision)
})

test('SDK shares repeated shapes without changing literal values or retaining stale tools',async()=>{
  const shape = '{ ' + 'longField'.repeat(15) + ': "a  b"; }'
  const a = sdk.replace('string[]',shape).replace('x */','x'.repeat(200)+' */')
  const both = a+'\n'+a.slice(a.indexOf('Available')).replaceAll('read','grep')
  const context = {toolStep:{agent:{}}}
  const render = async text=>(await compactAssembly(null,context,async()=>({sections:[{name:'tools:sdk',text}]}))).sections[0].text
  const out = await render(both)
  assert.equal(out.split(shape).length,2)
  assert.equal(out.match(/DshShape1/g).length,3)
  assert.equal(await render(both),out)
  assert.ok(!(await render(a)).includes('tools.grep'))
  assert.ok((await render(sdk)).length<=sdk.length)
  assert.equal(compactSdk(out),out)
})
test('numbered source navigation preserves omitted function locations and full text recovery',async()=>{
  const {navigationMarker}=await import('../src/ptc.js')
  const text = '=== src/view.ts ===\n' + 'x'.repeat(3000) + '\n47: async load(){\n48: if (ok) {\n66: play(t){\n'+'y'.repeat(3100)
  const marker=navigationMarker(text,2000)
  assert.match(marker,/src\/view.ts 47:load 66:play/)
  assert.doesNotMatch(marker,/48:if/)
  assert.doesNotMatch(navigationMarker('plain logs',2000),/source hints/)
  const ctx={get:()=>({saveText:async args=>{assert.equal(args.content,text);return {locator:'x.txt',retrievalHint:'Use read'}}})}
  const ret=await previewProgram(ctx,{name:'run_code',callId:'id',agent:{session:{header:{id:'s'}}}},{content:[{type:'text',text}]},{kind:'accept'},2400,()=>{})
  assert.ok(ret.content[0].text.includes(marker))
  assert.ok(ret.content[0].text.length<=2400)
})

test('program preview keeps middle files and groups consecutive grep hits without modifying code lines',async()=>{
  const {programExcerpt,compactHits}=await import('../src/ptc.js')
  const batch=['a','b','c'].map(n=>'=== '+n+'.js ===\n'+'😀'.repeat(6000)+'\n').join('')
  const out=programExcerpt(batch,4000)
  for(const n of ['a','b','c'])assert.ok(out.includes('=== '+n+'.js ==='))
  assert.ok([...out].length<=4000)
  const path='folder/'.repeat(7)+'name.js'
  const hits=Array.from({length:12},(_,i)=>path+':'+i+': let foo = "'+i+'";').join('\n')
  const compact=compactHits(hits)
  assert.equal(compact.split(path).length,2)
  assert.ok(compact.endsWith('11: let foo = "11";'))
  assert.equal(compactHits('only.js:1: test'),'only.js:1: test')
})

test('orphaned DSML parameters are caught, quoted or complete examples are ignored',()=>{
  const bad="unfinished</｜DSML｜ parameter>\n<｜DSML｜ parameter name=\"description\" string=\"true\">demo</｜DSML｜ parameter>\n<｜DSML｜ parameter name=\"code\" string=\"true\">example</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>"
  assert.equal(malformedText(bad),true)
  assert.equal(malformedText('```xml\n'+bad+'\n```'),false)
  assert.equal(malformedText('<｜DSML｜ calls>\n<｜DSML｜ invoke name="run_code">\n'+bad),false)
  assert.equal(malformedText('example: '+bad+'\nSee above.'),false)
  assert.equal(malformedText('</｜DSML｜ calls>'),false)
})

test('directory previews preserve every filename, path boundary, error and original bytes',async()=>{
  const {compactPaths}=await import('../src/ptc.js')
  for (const root of ['C:\\工程目录\\some long path\\source\\','/home/user/项目/repo/source/']) {
    const list=Array.from({length:155},(_,i)=>root+'module-'+i+'.js').join('\r\n')
    const text=list+'\r\npermission denied: restricted\n'
    const grouped=compactPaths(text)
    assert.ok(grouped.includes('[paths relative to '+root+']'))
    assert.ok(grouped.includes('permission denied: restricted'))
    assert.deepEqual(grouped.split('\n').slice(1,156).map(s=>root+s),list.split('\n').map((s,i)=>i===154?s+'\r':s))
    const exec={name:'run_code',callId:'q',agent:{session:{header:{id:'s'}}}}
    let saved
    const ctx={get:()=>({saveText:async v=>{saved=v.content;return {locator:'here.txt',retrievalHint:'Use read'}}})}
    const result={content:[{type:'text',text}]}, accept={kind:'accept'}
    const run=cap=>previewProgram(ctx,exec,result,accept,cap,()=>{})
    const preview=(await run(12000)).content[0].text
    assert.equal(saved,text)
    assert.ok(preview.includes('module-154.js')&&preview.includes('here.txt')&&preview.length<text.length)
    const small=(await run(1200)).content[0].text
    assert.ok(!small.includes('paths relative to')&&small.includes(root))
    assert.equal(await previewProgram({get:()=>null},exec,result,accept,12000,()=>{}),accept)
  }
  const sample='C:\\one\\a.txt\nC:\\two\\b.txt\n'
  assert.equal(compactPaths(sample),sample)
})
test('numbered arrays and DSH read blocks preserve middle files and symbol hints',async()=>{
  const {programExcerpt}=await import('../src/ptc.js')
  const source=Array.from({length:130},(_,i)=>(i+1)+' '+(i===50?'openFile(){':i===70?'closeFile(){':'x'.repeat(80))).join('\n')
  const middle='1 <view>\n2 middle\n3 </view>'
  const end='1 body{}\n2 header{}\n3 footer{}'
  for (const batch of [[source,middle,end].join('\n'),[source,middle,end].map((s,i)=>'<path>file'+i+'</path>\n'+s).join('\n')]){
    const out=programExcerpt(batch,4800)
    assert.ok(out.includes('51:openFile')&&out.includes('71:closeFile'))
    assert.ok(out.includes(middle)&&out.includes(end))
    assert.ok([...out].length<=4800)
  }
})

test('SDK compaction only presents declarations when grep and read coexist',()=>{
  const pair=sdk+'\n\n'+sdk.slice(sdk.indexOf('Available')).replaceAll('read','grep').replace('Read lines','Find matches').replace('x */','x'.repeat(400)+' */')
  const out=compactSdk(pair)
  const single=compactSdk(sdk)
  assert.equal(out,single+'\n\n'+single.slice(single.indexOf('Read lines')).replace('tools.read','tools.grep').replace('Read lines','Find matches'))
  assert.equal(compactSdk(out),out)
})
test('a sequence of source comments is not a directory listing',async()=>{
  const {compactPaths}=await import('../src/ptc.js')
  const lines=Array.from({length:120},(_,i)=>'// docs/user/reference/examples/section-'+i+'.md').join('\n')
  assert.equal(compactPaths(lines),lines)
})

test('reasoning-only stop needs usage, no other output, and shares the one retry limit',async()=>{
  const hooks={}, agent={}
  installStreamGuard({on:(n,f)=>hooks[n]=f},()=>{})
  const run=(attemptId,types,outputTokens=1,kind='stop',aborted=false)=>{
    const emit=frame=>hooks['agent/assistant-stream']({agent,frame:{attemptId,...frame}})
    emit({type:'start'})
    for(const type of types) emit({chunk:{type:'block-end',block:{type,text:'ok'}}})
    return hooks['agent/request-finish']({agent,attemptId,turn:1,step:1,reason:{kind},signal:{aborted},usage:{outputTokens}},async()=>undefined)
  }
  for(const extra of ['text','tool-call','image','unknown']){
    assert.equal(await run(extra,['reasoning',extra]),undefined)
    assert.equal(await run(extra,[extra,'reasoning']),undefined)
  }
  assert.equal(await run(1,[]),undefined)
  assert.equal(await run(2,['reasoning'],0),undefined)
  assert.equal(await run(3,['reasoning'],1,'length'),undefined)
  assert.equal(await run(4,['reasoning'],1,'stop',true),undefined)
  assert.deepEqual(await run(5,['reasoning']),{kind:'retry'})
  await assert.rejects(run(6,['reasoning']),/after one retry/)
})
