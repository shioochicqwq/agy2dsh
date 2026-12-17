// Optional real-browser evidence. Run only inside the disposable localhost integration
// profile, never against a user's DSH_HOME, active login, or production host.
import {spawn} from 'node:child_process'
import {mkdtemp,rm,writeFile,mkdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
export async function captureWebSettings({base,authCookie}) {
  const chrome=process.env.AGY2DSH_TEST_CHROME,out=process.env.AGY2DSH_TEST_SCREENSHOTS
  if(!chrome||!out)return
  const host=new URL(base)
  assert.equal(host.hostname,'127.0.0.1')
  const home=await mkdtemp(join(tmpdir(),'agy-browser-'))
  const child=spawn(chrome,['--headless','--disable-gpu','--disable-dev-shm-usage','--no-sandbox','--disable-background-networking','--no-first-run','--disable-sync','--remote-debugging-pipe','--user-data-dir='+home,'about:blank'],{stdio:['ignore','ignore','pipe','pipe','pipe']})
  const exited=new Promise(resolve=>{child.once('close',resolve);child.once('error',resolve)})
  let stderr='',buffer='',number=0,session
  const pending=new Map()
  child.stderr.on('data',c=>{stderr=(stderr+c).slice(-800)})
  child.stdio[4].setEncoding('utf8')
  child.stdio[4].on('data',chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf('\0'))!==-1){const v=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);if(pending.has(v.id)){pending.get(v.id)(v);pending.delete(v.id)}}})
  const rpc=(method,params={},target=session)=>new Promise((resolve,reject)=>{
    const id=++number,alarm=setTimeout(()=>{pending.delete(id);reject(new Error('Chromium timed out: '+method+' '+stderr))},10000)
    pending.set(id,v=>{clearTimeout(alarm);v.error?reject(new Error(method+': '+v.error.message)):resolve(v.result)})
    child.stdio[3].write(JSON.stringify({id,method,params,...target?{sessionId:target}:{}})+'\0')
  })
  const evaluate=async expression=>{
    const result=await rpc('Runtime.evaluate',{expression,returnByValue:true})
    if(result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description??result.exceptionDetails.text)
    return result.result.value
  }
  async function until(expr,label){
    for(let i=0;i<90;i++){if(await evaluate(expr))return;await new Promise(r=>setTimeout(r,200))}
    throw Error(label+'; visible controls: '+await evaluate("Array.from(document.querySelectorAll('button')).filter(x=>x.offsetWidth).map(x=>(x.getAttribute('aria-label')||x.innerText||x.title)).slice(0,35).join('|')"))
  }
  try{
    const {targetId}=await rpc('Target.createTarget',{url:'about:blank'})
    session=(await rpc('Target.attachToTarget',{targetId,flatten:true})).sessionId
    const pos=authCookie.indexOf('=')
    await rpc('Network.setCookie',{name:authCookie.slice(0,pos),value:authCookie.slice(pos+1),url:base,httpOnly:true})
    await rpc('Emulation.setDeviceMetricsOverride',{width:1280,height:850,deviceScaleFactor:1,mobile:false})
    await rpc('Page.navigate',{url:base+'/'})
    const click=(sel)=>`(()=>{let el=document.querySelector(${JSON.stringify(sel)});if(!el)return false;el.click();return true})()`
    await until(`(()=>{const b=[...document.querySelectorAll('button,[role=button]')].find(e=>e.offsetWidth&&[e.innerText,e.title,e.getAttribute('aria-label')].some(s=>/^(Plugins|插件)$/i.test(s?.trim())));if(b){b.click();return true}return false})()`,'Plugins sidebar entry')
    await until(click('[data-plugin-package="agy2dsh"] button:not([role="switch"])'),'Installed bundle card')
    await until("!!document.querySelector('[data-plugin-detail=\"agy2dsh\"] [data-plugin-config] [role=switch]')",'Actual bundle settings switch')
    const fallback = '[data-plugin-config] button[id$="-fallback"]'
    await until(`!!document.querySelector(${JSON.stringify(fallback)})`, 'Compaction fallback control')
    const dismiss=`(()=>{const b=[...document.querySelectorAll('button')].find(e=>e.offsetWidth&&/^(Continue|继续)$/.test(e.innerText.trim())); if(b)b.click(); return true})()`
    await evaluate(dismiss)
    await mkdir(out,{recursive:true})
    const screenshot=async name=>{
      await new Promise(r=>setTimeout(r,3300))
      await evaluate("document.querySelector('[data-plugin-detail=\"agy2dsh\"] [data-plugin-config] [role=switch]').closest('[data-plugin-config]').scrollIntoView({block:'start',behavior:'instant'})")
      const shot=await rpc('Page.captureScreenshot',{format:'png'});await writeFile(join(out,name),Buffer.from(shot.data,'base64'))}
    await screenshot('settings-desktop.png')
    const select='[data-plugin-config] [role=switch]'
    const before=await evaluate('document.querySelector('+JSON.stringify(select)+').getAttribute("aria-checked")')
    await evaluate(click(select));assert.notEqual(await evaluate('document.querySelector('+JSON.stringify(select)+').getAttribute("aria-checked")'),before)
    await evaluate(click(select)) // no durable mutation in the visual smoke
    await rpc('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true})
    await evaluate(dismiss)
    await evaluate("document.querySelector('[data-plugin-detail=\"agy2dsh\"] [data-plugin-config] [role=switch]').closest('[data-plugin-config]').scrollIntoView({block:'start'})")
    await screenshot('settings-mobile.png')
    const gap = await evaluate(`(() => {
      const control = document.querySelector(${JSON.stringify(fallback)})
      const label = document.getElementById(control.id + '-label')
      const help = label.parentElement.querySelector('button')
      return control.getBoundingClientRect().left - help.getBoundingClientRect().right
    })()`)
    assert.ok(gap >= 8, `fallback picker should leave room for tooltip on mobile (${gap}px)`)
  }finally{
    child.kill('SIGKILL');await exited
    await rm(home,{recursive:true,force:true})
  }
}
