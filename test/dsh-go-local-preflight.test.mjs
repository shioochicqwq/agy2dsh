import test from 'node:test'
import assert from 'node:assert/strict'
import {probe} from '../scripts/dsh-go-local-preflight.mjs'
test('preflight does not confuse a desktop or missing AGY with ARM64 readiness',async()=>{
  const r=await probe({arch:'x64',platform:'linux',bin:'/nonexistent',sqlite:()=>{throw Error()}})
  assert.deepEqual(r,{target:false,sqlite:false,binary:false,stdio:true})
})
