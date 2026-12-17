/** Run inside DSH Go's Ubuntu runtime, not Termux. No provider calls or credential reads. */
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
export async function probe({ arch = process.arch, platform = process.platform, bin = process.env.AGY_BIN || 'agy', spawn = spawnSync, sqlite = () => import('node:sqlite') } = {}) {
  const result = { target: platform === 'linux' && arch === 'arm64', sqlite: false, binary: false, stdio: false }
  try {const {DatabaseSync}=await sqlite(); const db=new DatabaseSync(':memory:'); try {result.sqlite=db.prepare('SELECT 1 AS ok').get().ok===1} finally {db.close()}} catch {}
  const options={encoding:'utf8',timeout:5000,maxBuffer:65536}
  result.binary=spawn(bin,['--version'],options).status===0
  result.stdio=spawn(process.execPath,['-e','process.stdin.pipe(process.stdout)'],{...options,input:'probe'}).stdout==='probe'
  return result
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result=await probe(); console.log(JSON.stringify(result)); if (Object.values(result).includes(false)) process.exitCode=1
}
