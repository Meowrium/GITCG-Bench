// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Piovium Labs

export type ReplayScope = 'same_model' | 'all_models'
export interface P2Config {
  replaySearch?: true
  replaySearchScope?: ReplayScope
  maxUniqueGamesRead?: number
}
/** Config snapshots on the disabled path have no additional keys. */
export function readP2Config(raw: Record<string,unknown>): P2Config {
  if (raw.replaySearch !== undefined && typeof raw.replaySearch !== 'boolean') throw new Error('replaySearch requires a boolean')
  if (!raw.replaySearch) {
    if (raw.replaySearchScope !== undefined || raw.maxUniqueGamesRead !== undefined) throw new Error('replay scope/budget requires replaySearch')
    return {}
  }
  const scope = raw.replaySearchScope ?? 'same_model', k = raw.maxUniqueGamesRead ?? 4
  if (scope !== 'same_model' && scope !== 'all_models') throw new Error('invalid replaySearchScope')
  if (typeof k !== 'number' || !Number.isInteger(k) || k < 1 || k > 6) throw new Error('maxUniqueGamesRead requires 1..6')
  return {replaySearch:true,replaySearchScope:scope,maxUniqueGamesRead:k}
}
export function parseP2Flags(argv:readonly string[]) {
  const get=(key:string)=>{
    const n=argv.indexOf(key)
    if(n<0)return undefined
    const v=argv[n+1]
    if(n!==argv.lastIndexOf(key)||!v||v.startsWith('--')) throw new Error(`${key} requires exactly one value`)
    return v
  }
  const flag=get('--replay-search'),scope=get('--replay-search-scope'),k=get('--max-unique-games-read'),manifest=get('--replay-manifest')
  if(flag!==undefined && flag!=='on'&&flag!=='off')throw new Error('--replay-search requires on or off')
  if(k!==undefined && !/^[1-6]$/.test(k))throw new Error('--max-unique-games-read requires 1..6')
  const config=readP2Config({replaySearch:flag==='on',replaySearchScope:scope,maxUniqueGamesRead:k===undefined?undefined:Number(k)})
  if(config.replaySearch !== !!manifest && (config.replaySearch || manifest))throw new Error('use --replay-search on with an explicit --replay-manifest')
  return {...config,...(manifest?{replayManifest:manifest}:{})}
}
