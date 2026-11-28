// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Piovium Labs
import { describe,it,expect } from 'vitest'
import {parseP2Flags,readP2Config} from './reflect-p2-options.js'
import {registerReplayAuthorityCases} from './replay-authority-cases.js'
import {registerReplayIndexCases} from './replay-index-cases.js'
import {registerReplayProjectionCases} from './replay-projection-cases.js'
import {registerReplaySessionCases} from './replay-session-cases.js'
import {registerReplayCliCases} from './reflect-p2-cli-cases.js'

describe('reflect-improvement P2',()=>{
  it('omits disabled options and validates explicit independent ceilings',()=>{
    expect(parseP2Flags([])).toEqual({}); expect(parseP2Flags(['--replay-search','off'])).toEqual({})
    expect(readP2Config({replaySearch:true})).toEqual({replaySearch:true,replaySearchScope:'same_model',maxUniqueGamesRead:4})
    expect(parseP2Flags(['--replay-search','on','--replay-manifest','proof','--max-unique-games-read','6']).maxUniqueGamesRead).toBe(6)
    for(const args of [['--replay-search-scope','all_models'],['--replay-search','on'],['--replay-manifest','accidental'],['--max-unique-games-read','1'],['--replay-search','off','--replay-search','on'],['--replay-search','on','--max-unique-games-read','7']]) expect(()=>parseP2Flags(args)).toThrow()
  })
  registerReplayProjectionCases(); registerReplayIndexCases(); registerReplaySessionCases(); registerReplayAuthorityCases(); registerReplayCliCases()
})
